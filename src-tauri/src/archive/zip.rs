//! ZIP / CBZ 讀取。
//!
//! 開書時解析一次目錄，之後同一本書的每一頁共用解析結果；讀頁時才開檔，讀完即關，
//! 不長期佔用檔案，因此閱讀期間仍可改名、搬移或替換來源。

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use ::zip::{result::ZipError, ZipArchive};

use crate::book::is_image;

/// 一份已解析的壓縮檔。可由前景與預載同時讀取，不需上鎖；隨書本釋放。
pub struct Archive {
    path: PathBuf,
    /// 只作為範本；每次讀頁複製一份（目錄共用、檔案各自開啟）。
    parsed: ZipArchive<SourceFile>,
}

impl Archive {
    /// 開檔並解析目錄。
    pub fn open(path: &Path) -> Result<Self, String> {
        let source = SourceFile::open(path).map_err(|e| format!("開啟壓縮檔失敗：{e}"))?;
        #[cfg(test)]
        parses::record(path);
        let parsed = ZipArchive::new(source).map_err(|e| format!("解析壓縮檔失敗：{e}"))?;
        Ok(Self { path: path.to_path_buf(), parsed })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 列出壓縮檔內所有圖片條目名稱（未排序），並放開解析時開啟的檔案。
    pub fn list_images(&mut self) -> Result<Vec<String>, String> {
        let mut names = Vec::new();
        for i in 0..self.parsed.len() {
            let entry = self
                .parsed
                .by_index(i)
                .map_err(|e| format!("讀取條目失敗：{e}"))?;
            if entry.is_file() && is_image(entry.name()) {
                names.push(entry.name().to_string());
            }
        }
        self.parsed = self.parsed.clone();
        Ok(names)
    }

    /// 依條目名稱讀出單一頁面的原始位元組。
    pub fn read_entry(&self, name: &str) -> Result<Vec<u8>, String> {
        let mut archive = self.parsed.clone();
        let mut entry = archive.by_name(name).map_err(|e| {
            reopen_error(&e).unwrap_or_else(|| format!("找不到條目 {name}：{e}"))
        })?;

        let mut buf = Vec::with_capacity(entry.size() as usize);
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("讀取條目內容失敗：{e}"))?;
        Ok(buf)
    }
}

/// 判斷檔案是否仍為開書時那一份；目錄的位移只對原檔有效。
#[derive(Clone, PartialEq)]
struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
    created: Option<SystemTime>,
}

impl Stamp {
    fn of(file: &File) -> io::Result<Self> {
        let meta = file.metadata()?;
        Ok(Self {
            len: meta.len(),
            modified: meta.modified().ok(),
            created: meta.created().ok(),
        })
    }
}

/// 首次讀取才開檔的來源；複製出來的是尚未開檔的一份。
struct SourceFile {
    path: Arc<Path>,
    stamp: Stamp,
    file: Option<File>,
}

impl Clone for SourceFile {
    fn clone(&self) -> Self {
        Self { path: self.path.clone(), stamp: self.stamp.clone(), file: None }
    }
}

impl SourceFile {
    fn open(path: &Path) -> io::Result<Self> {
        let file = File::open(path)?;
        Ok(Self { path: path.into(), stamp: Stamp::of(&file)?, file: Some(file) })
    }

    fn file(&mut self) -> io::Result<&mut File> {
        if self.file.is_none() {
            let file = File::open(&self.path)
                .map_err(|e| ReopenError::wrap(format!("開啟壓縮檔失敗：{e}")))?;
            // 檢查的就是接下來要讀的同一個控制代碼，中途替換檔案也不會讀到另一份
            if Stamp::of(&file)? != self.stamp {
                return Err(ReopenError::wrap(
                    "壓縮檔在閱讀期間已變更，請返回書庫重新開啟。".into(),
                ));
            }
            self.file = Some(file);
        }
        Ok(self.file.as_mut().unwrap())
    }
}

impl Read for SourceFile {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.file()?.read(buf)
    }
}

impl Seek for SourceFile {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.file()?.seek(pos)
    }
}

/// 重新開檔的失敗；經 `zip` 包裝後仍能取回原訊息，不誤報為找不到條目。
#[derive(Debug)]
struct ReopenError(String);

impl ReopenError {
    fn wrap(message: String) -> io::Error {
        io::Error::other(Self(message))
    }
}

impl std::fmt::Display for ReopenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ReopenError {}

fn reopen_error(error: &ZipError) -> Option<String> {
    let ZipError::Io(error) = error else { return None };
    Some(error.get_ref()?.downcast_ref::<ReopenError>()?.0.clone())
}

/// 測試用：各檔案的解析次數。
#[cfg(test)]
pub(crate) mod parses {
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    static LOG: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    pub fn record(path: &Path) {
        LOG.lock().unwrap().push(path.to_path_buf());
    }
    pub fn count(path: &Path) -> usize {
        LOG.lock().unwrap().iter().filter(|p| *p == path).count()
    }
}
