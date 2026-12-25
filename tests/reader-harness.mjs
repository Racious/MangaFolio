import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { createPinia, setActivePinia } from "pinia";
import { compileComponent, find, makeRenderer } from "./vue-harness.mjs";

const turn = () => new Promise((resolve) => setImmediate(resolve));
/** 讓已放行的工作全部告一段落。 */
export const tick = async () => { for (let i = 0; i < 6; i++) await turn(); };

/** 真正的閱讀器 store、API 與元件；只替換桌面 IPC、物件 URL 與瀏覽器環境。 */
export async function withReader(run) {
  const directory = await mkdtemp(new URL("../.reader-test-", import.meta.url));
  const saved = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  const globals = ["window", "document", "Element", "Image", "ResizeObserver", "requestAnimationFrame"];
  const before = globals.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const live = new Set();
  const doubleRevokes = [];
  let serial = 0;
  URL.createObjectURL = () => {
    const url = `blob:test/${++serial}`;
    live.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    if (!live.delete(url)) doubleRevokes.push(url);
  };
  try {
    const put = (name, source) => writeFile(`${directory}/${name}.mjs`, source);
    const compile = async (path, name, replacements) => {
      let js = ts.transpileModule(await readFile(new URL(`../src/${path}`, import.meta.url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      for (const [from, to] of Object.entries(replacements)) js = js.replaceAll(`"${from}"`, `"./${to}.mjs"`);
      await put(name, js);
    };
    await put("tauri", "export let handler; export const configure = (fn) => (handler = fn); export const invoke = async (...args) => handler(...args); export const open = async () => null;");
    await put("other", "export const useLibraryStore = () => ({ refresh: async () => false }); export const displayPath = (text) => text;");
    await compile("api/backend.ts", "backend", { "@tauri-apps/api/core": "tauri", "@tauri-apps/plugin-dialog": "tauri" });
    await compile("api/library.ts", "library-api", { "@tauri-apps/api/core": "tauri", "@tauri-apps/plugin-dialog": "tauri" });
    await compile("stores/reader.ts", "reader", { "../api/backend": "backend", "../api/library": "library-api", "./library": "other", "../lib/library": "other" });
    const load = (name) => import(pathToFileURL(`${directory}/${name}.mjs`));

    // 每個 render_page 預設在下一輪事件完成；hold 時由測試逐一放行。
    const ipc = { requests: [], active: 0, peak: 0, held: [], hold: false, fail: () => false, saved: [], book: {} };
    (await load("tauri")).configure(async (command, args) => {
      if (command === "save_reading_progress") return void ipc.saved.push(args);
      if (command === "open_library_book")
        return {
          bookId: args.id, sessionId: args.id, favorite: false, title: `書 ${args.id}`, startIndex: 0, pageCount: 80,
          pages: Array.from({ length: 80 }, (_, i) => `${i}.png`),
          preferences: { direction: "rtl", pageMode: "single", zoom: "window", fixedScale: 1, doubleCover: false, transition: "none" },
          ...ipc.book,
        };
      if (command !== "render_page") throw Error(`unexpected ${command}`);
      const { req } = args;
      ipc.requests.push(req);
      ipc.peak = Math.max(ipc.peak, ++ipc.active);
      try {
        await turn();
        if (ipc.hold) await new Promise((resolve) => ipc.held.push({ req, resolve }));
        if (ipc.fail(req)) throw `壞頁 ${req.index}`;
        return new ArrayBuffer(8);
      } finally {
        ipc.active--;
      }
    });
    /** 放行符合條件的請求（預設全部），並等待後續處理。 */
    ipc.release = async (match = () => true) => {
      const go = ipc.held.filter(({ req }) => match(req));
      ipc.held = ipc.held.filter((entry) => !go.includes(entry));
      go.forEach((entry) => entry.resolve());
      await tick();
    };

    const keys = [];
    const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    const frames = [];
    define("window", { addEventListener: (_type, fn) => keys.push(fn), removeEventListener: (_type, fn) => keys.splice(keys.indexOf(fn), 1) });
    define("document", { querySelector: () => null });
    define("Element", class {});
    define("Image", class { async decode() { if (!live.has(this.src)) throw Error("revoked before decode"); } });
    define("ResizeObserver", class { observe() {} disconnect() {} });
    define("requestAnimationFrame", (fn) => frames.push(fn));

    const { useReaderStore } = await load("reader");
    const View = await compileComponent(directory, "ReaderView", { "../stores/reader": "./reader.mjs" });
    /** 全新的 store，已開啟一本 80 頁的書。 */
    let last;
    const open = async (state = {}) => {
      last?.discardBook();
      Object.assign(ipc, { requests: [], peak: 0, held: [], hold: false, fail: () => false, saved: [], book: {} });
      const pinia = createPinia();
      setActivePinia(pinia);
      const reader = (last = useReaderStore());
      Object.assign(reader, { viewportW: 1200, viewportH: 800 });
      await reader.openBook(++serial);
      Object.assign(reader, state);
      await reader.render();
      ipc.requests = [];
      ipc.peak = 0;
      return { reader, pinia };
    };
    /** 掛載真正的 ReaderView。 */
    const mount = async (pinia) => {
      const root = { type: "root", children: [] };
      const app = makeRenderer().createApp(View);
      app.use(pinia);
      app.config.warnHandler = (message) => { throw Error(message); };
      const size = { clientWidth: 1200, clientHeight: 800 };
      const proto = Object.getOwnPropertyDescriptors(size);
      Object.defineProperties(Object.prototype, Object.fromEntries(Object.entries(proto).map(([k, d]) => [k, { ...d, configurable: true, enumerable: false }])));
      app.mount(root);
      for (const key of Object.keys(size)) delete Object.prototype[key];
      await tick();
      const all = (node, list = []) => {
        if (node.type === "img") list.push(node.props.src);
        node.children?.forEach((child) => all(child, list));
        return list;
      };
      return {
        images: () => all(root),
        sheet: () => find(root, (n) => String(n.props?.class).startsWith("sheet")),
        stage: () => find(root, (n) => String(n.props?.class).startsWith("flip-stage")),
        press: (key) => keys.at(-1)({ key, target: null, preventDefault() {} }),
        /** 執行目前排定的動畫影格。 */
        frame: async () => { for (const fn of frames.splice(0)) fn(); await tick(); },
        finishFlip: async () => {
          find(root, (n) => n.props?.onTransitionend).props.onTransitionend({ propertyName: "transform" });
          await tick();
        },
        unmount: () => app.unmount(),
      };
    };
    await run({ ipc, live, doubleRevokes, open, mount });
  } finally {
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
    globals.forEach((name, i) => (before[i] ? Object.defineProperty(globalThis, name, before[i]) : delete globalThis[name]));
    await rm(directory, { recursive: true, force: true });
  }
}
