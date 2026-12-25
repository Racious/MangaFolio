import { defineStore } from "pinia";
import { markRaw } from "vue";
import { useReaderStore } from "./reader";
import {
  importBookResult,
  listTags,
  type Tag,
  type ReadingStatus,
  listLibrary,
  checkLibrarySources,
  type SourceStatus,
  setFavorite,
  type LibraryBook,
} from "../api/library";

import { importSources, type ImportProgress } from "../lib/import";
import { filterBooks, type LibraryFilter, type MediaFilter } from "../lib/library";
import { openVideo } from "../api/media";
interface MediaView { query: string; filter: LibraryFilter; status: ReadingStatus | "all"; tag: number | null; sort: "recent" | "title" | "series" }
export type { LibraryFilter } from "../lib/library";
/** 來源確認的單批筆數（後端上限）與同時進行的請求數，批次與單筆合計。 */
const SOURCE_BATCH = 64;
const SOURCE_CHECKS = 2;
/** 同一份書目的來源確認。書目一換即過期，尚未送出的不再送，已送出的結果不採用。 */
interface SourceRun {
  books: LibraryBook[];
  index: Map<number, LibraryBook>;
  /** 尚未有結果的 ID；`queued` 為其中還沒送出的，`urgent` 優先單獨送出。 */
  open: Set<number>;
  queued: Set<number>;
  urgent: number[];
  /** 等候單筆或全部（null）完成者。 */
  waiters: { id: number | null; done: () => void }[];
  settle: (ids: number[], results: SourceStatus[]) => void;
}
// 名額跨重新整理共用：舊的慢速請求未結束前，不會越疊越多。
let activeChecks = 0;
let latestRun: SourceRun | null = null;
function pumpSources() {
  const run = latestRun;
  while (run && activeChecks < SOURCE_CHECKS) {
    const single = run.urgent.shift();
    const ids = single === undefined ? [...take(run.queued, SOURCE_BATCH)] : [single];
    if (!ids.length) return;
    for (const id of ids) run.queued.delete(id);
    void sendSources(run, ids);
  }
}
function* take(ids: Set<number>, count: number) {
  for (const id of ids) {
    if (count-- <= 0) return;
    yield id;
  }
}
async function sendSources(run: SourceRun, ids: number[]) {
  activeChecks++;
  let results: SourceStatus[] = [];
  try {
    results = await checkLibrarySources(ids);
  } catch {
    /* 沒有結果即維持待確認；畫面會提示可重新確認。 */
  }
  activeChecks--;
  run.settle(ids, results);
  pumpSources();
}
function wake(run: SourceRun) {
  run.waiters = run.waiters.filter(({ id, done }) => {
    if (id === null ? run.open.size : run.open.has(id)) return true;
    done();
    return false;
  });
}
const noticeTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
export const useLibraryStore = defineStore("library", {
  state: () => ({
    books: [] as LibraryBook[],
    query: "",
    mediaFilter: "all" as MediaFilter,
    mediaViews: {} as Partial<Record<MediaFilter, MediaView>>,
    section: "books" as "books" | "series",
    activeSeries: null as string | null,
    seriesQuery: "",
    sort: "recent" as "recent" | "title" | "series",
    seriesSort: "series" as "recent" | "title" | "series",
    selectedIds: [] as number[],
    bookLimit: 60,
    seriesBookLimit: 60,
    seriesLimit: 60,
    scrollAnchor: null as { key: string; offset: number } | null,
    seriesScrollAnchor: null as { key: string; offset: number } | null,
    scrollTop: 0,
    seriesScrollTop: 0,
    tags: [] as Tag[],
    statusFilter: "all" as ReadingStatus | "all",
    tagFilter: null as number | null,
    importCanceled: false,
    importProgress: {
      completed: 0,
      total: 0,
      currentPath: "",
      results: [],
    } as ImportProgress,
    filter: "all" as LibraryFilter,
    screen: "library" as "library" | "reader",
    revision: 0,
    loading: false,
    /** 背景確認來源中；不影響操作。 */
    checkingSources: false,
    sourceRun: null as SourceRun | null,
    /** 重新整理的序號，用來丟棄過期結果。 */
    refreshRun: 0,
    appliedRefresh: 0,
    appliedCovers: 0,
    /** 進行中的完整重新整理數；全部結束才解除 loading。 */
    fullRefreshes: 0,
    importing: false,
    managing: false,
    error: "",
    importNotice: "",
    favoritePending: new Set<number>(),
  }),
  getters: {
    visibleBooks(state): LibraryBook[] {
      return filterBooks(
        state.books,
        state.query,
        state.filter,
        state.statusFilter,
        state.tagFilter,
        state.mediaFilter,
      );
    },
    continueBook: (state): LibraryBook | undefined =>
      state.books.find(
        (book) =>
          book.lastReadAt !== null &&
          book.format !== "video" && state.mediaFilter !== "video" &&
          book.available &&
          book.readingStatus !== "read",
      ),
    /** 已確認遺失；仍待確認者不算。 */
    isMissing: (state) => (id: number) => {
      const book = state.books.find((entry) => entry.id === id);
      return !!book && !book.available && !book.sourcePending;
    },
    pendingSources: (state) =>
      state.books.filter((book) => book.sourcePending).length,
    favoriteCount: (state) =>
      filterBooks(state.books, "", "favorites", "all", null, state.mediaFilter).length,
    recentCount: (state) =>
      filterBooks(state.books, "", "recent", "all", null, state.mediaFilter).length,
  },
  actions: {
    setMediaFilter(media: MediaFilter) {
      if (this.mediaFilter === media) return;
      this.mediaViews[this.mediaFilter] = { query: this.query, filter: this.filter, status: this.statusFilter, tag: this.tagFilter, sort: this.sort };
      const view = this.mediaViews[media];
      this.mediaFilter = media;
      this.query = view?.query ?? ""; this.filter = view?.filter ?? "all";
      this.statusFilter = view?.status ?? "all"; this.tagFilter = view?.tag ?? null; this.sort = view?.sort ?? "recent";
      this.section = "books"; this.activeSeries = null; this.bookLimit = 60; this.scrollTop = 0; this.scrollAnchor = null;
    },
    async openMedia(id: number): Promise<boolean> {
      const reader = useReaderStore();
      if (this.managing || this.importing || this.loading || this.favoritePending.size || reader.loading || reader.favoritePending) return false;
      const book = this.books.find(b => b.id === id);
      if (!book) return false;
      if (book.format !== "video") {
        if (await reader.openBook(id)) { this.screen = "reader"; return true; }
        return false;
      }
      this.managing = true; this.error = "";
      try {
        await reader.flushProgress();
        await openVideo(id);
        await this.refresh(false);
        this.notifySuccess("已交由系統預設播放器開啟。");
        return true;
      } catch (e) {
        await this.refresh();
        this.error = String(e);
        return false;
      } finally { this.managing = false; }
    },
    notifySuccess(message: string) {
      clearTimeout(noticeTimers.get(this));
      this.importNotice = message;
      noticeTimers.set(this, setTimeout(() => {
        if (this.importNotice === message) this.importNotice = "";
        noticeTimers.delete(this);
      }, 5000));
    },
    async setFilter(filter: LibraryFilter) {
      this.filter = filter;
      if (filter === "missing") await this.refresh();
    },
    /** 回傳畫面上是否已是本次（或更新）的書目。重疊時以最後發出的為準。 */
    async refresh(refreshCovers = true): Promise<boolean> {
      // Metadata-only refreshes run under openMedia's managing guard and keep cards mounted.
      if (refreshCovers) {
        this.fullRefreshes++;
        this.loading = true;
      }
      this.error = "";
      const run = ++this.refreshRun;
      try {
        const [books, tags] = await Promise.all([listLibrary(), listTags()]);
        // 即使書目已被更新的一次取代，完整重新整理仍須讓封面重載
        if (refreshCovers && run > this.appliedCovers) {
          this.appliedCovers = run;
          this.revision++;
        }
        if (run < this.appliedRefresh) return true;
        this.appliedRefresh = run;
        // 確認前沿用同一來源上次的狀態，沒有紀錄則先視為可用，避免誤報遺失。
        const known = new Map(this.books.map((book) => [book.id, book]));
        for (const book of books) {
          if (!book.sourcePending) continue;
          const last = known.get(book.id);
          book.available = last?.path === book.path ? last.available : true;
        }
        this.books = books;
        this.tags = tags;
        if (
          this.tagFilter !== null &&
          !tags.some((tag) => tag.id === this.tagFilter)
        )
          this.tagFilter = null;
        void this.checkSources();
        return true;
      } catch (e) {
        // 之後已有新的一次時，成敗由它回報
        if (run === this.refreshRun) this.error = String(e);
        return run < this.appliedRefresh;
      } finally {
        if (refreshCovers && --this.fullRefreshes === 0) this.loading = false;
      }
    },
    /** 目前書目的確認工作；換了書目就結束舊的，另開一份。索引每份書目只建一次。 */
    openSourceRun(): SourceRun {
      const old = this.sourceRun;
      if (old?.books === this.books) return old;
      const run: SourceRun = markRaw({
        books: this.books,
        index: new Map(this.books.map((book) => [book.id, book])),
        open: new Set<number>(),
        queued: new Set<number>(),
        urgent: [],
        waiters: [],
        settle: (ids: number[], results: SourceStatus[]) => {
          for (const id of ids) run.open.delete(id);
          if (this.books === run.books) {
            this.applySources(run, ids, results);
            this.checkingSources = run.open.size > 0;
          }
          wake(run);
        },
      });
      if (old) {
        old.open.clear();
        old.queued.clear();
        old.urgent = [];
        wake(old);
      }
      this.sourceRun = latestRun = run;
      return run;
    },
    /** 背景分批確認尚未確認的來源；沒有結果的維持待確認，可再呼叫一次重試。 */
    async checkSources() {
      const run = this.openSourceRun();
      for (const [id, book] of run.index) {
        if (!book.sourcePending || run.open.has(id)) continue; // 進行中的不重複送
        run.open.add(id);
        run.queued.add(id);
      }
      this.checkingSources = run.open.size > 0;
      if (!run.open.size) return;
      pumpSources();
      await new Promise<void>((done) => run.waiters.push({ id: null, done }));
    },
    /** 優先確認單一來源；已在確認中的沿用該次結果，不另送一次。 */
    async confirmSource(id: number) {
      for (;;) {
        const run = this.openSourceRun();
        if (!run.index.get(id)?.sourcePending) return;
        if (!run.open.has(id) || run.queued.delete(id)) run.urgent.push(id);
        run.open.add(id);
        this.checkingSources = true;
        pumpSources();
        await new Promise<void>((done) => run.waiters.push({ id, done }));
        if (this.books === run.books) return; // 期間換了書目，改等新的結果
      }
    },
    /** 只更新同一筆、同一來源的狀態；其他欄位一律不動。 */
    applySources(run: SourceRun, ids: number[], results: SourceStatus[]) {
      for (const { id, path, available } of results) {
        const book = run.index.get(id);
        if (book?.path !== path || available === null) continue;
        if (book.available !== available) book.available = available;
        book.sourcePending = false;
      }
      // 這次沒有結果的不能再沿用上次的遺失，恢復為可嘗試開啟、待確認
      for (const id of ids) {
        const book = run.index.get(id);
        if (book?.sourcePending && !book.available) book.available = true;
      }
    },
    cancelImport() {
      this.importCanceled = true;
    },
    async retryImport() {
      const paths = this.importProgress.results
        .filter((item) =>
          ["failed", "conflict", "canceled"].includes(item.kind),
        )
        .map((item) => item.path);
      if (paths.length) await this.add(paths);
    },
    async add(paths: string[]) {
      const reader = useReaderStore();
      if (
        this.importing ||
        this.managing ||
        this.loading ||
        this.favoritePending.size ||
        reader.loading ||
        reader.favoritePending
      )
        return;
      this.importing = true;
      this.importCanceled = false;
      this.error = "";
      this.importNotice = "";
      try {
        await reader.flushProgress();
        await importSources(paths, {
          importSource: importBookResult,
          shouldCancel: () => this.importCanceled,
          onProgress: (progress) => {
            this.importProgress = progress;
          },
        });
        await this.refresh();
        const results = this.importProgress.results;
        const message = `新增 ${results.filter((r) => r.kind === "added").length} 本，更新 ${results.filter((r) => r.kind === "updated").length} 本，失敗／衝突 ${results.filter((r) => r.kind === "failed" || r.kind === "conflict").length} 本，取消 ${results.filter((r) => r.kind === "canceled").length} 本。`;
        if (results.some(result => ["failed", "conflict", "canceled"].includes(result.kind)))
          this.importNotice = message;
        else this.notifySuccess(message);
      } catch (error) {
        this.error = String(error);
      } finally {
        this.importing = false;
      }
    },
    async toggleFavorite(book: LibraryBook) {
      if (this.managing || this.importing || this.favoritePending.has(book.id))
        return;
      this.favoritePending.add(book.id);
      this.error = "";
      try {
        const favorite = !book.favorite;
        await setFavorite(book.id, favorite);
        const current = this.books.find((entry) => entry.id === book.id);
        if (current) current.favorite = favorite;
        const reader = useReaderStore();
        if (reader.bookId === book.id) reader.favorite = favorite;
      } catch (e) {
        this.error = String(e);
      } finally {
        this.favoritePending.delete(book.id);
      }
    },
  },
});
