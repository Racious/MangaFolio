//! Windows 更新暫存清理。
//!
//! 更新器（tauri-plugin-updater 2.10.1）啟動安裝程式後就結束行程，下載的安裝檔與專用資料夾
//! `MangaFolio-<版本>-updater-<6 碼>` 會留在暫存根。啟動時清掉滿 24 小時的殘留；
//! 名稱、時間、內容有任何一項不符或無法確認就保留，失敗也不回報，下次啟動再試。
//!
//! 刪除只透過已核對的 handle 進行，不依路徑刪除：開啟時不跟隨連結，再以 handle 查屬性、時間、硬連結數，
//! 並比對實際路徑，檢查後路徑被換掉也刪不到別的東西。資料夾只在確實為空時才移除。

use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::os::windows::ffi::OsStringExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf, Prefix};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use windows_sys::Win32::Storage::FileSystem::{
    FileDispositionInfo, GetFileInformationByHandle, GetFinalPathNameByHandleW,
    SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    FILE_SHARE_WRITE,
};

/// 最後修改時間距今至少這麼久才清理，避免碰到正在下載或安裝的更新。以 100 奈秒計，與 FILETIME 相同。
const MIN_AGE: u64 = 24 * 60 * 60 * 10_000_000;
/// FILETIME 起點（1601 年）到 UNIX 起點的 100 奈秒數。
const UNIX_EPOCH_FILETIME: u64 = 116_444_736_000_000_000;

/// 更新器專用資料夾 `MangaFolio-<版本>-updater-<6 碼>` 的版本；不是則為 None。
/// 名稱須逐字相符，大小寫與空格都算。本專案只用過會建立專用資料夾的更新器，
/// 直接放在暫存根的安裝檔沒有依據是本程式留下的，一律不碰。
fn folder_version(name: &str) -> Option<&str> {
    let (version, random) = name.strip_prefix("MangaFolio-")?.split_once("-updater-")?;
    let random_ok = random.len() == 6 && random.bytes().all(|b| b.is_ascii_alphanumeric());
    (is_release(version) && random_ok).then_some(version)
}

/// 三段 ASCII 數字的正式版號，不含前導零與預發布標記。
fn is_release(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| {
            p.bytes().all(|b| b.is_ascii_digit())
                && (*p == "0" || !p.starts_with('0'))
                && p.parse::<u64>().is_ok()
        })
}

fn is_folder_installer(name: &str, version: &str) -> bool {
    ["exe", "msi"]
        .iter()
        .any(|ext| name == format!("MangaFolio-{version}-installer.{ext}"))
}

fn to_filetime(time: SystemTime) -> Option<u64> {
    let ticks = |d: Duration| u64::try_from(d.as_nanos() / 100).ok();
    match time.duration_since(UNIX_EPOCH) {
        Ok(after) => UNIX_EPOCH_FILETIME.checked_add(ticks(after)?),
        Err(before) => UNIX_EPOCH_FILETIME.checked_sub(ticks(before.duration())?),
    }
}

/// 滿 24 小時才算過期；時間未知（0）或在未來都不算。
fn is_expired(last_write: u64, now: u64) -> bool {
    last_write != 0
        && now
            .checked_sub(last_write)
            .is_some_and(|age| age >= MIN_AGE)
}

/// 清理系統暫存根的更新殘留。任何失敗都略過，不影響啟動。
pub(crate) fn run() {
    cleanup_in(&std::env::temp_dir(), SystemTime::now());
}

fn cleanup_in(root: &Path, now: SystemTime) {
    let Some(now) = to_filetime(now) else { return };
    // _pin 不允許他人刪除或改名，清理期間暫存根不會被換掉
    let Some((_pin, root)) = open_root(root) else {
        return;
    };
    // 暫存根很雜，列舉中斷時仍處理已列出的項目
    for path in list(&root).0 {
        if let Some(version) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(folder_version)
        {
            let _ = clean_folder(&path, version, now);
        }
    }
}

/// 資料夾內只能是空的，或只有一個同版本安裝檔；其他情況整組保留。
fn clean_folder(path: &Path, version: &str, now: u64) -> Option<()> {
    let folder = open_expired(path, true, now)?;
    let content = list_all(path)?;
    match content.as_slice() {
        [] => {}
        [installer] if is_folder_installer(installer.file_name()?.to_str()?, version) => {
            let file = open_expired(installer, false, now)?;
            // 鎖定安裝檔後再列一次，期間有東西加入就整組保留
            if list_all(path)? != content {
                return None;
            }
            delete(file)?;
        }
        _ => return None,
    }
    // 資料夾非空時系統會拒絕
    delete(folder)
}

/// 核對並鎖住暫存根，傳回 handle 與實際路徑。
/// 只接受本機磁碟上的絕對路徑；磁碟根目錄、含 `..`、本身或任一上層是連結者都拒絕。
fn open_root(root: &Path) -> Option<(File, PathBuf)> {
    let on_disk = matches!(root.components().next(), Some(Component::Prefix(p))
        if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)));
    if !on_disk || !root.is_absolute() || root.components().any(|c| c == Component::ParentDir) {
        return None;
    }
    // 去掉結尾斜線與多餘的 `.`，後續檢查都用同一種寫法
    let root: PathBuf = root.components().collect();
    root.parent()?;
    for dir in root.ancestors() {
        let attributes = fs::symlink_metadata(dir).ok()?.file_attributes();
        if !is_plain(attributes, true) {
            return None;
        }
    }
    let handle = open(
        &root,
        FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
    )?;
    if !is_plain(info(&handle)?.dwFileAttributes, true) {
        return None;
    }
    // 展開 8.3 短檔名與 subst，之後都以實際路徑比對
    let actual = final_path(&handle)?;
    let local = matches!(actual.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::VerbatimDisk(_)));
    (local && actual.parent().is_some()).then_some((handle, actual))
}

/// 開啟並核對待刪項目：須為預期的種類、已過期、不是連結，且實際就在 `path`；檔案不得有其他硬連結。
fn open_expired(path: &Path, folder: bool, now: u64) -> Option<File> {
    // 先看不需鎖定的資訊，不去鎖住剛下載的更新
    let meta = fs::symlink_metadata(path).ok()?;
    if !is_plain(meta.file_attributes(), folder) || !is_expired(meta.last_write_time(), now) {
        return None;
    }
    // 有人正在讀寫或執行時會開啟失敗。資料夾須能再列舉，故只允許他人讀取
    let (access, share) = if folder {
        (FILE_LIST_DIRECTORY, FILE_SHARE_READ)
    } else {
        (0, 0)
    };
    let handle = open(path, DELETE | FILE_READ_ATTRIBUTES | access, share)?;
    let info = info(&handle)?;
    let time = info.ftLastWriteTime;
    let last_write = (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
    let verified = is_plain(info.dwFileAttributes, folder)
        && is_expired(last_write, now)
        && (folder || info.nNumberOfLinks == 1)
        && final_path(&handle)?.as_os_str() == path.as_os_str();
    verified.then_some(handle)
}

/// 一般檔案或資料夾；符號連結、junction 與其他重解析點都不是。
fn is_plain(attributes: u32, folder: bool) -> bool {
    attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
        && (attributes & FILE_ATTRIBUTE_DIRECTORY != 0) == folder
}

fn open(path: &Path, access: u32, share: u32) -> Option<File> {
    OpenOptions::new()
        .access_mode(access)
        .share_mode(share)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()
}

/// 列出直屬項目，並回報是否列完。
fn list(dir: &Path) -> (Vec<PathBuf>, bool) {
    let mut paths = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return (paths, false);
    };
    for entry in entries {
        match entry {
            Ok(entry) => paths.push(entry.path()),
            Err(_) => return (paths, false),
        }
    }
    (paths, true)
}

fn list_all(dir: &Path) -> Option<Vec<PathBuf>> {
    let (paths, complete) = list(dir);
    complete.then_some(paths)
}

fn info(file: &File) -> Option<BY_HANDLE_FILE_INFORMATION> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    (ok != 0).then_some(info)
}

/// handle 實際所在的完整路徑（`\\?\C:\…`）。
fn final_path(file: &File) -> Option<PathBuf> {
    let mut buffer = vec![0u16; 32_768];
    let len = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    } as usize;
    (len > 0 && len < buffer.len()).then(|| OsString::from_wide(&buffer[..len]).into())
}

/// 刪除 handle 所指的項目，關閉時生效。唯讀、執行中的檔案與非空資料夾會被系統拒絕。
fn delete(file: File) -> Option<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    let size = std::mem::size_of_val(&info) as u32;
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&raw const info).cast(),
            size,
        )
    };
    (ok != 0).then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU32, Ordering};
    use windows_sys::Win32::Storage::FileSystem::FILE_WRITE_ATTRIBUTES;

    const TICK: Duration = Duration::from_nanos(100);
    const DAY: Duration = Duration::from_secs(24 * 60 * 60);
    const V1: &str = "MangaFolio-1.2.3-installer.exe";
    const M1: &str = "MangaFolio-1.2.3-installer.msi";
    const D1: &str = "MangaFolio-1.2.3-updater-aB3xY9";

    /// 固定的「現在」，結果與執行日期無關。
    fn now() -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(1_900_000_000)
    }

    fn stamp(path: &Path, time: SystemTime) {
        OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .and_then(|f| f.set_modified(time))
            .unwrap();
    }

    fn junction(link: &Path, target: &Path) {
        let out = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(out.status.success(), "無法建立 junction：{out:?}");
    }

    type Snapshot = BTreeMap<PathBuf, (u32, u64, Vec<u8>)>;

    /// 沙盒：root 當作暫存根，protected 放不得被動到的資料。清理只對 root 執行。
    struct Sandbox {
        base: PathBuf,
        root: PathBuf,
        protected: PathBuf,
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    impl Sandbox {
        fn new() -> Self {
            Self::named("temp")
        }

        fn named(root: &str) -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let base = std::env::temp_dir().join(format!(
                "mangafolio-cleanup-{}-{unique}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let (root, protected) = (base.join(root), base.join("protected"));
            // 已存在就失敗，不與任何既有資料夾共用
            fs::create_dir(&base).unwrap();
            fs::create_dir_all(&root).unwrap();
            fs::create_dir_all(&protected).unwrap();
            Self {
                base,
                root,
                protected,
            }
        }

        fn file(&self, name: &str, modified: SystemTime) -> PathBuf {
            let path = self.root.join(name);
            fs::write(&path, name).unwrap();
            stamp(&path, modified);
            path
        }

        /// 建立資料夾與其中檔案；資料夾時間最後才設，不受建檔影響。
        fn folder(
            &self,
            name: &str,
            files: &[&str],
            file_time: SystemTime,
            folder_time: SystemTime,
        ) -> PathBuf {
            let path = self.root.join(name);
            fs::create_dir(&path).unwrap();
            for file in files {
                self.file(&format!("{name}/{file}"), file_time);
            }
            stamp(&path, folder_time);
            path
        }

        fn snapshot(&self) -> Snapshot {
            fn walk(dir: &Path, root: &Path, out: &mut Snapshot) {
                for entry in fs::read_dir(dir).unwrap() {
                    let path = entry.unwrap().path();
                    let meta = fs::symlink_metadata(&path).unwrap();
                    let link = meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0;
                    let content = if meta.is_file() {
                        fs::read(&path).unwrap()
                    } else {
                        Vec::new()
                    };
                    // 暫存根自己的時間會隨清理改變，不列入比對
                    if path != root {
                        out.insert(
                            path.clone(),
                            (meta.file_attributes(), meta.last_write_time(), content),
                        );
                    }
                    if meta.is_dir() && !link {
                        walk(&path, root, out);
                    }
                }
            }
            let mut out = Snapshot::new();
            walk(&self.base, &self.root, &mut out);
            out
        }

        /// 清理後只有 `gone` 消失，其餘的內容、屬性、時間與目錄都不變；重跑無額外變化。
        fn assert_only_removes(&self, gone: &[&str]) {
            let gone: Vec<PathBuf> = gone.iter().map(|n| self.root.join(n)).collect();
            let mut expected = self.snapshot();
            for path in &gone {
                assert!(
                    expected.contains_key(path),
                    "測資不存在：{}",
                    path.display()
                );
            }
            expected.retain(|path, _| !gone.iter().any(|g| path.starts_with(g)));
            for run in ["首次", "重跑"] {
                cleanup_in(&self.root, now());
                let actual = self.snapshot();
                let lost: Vec<_> = expected
                    .keys()
                    .filter(|p| !actual.contains_key(*p))
                    .collect();
                let left: Vec<_> = actual
                    .keys()
                    .filter(|p| !expected.contains_key(*p))
                    .collect();
                assert!(
                    lost.is_empty() && left.is_empty(),
                    "{run}：誤刪 {lost:#?}\n未清 {left:#?}"
                );
                assert!(actual == expected, "{run}：保留的項目被改動");
            }
        }
    }

    #[test]
    fn removes_only_expired_exact_residue() {
        // 含空格與繁體中文的暫存根
        let sb = Sandbox::named("使用者 暫存");
        let old = now() - DAY;
        // 應清除：exe、msi、空資料夾
        sb.folder(D1, &[V1], old, old);
        sb.folder(
            "MangaFolio-10.20.30-updater-000000",
            &["MangaFolio-10.20.30-installer.msi"],
            old,
            old,
        );
        sb.folder("MangaFolio-0.3.0-updater-5uIazk", &[], old, old);
        // 暫存根的檔案一律不碰，包含看似安裝檔者
        for name in [
            V1,
            M1,
            "other-installer.exe",
            "MangaFolio-notes.txt",
            "MangaFolio-1.2.3-updater-FILE00",
            "AMAGI Core-1.2.3-installer.exe",
        ] {
            sb.file(name, old);
        }
        // 其他軟體、相似或畸形名稱
        for name in [
            "AMAGI Core-1.2.3-updater-aB3xY9",
            "AMAGI Translator-1.2.3-updater-aB3xY9",
            "Amagi Translator-1.2.3-updater-aB3xY8",
            "MangaFolio Pro-1.2.3-updater-aB3xY9",
            "MangaLens-1.2.3-updater-aB3xY9",
            "manga-reader-1.2.3-updater-aB3xY9",
            "mangafolio-1.2.3-updater-aB3xY8",
            "MangaFolio-1.2.3-UPDATER-aB3xY7",
            "MangaFolio-1.2.3-updater-aB3xY",
            "MangaFolio-1.2.3-updater-aB3xY99",
            "MangaFolio-1.2.3-updater-aB3xY_",
            "MangaFolio-1.2.3-updater-中中",
            "MangaFolio-1.2-updater-aB3xY9",
            "MangaFolio-1.2.3.4-updater-aB3xY9",
            "MangaFolio-01.2.3-updater-aB3xY9",
            "MangaFolio-1.2.3-beta-updater-aB3xY9",
            "MangaFolio-１.2.3-updater-aB3xY9",
            "漫畫-1.2.3-updater-aB3xY9",
            "mangafolio-session-1",
            "MangaFolio",
        ] {
            sb.folder(name, &[V1], old, old);
        }
        // 資料夾內不是唯一的同版安裝檔
        for (random, files) in [
            ("extra1", &[V1, "notes.txt"][..]),
            ("both01", &[V1, M1]),
            ("wrongV", &["MangaFolio-1.2.4-installer.exe"]),
            ("other1", &["AMAGI Core-1.2.3-installer.exe"]),
            ("zipped", &["MangaFolio-1.2.3-installer.zip"]),
            ("case01", &["MangaFolio-1.2.3-installer.Exe"]),
            ("comic1", &["漫畫.cbz"]),
        ] {
            sb.folder(
                &format!("MangaFolio-1.2.3-updater-{random}"),
                files,
                old,
                old,
            );
        }
        for (name, inner) in [
            ("MangaFolio-1.2.3-updater-nested", "keep"),
            ("MangaFolio-1.2.3-updater-direxe", V1),
        ] {
            let folder = sb.folder(name, &[], old, old);
            fs::create_dir(folder.join(inner)).unwrap();
            stamp(&folder.join(inner), old);
            stamp(&folder, old);
        }
        // 只處理直屬項目
        let deep = sb.folder("deeper", &[], old, old);
        sb.folder(&format!("deeper/{D1}"), &[V1], old, old);
        stamp(&deep, old);
        // 無法以 Unicode 表示的名稱
        let bad: Vec<u16> = "MangaFolio-1.2.3-updater-aB3xY"
            .encode_utf16()
            .chain([0xD800])
            .collect();
        let bad = sb.root.join(OsString::from_wide(&bad));
        fs::create_dir(&bad).unwrap();
        stamp(&bad, old);

        sb.assert_only_removes(&[
            D1,
            "MangaFolio-10.20.30-updater-000000",
            "MangaFolio-0.3.0-updater-5uIazk",
        ]);
    }

    #[test]
    fn keeps_anything_not_a_full_day_old() {
        let sb = Sandbox::new();
        let (old, fresh, future) = (now() - DAY, now() - DAY + TICK, now() + DAY);
        let installer = |n: u32| format!("MangaFolio-{n}.0.0-installer.exe");
        let folder = |n: u32| format!("MangaFolio-{n}.0.0-updater-aB3xY9");

        // 0 整點、1 超過、2 前一瞬、3 未來
        for (n, time) in (0..).zip([old, old - DAY, fresh, future]) {
            sb.folder(&folder(n), &[&installer(n)], time, time);
            sb.folder(&folder(n + 10), &[], time, time);
        }
        // 只有一邊滿 24 小時
        sb.folder(&folder(20), &[&installer(20)], old, fresh);
        sb.folder(&folder(21), &[&installer(21)], fresh, old);
        sb.folder(&folder(22), &[&installer(22)], future, old);

        let gone = [folder(0), folder(10), folder(1), folder(11)];
        sb.assert_only_removes(&gone.iter().map(String::as_str).collect::<Vec<_>>());
    }

    #[test]
    fn names_and_ages_are_strict() {
        assert_eq!(folder_version(D1), Some("1.2.3"));
        assert_eq!(
            folder_version("MangaFolio-0.0.0-updater-000000"),
            Some("0.0.0")
        );
        for name in [
            "",
            "MangaFolio-",
            V1,
            "MangaFolio-updater-aB3xY9",
            "MangaFolio-..-updater-aB3xY9",
            "MangaFolio-1..3-updater-aB3xY9",
            "MangaFolio-+1.2.3-updater-aB3xY9",
            "MangaFolio- 1.2.3-updater-aB3xY9",
            " MangaFolio-1.2.3-updater-aB3xY9",
            "MangaFolio-1.2.3-updater-aB3xY9 ",
            "MangaFolio-1.2.00-updater-aB3xY9",
            "MangaFolio-1.2.99999999999999999999-updater-aB3xY9",
            "MangaFolio-1.2.3-updater-",
            "MangaFolio-1.2.3-updater-ab\u{e9}xy",
            "MangaFolio-1.2.3-updater-aB3xY9-updater-aB3xY9",
            "MangaFolio-1.2.3-updater-aB3xY9\\x",
            "MangaFolio-1.2.3-updater-../../",
            "MangaFolio-1.2.3-rc.1-updater-aB3xY9",
        ] {
            assert_eq!(folder_version(name), None, "{name:?}");
        }
        assert!(is_folder_installer(V1, "1.2.3") && is_folder_installer(M1, "1.2.3"));
        assert!(!is_folder_installer(M1, "1.2.4"));

        // 時間未知（FILETIME 0）無法寫進實體檔案，於純函式驗證
        assert_eq!(
            to_filetime(UNIX_EPOCH - Duration::from_secs(11_644_473_600)),
            Some(0)
        );
        let now = to_filetime(now()).unwrap();
        assert!(is_expired(now - MIN_AGE, now) && is_expired(now - MIN_AGE - 1, now));
        assert!(!is_expired(now - MIN_AGE + 1, now) && !is_expired(now, now));
        assert!(!is_expired(now + 1, now) && !is_expired(u64::MAX, now) && !is_expired(0, now));
    }

    #[test]
    fn never_follows_links() {
        let sb = Sandbox::new();
        let old = now() - DAY;
        // 受保護目錄放符合條件的內容，若跟隨連結就會被刪
        let secret = sb.protected.join(V1);
        fs::write(&secret, "secret").unwrap();
        stamp(&secret, old);
        stamp(&sb.protected, old);

        // 候選資料夾本身是 junction
        let link = sb.root.join(D1);
        junction(&link, &sb.protected);
        stamp(&link, old);
        // 開啟連結時拿到的是連結本身，不是它指向的目錄
        let opened = info(&open(&link, FILE_READ_ATTRIBUTES, FILE_SHARE_READ).unwrap()).unwrap();
        assert!(!is_plain(opened.dwFileAttributes, true));
        // 候選資料夾內的安裝檔位置是 junction
        let folder = sb.folder("MangaFolio-1.2.3-updater-inner1", &[], old, old);
        junction(&folder.join(V1), &sb.protected);
        stamp(&folder.join(V1), old);
        stamp(&folder, old);
        // 硬連結：連到受保護檔案，以及兩個候選互連
        let linked = sb.folder("MangaFolio-1.2.3-updater-hard01", &[], old, old);
        fs::hard_link(&secret, linked.join(V1)).unwrap();
        stamp(&linked, old);
        let first = sb.folder("MangaFolio-1.2.3-updater-hard02", &[V1], old, old);
        let second = sb.folder("MangaFolio-1.2.3-updater-hard03", &[], old, old);
        fs::hard_link(first.join(V1), second.join(V1)).unwrap();
        stamp(&second, old);
        // 檔案符號連結需要開發人員模式或系統管理員權限
        let soft = sb.folder("MangaFolio-1.2.3-updater-soft01", &[], old, old);
        match std::os::windows::fs::symlink_file(&secret, soft.join(V1)) {
            Ok(()) => stamp(&soft.join(V1), old),
            Err(e) => {
                println!("未測檔案符號連結：{e}");
                fs::remove_dir(&soft).unwrap();
            }
        }
        if soft.exists() {
            stamp(&soft, old);
        }

        sb.assert_only_removes(&[]);

        // 上層被換成連結時，經由連結開到的項目實際路徑不符，不予核可
        let real = fs::canonicalize(&sb.protected).unwrap();
        fs::remove_file(linked.join(V1)).unwrap();
        let now = to_filetime(now()).unwrap();
        assert!(open_expired(&real.join(V1), false, now).is_some());
        let through = fs::canonicalize(&sb.root).unwrap().join(D1).join(V1);
        assert!(open_expired(&through, false, now).is_none());
    }

    #[test]
    fn rejects_untrusted_roots() {
        let sb = Sandbox::new();
        let old = now() - DAY;
        let folder = sb.folder(D1, &[V1], old, old);
        for root in [
            "",
            ".",
            "temp",
            "\\",
            "\\temp",
            "C:",
            "C:temp",
            "C:\\",
            "C:/",
            "\\\\?\\C:\\",
            "\\\\localhost\\C$\\temp",
            "\\\\.\\C:\\temp",
        ] {
            assert!(open_root(Path::new(root)).is_none(), "{root:?}");
        }
        assert!(open_root(&sb.base.join("missing")).is_none());
        assert!(open_root(&folder.join(V1)).is_none(), "檔案不是暫存根");
        assert!(open_root(&sb.protected.join("..").join("temp")).is_none());

        // 暫存根本身或上層是 junction，含結尾斜線
        let (direct, parent) = (sb.base.join("link"), sb.base.join("up"));
        junction(&direct, &sb.root);
        junction(&parent, &sb.base);
        for root in [direct.clone(), direct.join(""), parent.join("temp")] {
            assert!(open_root(&root).is_none(), "{}", root.display());
            cleanup_in(&root, now());
            assert!(folder.join(V1).exists());
        }
        cleanup_in(&sb.base.join("missing"), now());
        assert!(!sb.base.join("missing").exists());
        // 先移除連結，收尾時不經過它們
        fs::remove_dir(&direct).unwrap();
        fs::remove_dir(&parent).unwrap();

        // 一般暫存根帶結尾斜線（Windows 慣例）可用
        cleanup_in(&sb.root.join(""), now());
        assert!(!folder.exists());

        // 使用者名稱較長時，系統給的暫存根會是 8.3 短路徑
        let script = format!("for %I in (\"{}\") do @echo %~sI", sb.root.display());
        let out = Command::new("cmd")
            .raw_arg("/d /c")
            .raw_arg(script)
            .output()
            .unwrap();
        let short = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
        if short.to_string_lossy().contains('~') && short.exists() {
            let folder = sb.folder(D1, &[V1], old, old);
            cleanup_in(&short, now());
            assert!(!folder.exists(), "短路徑暫存根未清理");
        } else {
            println!("未測 8.3 短路徑：此磁碟未產生短檔名");
        }
    }

    #[test]
    fn deleting_a_folder_never_takes_its_content() {
        let sb = Sandbox::new();
        let old = now() - DAY;
        sb.folder(D1, &["late.txt"], old, old);
        let folder = fs::canonicalize(&sb.root).unwrap().join(D1);
        let before = sb.snapshot();
        // 列舉後才有檔案加入的情況：核可過的資料夾在非空時仍刪不掉
        let handle = open_expired(&folder, true, to_filetime(now()).unwrap()).unwrap();
        // 持有 handle 期間，資料夾不能被改名換成別的東西
        assert!(fs::rename(&folder, folder.with_file_name("swapped")).is_err());
        assert!(delete(handle).is_none());
        assert!(sb.snapshot() == before);
    }

    #[test]
    fn skips_busy_items_and_retries_later() {
        let sb = Sandbox::new();
        let old = now() - DAY;
        let names: Vec<String> = (0..5)
            .map(|n| format!("MangaFolio-1.2.3-updater-busy0{n}"))
            .collect();
        for name in &names {
            sb.folder(name, &[V1], old, old);
        }
        let read_only = sb.root.join(&names[4]).join(V1);
        let mut permissions = fs::metadata(&read_only).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&read_only, permissions.clone()).unwrap();

        // 他人即使允許共用刪除，仍算使用中
        let held = File::open(sb.root.join(&names[1]).join(V1)).unwrap();
        // 資料夾被占用（例如某程式的工作目錄），共用讀寫但不給刪除
        let share = FILE_SHARE_READ | FILE_SHARE_WRITE;
        let held_folder = open(&sb.root.join(&names[2]), FILE_LIST_DIRECTORY, share).unwrap();
        // 真的在執行的檔案：複製 cmd.exe 等待輸入，關閉輸入後自行結束
        let running = sb.root.join(&names[3]).join(V1);
        let system = PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32");
        fs::copy(system.join("cmd.exe"), &running).unwrap();
        stamp(&running, old);
        stamp(&sb.root.join(&names[3]), old);
        let mut child = Command::new(&running)
            .current_dir(&sb.protected)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(child.try_wait().unwrap().is_none(), "測試用行程應仍在執行");

        // 其餘都跳過，只有未被占用的那筆被清除
        sb.assert_only_removes(&[&names[0]]);
        assert!(child.try_wait().unwrap().is_none(), "測試用行程應仍在執行");

        // 釋放後再試即可清除；唯讀檔不改權限，仍保留
        drop((held, held_folder, child.stdin.take()));
        child.wait().unwrap();
        sb.assert_only_removes(&[&names[1], &names[2], &names[3]]);
        permissions.set_readonly(false);
        fs::set_permissions(&read_only, permissions).unwrap();
    }
}
