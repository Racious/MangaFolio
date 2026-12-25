//! 影像管線：依縮放模式以 Lanczos3（SIMD）縮放 → 編碼。
//!
//! 全案畫質與效能命脈。原則：**後端把影像縮到顯示尺寸後才送出**，
//! 前端以 1:1 原生像素呈現，不做二次縮放。
//! 縮放交由 `fast_image_resize`（SIMD 加速）處理，畫質維持 Lanczos3。

use fast_image_resize::images::{Image as FirImage, ImageRef};
use fast_image_resize::{FilterType as FirFilter, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use image::{DynamicImage, ImageEncoder};

/// 縮放配合模式。
pub enum FitMode {
    /// 配合視窗：長短邊皆不超出視窗。
    Window,
    /// 配合寬度。
    Width,
    /// 配合高度。
    Height,
    /// 原始尺寸（1:1）。
    Original,
    /// 固定倍率。
    Fixed,
}

impl FitMode {
    pub fn parse(s: &str) -> FitMode {
        match s {
            "width" => FitMode::Width,
            "height" => FitMode::Height,
            "original" => FitMode::Original,
            "fixed" => FitMode::Fixed,
            _ => FitMode::Window,
        }
    }
}

/// 縮放請求：視窗（或單頁配額）尺寸與固定倍率。
pub struct ScaleSpec {
    pub mode: FitMode,
    pub viewport_w: u32,
    pub viewport_h: u32,
    pub fixed_scale: f32,
}

/// 縮放後單張影像的尺寸上限（像素），避免放大模式吃爆記憶體。
const MAX_DIMENSION: u32 = 12_000;

/// 解碼，並改存為等值的最小格式。
pub fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    image::load_from_memory(bytes)
        .map(compact)
        .map_err(|e| format!("解碼影像失敗：{e}"))
}

/// 去掉不帶資訊的通道：全不透明的 alpha、三色相同的黑白頁。
/// 像素值不變，但縮放、編碼、傳輸與快取都只處理需要的通道。
fn compact(img: DynamicImage) -> DynamicImage {
    let gray = match &img {
        DynamicImage::ImageLumaA8(b) => first_channel::<2>(b.as_raw(), |p| 255 - p[1]),
        DynamicImage::ImageRgb8(b) => {
            first_channel::<3>(b.as_raw(), |p| (p[0] ^ p[1]) | (p[1] ^ p[2]))
        }
        DynamicImage::ImageRgba8(b) if b.pixels().all(|p| p[3] == 255) => {
            return compact(img.into_rgb8().into());
        }
        _ => None,
    };
    match gray.and_then(|luma| image::GrayImage::from_raw(img.width(), img.height(), luma)) {
        Some(gray) => gray.into(),
        None => img,
    }
}

/// 每個像素的差異值皆為 0 時，取第一個通道；分段判定，彩色頁很快就會放棄。
fn first_channel<const N: usize>(raw: &[u8], difference: impl Fn(&[u8]) -> u8) -> Option<Vec<u8>> {
    let mut first = Vec::with_capacity(raw.len() / N);
    for part in raw.chunks(N * 1024) {
        let mut differs = 0;
        first.extend(part.chunks_exact(N).map(|p| {
            differs |= difference(p);
            p[0]
        }));
        if differs != 0 {
            return None;
        }
    }
    Some(first)
}

/// 對已解碼影像依模式縮放，再編碼為 PNG 位元組。
pub fn render(img: &DynamicImage, spec: &ScaleSpec) -> Result<Vec<u8>, String> {
    let (ow, oh) = (img.width(), img.height());
    if ow == 0 || oh == 0 {
        return Err("影像尺寸為零。".into());
    }

    let scale = compute_scale(&spec.mode, ow, oh, spec);
    if (scale - 1.0).abs() < 0.005 {
        return encode_png(img);
    }

    let mut tw = (ow as f32 * scale).round().max(1.0) as u32;
    let mut th = (oh as f32 * scale).round().max(1.0) as u32;
    // 夾在尺寸上限內（等比）。
    if tw > MAX_DIMENSION || th > MAX_DIMENSION {
        let cap = (MAX_DIMENSION as f32 / tw as f32).min(MAX_DIMENSION as f32 / th as f32);
        tw = (tw as f32 * cap).max(1.0) as u32;
        th = (th as f32 * cap).max(1.0) as u32;
    }

    let scaled = resize_lanczos3(img, tw, th)?;
    encode_png(&scaled)
}

/// 以 SIMD 加速的 Lanczos3 卷積縮放，依原圖色彩格式選擇通道數以兼顧速度與畫質。
fn resize_lanczos3(img: &DynamicImage, tw: u32, th: u32) -> Result<DynamicImage, String> {
    let (ow, oh) = (img.width(), img.height());

    let converted;
    let (pixel_type, pixels): (PixelType, &[u8]) = match img {
        DynamicImage::ImageLuma8(b) => (PixelType::U8, b.as_raw()),
        DynamicImage::ImageLumaA8(b) => (PixelType::U8x2, b.as_raw()),
        DynamicImage::ImageRgb8(b) => (PixelType::U8x3, b.as_raw()),
        DynamicImage::ImageRgba8(b) => (PixelType::U8x4, b.as_raw()),
        // 其餘（16-bit 等）統一轉 RGBA8 處理。
        other => {
            converted = other.to_rgba8();
            (PixelType::U8x4, converted.as_raw())
        }
    };

    let src = ImageRef::new(ow, oh, pixels, pixel_type)
        .map_err(|e| format!("建立來源影像失敗：{e}"))?;
    let mut dst = FirImage::new(tw, th, pixel_type);
    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FirFilter::Lanczos3));
    resizer
        .resize(&src, &mut dst, &opts)
        .map_err(|e| format!("縮放失敗：{e}"))?;
    let out = dst.into_vec();

    let rebuilt = match pixel_type {
        PixelType::U8 => DynamicImage::ImageLuma8(
            image::GrayImage::from_raw(tw, th, out).ok_or("重建影像失敗。")?,
        ),
        PixelType::U8x2 => DynamicImage::ImageLumaA8(
            image::GrayAlphaImage::from_raw(tw, th, out).ok_or("重建影像失敗。")?,
        ),
        PixelType::U8x3 => DynamicImage::ImageRgb8(
            image::RgbImage::from_raw(tw, th, out).ok_or("重建影像失敗。")?,
        ),
        _ => DynamicImage::ImageRgba8(
            image::RgbaImage::from_raw(tw, th, out).ok_or("重建影像失敗。")?,
        ),
    };
    Ok(rebuilt)
}

/// 以「快速壓縮」編碼 PNG：閱讀器在意的是翻頁延遲，而非檔案最小化。
/// 固定用 Paeth：逐列試算（Adaptive）較慢，輸出大小卻相近。
fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let encoder = PngEncoder::new_with_quality(&mut buf, CompressionType::Fast, PngFilter::Paeth);
    encoder
        .write_image(img.as_bytes(), img.width(), img.height(), img.color().into())
        .map_err(|e| format!("編碼影像失敗：{e}"))?;
    Ok(buf)
}

fn compute_scale(mode: &FitMode, ow: u32, oh: u32, spec: &ScaleSpec) -> f32 {
    let vw = spec.viewport_w.max(1) as f32;
    let vh = spec.viewport_h.max(1) as f32;
    let ow = ow as f32;
    let oh = oh as f32;
    match mode {
        FitMode::Window => (vw / ow).min(vh / oh),
        FitMode::Width => vw / ow,
        FitMode::Height => vh / oh,
        FitMode::Original => 1.0,
        FitMode::Fixed => spec.fixed_scale.max(0.05),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GrayAlphaImage, GrayImage, ImageBuffer, ImageFormat, Luma, LumaA, Rgb, RgbImage, Rgba, RgbaImage};

    const SIZE: (u32, u32) = (61, 83);

    fn noise(x: u32, y: u32) -> u8 {
        ((x * 7919) ^ (y * 104_729)).wrapping_mul(2_654_435_761).to_be_bytes()[0]
    }
    fn stored(img: impl Into<DynamicImage>, format: ImageFormat) -> Vec<u8> {
        let mut bytes = std::io::Cursor::new(Vec::new());
        img.into().write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }
    fn spec(mode: &str, viewport_w: u32, viewport_h: u32, fixed_scale: f32) -> ScaleSpec {
        ScaleSpec { mode: FitMode::parse(mode), viewport_w, viewport_h, fixed_scale }
    }

    #[test]
    fn redundant_channels_are_dropped_without_changing_any_displayed_pixel() {
        use image::ColorType::*;
        let (w, h) = SIZE;
        let last = |x: u32, y: u32| (x, y) == (w - 1, h - 1);
        let gray = |x: u32, y: u32| { let v = noise(x, y); [v, v, v] };
        let rgb = RgbImage::from_fn(w, h, |x, y| Rgb([noise(x, y), x as u8, y as u8]));
        let rgba = |edge: u8| RgbaImage::from_fn(w, h, |x, y| {
            let [r, g, b] = gray(x, y);
            Rgba([r, g, b, if last(x, y) { edge } else { 255 }])
        });
        let cases: Vec<(DynamicImage, image::ColorType)> = vec![
            (RgbImage::from_fn(w, h, |x, y| Rgb(gray(x, y))).into(), L8),
            // 只有最後一個像素不同，也不得視為黑白或不透明
            (RgbImage::from_fn(w, h, |x, y| {
                let [r, g, b] = gray(x, y);
                Rgb([r, g, if last(x, y) { b ^ 1 } else { b }])
            }).into(), Rgb8),
            (rgb.clone().into(), Rgb8),
            (DynamicImage::from(rgb).to_rgba8().into(), Rgb8),
            (rgba(255).into(), L8),
            (rgba(254).into(), Rgba8),
            (GrayImage::from_fn(w, h, |x, y| Luma([noise(x, y)])).into(), L8),
            (GrayAlphaImage::from_fn(w, h, |x, y| LumaA([noise(x, y), 255])).into(), L8),
            (GrayAlphaImage::from_fn(w, h, |x, y| LumaA([noise(x, y), x as u8])).into(), La8),
            (ImageBuffer::<Rgb<u16>, _>::from_fn(w, h, |x, y| Rgb([x as u16 * 900, y as u16 * 700, 513])).into(), Rgb16),
        ];
        for (n, (original, expected)) in cases.into_iter().enumerate() {
            let decoded = decode(&stored(original.clone(), ImageFormat::Png)).unwrap();
            assert_eq!(decoded.color(), expected, "case {n}");
            assert_eq!(decoded.to_rgba16(), original.to_rgba16(), "case {n}");
            for spec in [spec("original", 1, 1, 1.0), spec("window", 30, 40, 1.0), spec("fixed", 1, 1, 1.7)] {
                let shown = |img: &DynamicImage| image::load_from_memory(&render(img, &spec).unwrap()).unwrap().to_rgba16();
                assert_eq!(shown(&decoded), shown(&original), "case {n}");
            }
        }
    }

    #[test]
    fn every_format_and_fit_mode_keeps_its_size_and_bad_files_are_reported() {
        let page = RgbImage::from_fn(120, 160, |x, y| Rgb([x as u8, y as u8, noise(x, y)]));
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP, ImageFormat::Gif, ImageFormat::Bmp] {
            let img = decode(&stored(page.clone(), format)).unwrap();
            for (spec, size) in [
                (spec("window", 60, 80, 1.0), (60, 80)),
                (spec("window", 600, 80, 1.0), (60, 80)),
                (spec("width", 90, 1, 1.0), (90, 120)),
                (spec("height", 1, 40, 1.0), (30, 40)),
                (spec("original", 9, 9, 3.0), (120, 160)),
                (spec("fixed", 9, 9, 2.0), (240, 320)),
            ] {
                let shown = image::load_from_memory(&render(&img, &spec).unwrap()).unwrap();
                assert_eq!((shown.width(), shown.height()), size, "{format:?}");
            }
        }
        for bad in [&b""[..], b"broken", &stored(page, ImageFormat::Png)[..200]] {
            assert!(decode(bad).unwrap_err().starts_with("解碼影像失敗："));
        }
    }
}
