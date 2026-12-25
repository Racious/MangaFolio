//! 書籍抽象：統一「資料夾」與「壓縮檔」兩種來源的頁面存取介面。

use std::path::{Path, PathBuf};

use crate::archive::zip::Archive;
use crate::sorting::natural_cmp;

/// 支援的圖片副檔名（小寫）。
const IMAGE_EXTS: &[&str] = &["jpg", "jpeg", "jfif", "png", "gif", "webp", "bmp"];

/// 依檔名／條目名判斷是否為支援的圖片。
pub fn is_image(name: &str) -> bool {
    match name.rsplit('.').next() {
        Some(ext) => IMAGE_EXTS.contains(&ext.to_ascii_lowercase().as_str()),
        None => false,
    }
}

/// 書籍來源。
pub enum Source {
    /// 資料夾路徑供書庫識別使用；`entries` 存各頁的路徑字串。
    Folder(PathBuf),
    /// 壓縮檔：`entries` 為壓縮檔內各頁的條目名稱；解析結果由整個閱讀工作階段共用。
    Zip(Archive),
}

/// 一本已開啟的書。
pub struct Book {
    source: Source,
    entries: Vec<String>,
    pub title: String,
}

/// 開啟結果：書本身與建議的起始頁碼。
pub struct OpenResult {
    pub book: Book,
    pub start_index: usize,
}

impl Book {
    pub fn source_path(&self) -> &Path {
        match &self.source {
            Source::Folder(path) => path,
            Source::Zip(archive) => archive.path(),
        }
    }

    pub fn format(&self) -> &'static str {
        match &self.source {
            Source::Folder(_) => "folder",
            Source::Zip(_) => "cbz",
        }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// 供前端顯示用的頁面名稱清單。
    pub fn page_names(&self) -> Vec<String> {
        match &self.source {
            Source::Folder(_) => self.entries.iter().map(|p| file_name_of(p)).collect(),
            Source::Zip(_) => self.entries.clone(),
        }
    }

    /// 讀出第 `index` 頁的原始位元組（尚未經縮放／重新編碼）。
    pub fn read_page(&self, index: usize) -> Result<Vec<u8>, String> {
        let entry = self
            .entries
            .get(index)
            .ok_or_else(|| format!("頁碼超出範圍：{index}"))?;
        match &self.source {
            Source::Folder(_) => std::fs::read(entry).map_err(|e| format!("讀取頁面失敗：{e}")),
            Source::Zip(archive) => archive.read_entry(entry),
        }
    }
}

/// 開啟一個路徑：自動判別資料夾／壓縮檔／單張圖片。
pub fn open(path: &str) -> Result<OpenResult, String> {
    let p = Path::new(path);

    if p.is_dir() {
        let entries = scan_folder(p)?;
        if entries.is_empty() {
            return Err("此資料夾沒有可顯示的圖片。".into());
        }
        return Ok(OpenResult {
            book: Book {
                title: dir_title(p, path),
                source: Source::Folder(p.to_path_buf()),
                entries,
            },
            start_index: 0,
        });
    }

    if p.is_file() {
        let ext = p
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();

        match ext.as_str() {
            "zip" | "cbz" => {
                let mut archive = Archive::open(p)?;
                let mut entries = archive.list_images()?;
                if entries.is_empty() {
                    return Err("此壓縮檔沒有可顯示的圖片。".into());
                }
                entries.sort_by(|a, b| natural_cmp(a, b));
                return Ok(OpenResult {
                    book: Book {
                        title: p
                            .file_stem()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| path.to_string()),
                        source: Source::Zip(archive),
                        entries,
                    },
                    start_index: 0,
                });
            }
            _ if is_image(&p.to_string_lossy()) => {
                // 開啟單張圖片 → 改開其所在資料夾，並定位到該圖。
                let parent = p.parent().ok_or("無法取得圖片所在資料夾。")?;
                let entries = scan_folder(parent)?;
                let start_index = locate(&entries, p);
                return Ok(OpenResult {
                    book: Book {
                        title: dir_title(parent, path),
                        source: Source::Folder(parent.to_path_buf()),
                        entries,
                    },
                    start_index,
                });
            }
            _ => return Err(format!("不支援的檔案格式：.{ext}")),
        }
    }

    Err(format!("路徑不存在：{path}"))
}

/// 掃描資料夾內的圖片並自然排序，回傳絕對路徑清單。
fn scan_folder(dir: &Path) -> Result<Vec<String>, String> {
    let mut entries: Vec<String> = std::fs::read_dir(dir)
        .map_err(|e| format!("讀取資料夾失敗：{e}"))?
        .filter_map(|r| r.ok())
        .map(|e| e.path())
        .filter(|p| p.is_file() && is_image(&p.to_string_lossy()))
        .map(|p| p.to_string_lossy().into_owned())
        .collect();

    entries.sort_by(|a, b| natural_cmp(&file_name_of(a), &file_name_of(b)));
    Ok(entries)
}

/// 在已排序清單中找出目標圖片的索引。
fn locate(entries: &[String], target: &Path) -> usize {
    let canon = target.canonicalize().ok();
    entries
        .iter()
        .position(|e| match (&canon, Path::new(e).canonicalize().ok()) {
            (Some(a), Some(b)) => *a == b,
            _ => false,
        })
        .unwrap_or(0)
}

fn file_name_of(p: &str) -> String {
    Path::new(p)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| p.to_string())
}

fn dir_title(p: &Path, fallback: &str) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| fallback.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::zip::parses;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "mangafolio-book-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn cbz(path: &Path, entries: &[(&str, &[u8])]) {
        let mut zip = ::zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, bytes) in entries {
            if name.ends_with('/') {
                zip.add_directory(*name, ::zip::write::SimpleFileOptions::default()).unwrap();
            } else {
                zip.start_file(*name, ::zip::write::SimpleFileOptions::default()).unwrap();
                zip.write_all(bytes).unwrap();
            }
        }
        zip.finish().unwrap();
    }
    fn hundred(path: &Path, tag: &str) {
        let pages: Vec<_> = (0..100)
            .map(|i| (format!("第{i}頁.png"), format!("{tag}-{i}-").repeat(200 + i)))
            .collect();
        let entries: Vec<_> = pages.iter().map(|(n, b)| (n.as_str(), b.as_bytes())).collect();
        cbz(path, &entries);
    }
    fn page(tag: &str, i: usize) -> Vec<u8> {
        format!("{tag}-{i}-").repeat(200 + i).into_bytes()
    }
    fn opened(path: &Path) -> Book {
        open(path.to_str().unwrap()).unwrap().book
    }
    fn failed(path: &Path) -> String {
        open(path.to_str().unwrap()).err().unwrap()
    }

    #[test]
    fn one_session_parses_once_for_parallel_and_repeated_reads() {
        let folder = Folder::new();
        let path = folder.0.join("book.cbz");
        hundred(&path, "a");
        let book = opened(&path);
        assert_eq!(book.page_names()[2], "第2頁.png");
        assert_eq!(book.page_names()[10], "第10頁.png");
        std::thread::scope(|scope| {
            for offset in 0..4 {
                let book = &book;
                scope.spawn(move || {
                    for i in (0..100).chain((0..100).rev()) {
                        let i = (i + offset * 25) % 100;
                        assert_eq!(book.read_page(i).unwrap(), page("a", i));
                    }
                });
            }
        });
        assert_eq!(parses::count(&path), 1);
        drop(book);
        assert_eq!(opened(&path).read_page(7).unwrap(), page("a", 7));
        assert_eq!(parses::count(&path), 2, "reopening parses again");
    }

    #[test]
    fn an_open_book_never_locks_its_file_or_folder() {
        let folder = Folder::new();
        let inner = folder.0.join("inner");
        std::fs::create_dir(&inner).unwrap();
        let path = inner.join("book.cbz");
        hundred(&path, "a");
        let book = opened(&path);
        book.read_page(0).unwrap();
        // 上層資料夾能改名，表示沒有殘留的檔案控制代碼
        let moved = folder.0.join("moved");
        std::fs::rename(&inner, &moved).unwrap();
        assert!(book.read_page(1).unwrap_err().starts_with("開啟壓縮檔失敗："));
        std::fs::rename(&moved, &inner).unwrap();
        assert_eq!(book.read_page(1).unwrap(), page("a", 1), "recovers once it is back");
        std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert!(book.read_page(2).unwrap_err().starts_with("開啟壓縮檔失敗："));
    }

    #[test]
    fn a_replaced_file_is_reported_instead_of_mixing_pages() {
        let folder = Folder::new();
        let path = folder.0.join("book.cbz");
        hundred(&path, "a");
        let old_time = std::fs::metadata(&path).unwrap().modified().unwrap();
        let book = opened(&path);
        assert_eq!(book.read_page(0).unwrap(), page("a", 0));
        let other = folder.0.join("other.cbz");
        hundred(&other, "b"); // 名稱與大小相同，只有內容不同
        std::fs::File::options()
            .write(true)
            .open(&other)
            .unwrap()
            .set_modified(old_time + std::time::Duration::from_secs(2))
            .unwrap();
        std::fs::rename(&other, &path).unwrap();
        for i in 0..3 {
            assert!(book.read_page(i).unwrap_err().contains("已變更"));
        }
        assert_eq!(opened(&path).read_page(0).unwrap(), page("b", 0));
    }

    #[test]
    fn archive_filtering_and_errors_stay_the_same() {
        let folder = Folder::new();
        let path = folder.0.join("book.zip");
        cbz(&path, &[("b/10.PNG", b"ten"), ("b/", b""), ("b/2.jpg", b"two"), ("note.txt", b"x"), ("dir.png/", b"")]);
        let book = opened(&path);
        assert_eq!(book.page_names(), ["b/2.jpg", "b/10.PNG"]);
        assert_eq!((book.format(), book.source_path()), ("cbz", path.as_path()));
        assert_eq!(book.read_page(1).unwrap(), b"ten");
        assert_eq!(book.read_page(2).unwrap_err(), "頁碼超出範圍：2");
        cbz(&path, &[("note.txt", b"x")]);
        assert_eq!(failed(&path), "此壓縮檔沒有可顯示的圖片。");
        std::fs::write(&path, b"broken").unwrap();
        assert!(failed(&path).starts_with("解析壓縮檔失敗："));

        // 單頁內容損毀：只有該頁失敗，其餘照常
        cbz(&path, &[("1.png", b"first page"), ("2.png", b"second page")]);
        let mut bytes = std::fs::read(&path).unwrap();
        let at = 30 + "1.png".len();
        bytes[at + 1] ^= 0xff;
        std::fs::write(&path, bytes).unwrap();
        let book = opened(&path);
        assert!(book.read_page(0).unwrap_err().starts_with("讀取條目內容失敗："));
        assert_eq!(book.read_page(1).unwrap(), b"second page");
    }
}
