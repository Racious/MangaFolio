// 閱讀器狀態：當前書、頁碼、閱讀方向、單／雙頁、縮放模式、翻頁特效、封面配對。

import { defineStore } from "pinia";
import { useLibraryStore } from "./library";
import { displayPath } from "../lib/library";
import {
  openPath,
  openLibraryBook,
  openBookmark,
  renderPageUrl,
  type BookInfo,
  type AheadPage,
  type FitMode,
  type RenderRequest,
} from "../api/backend";

import {
  saveProgress,
  setFavorite,
  type ReadingProgress,
} from "../api/library";

let progressTimer: ReturnType<typeof setTimeout> | undefined;
let saving: Promise<void> = Promise.resolve();
/** 開書次序，用來忽略前一次開書較晚回來的來源確認。 */
let openAttempt = 0;

/** 閱讀方向：rtl = 右開（日漫慣用），ltr = 左開。 */
export type Direction = "rtl" | "ltr";
/** 版面：單頁／雙頁。 */
export type PageMode = "single" | "double";
/** 翻頁特效。 */
export type Transition = "book" | "slide" | "fade" | "none";

/** 雙頁時兩頁之間的間隙（像素）。漫畫跨頁緊貼，不留黑溝。 */
const DOUBLE_GAP = 0;

/** 一個顯示槽：邏輯頁碼與其已縮放影像的物件 URL。 */
interface ViewSlot {
  index: number;
  url: string;
}

/** 同時向後端索取的畫面數上限，含翻頁特效；更新的意圖取代排隊中的，不逐一補抓。 */
const MAX_ACTIVE_VIEWS = 2;

/** 一次索取的畫面：單頁或跨頁。 */
interface View {
  key: string;
  requests: RenderRequest[];
}

/** 目前想看、但尚未顯示的畫面；所有等待者共用同一個 done。 */
let wanted: (View & { done: Promise<void>; finish: () => void }) | null = null;
/** 翻頁特效等待中的相鄰跨頁；同時只有一份。 */
let peeked: (View & {
  resolve: (urls: string[] | null) => void;
  reject: (reason: unknown) => void;
}) | null = null;
/** 索取中的畫面 → 所屬閱讀階段。 */
const fetching = new Map<string, number>();
/**
 * 索取中或使用中的頁面影像，以 pageKey 為鍵。
 * 同一頁同參數只索取一次；最後一位使用者釋放時才撤銷 URL。
 */
const images = new Map<string, { url: string; users: number; ready: Promise<string> }>();
/** 自時間起算：頁面重新載入後仍大於後端已見過的次序。 */
let viewOrder = Date.now();

/** 只含該模式實際用到的參數；其餘變動不影響影像。 */
function pageKey(r: RenderRequest): string {
  const { mode } = r;
  return [
    r.sessionId,
    r.index,
    mode,
    mode === "window" || mode === "width" ? r.viewportW : 0,
    mode === "window" || mode === "height" ? r.viewportH : 0,
    mode === "fixed" ? r.fixedScale : 0,
  ].join();
}

/** 取用一頁影像；成功後須以 releaseUrl 歸還。 */
async function acquirePage(request: RenderRequest): Promise<string> {
  const key = pageKey(request);
  let image = images.get(key);
  if (!image) {
    image = { url: "", users: 0, ready: renderPageUrl(request) };
    images.set(key, image);
  }
  image.users++;
  try {
    return (image.url = await image.ready);
  } catch (e) {
    // 失敗不保留，下次重新索取；已重新索取的不動
    if (images.get(key) === image) images.delete(key);
    throw e;
  }
}

function releaseUrl(url: string) {
  for (const [key, image] of images) {
    if (image.url !== url) continue;
    if (--image.users > 0) return;
    images.delete(key);
    break;
  }
  URL.revokeObjectURL(url);
}

/** 取得整個畫面；任一頁失敗就釋放其餘已完成的頁。 */
async function fetchView(view: View): Promise<string[]> {
  const results = await Promise.allSettled(view.requests.map(acquirePage));
  const failed = results.find((r) => r.status === "rejected");
  const urls = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  if (!failed) return urls;
  urls.forEach(releaseUrl);
  throw failed.reason;
}

/** 不再等待任何畫面；索取中的結果回來後自行釋放。 */
function settleWanted() {
  const finish = wanted?.finish;
  wanted = null;
  finish?.();
}

/** 翻頁特效不再需要取圖；結果改由目前畫面接手或自行釋放。 */
function dropPeeked() {
  peeked?.resolve(null);
  peeked = null;
}

/** 求頁碼所屬跨頁的起始頁碼。doubleCover：封面（第 0 頁）單獨成頁，其後 1-2、3-4… 配對。 */
function pairStartOf(index: number, double: boolean, cover: boolean): number {
  if (!double) return index;
  if (cover) {
    if (index <= 0) return 0;
    return index - ((index - 1) % 2);
  }
  return index - (index % 2);
}

/** 求以 start 起始的跨頁包含的邏輯頁碼（邏輯順序，未套左右開）。 */
function indicesOf(
  start: number,
  double: boolean,
  cover: boolean,
  count: number,
): number[] {
  if (count === 0) return [];
  if (!double) return [start];
  if (cover && start === 0) return [0]; // 封面單獨
  return start + 1 < count ? [start, start + 1] : [start];
}

export const useReaderStore = defineStore("reader", {
  state: () => ({
    title: "",
    bookId: null as number | null,
    sessionId: 0,
    favorite: false,
    favoritePending: false,
    progressError: "",
    savingProgress: false,
    pages: [] as string[],
    index: 0,
    direction: "rtl" as Direction,
    pageMode: "single" as PageMode,
    zoom: "window" as FitMode,
    fixedScale: 1.0,
    viewportW: 0,
    viewportH: 0,
    slots: [] as ViewSlot[],
    loading: false,
    error: "",
    missingBookId: null as number | null,
    renderToken: 0,
    /** 明示跳頁的次數；未落定的翻頁據此作廢，即使跳回原本的跨頁。 */
    jumpToken: 0,
    transition: "book" as Transition,
    /** 翻頁方向：1 = 往後，-1 = 往前。供特效決定方位。 */
    flow: 1,
    /** 內容換好的序號；特效在此遞增時觸發。 */
    viewSeq: 0,
    /** 雙頁時封面（第 0 頁）是否單獨成頁，以校正後續跨頁配對。 */
    doubleCover: false,
  }),

  getters: {
    pageCount: (s) => s.pages.length,
    hasBook: (s) => s.pages.length > 0,
    isDouble: (s) => s.pageMode === "double",
    atFirst: (s) => s.index <= 0,
    /** 當前視圖涵蓋的邏輯頁碼（邏輯順序，未套用左右開）。 */
    viewIndices(s): number[] {
      const dbl = s.pageMode === "double";
      const start = pairStartOf(s.index, dbl, s.doubleCover);
      return indicesOf(start, dbl, s.doubleCover, s.pages.length);
    },
    atLast(): boolean {
      const v = this.viewIndices;
      return v.length ? Math.max(...v) >= this.pages.length - 1 : true;
    },
  },

  actions: {
    /** Called after a successfully removed/relinked active entry; never resave its old source. */
    discardBook() {
      clearTimeout(progressTimer);
      progressTimer = undefined;
      this.renderToken++;
      settleWanted();
      dropPeeked();
      this.clearSlots();
      this.bookId = null;
      this.sessionId = 0;
      this.pages = [];
      this.title = "";
      this.index = 0;
      this.favorite = false;
      this.error = "";
      this.progressError = "";
      this.missingBookId = null;
    },
    /** 頁碼 → 所屬跨頁起始頁碼。 */
    pairStart(index: number): number {
      return pairStartOf(index, this.pageMode === "double", this.doubleCover);
    },

    /** 以 start 起始的跨頁邏輯頁碼。 */
    indicesForStart(start: number): number[] {
      return indicesOf(
        start,
        this.pageMode === "double",
        this.doubleCover,
        this.pages.length,
      );
    },

    /** 下一個／上一個跨頁的起始頁碼；無則回傳 -1。 */
    nextStart(): number {
      const v = this.viewIndices;
      if (!v.length) return -1;
      const last = Math.max(...v);
      if (last + 1 > this.pages.length - 1) return -1;
      return this.pairStart(last + 1);
    },
    prevStart(): number {
      const v = this.viewIndices;
      if (!v.length) return -1;
      const first = Math.min(...v);
      if (first - 1 < 0) return -1;
      return this.pairStart(first - 1);
    },

    async open(path: string) {
      return this.loadBook(() => openPath(path));
    },

    async openBookmark(bookId:number,id:number) { return this.loadBook(()=>openBookmark(bookId,id), bookId); },

    async openBook(id: number) {
      return this.loadBook(() => openLibraryBook(id), id);
    },

    async loadBook(load: () => Promise<BookInfo>, requestedId?: number) {
      if (this.loading) return false;
      const attempt = ++openAttempt;
      this.loading = true;
      this.error = "";
      this.missingBookId = null;
      let sourceAttempted = false;
      try {
        await this.flushProgress();
        sourceAttempted = true;
        const info = await load();
        this.renderToken++;
        settleWanted();
        dropPeeked();
        this.clearSlots();
        this.bookId = info.bookId;
        this.sessionId = info.sessionId;
        this.favorite = info.favorite;
        this.title = info.title;
        this.pages = info.pages;
        Object.assign(this, info.preferences);
        this.index = this.pairStart(info.startIndex);
        await this.render();
        this.scheduleProgress();
        return true;
      } catch (e) {
        const message = displayPath(String(e));
        this.error = message;
        if (sourceAttempted && requestedId !== undefined) {
          const library = useLibraryStore();
          if (await library.refresh()) {
            // 只有這次確認過確實遺失才引導重連；期間又開了別本就不再補充
            const explain = () => {
              if (attempt !== openAttempt || this.error !== message || !library.isMissing(requestedId)) return;
              this.missingBookId = requestedId;
              this.error += "。請前往「來源失效」，進入管理並選取這本書，重新指定同一本漫畫來源。";
            };
            explain();
            // 慢速來源在背景確認，不佔住「開啟中」
            void library.confirmSource(requestedId).then(explain);
          }
        }
        return false;
      } finally {
        this.loading = false;
      }
    },

    progressSnapshot(): ReadingProgress | null {
      if (this.bookId === null || !this.hasBook) return null;
      return {
        id: this.bookId,
        index: this.index,
        pageName: this.pages[this.index],
        preferences: {
          direction: this.direction,
          pageMode: this.pageMode,
          zoom: this.zoom,
          fixedScale: this.fixedScale,
          doubleCover: this.doubleCover,
          transition: this.transition,
        },
      };
    },

    scheduleProgress() {
      clearTimeout(progressTimer);
      progressTimer = setTimeout(() => {
        void this.flushProgress().catch(() => {});
      }, 400);
    },

    async flushProgress() {
      clearTimeout(progressTimer);
      progressTimer = undefined;
      const snapshot = this.progressSnapshot();
      if (!snapshot) return;
      this.savingProgress = true;
      const task = saving.catch(() => {}).then(() => saveProgress(snapshot));
      saving = task;
      try {
        await task;
        this.progressError = "";
      } catch (e) {
        this.progressError = `閱讀進度尚未儲存：${String(e)}`;
        throw e;
      } finally {
        this.savingProgress = false;
      }
    },

    async toggleFavorite() {
      if (this.bookId === null || this.favoritePending) return;
      this.favoritePending = true;
      const id = this.bookId;
      const favorite = !this.favorite;
      try {
        await setFavorite(id, favorite);
        if (this.bookId === id) this.favorite = favorite;
      } catch (e) {
        this.error = String(e);
        this.missingBookId = null;
      } finally {
        this.favoritePending = false;
      }
    },

    /** 自 start 起往 flow 方向的相鄰跨頁起始頁碼，首尾相接（與 next／prev 一致）。 */
    neighborStart(start: number, flow: number): number {
      if (flow < 0) {
        return this.pairStart((start > 0 ? start : this.pages.length) - 1);
      }
      const after = Math.max(...this.indicesForStart(start)) + 1;
      return after < this.pages.length ? this.pairStart(after) : 0;
    },

    /** 指定頁碼在目前縮放參數下的畫面，並附上依翻頁方向排序的預載頁。 */
    viewOf(indices: number[], flow: number): View {
      const width = (pages: number) =>
        pages === 2
          ? Math.max(1, Math.floor((this.viewportW - DOUBLE_GAP) / 2))
          : this.viewportW;
      const ahead: AheadPage[] = [];
      const look = (direction: number, views: number) => {
        let start = indices[0];
        while (views-- > 0) {
          start = this.neighborStart(start, direction);
          const pages = this.indicesForStart(start);
          for (const index of pages) {
            if (indices.includes(index) || ahead.some((p) => p.index === index)) continue;
            ahead.push({ index, viewportW: width(pages.length) });
          }
        }
      };
      // 前方約四頁、後方約兩頁
      look(flow, this.isDouble ? 2 : 4);
      look(-flow, this.isDouble ? 1 : 2);

      const seq = ++viewOrder;
      const requests = indices.map((index) => ({
        sessionId: this.sessionId,
        index,
        mode: this.zoom,
        viewportW: width(indices.length),
        viewportH: this.viewportH,
        fixedScale: this.fixedScale,
        seq,
        ahead,
      }));
      return { key: requests.map(pageKey).join("|"), requests };
    },

    /** 該畫面是否已原樣顯示。 */
    isShown(view: View): boolean {
      return (
        this.slots.length === view.requests.length &&
        view.requests.every((r) =>
          this.slots.some((s) => s.index === r.index && images.get(pageKey(r))?.url === s.url),
        )
      );
    },

    /**
     * 核心渲染：讓目前的頁碼與縮放參數成為要顯示的畫面，顯示或失敗後完成。
     * 相同畫面共用同一次索取；連續變更時只補抓最後的畫面。
     */
    async render() {
      if (!this.hasBook || this.viewportW === 0 || this.viewportH === 0) return;
      this.renderToken++;
      this.error = "";
      this.missingBookId = null;
      const view = this.viewOf(this.viewIndices, this.flow);
      if (this.isShown(view)) return settleWanted();
      if (wanted) {
        if (wanted.key !== view.key) Object.assign(wanted, view);
      } else {
        let finish = () => {};
        const done = new Promise<void>((resolve) => (finish = resolve));
        wanted = { ...view, done, finish };
      }
      const { done } = wanted;
      this.fetchPending();
      await done;
    },

    /** 在途量允許時，開始索取目前想看的畫面，其次為翻頁特效的跨頁。 */
    fetchPending() {
      for (const view of [wanted, peeked]) {
        if (!view || fetching.has(view.key)) continue;
        // 舊書尚未回來的索取不佔新書的名額
        const active = [...fetching.values()].filter((id) => id === this.sessionId);
        if (active.length >= MAX_ACTIVE_VIEWS) return;
        this.startFetch({ key: view.key, requests: view.requests });
      }
    },

    /** 索取畫面，完成時交給當下需要它的一方；都不需要就釋放。 */
    startFetch({ key, requests }: View) {
      fetching.set(key, this.sessionId);
      void fetchView({ key, requests })
        .then(
          (urls) => {
            if (wanted?.key === key) {
              this.showPages(requests.map((r) => r.index), urls);
              settleWanted();
            } else if (peeked?.key === key) {
              peeked.resolve(urls);
              peeked = null;
            } else {
              urls.forEach(releaseUrl);
            }
          },
          (e) => {
            if (wanted?.key === key) {
              this.error = String(e);
              this.missingBookId = null;
              settleWanted();
            }
            if (peeked?.key === key) {
              peeked.reject(e);
              peeked = null;
            }
          },
        )
        .finally(() => {
          fetching.delete(key);
          this.fetchPending();
        });
    },

    /** 換上新的影像並釋放舊的；此後 URL 由 slots 持有。 */
    showPages(indices: number[], urls: string[]) {
      const next: ViewSlot[] = indices.map((index, k) => ({ index, url: urls[k] }));
      this.clearSlots();
      // rtl（右開）時，邏輯較前的頁面顯示於右側。
      this.slots = this.direction === "rtl" ? next.reverse() : next;
      this.viewSeq++;
    },

    /** 跳至指定頁（自動對齊跨頁起點）。 */
    async goto(target: number, flow?: number) {
      if (this.loading) return;
      const max = Math.max(0, this.pages.length - 1);
      const t = Math.max(0, Math.min(target, max));
      const newIndex = this.pairStart(t);
      this.jumpToken++;
      this.flow = flow ?? (newIndex >= this.index ? 1 : -1);
      this.index = newIndex;
      await this.render();
    },

    /**
     * 要以目前頁碼為基準再作變動之前呼叫：ReaderView 同步監看 renderToken，
     * 會先讓未落定的翻頁生效，不致漏算。
     */
    settleTurn() {
      this.renderToken++;
    },

    next() {
      if (!this.hasBook || this.loading) return;
      this.settleTurn();
      const n = this.nextStart();
      // 迴圈：已在最後 → 回到第一頁。
      return this.goto(n >= 0 ? n : 0, 1);
    },
    prev() {
      if (!this.hasBook || this.loading) return;
      this.settleTurn();
      const p = this.prevStart();
      // 迴圈：已在第一頁 → 跳到最後一個跨頁。
      return this.goto(p >= 0 ? p : this.pairStart(this.pages.length - 1), -1);
    },

    setViewport(w: number, h: number) {
      if (w === this.viewportW && h === this.viewportH) return;
      this.viewportW = w;
      this.viewportH = h;
      this.render();
    },

    /**
     * 索取指定頁碼的影像 URL（供翻頁特效取相鄰跨頁，不改變狀態），與一般換頁共用名額。
     * 呼叫者須以 commitWith 交回，或以 releaseUrls 釋放；中途被取代或取消時得到 null。
     */
    peekUrls(indices: number[]): Promise<string[] | null> {
      dropPeeked();
      const view = this.viewOf(indices, indices[0] >= this.index ? 1 : -1);
      return new Promise((resolve, reject) => {
        peeked = { ...view, resolve, reject };
        this.fetchPending();
      });
    },

    cancelPeek() {
      dropPeeked();
    },

    releaseUrls(urls: string[]) {
      urls.forEach(releaseUrl);
    },

    /** 翻頁特效完成後，以已備好（已解碼）的影像直接換頁，避免閃爍。 */
    commitWith(target: number, indices: number[], urls: string[]) {
      this.flow = target >= this.index ? 1 : -1;
      this.index = this.pairStart(target);
      this.showPages(indices, urls);
      // 取代較早的索取；特效期間縮放參數若有變動，也在此補抓
      void this.render();
    },

    setZoom(mode: FitMode) {
      this.zoom = mode;
      this.render();
    },

    setTransition(mode: Transition) {
      this.transition = mode;
    },

    setFixedScale(scale: number) {
      this.fixedScale = Math.min(8, Math.max(0.1, scale));
      if (this.zoom === "fixed") this.render();
    },

    togglePageMode() {
      this.settleTurn();
      this.pageMode = this.pageMode === "single" ? "double" : "single";
      this.index = this.pairStart(this.index);
      this.render();
    },

    toggleDoubleCover() {
      this.settleTurn();
      this.doubleCover = !this.doubleCover;
      this.index = this.pairStart(this.index);
      this.render();
    },

    toggleDirection() {
      this.direction = this.direction === "rtl" ? "ltr" : "rtl";
      this.slots = [...this.slots].reverse();
    },

    clearSlots() {
      this.slots.forEach((s) => releaseUrl(s.url));
      this.slots = [];
    },
  },
});
