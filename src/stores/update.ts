// 自動更新狀態：檢查新版、版本略過紀錄、下載安裝、重啟套用。
//
// 註：本 store 採 setup 風格（有別於 reader.ts 的 options 風格）。`check()` 回傳的 Update
// 物件內含方法（downloadAndInstall 等），留在閉包內，不放進會被 Pinia 深度響應包裹的 state。

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { useBackupStore } from "./backup";
import { useLibraryStore } from "./library";
import { useReaderStore } from "./reader";

/** 發行頁（手動更新的退路：自動更新失敗時導向此處）。 */
const RELEASES_URL = "https://github.com/Racious/MangaFolio/releases/latest";
/** 「不再提醒此版本」只記一個版號，之後的新版仍會提醒。 */
const SKIPPED_VERSION_KEY = "mangafolio.skipped-update-version.v1";

interface CheckOptions {
  /** 靜默：無更新或失敗都不打擾，並遵守略過紀錄（用於開機自動檢查）。 */
  silent?: boolean;
}
type CheckStatus = "idle" | "checking" | "available" | "uptodate" | "error";
/** preparing：確認作業並儲存閱讀進度；downloading：下載並安裝中；restarting：已安裝、重啟中；failed：可重試。 */
type InstallPhase = "idle" | "preparing" | "downloading" | "restarting" | "failed";

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function readSkippedVersion() {
  try {
    return localStorage.getItem(SKIPPED_VERSION_KEY);
  } catch {
    return null;
  }
}
/**
 * 取消對此版本的略過；回傳是否確定生效。
 * 讀不到紀錄時無從得知內容，不動它，以免蓋掉其他版本的紀錄。
 */
function clearSkippedVersion(version: string | null) {
  const cleared = () => localStorage.getItem(SKIPPED_VERSION_KEY) !== version;
  try {
    if (cleared()) return true;
  } catch {
    return false;
  }
  // 刪不掉就改寫為空值，效果相同；每次都讀回確認
  for (const clear of [
    () => localStorage.removeItem(SKIPPED_VERSION_KEY),
    () => localStorage.setItem(SKIPPED_VERSION_KEY, ""),
  ]) {
    try {
      clear();
      if (cleared()) return true;
    } catch {
      /* 換下一種方式。 */
    }
  }
  return false;
}
/** 釋放後端資源；失敗不影響操作。 */
function release(update: Update | null) {
  void update?.close().catch(() => {});
}

export const useUpdateStore = defineStore("update", () => {
  const status = ref<CheckStatus>("idle");
  const currentVersion = ref("");
  const latestVersion = ref<string | null>(null);
  const releaseNotes = ref("");
  const errorMessage = ref<string | null>(null);
  /** 更新視窗的內容：發現新版，或手動檢查失敗；null 表示關閉。 */
  const dialog = ref<"available" | "error" | null>(null);
  const skipFailed = ref(false);
  /** 無法確定已取消略過；使用者看過說明後再按一次即可關閉。 */
  const remindFailed = ref(false);
  const releasePageError = ref<string | null>(null);

  const installPhase = ref<InstallPhase>("idle");
  const installError = ref<string | null>(null);
  /** 尚不能結束程式的原因；使用者處理後可再試一次。 */
  const installBlocked = ref<string | null>(null);
  /** 0–100 的下載百分比；null 表示總長度未知或未開始。 */
  const downloadProgress = ref<number | null>(null);
  const installing = computed(() =>
    ["preparing", "downloading", "restarting"].includes(installPhase.value),
  );
  /** 工具列與設定共用的檢查結果；靜默檢查不產生文字。 */
  const statusMessage = computed(() => {
    if (status.value === "checking") return "檢查更新中…";
    if (status.value === "uptodate") return "已是最新版本。";
    if (status.value === "error") return "檢查更新失敗，請稍後再試。";
    return "";
  });

  let pending: Update | null = null;
  let installed = false; // 已安裝但重啟失敗時，重試只需再重啟
  let checkSequence = 0; // 只有最新一次檢查的回應有效
  let installSequence = 0; // 只有最新一次安裝的進度事件有效
  let manuallyChecked = false; // 手動檢查過後，靜默檢查一律讓位
  let inFlight: { silent: boolean; promise: Promise<void> } | null = null;

  function setPending(update: Update | null) {
    if (pending !== update) release(pending);
    pending = update;
    installed = false;
    installPhase.value = "idle";
    installError.value = null;
    installBlocked.value = null;
    downloadProgress.value = null;
    skipFailed.value = false;
    remindFailed.value = false;
    releasePageError.value = null;
  }

  async function loadCurrentVersion() {
    currentVersion.value = await getVersion();
  }

  async function runCheck(silent: boolean, sequence: number) {
    try {
      const update = await check();
      if (sequence !== checkSequence) return release(update);
      // 略過紀錄只擋開機自動提醒，手動檢查一律顯示
      if (!update || (silent && readSkippedVersion() === update.version)) {
        release(update);
        setPending(null);
        dialog.value = null;
        status.value = silent ? "idle" : "uptodate";
        return;
      }
      setPending(update);
      currentVersion.value = update.currentVersion;
      latestVersion.value = update.version;
      releaseNotes.value = update.body ?? "";
      status.value = "available";
      dialog.value = "available";
    } catch (error) {
      if (sequence !== checkSequence) return;
      status.value = silent ? "idle" : "error";
      if (silent) return;
      errorMessage.value = errorText(error);
      releasePageError.value = null;
      dialog.value = "error";
    }
  }

  /**
   * 檢查更新。手動檢查會取代進行中的靜默檢查，且之後的靜默檢查不再執行，
   * 以免覆寫使用者已看到的結果；重複的檢查共用進行中的那一次。
   */
  function checkForUpdates(options: CheckOptions = {}): Promise<void> {
    const silent = options.silent ?? false;
    // 視窗開啟時須先由使用者選擇，不替換眼前的內容
    if (installing.value || dialog.value) return Promise.resolve();
    if (inFlight && (silent || !inFlight.silent)) return inFlight.promise;
    if (silent && manuallyChecked) return Promise.resolve();
    const sequence = ++checkSequence;
    if (!silent) {
      manuallyChecked = true;
      status.value = "checking";
      errorMessage.value = null;
    }
    const promise = runCheck(silent, sequence).finally(() => {
      if (sequence === checkSequence) inFlight = null;
    });
    inFlight = { silent, promise };
    return promise;
  }

  /** 進行中而不能中斷的作業說明；範圍涵蓋正常關閉視窗時的檢查。 */
  function activeWork() {
    const work = activeWorkName();
    return work && `${work}，請等作業完成後再試一次。`;
  }
  function activeWorkName() {
    const library = useLibraryStore();
    const reader = useReaderStore();
    if (useBackupStore().pending) return "正在備份資料";
    if (library.importing) return "正在匯入作品";
    if (library.managing) return "正在進行書庫作業";
    if (reader.loading) return "正在開啟作品";
    if (library.loading) return "正在讀取書庫";
    if (reader.favoritePending || library.favoritePending.size > 0) return "正在儲存收藏";
    return null;
  }

  /**
   * 安裝與重啟會直接結束程式，不經過視窗關閉流程，故先在此確認作業並存好閱讀進度。
   * 回傳不能繼續的原因；null 表示可以繼續。await 返回前狀態仍可能改變，呼叫端送出前須再同步查一次。
   */
  async function prepareExit(): Promise<string | null> {
    const reader = useReaderStore();
    for (;;) {
      const work = activeWork();
      if (work) return work;
      const progress = JSON.stringify(reader.progressSnapshot());
      try {
        await reader.flushProgress();
      } catch (error) {
        return `閱讀進度尚未儲存，請再試一次：${errorText(error)}`;
      }
      // 儲存期間又翻頁就再存一次；期間若有作業開始則不繼續
      if (!activeWork() && JSON.stringify(reader.progressSnapshot()) === progress) return null;
    }
  }

  /** 下載並安裝待處理的更新，完成後重啟；失敗可重試。 */
  async function installUpdate() {
    if (!pending || installing.value) return;
    const previous = { phase: installPhase.value, error: installError.value };
    installPhase.value = "preparing"; // 從這裡起擋下連按、關閉與排程備份
    installError.value = null;
    installBlocked.value = null;
    skipFailed.value = false;
    remindFailed.value = false;
    releasePageError.value = null;
    try {
      const blocked = (await prepareExit()) ?? activeWork();
      if (blocked) {
        installPhase.value = previous.phase;
        installError.value = previous.error;
        installBlocked.value = blocked;
        return;
      }
      if (!installed) {
        installPhase.value = "downloading";
        downloadProgress.value = null;
        const sequence = ++installSequence;
        let total = 0;
        let downloaded = 0;
        await pending.downloadAndInstall((event) => {
          if (sequence !== installSequence) return;
          if (event.event === "Started") {
            total = event.data.contentLength ?? 0;
            if (total > 0) downloadProgress.value = 0;
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            if (total > 0)
              downloadProgress.value = Math.min(100, Math.round((downloaded / total) * 100));
          } else downloadProgress.value = 100;
        });
        installed = true;
        const blockedRelaunch = (await prepareExit()) ?? activeWork();
        if (blockedRelaunch) {
          installPhase.value = "failed";
          installError.value = "更新已安裝，尚未重新啟動。";
          installBlocked.value = blockedRelaunch;
          return;
        }
      }
      installPhase.value = "restarting";
      await relaunch();
    } catch (error) {
      installSequence++;
      installPhase.value = "failed";
      installError.value = installed
        ? `更新已安裝，但重新啟動失敗：${errorText(error)}`
        : `更新失敗：${errorText(error)}`;
    }
  }

  function closeDialog() {
    dialog.value = null;
    if (status.value === "available") status.value = "idle";
    setPending(null);
  }

  /** 視窗已關閉或安裝中時，遲到的操作一律不處理。 */
  function canChoose() {
    return dialog.value === "available" && !installing.value;
  }

  /** 下次啟動再提醒：若先前略過的正是此版本，一併取消略過；辦不到時先說明，再按一次才關閉。 */
  function remindLater() {
    if (!canChoose()) return;
    if (!clearSkippedVersion(latestVersion.value) && !remindFailed.value) {
      remindFailed.value = true;
      skipFailed.value = false;
      return;
    }
    closeDialog();
  }

  /** 不再提醒此版本；存不進去時留在視窗並說明，其他操作仍可用。 */
  function skipVersion() {
    if (!canChoose() || !latestVersion.value) return;
    try {
      localStorage.setItem(SKIPPED_VERSION_KEY, latestVersion.value);
    } catch {
      skipFailed.value = true;
      remindFailed.value = false;
      return;
    }
    closeDialog();
  }

  /** 關閉鈕與 Esc：新版等同下次提醒，錯誤則只關閉視窗。 */
  function dismiss() {
    if (dialog.value === "error") dialog.value = null;
    else remindLater();
  }

  /** 自動更新失敗時，導向 GitHub 發行頁供手動下載。 */
  async function openReleasePage() {
    releasePageError.value = null;
    try {
      await openUrl(RELEASES_URL);
    } catch (error) {
      releasePageError.value = `無法開啟下載頁：${errorText(error)}`;
    }
  }

  return {
    status,
    statusMessage,
    currentVersion,
    latestVersion,
    releaseNotes,
    errorMessage,
    dialog,
    skipFailed,
    remindFailed,
    releasePageError,
    installPhase,
    installError,
    installBlocked,
    installing,
    downloadProgress,
    loadCurrentVersion,
    checkForUpdates,
    installUpdate,
    remindLater,
    skipVersion,
    dismiss,
    openReleasePage,
  };
});
