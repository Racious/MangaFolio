//! 分批確認書目的來源是否仍存在。
use super::*;

/// 單批上限，避免一次佔住工作執行緒太久；前端依此分批。
const MAX_BATCH: usize = 64;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceStatus {
    pub id: i64,
    /// 本次檢查的來源；與畫面上的不同，表示期間已重新連結，結果不適用。
    pub path: String,
    /// 只有確定不存在才是 `false`；權限不足、路徑無效等查不出結果時為 `null`。
    pub available: Option<bool>,
}

impl Library {
    /// 只檢查書庫內既有的來源；已刪除的 ID 不在結果中。
    pub fn check_sources(&self, ids: &[i64]) -> Result<Vec<SourceStatus>, String> {
        self.check_sources_with(ids, Path::try_exists)
    }

    fn check_sources_with(
        &self,
        ids: &[i64],
        exists: impl Fn(&Path) -> std::io::Result<bool>,
    ) -> Result<Vec<SourceStatus>, String> {
        validate_ids(ids)?;
        if ids.len() > MAX_BATCH {
            return Err(format!("一次最多確認 {MAX_BATCH} 筆來源。"));
        }
        // 取完路徑就放開資料庫，慢速來源不影響其他操作。
        let sources = {
            let connection = self.connection.lock().map_err(db_error)?;
            let mut query = connection
                .prepare("SELECT path FROM books WHERE id=?1")
                .map_err(db_error)?;
            let mut sources = Vec::with_capacity(ids.len());
            for id in ids {
                let path: Option<String> = query
                    .query_row([id], |row| row.get(0))
                    .optional()
                    .map_err(db_error)?;
                sources.extend(path.map(|path| (*id, path)));
            }
            sources
        };
        Ok(sources
            .into_iter()
            .map(|(id, path)| SourceStatus { id, available: exists(Path::new(&path)).ok(), path })
            .collect())
    }
}

#[tauri::command]
pub async fn check_library_sources(
    ids: Vec<i64>,
    app: tauri::AppHandle,
) -> Result<Vec<SourceStatus>, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || app.state::<Library>().check_sources(&ids))
        .await
        .map_err(db_error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        /// `count` 本書，編號為偶數者來源存在；資料直接寫入隔離資料庫。
        fn new(count: usize) -> (Self, Library) {
            let root = std::env::temp_dir().join(format!(
                "mangafolio-availability-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&root).unwrap();
            let library = Library::open(&root.join("data")).unwrap();
            {
                let mut connection = library.connection.lock().unwrap();
                let tx = connection.transaction().unwrap();
                let preferences = serde_json::to_string(&ReaderPreferences::default()).unwrap();
                for i in 0..count {
                    let path = root.join(format!("{i}.cbz"));
                    if i % 2 == 0 {
                        std::fs::write(&path, b"x").unwrap();
                    }
                    tx.execute(
                        "INSERT INTO books(path,title,format,page_count,preferences,created_at) VALUES(?1,?2,'cbz',1,?3,?4)",
                        params![path.to_string_lossy(), format!("書{i}"), preferences, i as i64],
                    )
                    .unwrap();
                }
                tx.commit().unwrap();
            }
            (Self(root), library)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn listing_skips_sources_and_batches_reach_the_same_result_as_before() {
        for count in [0, 1, 63, 64, 65, 200] {
            let (_fixture, library) = Fixture::new(count);
            let listed = library.list_unchecked().unwrap();
            assert_eq!(listed.len(), count);
            assert!(listed.iter().all(|b| b.source_pending && !b.available));
            let ids: Vec<_> = listed.iter().map(|b| b.id).collect();
            let checked: Vec<_> = ids
                .chunks(MAX_BATCH)
                .flat_map(|ids| library.check_sources(ids).unwrap())
                .map(|s| (s.id, s.path, s.available.unwrap()))
                .collect();
            let full = library.list().unwrap();
            assert!(full.iter().all(|b| !b.source_pending));
            let full: Vec<_> = full.into_iter().map(|b| (b.id, b.path, b.available)).collect();
            assert_eq!(checked, full);
            assert_eq!(full.iter().filter(|b| b.2).count(), count.div_ceil(2));
        }
    }

    #[test]
    fn checking_never_holds_the_database_and_reads_only_known_sources() {
        let (_fixture, library) = Fixture::new(4);
        let ids: Vec<_> = library.list_unchecked().unwrap().iter().map(|b| b.id).collect();
        library.remove(&ids[..1]).unwrap();
        let probes = AtomicU64::new(0);
        let checked = library
            .check_sources_with(&ids, |_| {
                probes.fetch_add(1, Ordering::Relaxed);
                assert!(library.connection.try_lock().is_ok(), "database is held during IO");
                Ok(true)
            })
            .unwrap();
        assert_eq!(checked.iter().map(|s| s.id).collect::<Vec<_>>(), ids[1..]);
        assert_eq!(probes.into_inner(), 3, "each source is looked up once");
        assert!(library.check_sources(&[]).is_err());
        assert!(library.check_sources(&[ids[1], ids[1]]).is_err());
        assert!(library.check_sources(&(1..=65).collect::<Vec<_>>()).is_err());
    }

    #[test]
    fn one_unreadable_source_stays_unknown_without_affecting_the_batch() {
        let (_fixture, library) = Fixture::new(4);
        let ids: Vec<_> = library.list_unchecked().unwrap().iter().map(|b| b.id).collect();
        let denied = library.check_sources(&ids[..1]).unwrap()[0].path.clone();
        let checked = library
            .check_sources_with(&ids, |path| {
                if path == Path::new(&denied) {
                    return Err(std::io::ErrorKind::PermissionDenied.into());
                }
                path.try_exists()
            })
            .unwrap();
        let normal = library.check_sources(&ids).unwrap();
        assert_eq!(checked[0].available, None);
        assert_eq!(checked[1..], normal[1..]);
        assert!(normal.iter().any(|s| s.available == Some(true)));
        assert!(normal.iter().any(|s| s.available == Some(false)));
        let json = serde_json::to_value(&checked).unwrap();
        assert!(json[0]["available"].is_null());
    }

    #[cfg(windows)]
    #[test]
    fn an_invalid_windows_path_is_unknown_but_an_absent_file_is_missing() {
        let (fixture, library) = Fixture::new(2);
        let ids: Vec<_> = library.list_unchecked().unwrap().iter().map(|b| b.id).collect();
        let set = |id: i64, name: &str| {
            let path = fixture.0.join(name).to_string_lossy().into_owned();
            let connection = library.connection.lock().unwrap();
            connection.execute("UPDATE books SET path=?1 WHERE id=?2", params![path, id]).unwrap();
        };
        set(ids[1], "absent.cbz");
        for invalid in ["a".repeat(300), "a|b?.cbz".into()] {
            set(ids[0], &invalid);
            let checked = library.check_sources(&ids).unwrap();
            assert_eq!((checked[0].available, checked[1].available), (None, Some(false)));
        }
    }

    #[test]
    fn the_pending_mark_reaches_the_window_but_never_a_backup() {
        let (_fixture, library) = Fixture::new(2);
        let listed = serde_json::to_value(library.list_unchecked().unwrap()).unwrap();
        assert_eq!(listed[0]["sourcePending"], true);
        let backup = String::from_utf8(library.backup_json().unwrap()).unwrap();
        assert!(!backup.contains("sourcePending"));
        assert!(backup.contains("\"available\": true") && backup.contains("\"available\": false"));
    }
}
