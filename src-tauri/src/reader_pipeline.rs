//! 閱讀頁面的處理流程：讀檔 → 解碼 → 縮放編碼，以及鄰頁預載。
//!
//! 同一頁同時只解碼一次、同一成品同時只做一次，前景與預載互相沿用。
//! 讀檔、解碼與等待都不持有快取或書籍的鎖。

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Arc, Condvar, Mutex};

use image::DynamicImage;
use serde::Deserialize;

use crate::book::Book;
use crate::cache::{Lru, RenderKey};
use crate::image_pipeline::{self, FitMode, ScaleSpec};

/// 解碼快取：已解碼影像，1200×1600 彩色頁約 5.5 MB。
const DECODE_CAPACITY: usize = 14;
const DECODE_BYTES: usize = 256 << 20;
/// 算繪快取：最終 PNG。
const RENDER_CAPACITY: usize = 48;
const RENDER_BYTES: usize = 192 << 20;
/// 單次預載的頁數上限。
const MAX_AHEAD: usize = 8;

/// 前端傳來的縮放請求。
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RenderRequest {
    pub session_id: u64,
    pub index: usize,
    /// "window" | "width" | "height" | "original" | "fixed"
    pub mode: String,
    pub viewport_w: u32,
    pub viewport_h: u32,
    pub fixed_scale: f32,
    /// 畫面的先後次序；較舊畫面的預載會讓給較新的。
    #[serde(default)]
    pub seq: u64,
    /// 這個畫面之後最可能用到的頁，依優先序。
    #[serde(default)]
    pub ahead: Vec<AheadPage>,
}

/// 預載頁；雙頁模式下，單獨成頁者的可用寬度不同。
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AheadPage {
    pub index: usize,
    pub viewport_w: u32,
}

type Order = (u64, u64);

impl RenderRequest {
    /// 只納入該模式實際用到的參數，避免無關變動造成重做。
    pub fn key(&self) -> RenderKey {
        let mode = FitMode::parse(&self.mode);
        let (w, h) = (self.viewport_w, self.viewport_h);
        let (code, viewport_w, viewport_h, scale) = match mode {
            FitMode::Window => (0, w, h, 0.0),
            FitMode::Width => (1, w, 0, 0.0),
            FitMode::Height => (2, 0, h, 0.0),
            FitMode::Original => (3, 0, 0, 0.0),
            FitMode::Fixed => (4, 0, 0, self.fixed_scale),
        };
        RenderKey {
            session_id: self.session_id,
            index: self.index,
            mode: code,
            viewport_w,
            viewport_h,
            scale_milli: (scale * 1000.0).round() as u32,
        }
    }

    /// 解碼結果的鍵：與縮放無關。
    fn page_key(&self) -> (u64, usize) {
        (self.session_id, self.index)
    }

    fn spec(&self) -> ScaleSpec {
        ScaleSpec {
            mode: FitMode::parse(&self.mode),
            viewport_w: self.viewport_w,
            viewport_h: self.viewport_h,
            fixed_scale: self.fixed_scale,
        }
    }

    fn order(&self) -> Order {
        (self.session_id, self.seq)
    }

    fn for_page(&self, page: &AheadPage) -> Self {
        Self {
            index: page.index,
            viewport_w: page.viewport_w,
            mode: self.mode.clone(),
            ahead: Vec::new(),
            ..*self
        }
    }
}

/// 預載只保留最新一份工作，不排隊。
#[derive(Default)]
struct Preload {
    /// 已收到的最新畫面；較舊的工作一律過期。
    newest: Order,
    /// 組成最新畫面的頁；雙頁為同次序的兩個請求。
    view: Vec<RenderRequest>,
    /// 已排過預載的畫面；雙頁的兩個請求只排一次。
    posted: Order,
    job: Option<RenderRequest>,
    stopped: bool,
}

pub struct ReaderPipeline {
    book: Mutex<Option<(u64, Arc<Book>)>>,
    decode: Mutex<Lru<(u64, usize), Arc<DynamicImage>>>,
    render: Mutex<Lru<RenderKey, Arc<Vec<u8>>>>,
    decoding: Flights<(u64, usize), Arc<DynamicImage>>,
    rendering: Flights<RenderKey, Arc<Vec<u8>>>,
    preload: Mutex<Preload>,
    wake: Condvar,
    #[cfg(test)]
    work: tests::Work,
}

impl ReaderPipeline {
    pub fn start() -> Arc<Self> {
        let pipeline = Arc::new(Self {
            book: Mutex::new(None),
            decode: Mutex::new(Lru::new(DECODE_CAPACITY, DECODE_BYTES)),
            render: Mutex::new(Lru::new(RENDER_CAPACITY, RENDER_BYTES)),
            decoding: Flights::default(),
            rendering: Flights::default(),
            preload: Mutex::default(),
            wake: Condvar::new(),
            #[cfg(test)]
            work: Default::default(),
        });
        let worker = pipeline.clone();
        std::thread::spawn(move || worker.preload_loop());
        pipeline
    }

    pub fn stop(&self) {
        self.preload.lock().unwrap().stopped = true;
        self.wake.notify_all();
    }

    /// 換成另一本書；先換書再清快取，之後完成的舊工作不會再放入。
    pub fn open(&self, session_id: u64, book: Arc<Book>) {
        {
            let mut preload = self.preload.lock().unwrap();
            preload.newest = (session_id, 0);
            preload.view.clear();
            preload.job = None;
        }
        *self.book.lock().unwrap() = Some((session_id, book));
        self.decode.lock().unwrap().clear();
        self.render.lock().unwrap().clear();
    }

    /// 前景取頁；完成後才排鄰頁預載。
    pub fn render(&self, req: &RenderRequest) -> Result<Arc<Vec<u8>>, String> {
        self.current_book(req.session_id)?;
        {
            // 新畫面一到，舊預載就在下一頁前停下
            let mut preload = self.preload.lock().unwrap();
            if req.order() > preload.newest {
                preload.newest = req.order();
                preload.view.clear();
                preload.job = None;
            }
            if req.order() == preload.newest && preload.view.iter().all(|p| p.index != req.index) {
                preload.view.push(req.clone());
            }
        }
        let png = self.page(req, false)?;
        {
            let mut preload = self.preload.lock().unwrap();
            if req.order() == preload.newest && req.order() != preload.posted {
                preload.posted = req.order();
                preload.job = Some(req.clone());
                self.wake.notify_one();
            }
        }
        self.current_book(req.session_id)?;
        Ok(png)
    }

    fn current_book(&self, session_id: u64) -> Result<Arc<Book>, String> {
        let guard = self.book.lock().unwrap();
        let (active_session, active_book) = guard.as_ref().ok_or("尚未開啟任何書籍。")?;
        if *active_session != session_id {
            return Err("閱讀來源已切換。".into());
        }
        Ok(active_book.clone())
    }

    fn page(&self, req: &RenderRequest, preload: bool) -> Result<Arc<Vec<u8>>, String> {
        let keep = |png: &Arc<Vec<u8>>| {
            self.keep(&self.render, RenderRequest::key, req, png.clone(), png.len())
        };
        let (png, joined) = self.rendering.run(req.key(), || {
            if let Some(png) = self.cached(&self.render, RenderRequest::key, req) {
                return Ok(png);
            }
            let img = self.decoded(req, preload)?;
            let png = Arc::new(image_pipeline::render(&img, &req.spec())?);
            #[cfg(test)]
            self.work.rendered(req.index);
            keep(&png);
            Ok(png)
        })?;
        if joined && !preload {
            keep(&png); // 沿用到的可能是已過期、未存入的工作
        }
        Ok(png)
    }

    fn decoded(&self, req: &RenderRequest, preload: bool) -> Result<Arc<DynamicImage>, String> {
        let keep = |img: &Arc<DynamicImage>| {
            let bytes = img.as_bytes().len();
            // 預載的大圖只留成品，不把目前頁的解碼結果擠掉
            if !preload || bytes <= DECODE_BYTES / MAX_AHEAD {
                self.keep(&self.decode, RenderRequest::page_key, req, img.clone(), bytes);
            }
        };
        let (img, joined) = self.decoding.run(req.page_key(), || {
            let book = self.current_book(req.session_id)?;
            if let Some(img) = self.cached(&self.decode, RenderRequest::page_key, req) {
                return Ok(img);
            }
            let bytes = book.read_page(req.index)?;
            #[cfg(test)]
            self.work.decoded(req.index);
            let img = Arc::new(image_pipeline::decode(&bytes)?);
            keep(&img);
            Ok(img)
        })?;
        if joined && !preload {
            keep(&img);
        }
        Ok(img)
    }

    /// 查詢快取。過期請求可以取用，但不改變最新畫面各頁的留存順位。
    fn cached<K: Hash + Eq, V: Clone>(
        &self,
        cache: &Mutex<Lru<K, V>>,
        key: fn(&RenderRequest) -> K,
        req: &RenderRequest,
    ) -> Option<V> {
        let mut cache = cache.lock().unwrap();
        let found = cache.get(&key(req))?;
        for page in self.outdated_by(req.order()).iter().flatten() {
            cache.get(&key(page));
        }
        Some(found)
    }

    /// 存入仍屬目前書籍的結果。過期工作只有在最新畫面也需要時才存入，
    /// 且先把最新畫面的頁移到最近使用，不排擠它們；前景與預載皆同。
    fn keep<K: Hash + Eq, V: Clone>(
        &self,
        cache: &Mutex<Lru<K, V>>,
        key: fn(&RenderRequest) -> K,
        req: &RenderRequest,
        value: V,
        bytes: usize,
    ) {
        // 持快取鎖時才核對：換書是先換書再清快取、新畫面是先登記再存入，
        // 兩種先後都不會留下舊頁
        let mut cache = cache.lock().unwrap();
        if self.current_book(req.session_id).is_err() {
            return;
        }
        if let Some(pages) = self.outdated_by(req.order()) {
            if !pages.iter().any(|page| key(page) == key(req)) {
                return;
            }
            for page in &pages {
                cache.get(&key(page));
            }
        }
        cache.put(key(req), value, bytes);
    }

    /// 該次序已過期時，傳回最新畫面需要的頁，最重要者（畫面本身）在最後。
    fn outdated_by(&self, order: Order) -> Option<Vec<RenderRequest>> {
        let preload = self.preload.lock().unwrap();
        if order >= preload.newest {
            return None;
        }
        let ahead = preload.view.first().into_iter();
        let ahead = ahead.flat_map(|view| view.ahead.iter().rev().map(|page| view.for_page(page)));
        Some(ahead.chain(preload.view.iter().cloned()).collect())
    }

    fn is_newest(&self, order: Order) -> bool {
        let preload = self.preload.lock().unwrap();
        preload.newest == order && !preload.stopped
    }

    /// 單一常駐執行緒，把鄰頁成品先做好；同時只做一頁，避免與前景搶 CPU。
    fn preload_loop(&self) {
        loop {
            let job = {
                let mut preload = self.preload.lock().unwrap();
                loop {
                    if preload.stopped {
                        return;
                    }
                    match preload.job.take() {
                        Some(job) => break job,
                        None => preload = self.wake.wait(preload).unwrap(),
                    }
                }
            };
            let mut bytes = 0;
            for page in job.ahead.iter().take(MAX_AHEAD) {
                // 大圖成品可能塞滿快取：近的優先，用掉一半就停
                if bytes > RENDER_BYTES / 2 || !self.is_newest(job.order()) {
                    break;
                }
                let req = job.for_page(page);
                // 單頁失敗或影像函式庫中斷都不影響後續預載
                let page = std::panic::AssertUnwindSafe(|| self.page(&req, true));
                if let Ok(Ok(png)) = std::panic::catch_unwind(page) {
                    bytes += png.len();
                }
            }
        }
    }
}

/// 合併同時進行的相同工作：先到者執行，後到者等待並取得同一份結果。
/// 結果不保留；失敗會交給所有等待者，下次重新執行。
struct Flights<K, V> {
    active: Mutex<HashMap<K, Arc<Flight<V>>>>,
}

struct Flight<V> {
    result: Mutex<Option<Result<V, String>>>,
    done: Condvar,
}

impl<K, V> Default for Flights<K, V> {
    fn default() -> Self {
        Self { active: Mutex::default() }
    }
}

impl<K: Hash + Eq + Copy, V: Clone> Flights<K, V> {
    /// 回傳結果，以及是否沿用了別人的工作。`work` 應先查快取：
    /// 前一份工作可能剛好在查詢之後才完成。
    fn run(
        &self,
        key: K,
        work: impl FnOnce() -> Result<V, String>,
    ) -> Result<(V, bool), String> {
        let (flight, joined) = {
            let mut active = self.active.lock().unwrap();
            match active.get(&key) {
                Some(flight) => (flight.clone(), true),
                None => {
                    let flight = Arc::new(Flight {
                        result: Mutex::new(None),
                        done: Condvar::new(),
                    });
                    active.insert(key, flight.clone());
                    (flight, false)
                }
            }
        };
        if joined {
            let mut result = flight.result.lock().unwrap();
            loop {
                if let Some(result) = result.as_ref() {
                    return result.clone().map(|value| (value, true));
                }
                result = flight.done.wait(result).unwrap();
            }
        }
        // 即使 work 中途 panic，也會移除登記並喚醒等待者
        let mut landing = Landing {
            flights: self,
            key,
            flight,
            result: Err("影像處理中斷。".into()),
        };
        landing.result = work();
        landing.result.clone().map(|value| (value, false))
    }
}

struct Landing<'a, K: Hash + Eq, V: Clone> {
    flights: &'a Flights<K, V>,
    key: K,
    flight: Arc<Flight<V>>,
    result: Result<V, String>,
}

impl<K: Hash + Eq, V: Clone> Drop for Landing<'_, K, V> {
    fn drop(&mut self) {
        self.flights.active.lock().unwrap().remove(&self.key);
        *self.flight.result.lock().unwrap() = Some(self.result.clone());
        self.flight.done.notify_all();
    }
}

#[cfg(test)]
impl ReaderPipeline {
    pub fn active(&self) -> Option<(u64, Arc<Book>)> {
        self.book.lock().unwrap().clone()
    }
    pub fn newest(&self) -> (u64, u64) {
        self.preload.lock().unwrap().newest
    }
    pub fn image(&self, session_id: u64, index: usize) -> Result<Arc<DynamicImage>, String> {
        let req = RenderRequest {
            session_id,
            index,
            mode: "original".into(),
            viewport_w: 1,
            viewport_h: 1,
            fixed_scale: 1.0,
            seq: self.newest().1,
            ahead: Vec::new(),
        };
        self.decoded(&req, false)
    }
    /// 該頁成品是否已在快取。
    pub fn is_ready(&self, like: &RenderRequest, index: usize) -> bool {
        let page = AheadPage { index, viewport_w: like.viewport_w };
        self.render.lock().unwrap().contains(&like.for_page(&page).key())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc, Barrier};
    use std::time::{Duration, Instant};

    /// 各頁實際解碼與算繪的紀錄。
    #[derive(Default)]
    pub struct Work {
        decodes: Mutex<Vec<usize>>,
        renders: Mutex<Vec<usize>>,
    }
    impl Work {
        pub fn decoded(&self, index: usize) {
            self.decodes.lock().unwrap().push(index);
        }
        pub fn rendered(&self, index: usize) {
            self.renders.lock().unwrap().push(index);
        }
    }

    static NEXT: AtomicUsize = AtomicUsize::new(0);
    struct Pages(PathBuf);
    impl Pages {
        /// 每頁顏色 [tag, 頁碼, 7]，尺寸 size × 2size。
        fn new(count: usize, tag: u8, size: u32) -> Self {
            let root = std::env::temp_dir().join(format!(
                "mangafolio-reader-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&root).unwrap();
            for i in 0..count {
                image::RgbImage::from_pixel(size, size * 2, image::Rgb([tag, i as u8, 7]))
                    .save(root.join(format!("{i}.png")))
                    .unwrap();
            }
            Self(root)
        }
        fn book(&self) -> Arc<Book> {
            Arc::new(crate::book::open(self.0.to_str().unwrap()).unwrap().book)
        }
    }
    impl Drop for Pages {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    struct Running(Arc<ReaderPipeline>);
    impl Running {
        fn new(pages: &Pages) -> Self {
            let pipeline = ReaderPipeline::start();
            pipeline.open(1, pages.book());
            Self(pipeline)
        }
        fn decodes(&self) -> Vec<usize> {
            self.0.work.decodes.lock().unwrap().clone()
        }
        fn renders(&self) -> Vec<usize> {
            self.0.work.renders.lock().unwrap().clone()
        }
    }
    impl Drop for Running {
        fn drop(&mut self) {
            self.0.stop();
        }
    }
    fn request(index: usize, seq: u64, ahead: &[usize]) -> RenderRequest {
        RenderRequest {
            session_id: 1,
            index,
            mode: "window".into(),
            viewport_w: 20,
            viewport_h: 20,
            fixed_scale: 1.0,
            seq,
            ahead: ahead.iter().map(|&index| AheadPage { index, viewport_w: 20 }).collect(),
        }
    }
    fn color(png: &[u8]) -> [u8; 3] {
        image::load_from_memory(png).unwrap().to_rgb8().get_pixel(0, 0).0
    }
    fn wait(what: &str, done: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(Instant::now() < end, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn concurrent_requests_decode_each_page_once_and_never_mix_pages() {
        let pages = Pages::new(4, 9, 300);
        let run = Running::new(&pages);
        let gate = Barrier::new(32);
        std::thread::scope(|scope| {
            for n in 0..32 {
                let (run, gate) = (&run, &gate);
                scope.spawn(move || {
                    let mut req = request(n % 2, 1, &[]);
                    req.viewport_w = 100; // 只由高度決定縮放
                    req.viewport_h = 20 + (n as u32 / 2 % 4) * 10; // 四種尺寸
                    gate.wait();
                    let png = run.0.render(&req).unwrap();
                    assert_eq!(color(&png), [9, (n % 2) as u8, 7]);
                    assert_eq!(image::load_from_memory(&png).unwrap().height(), req.viewport_h);
                });
            }
        });
        let mut decodes = run.decodes();
        decodes.sort();
        assert_eq!(decodes, [0, 1]);
        assert_eq!(run.renders().len(), 8, "each size of each page is made once");
        // 換模式只重新縮放；該模式用不到的參數不造成重做
        for (viewport_w, viewport_h) in [(20, 20), (50, 90)] {
            let original = RenderRequest { mode: "original".into(), viewport_w, viewport_h, ..request(0, 2, &[]) };
            run.0.render(&original).unwrap();
        }
        assert_eq!((run.decodes().len(), run.renders().len()), (2, 9));
    }

    #[test]
    fn a_shared_failure_or_panic_releases_everyone_and_can_be_retried() {
        let flights = &Flights::<u8, u8>::default();
        for panics in [false, true] {
            let (started, wait_start) = mpsc::channel();
            let (release, wait_release) = mpsc::channel::<()>();
            std::thread::scope(|scope| {
                let leader = scope.spawn(move || {
                    flights.run(1, || {
                        started.send(()).unwrap();
                        wait_release.recv().unwrap();
                        assert!(!panics, "expected in this test");
                        Err("壞檔".into())
                    })
                });
                wait_start.recv().unwrap();
                let joined: Vec<_> = (0..3)
                    .map(|_| scope.spawn(|| flights.run(1, || panic!("must join"))))
                    .collect();
                wait("three to join", || {
                    let active = flights.active.lock().unwrap();
                    Arc::strong_count(&active[&1]) == 5
                });
                // 另一項工作不受這項影響
                assert_eq!(flights.run(2, || Ok(2)).unwrap(), (2, false));
                release.send(()).unwrap();
                for waiter in joined {
                    assert!(waiter.join().unwrap().is_err());
                }
                assert_eq!(leader.join().is_err(), panics);
            });
            assert_eq!(flights.run(1, || Ok(7)).unwrap(), (7, false));
        }

        let pages = Pages::new(2, 9, 10);
        let run = Running::new(&pages);
        let good = std::fs::read(pages.0.join("0.png")).unwrap();
        std::fs::write(pages.0.join("0.png"), b"broken").unwrap();
        assert!(run.0.render(&request(0, 1, &[])).unwrap_err().starts_with("解碼影像失敗："));
        std::fs::remove_file(pages.0.join("0.png")).unwrap();
        assert!(run.0.render(&request(0, 2, &[])).unwrap_err().starts_with("讀取頁面失敗："));
        std::fs::write(pages.0.join("0.png"), good).unwrap();
        assert_eq!(color(&run.0.render(&request(0, 3, &[])).unwrap()), [9, 0, 7]);
    }

    #[test]
    fn work_finishing_after_a_switch_never_enters_the_new_book() {
        let (first, second) = (Pages::new(3, 1, 10), Pages::new(3, 2, 10));
        let run = Running::new(&first);
        let old = run.0.image(1, 0).unwrap();
        let png = run.0.render(&request(0, 9, &[1, 2])).unwrap();
        run.0.open(2, second.book());
        run.0.keep(&run.0.decode, RenderRequest::page_key, &request(0, 9, &[]), old, 1);
        run.0.keep(&run.0.render, RenderRequest::key, &request(0, 9, &[]), png, 1);
        assert_eq!(run.0.decode.lock().unwrap().usage().0, 0);
        assert_eq!(run.0.render.lock().unwrap().usage().0, 0);
        assert!(run.0.render(&request(0, 10, &[])).is_err());
        let new = RenderRequest { session_id: 2, ..request(0, 1, &[]) };
        assert_eq!(color(&run.0.render(&new).unwrap()), [2, 0, 7]);
    }

    #[test]
    fn preloading_follows_the_newest_view_and_is_reused_by_the_reader() {
        let pages = Pages::new(30, 9, 10);
        let run = Running::new(&pages);
        // 依指定順序，壞頁與超出範圍者略過，雙頁的第二個請求不重排
        std::fs::write(pages.0.join("6.png"), b"broken").unwrap();
        let first = request(4, 1, &[5, 6, 99, 7, 3]);
        run.0.render(&first).unwrap();
        run.0.render(&first).unwrap();
        wait("neighbours", || run.0.is_ready(&first, 3));
        assert_eq!(run.renders(), [4, 5, 7, 3]);
        run.0.render(&request(5, 2, &[])).unwrap();
        assert_eq!(run.renders().len(), 4, "a preloaded page needs no work");
        // 較舊的畫面較晚完成：不得取代最新畫面的預載
        run.0.render(&request(20, 8, &[21])).unwrap();
        run.0.render(&request(10, 7, &[11, 12, 13])).unwrap();
        wait("newest", || run.0.is_ready(&first, 21));
        std::thread::sleep(Duration::from_millis(30));
        assert!(![11, 12, 13].iter().any(|&p| run.0.is_ready(&first, p)));
        // 過期的預載結果不存入，但同時需要它的前景會存入
        run.0.page(&request(15, 7, &[]), true).unwrap();
        assert!(!run.0.is_ready(&first, 15));
        // 最新畫面仍需要的頁（前景為 20、預載為 21）則保留；同頁但不同尺寸者不算
        let stale = |index, viewport_h| {
            let req = RenderRequest { viewport_h, ..request(index, 7, &[]) };
            run.0.page(&req, true).unwrap();
            let kept = run.0.render.lock().unwrap().contains(&req.key());
            kept
        };
        run.0.render.lock().unwrap().clear();
        assert!(stale(20, 20) && stale(21, 20) && !stale(21, 30) && !stale(19, 20));
        // 雙頁模式中單獨成頁者以自己的寬度預載
        let mut wide = request(22, 9, &[]);
        wide.mode = "width".into();
        wide.ahead = vec![AheadPage { index: 23, viewport_w: 40 }];
        run.0.render(&wide).unwrap();
        wide.viewport_w = 40;
        wait("wide page", || run.0.is_ready(&wide, 23));
    }

    /// 兩級快取各只容一頁。
    fn tiny(run: &Running) {
        *run.0.decode.lock().unwrap() = Lru::new(1, 16 << 20);
        *run.0.render.lock().unwrap() = Lru::new(1, 16 << 20);
    }
    /// 兩級快取目前留有的頁。
    fn kept(run: &Running) -> (Vec<usize>, Vec<usize>) {
        let held = |ready: &dyn Fn(usize) -> bool| (0..30).filter(|&i| ready(i)).collect();
        (
            held(&|i| run.0.decode.lock().unwrap().contains(&(1, i))),
            held(&|i| run.0.render.lock().unwrap().contains(&original(i, 0, &[]).key())),
        )
    }
    fn original(index: usize, seq: u64, ahead: &[usize]) -> RenderRequest {
        RenderRequest { mode: "original".into(), ..request(index, seq, ahead) }
    }

    #[test]
    fn an_older_foreground_never_displaces_the_newest_view() {
        let pages = Pages::new(12, 9, 10);
        let run = Running::new(&pages);
        tiny(&run);
        run.0.render(&original(0, 10, &[])).unwrap();
        // 較晚抵達的舊畫面：照常取得影像，但不留下
        assert_eq!(color(&run.0.render(&original(1, 9, &[])).unwrap()), [9, 1, 7]);
        assert_eq!(kept(&run), (vec![0], vec![0]));
        // 只換尺寸的舊畫面：同頁的成品不同，解碼結果則為同一份
        run.0.render(&request(0, 9, &[])).unwrap();
        assert_eq!(kept(&run), (vec![0], vec![0]));
        // 新畫面照常取代
        run.0.render(&original(1, 11, &[])).unwrap();
        assert_eq!(kept(&run), (vec![1], vec![1]));
        assert_eq!(run.decodes(), [0, 1, 1]);
    }

    #[test]
    fn an_older_hit_does_not_make_the_newest_view_the_next_to_be_evicted() {
        let pages = Pages::new(12, 9, 10);
        let run = Running::new(&pages);
        *run.0.decode.lock().unwrap() = Lru::new(3, 16 << 20);
        *run.0.render.lock().unwrap() = Lru::new(3, 16 << 20);
        run.0.render(&original(5, 9, &[])).unwrap();
        // 雙頁同序的兩張都屬於最新畫面
        run.0.render(&original(0, 10, &[])).unwrap();
        run.0.render(&original(1, 10, &[])).unwrap();
        run.0.render(&original(5, 9, &[])).unwrap(); // 成品命中
        run.0.render(&request(5, 9, &[])).unwrap(); // 解碼命中
        run.0.render(&original(6, 9, &[])).unwrap();
        assert_eq!(kept(&run), (vec![0, 1, 5], vec![0, 1, 5]));
        run.0.image(1, 2).unwrap();
        let (decoded, _) = kept(&run);
        assert_eq!(decoded, [0, 1, 2], "the old page goes first");
        // 全新的雙頁：後到的一張完成得早，先到的一張也保留
        run.0.render(&original(8, 11, &[])).unwrap();
        run.0.render(&original(7, 11, &[])).unwrap();
        run.0.render(&original(9, 10, &[])).unwrap();
        let (decoded, rendered) = kept(&run);
        assert!([decoded, rendered].iter().all(|kept| kept.contains(&7) && kept.contains(&8) && !kept.contains(&9)));
    }

    #[test]
    fn work_started_early_and_finished_late_is_kept_only_if_the_newest_view_needs_it() {
        for (newest, expected) in [(0, 0), (1, 1)] {
            let pages = Pages::new(4, 9, 10);
            let run = Running::new(&pages);
            tiny(&run);
            // 佔住頁 1 的解碼，讓舊前景停在途中
            let (started, wait_start) = mpsc::channel();
            let (release, wait_release) = mpsc::channel::<()>();
            let img = Arc::new(image::open(pages.0.join("1.png")).unwrap());
            std::thread::scope(|scope| {
                let pipeline = &run.0;
                scope.spawn(move || {
                    pipeline.decoding.run((1, 1), || {
                        started.send(()).unwrap();
                        wait_release.recv().unwrap();
                        Ok(img)
                    })
                });
                wait_start.recv().unwrap();
                let old = scope.spawn(|| run.0.render(&original(1, 9, &[])).unwrap());
                wait("the old view to wait", || {
                    Arc::strong_count(&run.0.decoding.active.lock().unwrap()[&(1, 1)]) == 3
                });
                // 等待期間其他頁照常完成；同頁者沿用同一份工作
                let new = scope.spawn(|| run.0.render(&original(newest, 10, &[])).unwrap());
                if newest == 0 {
                    wait("the new view", || kept(&run) == (vec![0], vec![0]));
                } else {
                    wait("the new view to join", || {
                        Arc::strong_count(&run.0.rendering.active.lock().unwrap()[&original(1, 0, &[]).key()]) == 3
                    });
                }
                release.send(()).unwrap();
                assert_eq!(color(&old.join().unwrap()), [9, 1, 7]);
                assert_eq!(color(&new.join().unwrap()), [9, newest as u8, 7]);
            });
            assert_eq!(kept(&run), (vec![expected], vec![expected]));
            assert_eq!(run.renders().len(), if newest == 0 { 2 } else { 1 });
        }
    }

    #[test]
    fn older_views_interleaved_with_preloading_and_a_book_switch_leave_only_current_pages() {
        let (pages, other) = (Pages::new(30, 9, 10), Pages::new(30, 2, 10));
        let run = Running::new(&pages);
        *run.0.decode.lock().unwrap() = Lru::new(5, 16 << 20);
        *run.0.render.lock().unwrap() = Lru::new(5, 16 << 20);
        let newest = original(10, 100, &[11, 12, 13, 9]);
        std::thread::scope(|scope| {
            let run = &run;
            let newest = &newest;
            scope.spawn(move || run.0.render(newest).unwrap());
            for n in 0..20 {
                scope.spawn(move || {
                    let png = run.0.render(&original(n + 9, n as u64, &[n + 10])).unwrap();
                    assert_eq!(color(&png), [9, n as u8 + 9, 7]);
                });
            }
        });
        wait("preloading", || kept(&run).1 == [9, 10, 11, 12, 13]);
        // 舊前景已全部結束；再來一輪也不動搖
        let before = kept(&run);
        for n in 14..30 {
            run.0.render(&original(n, 50, &[])).unwrap();
        }
        assert_eq!(kept(&run), before);
        let decodes = run.decodes().len();
        for page in 9..14 {
            run.0.render(&original(page, 101 + page as u64, &[])).unwrap();
        }
        assert_eq!(run.decodes().len(), decodes, "every kept page is still a hit");

        run.0.open(2, other.book());
        assert!(run.0.render(&original(3, 999, &[])).is_err());
        let first = RenderRequest { session_id: 2, ..original(0, 1, &[]) };
        assert_eq!(color(&run.0.render(&first).unwrap()), [2, 0, 7]);
        assert_eq!(run.0.decode.lock().unwrap().usage().0, 1);
    }

    #[test]
    fn memory_stays_bounded_and_oversized_pages_still_display() {
        let pages = Pages::new(60, 9, 40);
        let run = Running::new(&pages);
        for i in 0..60 {
            let ahead: Vec<_> = (i + 1..60).take(4).collect();
            run.0.render(&request(i, i as u64 + 1, &ahead)).unwrap();
            assert!(run.0.decode.lock().unwrap().usage().0 <= DECODE_CAPACITY);
            assert!(run.0.render.lock().unwrap().usage().0 <= RENDER_CAPACITY);
        }
        let mut decodes = run.decodes();
        decodes.sort();
        decodes.dedup();
        assert_eq!(run.decodes().len(), decodes.len(), "forward reading decodes each page once");
        // 以極小上限模擬大圖：仍能顯示，只是不留在快取
        *run.0.decode.lock().unwrap() = Lru::new(14, 100);
        *run.0.render.lock().unwrap() = Lru::new(48, 10);
        for _ in 0..2 {
            assert_eq!(color(&run.0.render(&request(0, 100, &[])).unwrap()), [9, 0, 7]);
        }
        assert_eq!(run.0.decode.lock().unwrap().usage(), (0, 0));
        assert_eq!(run.0.render.lock().unwrap().usage(), (0, 0));
        assert_eq!(run.0.decoding.active.lock().unwrap().len(), 0);
    }
}
