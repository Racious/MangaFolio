//! Tauri IPC 指令入口。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::ipc::Response;
use tauri::State;

use crate::book;
use crate::library::{self, Library, ReaderPreferences};
use crate::reader_pipeline::{ReaderPipeline, RenderRequest};

/// 應用程式狀態：目前的書與其影像處理。
pub struct AppState {
    pipeline: Arc<ReaderPipeline>,
    next_session: AtomicU64,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            pipeline: ReaderPipeline::start(),
            next_session: AtomicU64::new(1),
        }
    }
}

impl Drop for AppState {
    fn drop(&mut self) {
        self.pipeline.stop();
    }
}

/// 開啟書籍後回傳給前端的資訊。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookInfo {
    pub book_id: i64,
    pub session_id: u64,
    pub favorite: bool,
    pub preferences: ReaderPreferences,
    pub title: String,
    pub page_count: usize,
    pub pages: Vec<String>,
    pub start_index: usize,
}

/// Opening a local source also registers it in the persistent library.
#[tauri::command]
pub fn open_path(
    path: String,
    state: State<AppState>,
    library: State<Library>,
) -> Result<BookInfo, String> {
    let explicit_image = std::path::Path::new(&path).is_file() && book::is_image(&path);
    open_source(&path, !explicit_image, None, &state, &library)
}

#[tauri::command]
pub fn open_library_book(
    id: i64,
    state: State<AppState>,
    library: State<Library>,
) -> Result<BookInfo, String> {
    let entry = library.get(id)?;
    open_source(&entry.path, true, Some(id), &state, &library)
}

fn open_source(
    path: &str,
    resume: bool,
    selected_id: Option<i64>,
    state: &AppState,
    library: &Library,
) -> Result<BookInfo, String> {
    open_source_at(path, resume, selected_id, None, state, library)
}

#[tauri::command]
pub fn open_bookmark(
    book_id: i64,
    id: i64,
    state: State<AppState>,
    library: State<Library>,
) -> Result<BookInfo, String> {
    let mark = library
        .bookmarks(book_id)?
        .into_iter()
        .find(|m| m.id == id)
        .ok_or("書籤已不存在。")?;
    let entry = library.get(book_id)?;
    open_source_at(
        &entry.path,
        true,
        Some(book_id),
        Some(&mark.page_name),
        &state,
        &library,
    )
}
fn open_source_at(
    path: &str,
    resume: bool,
    selected_id: Option<i64>,
    bookmark_page: Option<&str>,
    state: &AppState,
    library: &Library,
) -> Result<BookInfo, String> {
    let result = book::open(path)?;
    let pages = result.book.page_names();
    let bookmark_index = bookmark_page
        .map(|name| {
            pages
                .iter()
                .position(|p| p == name)
                .ok_or("書籤頁面已不存在，未跳轉，也未替換目前書籍。".to_string())
        })
        .transpose()?;
    let saved = library.register_selected(&result.book, selected_id)?;
    let start_index = if let Some(index) = bookmark_index {
        index
    } else if resume {
        library::resume_index(&saved, &pages)
    } else {
        result.start_index
    };
    library.mark_opened(saved.id)?;
    let session_id = state.next_session.fetch_add(1, Ordering::SeqCst);
    let info = BookInfo {
        book_id: saved.id,
        session_id,
        favorite: saved.favorite,
        preferences: saved.preferences,
        title: saved.title,
        page_count: result.book.len(),
        pages,
        start_index,
    };
    // Cache keys include the immutable reading session. Old preload work can
    // finish after a switch, but can never supply another book's pixels.
    state.pipeline.open(session_id, Arc::new(result.book));
    Ok(info)
}

/// 取得指定頁面，經 Rust 後端依縮放模式以 Lanczos3 處理後的 PNG 位元組。
/// 在工作執行緒處理：不凍結視窗，雙頁也能同時進行。
#[tauri::command]
pub async fn render_page(req: RenderRequest, state: State<'_, AppState>) -> Result<Response, String> {
    let pipeline = state.pipeline.clone();
    tauri::async_runtime::spawn_blocking(move || {
        pipeline.render(&req).map(|png| Response::new((*png).clone()))
    })
    .await
    .map_err(|e| format!("影像處理中斷：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reader_pipeline::AheadPage;

    #[test]
    fn bookmark_open_follows_page_name_and_missing_page_preserves_session_and_database() {
        let root = std::env::temp_dir().join(format!(
            "mangafolio-bookmark-session-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join("pages")).unwrap();
        for name in ["1.png", "2.png"] {
            image::RgbImage::new(4, 4)
                .save(root.join("pages").join(name))
                .unwrap();
        }
        let library = Library::open(&root.join("data")).unwrap();
        let state = AppState::default();
        let path = root.join("pages").to_string_lossy().into_owned();
        let first = open_source(&path, true, None, &state, &library).unwrap();
        let bookmark = library
            .save_bookmark(&library::Bookmark {
                id: 0,
                book_id: first.book_id,
                page_name: "2.png".into(),
                page_index: 1,
                name: "標記".into(),
                note: "".into(),
            })
            .unwrap();
        image::RgbImage::new(4, 4)
            .save(root.join("pages/0.png"))
            .unwrap();
        let opened = open_source_at(
            &path,
            true,
            Some(first.book_id),
            Some(&bookmark.page_name),
            &state,
            &library,
        )
        .unwrap();
        assert_eq!(opened.start_index, 2);
        std::fs::remove_file(root.join("pages/2.png")).unwrap();
        let before = library.backup_json().unwrap();
        let session = state.pipeline.active().unwrap().0;
        assert!(open_source_at(
            &path,
            true,
            Some(first.book_id),
            Some(&bookmark.page_name),
            &state,
            &library
        )
        .err()
        .unwrap()
        .contains("書籤頁面已不存在"));
        assert_eq!(session, state.pipeline.active().unwrap().0);
        assert_eq!(before, library.backup_json().unwrap());
        drop(state);
        drop(library);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unique_alias_and_offline_restore_open_selected_id_with_reading_state() {
        let root = std::env::temp_dir().join(format!(
            "mangafolio-selected-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join("pages")).unwrap();
        for name in ["1.png", "2.png"] {
            image::RgbImage::new(4, 4)
                .save(root.join("pages").join(name))
                .unwrap();
        }
        let library = Library::open(&root.join("data")).unwrap();
        let path = root.join("pages").to_string_lossy().into_owned();
        let prefs = ReaderPreferences {
            direction: "ltr".into(),
            ..Default::default()
        };
        for offline in [false, true] {
            let entry = library.register(&book::open(&path).unwrap().book).unwrap();
            library.favorite(entry.id, true).unwrap();
            library.save_progress(entry.id, 1, "2.png", &prefs).unwrap();
            let mut backup: serde_json::Value =
                serde_json::from_slice(&library.backup_json().unwrap()).unwrap();
            backup["books"][0]["path"] = root
                .join("pages/../pages")
                .to_string_lossy()
                .into_owned()
                .into();
            library.remove(&[entry.id]).unwrap();
            if offline {
                std::fs::rename(root.join("pages"), root.join("offline")).unwrap();
            }
            library
                .restore_json(&serde_json::to_vec(&backup).unwrap())
                .unwrap();
            let restored = library.list().unwrap().pop().unwrap();
            assert_eq!(restored.available, !offline);
            if offline {
                std::fs::rename(root.join("offline"), root.join("pages")).unwrap();
            }
            let reimport = library.register(&book::open(&path).unwrap().book).unwrap();
            assert_eq!(restored.id, reimport.id);
            assert_eq!(restored.last_read_at, reimport.last_read_at);
            let state = AppState::default();
            let info =
                open_source(&restored.path, true, Some(restored.id), &state, &library).unwrap();
            assert_eq!(info.book_id, restored.id);
            assert!(info.favorite);
            assert_eq!(info.preferences, prefs);
            assert_eq!(info.start_index, 1);
            let saved = library.get(restored.id).unwrap();
            assert_eq!(saved.last_page_name.as_deref(), Some("2.png"));
            assert_eq!(saved.last_index, 1);
            assert_eq!(saved.path, restored.path);
            assert_eq!(library.list().unwrap().len(), 1);
        }
        drop(library);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn duplicate_sources_reject_both_selected_ids_and_import_without_switching_reader() {
        let root = std::env::temp_dir().join(format!(
            "mangafolio-conflict-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join("pages")).unwrap();
        std::fs::create_dir_all(root.join("current")).unwrap();
        for folder in ["pages", "current"] {
            for name in ["1.png", "2.png"] {
                image::RgbImage::new(4, 4)
                    .save(root.join(folder).join(name))
                    .unwrap();
            }
        }
        let library = Library::open(&root.join("data")).unwrap();
        let path = root.join("pages").to_string_lossy().into_owned();
        let first = library.register(&book::open(&path).unwrap().book).unwrap();
        let prefs = ReaderPreferences {
            direction: "ltr".into(),
            page_mode: "double".into(),
            ..Default::default()
        };
        library.favorite(first.id, true).unwrap();
        library.save_progress(first.id, 1, "2.png", &prefs).unwrap();
        let alias = root.join("pages/../pages").to_string_lossy().into_owned();
        let connection = rusqlite::Connection::open(root.join("data/library.sqlite3")).unwrap();
        connection.execute("INSERT INTO books(path,title,format,page_count,favorite,last_index,last_page_name,last_read_at,preferences,created_at)
            SELECT ?1,'legacy alias',format,page_count,0,0,'1.png',123,?2,created_at FROM books WHERE id=?3",
            rusqlite::params![alias, serde_json::to_string(&ReaderPreferences::default()).unwrap(), first.id]).unwrap();
        let second_id = connection.last_insert_rowid();
        let state = AppState::default();
        let current_path = root.join("current").to_string_lossy().into_owned();
        let active = open_source(&current_path, true, None, &state, &library).unwrap();
        let current_book = state.pipeline.active().unwrap();
        let newest = state.pipeline.newest();
        let next_session = state.next_session.load(Ordering::SeqCst);
        let before = library.backup_json().unwrap();
        let sequence: i64 = connection
            .query_row(
                "SELECT seq FROM sqlite_sequence WHERE name='books'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        for id in [first.id, second_id] {
            let entry = library.get(id).unwrap();
            let error = open_source(&entry.path, true, Some(id), &state, &library)
                .err()
                .unwrap();
            assert!(error.contains("來源衝突"));
            assert_eq!(library.backup_json().unwrap(), before);
            let slot = state.pipeline.active().unwrap();
            assert_eq!(slot.0, active.session_id);
            assert!(Arc::ptr_eq(&slot.1, &current_book.1));
            assert_eq!(state.pipeline.newest(), newest);
            assert_eq!(state.next_session.load(Ordering::SeqCst), next_session);
        }
        assert!(library
            .register(&book::open(&path).unwrap().book)
            .unwrap_err()
            .contains("來源衝突"));
        assert!(open_source(&path, true, None, &state, &library)
            .err()
            .unwrap()
            .contains("來源衝突"));
        assert_eq!(library.backup_json().unwrap(), before);
        assert_eq!(
            connection
                .query_row(
                    "SELECT seq FROM sqlite_sequence WHERE name='books'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            sequence
        );
        drop(connection);
        drop(library);
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn old_session_cannot_use_new_book_or_its_cached_pixels() {
        let root = std::env::temp_dir().join(format!("mangafolio-session-{}", std::process::id()));
        std::fs::create_dir_all(root.join("first")).unwrap();
        std::fs::create_dir_all(root.join("second")).unwrap();
        image::RgbImage::from_pixel(4, 4, image::Rgb([255, 0, 0]))
            .save(root.join("first/1.png"))
            .unwrap();
        image::RgbImage::from_pixel(4, 4, image::Rgb([0, 255, 0]))
            .save(root.join("second/1.png"))
            .unwrap();
        let first = book::open(root.join("first").to_str().unwrap())
            .unwrap()
            .book;
        let second = book::open(root.join("second").to_str().unwrap())
            .unwrap()
            .book;
        let pipeline = ReaderPipeline::start();
        pipeline.open(1, Arc::new(first));
        assert_eq!(
            pipeline.image(1, 0)
                .unwrap()
                .to_rgb8()
                .get_pixel(0, 0)
                .0,
            [255, 0, 0]
        );
        pipeline.open(2, Arc::new(second));
        assert!(pipeline.image(1, 0).is_err());
        assert_eq!(
            pipeline.image(2, 0)
                .unwrap()
                .to_rgb8()
                .get_pixel(0, 0)
                .0,
            [0, 255, 0]
        );
        pipeline.stop();
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn archive_sessions_share_one_parse_across_preload_and_release_the_old_book() {
        use crate::archive::zip::parses;
        use std::io::Write;
        use std::time::{Duration, Instant};
        let root = std::env::temp_dir().join(format!(
            "mangafolio-archive-session-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let color = |tag: u8, page: u8| image::Rgb([tag, page, 7]);
        for (name, tag) in [("a.cbz", 10), ("b.cbz", 200)] {
            let mut zip = ::zip::ZipWriter::new(std::fs::File::create(root.join(name)).unwrap());
            for page in 0..12u8 {
                let mut png = std::io::Cursor::new(Vec::new());
                image::RgbImage::from_pixel(3, 3, color(tag, page))
                    .write_to(&mut png, image::ImageFormat::Png)
                    .unwrap();
                zip.start_file(format!("{page}.png"), ::zip::write::SimpleFileOptions::default())
                    .unwrap();
                zip.write_all(&png.into_inner()).unwrap();
            }
            zip.finish().unwrap();
        }
        std::fs::write(root.join("bad.cbz"), b"broken").unwrap();
        let library = Library::open(&root.join("data")).unwrap();
        let state = AppState::default();
        let open = |name: &str| {
            open_source(root.join(name).to_str().unwrap(), true, None, &state, &library)
        };
        let pixel = |session: u64, page: usize| {
            state
                .pipeline
                .image(session, page)
                .map(|img| img.to_rgb8().get_pixel(1, 1).to_owned())
        };
        let parsed = |name: &str| parses::count(&root.join(name));

        let first = open("a.cbz").unwrap();
        let old = Arc::downgrade(&state.pipeline.active().unwrap().1);
        let job = RenderRequest {
            session_id: first.session_id,
            index: 0,
            mode: "original".into(),
            viewport_w: 3,
            viewport_h: 3,
            fixed_scale: 1.0,
            seq: 1,
            ahead: (1..=4).map(|index| AheadPage { index, viewport_w: 3 }).collect(),
        };
        state.pipeline.render(&job).unwrap();
        for page in (0..12).chain((0..12).rev()) {
            assert_eq!(pixel(first.session_id, page).unwrap(), color(10, page as u8));
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while !(1..=4).all(|p| state.pipeline.is_ready(&job, p)) {
            assert!(Instant::now() < deadline, "preload never finished");
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(parsed("a.cbz"), 1);

        // 開書失敗：目前的書照常可讀
        assert!(open("bad.cbz").is_err());
        assert_eq!(pixel(first.session_id, 5).unwrap(), color(10, 5));

        let second = open("b.cbz").unwrap();
        assert!(pixel(first.session_id, 3).is_err());
        assert_eq!(pixel(second.session_id, 3).unwrap(), color(200, 3));
        while old.upgrade().is_some() {
            assert!(Instant::now() < deadline, "the previous book is still held");
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!((parsed("a.cbz"), parsed("b.cbz")), (1, 1));
        open("a.cbz").unwrap();
        assert_eq!(parsed("a.cbz"), 2);
        drop(library);
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }
}
