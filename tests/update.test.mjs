import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { makeRenderer, compileComponent, find, textContent } from "./vue-harness.mjs";

// 真實 store＋假更新器：不連網、不下載、不安裝、不重啟。
const KEY = "mangafolio.skipped-update-version.v1";
const directory = await mkdtemp(new URL("../.update-test-", import.meta.url));
after(() => rm(directory, { recursive: true, force: true }));
await writeFile(`${directory}/tauri.mjs`, `
  export const env = {};
  export const getVersion = async () => env.getVersion();
  export const check = () => env.check();
  export const relaunch = () => env.relaunch();
  export const openUrl = url => env.openUrl(url);
`);
// 書庫、閱讀器與備份只提供狀態與進度儲存，不接觸任何真實資料。
await writeFile(`${directory}/work.mjs`, `
  export const work = {};
  export const useLibraryStore = () => work.library, useReaderStore = () => work.reader, useBackupStore = () => work.backup;
`);
let source = ts.transpileModule(await readFile(new URL("../src/stores/update.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
for (const path of ["@tauri-apps/api/app", "@tauri-apps/plugin-opener", "@tauri-apps/plugin-updater", "@tauri-apps/plugin-process"])
  source = source.replaceAll(`"${path}"`, '"./tauri.mjs"');
for (const path of ["./library", "./reader", "./backup"]) source = source.replaceAll(`"${path}"`, '"./work.mjs"');
await writeFile(`${directory}/update.mjs`, source);
const { useUpdateStore } = await import(pathToFileURL(`${directory}/update.mjs`));
const { env: tauri } = await import(pathToFileURL(`${directory}/tauri.mjs`));
const { work } = await import(pathToFileURL(`${directory}/work.mjs`));
const settle = async () => { await new Promise(setImmediate); await nextTick(); };

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** 模擬一次程式啟動：store 重來、storage 沿用；預設 0.3.2 → 0.4.0。 */
function launch(storage = new Map()) {
  const run = { storage, checks: 0, downloads: 0, relaunches: 0, opened: [], updates: [] };
  run.make = (version = "0.4.0", over = {}) => {
    const update = {
      currentVersion: "0.3.2", version, body: `## v${version}\n- 說明`, closed: 0,
      close: async () => { update.closed++; },
      downloadAndInstall: async (report) => { run.downloads++; await run.onDownload?.(report); },
      ...over,
    };
    run.updates.push(update);
    return update;
  };
  run.onCheck = async () => run.make();
  tauri.check = () => { run.checks++; return run.onCheck(); };
  tauri.relaunch = async () => { run.relaunches++; await run.onRelaunch?.(); };
  tauri.openUrl = async (url) => { run.opened.push(url); await run.onOpen?.(); };
  tauri.getVersion = async () => "0.3.2";
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };
  run.flushes = 0;
  work.library = reactive({ managing: false, importing: false, loading: false, favoritePending: new Set(), screen: "library", error: "", refresh: async () => {} });
  work.backup = reactive({ pending: false, runs: 0, maintain: async () => { work.backup.runs++; } });
  work.reader = reactive({
    loading: false, favoritePending: false, index: 0, progressError: "",
    progressSnapshot: () => ({ id: 1, index: work.reader.index }),
    flushProgress: async () => { run.flushes++; await run.onFlush?.(); },
  });
  setActivePinia(createPinia());
  run.store = useUpdateStore();
  run.silent = () => run.store.checkForUpdates({ silent: true });
  run.manual = () => run.store.checkForUpdates();
  return run;
}
async function boot(storage, version) {
  const run = launch(storage);
  if (version) run.onCheck = async () => run.make(version);
  await run.silent();
  return run;
}

test("startup check prompts for a new version without downloading anything", async () => {
  const run = await boot();
  assert.equal(run.store.dialog, "available");
  assert.deepEqual([run.store.currentVersion, run.store.latestVersion], ["0.3.2", "0.4.0"]);
  assert.match(run.store.releaseNotes, /說明/);
  assert.deepEqual([run.checks, run.downloads, run.relaunches], [1, 0, 0]);
});

test("startup check stays quiet when up to date or failing", async () => {
  for (const onCheck of [async () => null, async () => { throw new Error("offline"); }]) {
    const run = launch();
    run.onCheck = onCheck;
    await run.silent();
    assert.deepEqual([run.store.dialog, run.store.status, run.store.statusMessage, run.store.errorMessage], [null, "idle", "", null]);
  }
});

test("manual check tells up to date, failure and progress apart, then recovers", async () => {
  const run = launch();
  const gate = deferred();
  run.onCheck = () => gate.promise;
  const pending = run.manual();
  assert.equal(run.store.status, "checking");
  assert.match(run.store.statusMessage, /檢查更新中/);
  gate.resolve(null);
  await pending;
  assert.deepEqual([run.store.status, run.store.dialog], ["uptodate", null]);
  assert.match(run.store.statusMessage, /最新版本/);

  run.onCheck = async () => { throw new Error("offline"); };
  await run.manual();
  assert.deepEqual([run.store.status, run.store.dialog, run.store.errorMessage], ["error", "error", "offline"]);
  run.store.dismiss();
  assert.equal(run.store.dialog, null);
  assert.equal(run.storage.size, 0);

  run.onCheck = async () => run.make();
  await run.manual();
  assert.deepEqual([run.store.status, run.store.dialog, run.store.errorMessage], ["available", "available", null]);
});

test("skipping silences only that version across restarts; manual checks ignore it", async () => {
  const first = await boot();
  first.store.skipVersion();
  assert.equal(first.store.dialog, null);
  assert.equal(first.updates[0].closed, 1);
  assert.deepEqual([...first.storage], [[KEY, "0.4.0"]]);

  const again = await boot(first.storage);
  assert.deepEqual([again.store.dialog, again.store.status, again.updates[0].closed], [null, "idle", 1]);
  await again.manual();
  assert.equal(again.store.dialog, "available");
  assert.equal((await boot(first.storage)).store.dialog, null, "looking without choosing keeps the skip");
  assert.equal((await boot(first.storage, "0.5.0")).store.dialog, "available");
});

test("remind later restores reminders for the same version and keeps other records", async () => {
  for (const action of ["remindLater", "dismiss"]) {
    const run = launch(new Map([[KEY, "0.4.0"]]));
    await run.manual();
    run.store[action]();
    assert.equal(run.storage.size, 0);
    assert.equal(run.updates[0].closed, 1);
    assert.equal((await boot(run.storage)).store.dialog, "available");

    const other = await boot(new Map([[KEY, "0.5.0"]]));
    other.store[action]();
    assert.equal(other.storage.get(KEY), "0.5.0");

    // 關閉後才送達的操作不得改寫選擇
    const late = await boot();
    late.store.skipVersion();
    late.store[action]();
    assert.equal(late.storage.get(KEY), "0.4.0");
    late.storage.clear();
    late.store.skipVersion();
    await late.store.installUpdate();
    assert.deepEqual([late.storage.size, late.downloads], [0, 0]);
  }
});

test("storage failures keep the dialog usable and never block reminders", async () => {
  const run = launch();
  globalThis.localStorage = new Proxy({}, { get() { throw new Error("denied"); } });
  await run.silent();
  assert.equal(run.store.dialog, "available");
  run.store.skipVersion();
  assert.deepEqual([run.store.dialog, run.store.skipFailed], ["available", true]);
  run.store.remindLater();
  assert.deepEqual([run.store.dialog, run.store.skipFailed, run.store.remindFailed], ["available", false, true]);
  run.store.remindLater();
  assert.equal(run.store.dialog, null);
  await run.manual();
  assert.deepEqual([run.store.dialog, run.store.skipFailed], ["available", false]);
});

test("repeated checks share one request and a manual check wins over the startup one", async () => {
  const run = launch();
  const startup = deferred(), manual = deferred();
  const gates = [startup, manual];
  run.onCheck = () => gates.shift().promise;
  const a = run.silent(), b = run.manual(), c = run.manual(), d = run.silent();
  assert.equal(run.checks, 2);
  manual.resolve(run.make("0.5.0"));
  await Promise.all([b, c, d]);
  assert.deepEqual([run.store.dialog, run.store.latestVersion], ["available", "0.5.0"]);
  const stale = run.make("0.4.0");
  startup.resolve(stale);
  await a;
  assert.deepEqual([run.store.latestVersion, stale.closed, run.updates[0].closed], ["0.5.0", 1, 0]);

  run.store.remindLater();
  await run.silent();
  assert.deepEqual([run.checks, run.store.dialog], [2, null], "a startup check never reopens after a manual one");
});

test("a late startup failure cannot hide the manual result", async () => {
  const run = launch();
  const startup = deferred();
  run.onCheck = () => startup.promise;
  const a = run.silent();
  run.onCheck = async () => null;
  await run.manual();
  startup.reject(new Error("late"));
  await a;
  assert.deepEqual([run.store.status, run.store.errorMessage], ["uptodate", null]);
});

test("installing reports progress, runs once and cannot be dismissed", async () => {
  const run = await boot();
  const gate = deferred();
  let report;
  run.onDownload = (callback) => { report = callback; return gate.promise; };
  const first = run.store.installUpdate();
  const second = run.store.installUpdate();
  await settle();
  assert.deepEqual([run.downloads, run.store.installing, run.store.downloadProgress], [1, true, null]);
  report({ event: "Started", data: { contentLength: 200 } });
  assert.equal(run.store.downloadProgress, 0);
  report({ event: "Progress", data: { chunkLength: 50 } });
  assert.equal(run.store.downloadProgress, 25);
  report({ event: "Progress", data: { chunkLength: 500 } });
  assert.equal(run.store.downloadProgress, 100);
  run.store.dismiss();
  run.store.remindLater();
  run.store.skipVersion();
  await run.manual();
  assert.deepEqual([run.store.dialog, run.storage.size, run.checks, run.updates[0].closed], ["available", 0, 1, 0]);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual([run.downloads, run.relaunches, run.store.installPhase], [1, 1, "restarting"]);
});

test("unknown download size stays indeterminate until finished", async () => {
  const run = await boot();
  const seen = [];
  run.onDownload = async (report) => {
    for (const event of [{ event: "Started", data: {} }, { event: "Progress", data: { chunkLength: 9 } }, { event: "Finished" }]) {
      report(event);
      seen.push(run.store.downloadProgress);
    }
  };
  await run.store.installUpdate();
  assert.deepEqual(seen, [null, null, 100]);
});

test("a failed install can be retried and ignores events from the failed attempt", async () => {
  const run = await boot();
  let stale;
  run.onDownload = async (report) => {
    stale = report;
    report({ event: "Started", data: { contentLength: 10 } });
    throw "signature mismatch";
  };
  await run.store.installUpdate();
  assert.deepEqual([run.store.dialog, run.store.installPhase, run.store.installing, run.relaunches], ["available", "failed", false, 0]);
  assert.match(run.store.installError, /更新失敗：signature mismatch/);

  run.onDownload = async () => {
    assert.deepEqual([run.store.installError, run.store.downloadProgress], [null, null]);
    stale({ event: "Finished" });
    assert.equal(run.store.downloadProgress, null);
  };
  await run.store.installUpdate();
  assert.deepEqual([run.downloads, run.relaunches], [2, 1]);
});

test("a failed relaunch is retried without installing twice", async () => {
  const run = await boot();
  run.onRelaunch = async () => { throw new Error("busy"); };
  await run.store.installUpdate();
  run.onRelaunch = undefined;
  await run.store.installUpdate();
  assert.deepEqual([run.downloads, run.relaunches], [1, 2]);
});

test("a failed relaunch explains that the update is already installed", async () => {
  const run = await boot();
  run.onRelaunch = async () => { throw new Error("busy"); };
  await run.store.installUpdate();
  assert.equal(run.store.installPhase, "failed");
  assert.match(run.store.installError, /已安裝，但重新啟動失敗：busy/);
});

const activities = {
  backup: [(on) => { work.backup.pending = on; }, /備份/],
  importing: [(on) => { work.library.importing = on; }, /匯入/],
  managing: [(on) => { work.library.managing = on; }, /書庫作業/],
  "opening a book": [(on) => { work.reader.loading = on; }, /開啟作品/],
  "loading the library": [(on) => { work.library.loading = on; }, /讀取書庫/],
  "saving a favorite": [(on) => { work.reader.favoritePending = on; }, /收藏/],
  "saving a card favorite": [(on) => { on ? work.library.favoritePending.add(1) : work.library.favoritePending.clear(); }, /收藏/],
};
for (const [name, [toggle, message]] of Object.entries(activities))
  test(`installing waits for the user while ${name}`, async () => {
    const run = await boot();
    toggle(true);
    await run.store.installUpdate();
    assert.deepEqual([run.downloads, run.relaunches, run.store.dialog, run.store.installing], [0, 0, "available", false]);
    assert.match(run.store.installBlocked, message);
    toggle(false);
    await settle();
    assert.equal(run.downloads, 0, "never installs by itself once the work ends");
    await Promise.all([run.store.installUpdate(), run.store.installUpdate()]);
    assert.deepEqual([run.downloads, run.relaunches, run.store.installBlocked], [1, 1, null]);
  });

test("a blocked update can still be postponed or skipped", async () => {
  for (const action of ["remindLater", "skipVersion", "dismiss"]) {
    const run = await boot();
    work.backup.pending = true;
    await run.store.installUpdate();
    run.store[action]();
    assert.deepEqual([run.store.dialog, run.store.installBlocked, run.downloads], [null, null, 0]);
  }
});

test("installing waits for reading progress and stops when it cannot be saved", async () => {
  const run = await boot();
  const gate = deferred();
  run.onFlush = () => gate.promise;
  const first = run.store.installUpdate(), second = run.store.installUpdate();
  await settle();
  assert.deepEqual([run.flushes, run.downloads, run.store.installPhase, run.store.installing], [1, 0, "preparing", true]);
  run.store.dismiss(); run.store.skipVersion();
  assert.equal(run.store.dialog, "available");
  gate.reject(new Error("disk full"));
  await Promise.all([first, second]);
  assert.deepEqual([run.downloads, run.store.installing, run.store.installPhase], [0, false, "idle"]);
  assert.match(run.store.installBlocked, /閱讀進度.*disk full/s);
  run.onFlush = undefined;
  await run.store.installUpdate();
  assert.deepEqual([run.downloads, run.relaunches], [1, 1]);
});

test("work or page changes during the progress save are noticed before installing", async () => {
  const run = await boot();
  run.onFlush = async () => { work.backup.pending = true; };
  await run.store.installUpdate();
  assert.equal(run.downloads, 0);
  assert.match(run.store.installBlocked, /備份/);

  work.backup.pending = false;
  run.flushes = 0;
  run.onFlush = async () => { if (run.flushes === 1) work.reader.index = 7; };
  await run.store.installUpdate();
  assert.deepEqual([run.flushes >= 2, run.downloads], [true, 1], "the page reached while saving is saved too");
});

test("nothing is sent when work starts at any moment after the progress save", async () => {
  for (let depth = 0; depth < 10; depth++) {
    const run = await boot();
    const sentWhileBusy = [];
    run.onFlush = async () => {
      void (async () => { for (let i = 0; i < depth; i++) await null; work.backup.pending = true; })();
    };
    run.onDownload = async () => { sentWhileBusy.push(work.backup.pending); };
    await run.store.installUpdate();
    assert.ok(!sentWhileBusy.includes(true), `depth ${depth}`);
  }
});

test("relaunching is guarded too and never installs again", async () => {
  const run = await boot();
  run.onDownload = async () => { work.library.importing = true; };
  await run.store.installUpdate();
  assert.deepEqual([run.downloads, run.relaunches, run.store.installPhase], [1, 0, "failed"]);
  assert.match(run.store.installError, /已安裝/);
  assert.match(run.store.installBlocked, /匯入/);
  await run.store.installUpdate();
  assert.deepEqual([run.downloads, run.relaunches], [1, 0]);
  assert.match(run.store.installError, /已安裝/, "the reason for retrying stays visible");
  work.library.importing = false;
  run.onRelaunch = async () => { throw new Error("busy"); };
  await run.store.installUpdate();
  run.onRelaunch = undefined;
  await run.store.installUpdate();
  assert.deepEqual([run.downloads, run.relaunches], [1, 2]);
});

/** 個別操作可失敗的儲存區；fail 列出會丟錯的方法。 */
function flakyStorage(storage, fail) {
  const plain = globalThis.localStorage;
  globalThis.localStorage = Object.fromEntries(["getItem", "setItem", "removeItem"].map((method) => [method, (...args) => {
    if (fail.includes(method)) throw new Error(`${method} denied`);
    return plain[method](...args);
  }]));
}
for (const action of ["remindLater", "dismiss"]) {
  test(`${action} restores reminders even when the record cannot be deleted`, async () => {
    const run = launch(new Map([[KEY, "0.4.0"]]));
    await run.manual();
    flakyStorage(run.storage, ["removeItem"]);
    run.store[action]();
    assert.equal(run.store.dialog, null);
    assert.equal((await boot(run.storage)).store.dialog, "available");
  });

  test(`${action} explains when reminders cannot be restored and can still be closed`, async () => {
    for (const fail of [["removeItem", "setItem"], ["getItem"], ["getItem", "removeItem"], ["getItem", "setItem"], ["getItem", "setItem", "removeItem"]]) {
      const run = launch(new Map([[KEY, "0.4.0"]]));
      await run.manual();
      flakyStorage(run.storage, fail);
      run.store[action]();
      assert.deepEqual([run.store.dialog, run.store.remindFailed], ["available", true], fail.join());
      assert.equal(run.storage.get(KEY), "0.4.0");
      run.store[action]();
      assert.equal(run.store.dialog, null, "the second attempt always leaves");
      await run.manual();
      assert.deepEqual([run.store.dialog, run.store.remindFailed], ["available", false]);
    }
  });
}

test("reminder recovery never touches another version's record", async () => {
  for (const fail of [[], ["removeItem"], ["setItem"], ["getItem"], ["removeItem", "setItem"]]) {
    const run = await boot(new Map([[KEY, "0.5.0"]]));
    flakyStorage(run.storage, fail);
    run.store.remindLater();
    run.store.remindLater();
    assert.deepEqual([run.storage.get(KEY), run.store.dialog], ["0.5.0", null], fail.join());
  }
});

test("the reminder warning clears once storage works again", async () => {
  const run = launch(new Map([[KEY, "0.4.0"]]));
  await run.manual();
  const plain = globalThis.localStorage;
  flakyStorage(run.storage, ["removeItem", "setItem"]);
  run.store.remindLater();
  globalThis.localStorage = plain;
  run.store.remindLater();
  assert.deepEqual([run.store.dialog, run.storage.has(KEY)], [null, false]);
});

test("scheduled backups stay out of the way while an update is being installed", async () => {
  const previous = Object.fromEntries(["matchMedia", "setInterval", "clearInterval"].map((name) => [name, globalThis[name]]));
  const run = launch();
  let tick, close, app;
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  await writeFile(`${directory}/app-stubs.mjs`, `
    export const hooks = {};
    export const getCurrentWindow = () => ({ onCloseRequested: async (handler) => { hooks.close = handler; return () => {}; }, destroy: async () => { hooks.destroyed = (hooks.destroyed ?? 0) + 1; } });
    export const useAppearanceStore = () => ({ settings: {}, load() {}, apply() {} });
    export default { render: () => null };
  `);
  try {
    const replacements = { "./stores/update": "./update.mjs", "@tauri-apps/api/window": "./app-stubs.mjs", "./stores/appearance": "./app-stubs.mjs" };
    for (const name of ["library", "reader", "backup"]) replacements[`./stores/${name}`] = "./work.mjs";
    for (const name of ["LibraryView", "Toolbar", "ImmersiveReader", "ReaderActions", "ReaderView", "PageScrubber", "UpdateDialog"])
      replacements[`./components/${name}.vue`] = "./app-stubs.mjs";
    const App = await compileComponent(directory, "../App", replacements);
    const { hooks } = await import(pathToFileURL(`${directory}/app-stubs.mjs`));
    globalThis.setInterval = (callback) => { tick = callback; return 1; };
    globalThis.clearInterval = () => {};
    app = makeRenderer().createApp(App);
    app.mount({ children: [] });
    globalThis.setInterval = previous.setInterval;
    await settle();
    close = hooks.close;
    assert.deepEqual([work.backup.runs, run.store.dialog], [1, "available"]);

    const flush = deferred(), download = deferred();
    run.onFlush = () => flush.promise;
    run.onDownload = () => download.promise;
    const install = run.store.installUpdate();
    tick();
    assert.equal(work.backup.runs, 1, "not while preparing");
    flush.resolve(); await settle();
    assert.equal(run.downloads, 1);
    tick();
    assert.equal(work.backup.runs, 1, "not while installing");
    download.reject(new Error("offline")); await install;
    tick();
    assert.equal(work.backup.runs, 2, "resumes after a failure");

    work.backup.pending = true;
    await close({ preventDefault() {} });
    assert.equal(hooks.destroyed, undefined, "normal closing keeps its own guard");
    work.backup.pending = false;
    work.library.managing = true; // 主目錄寫入也以此表示
    await close({ preventDefault() {} });
    tick();
    assert.deepEqual([hooks.destroyed, work.backup.runs], [undefined, 2]);
    work.library.managing = false;
    await close({ preventDefault() {} });
    assert.equal(hooks.destroyed, 1);
  } finally {
    app?.unmount();
    Object.assign(globalThis, previous);
  }
});

/** 掛載真實的設定或匯入面板；來源 API 可延遲，不接觸任何真實主目錄。 */
async function mountPanel(name, props) {
  const run = await boot();
  const previousDocument = globalThis.document;
  globalThis.document = { activeElement: null, querySelector: () => null };
  await writeFile(`${directory}/media.mjs`, `
    export const media = {};
    export const listRoots = async () => ["X:/isolated", "Y:/isolated"];
    export const pickFolders = async () => ["X:/isolated"], pickMediaFiles = async () => [], cancelScan = async () => {};
    export const scanSources = async () => ({ items: [{ path: "X:/isolated/a", title: "a", format: "folder", selected: true, existing: false, warning: "" }], issues: [], canceled: false, truncated: false });
    export const forgetRoot = (path) => media.write("forget", path), rememberRoots = (paths) => media.write("remember", paths);
    export const displayPath = (path) => path;
    export default { render: () => null };
  `);
  const { media } = await import(pathToFileURL(`${directory}/media.mjs`));
  const writes = [];
  media.write = (...call) => { const gate = deferred(); writes.push(Object.assign(gate, { call })); return gate.promise; };
  Object.assign(work.library, {
    importNotice: "", importProgress: { completed: 0, total: 0 }, cancelImport() {}, adds: 0,
    notifySuccess(message) { work.library.importNotice = message; },
    // 與真實 store 相同：忙碌時不執行，結束時只清除自己的狀態
    async add() {
      if (work.library.importing || work.library.managing) return;
      work.library.adds++;
      work.library.importing = true;
      try { await run.onAdd?.(); } finally { work.library.importing = false; }
    },
  });
  const replacements = { "../stores/update": "./update.mjs", "../api/media": "./media.mjs", "../lib/library": "./media.mjs" };
  for (const store of ["library", "reader", "backup"]) replacements[`../stores/${store}`] = "./work.mjs";
  for (const child of ["AppearanceSettings", "TagManager", "BackupPanel", "LibraryGuide"]) replacements[`./${child}.vue`] = "./media.mjs";
  const Panel = await compileComponent(directory, name, replacements);
  const root = { children: [] };
  let closes = 0;
  const app = makeRenderer().createApp(Panel, { ...props, onClose: () => closes++ });
  app.mount(root);
  await settle();
  return {
    run, root, writes, closes: () => closes,
    button: (label) => find(root, (node) => node.type === "button" && textContent(node).startsWith(label)),
    unmount() { app.unmount(); globalThis.document = previousDocument; },
  };
}

const rootWrites = {
  "forgetting a source in settings": {
    open: async () => {
      const panel = await mountPanel("SettingsDialog");
      panel.button("書庫來源").props.onClick(); await settle();
      return panel;
    },
    action: "忘記主目錄", failure: () => /無法忘記主目錄.*離線/,
  },
  "forgetting a source while rescanning": {
    open: () => mountPanel("ImportPanel", { mode: "rescan" }),
    action: "忘記此主目錄", failure: () => /離線/,
  },
  "remembering sources after an import": {
    open: () => mountPanel("ImportPanel", { mode: "roots" }),
    action: "匯入所選", closes: true,
  },
};
for (const [name, { open, action, failure, closes }] of Object.entries(rootWrites)) {
  test(`updates wait while ${name}`, async () => {
    const panel = await open();
    const { run, root, writes, button } = panel;
    const busy = () => [work.library.managing, work.library.importing];
    try {
      for (const outcome of ["fail", "succeed"]) {
        writes.length = 0; run.downloads = run.relaunches = 0;
        const press = button(action).props.onClick;
        press(); press(); await settle();
        assert.equal(writes.length, 1, "repeated presses share one write");
        assert.equal(work.library.managing, true);
        await run.store.installUpdate();
        assert.deepEqual([run.downloads, run.relaunches], [0, 0], outcome);
        assert.match(run.store.installBlocked, /書庫作業/);
        press(); await settle();
        assert.deepEqual([writes.length, work.library.managing], [1, true], "a repeated press never releases it early");

        outcome === "fail" ? writes[0].reject(new Error("離線")) : writes[0].resolve();
        await settle();
        assert.deepEqual(busy(), [false, false], "released after both outcomes");
        assert.equal(run.downloads, 0, "never installs by itself");
        if (closes) {
          assert.equal(panel.closes(), outcome === "fail" ? 1 : 2);
          if (outcome === "fail") assert.match(work.library.importNotice, /作品已匯入，但無法記住主目錄.*離線/);
        } else if (outcome === "fail") assert.match(textContent(root), failure());
        else assert.doesNotMatch(textContent(root), /離線/, "a successful retry clears the error");
      }
      await Promise.all([run.store.installUpdate(), run.store.installUpdate()]);
      assert.deepEqual([run.downloads, run.relaunches], [1, 1]);
    } finally { panel.unmount(); }
  });

  test(`relaunching waits while ${name}`, async () => {
    const panel = await open();
    const { run, writes, button } = panel;
    try {
      run.onDownload = async () => { button(action).props.onClick(); await settle(); };
      await run.store.installUpdate();
      assert.deepEqual([writes.length, run.downloads, run.relaunches, run.store.installPhase], [1, 1, 0, "failed"]);
      writes[0].resolve(); await settle();
      await run.store.installUpdate();
      assert.deepEqual([run.downloads, run.relaunches], [1, 1]);
    } finally { panel.unmount(); }
  });

  test(`${name} never takes over work that is already running`, async () => {
    const panel = await open();
    const { writes, button } = panel;
    try {
      const press = button(action).props.onClick;
      for (const flag of ["managing", "importing"]) {
        work.library[flag] = true;
        press(); await settle();
        assert.deepEqual([writes.length, work.library.adds, work.library[flag]], [0, 0, true], flag);
        work.library[flag] = false;
      }
    } finally { panel.unmount(); }
  });
}

test("no gap opens between importing and remembering the sources", async () => {
  for (let depth = 0; depth < 12; depth++) {
    const panel = await mountPanel("ImportPanel", { mode: "roots" });
    const { run, writes, button } = panel;
    try {
      const adding = deferred();
      run.onAdd = () => adding.promise;
      button("匯入所選").props.onClick(); await settle();
      adding.resolve();
      for (let i = 0; i < depth; i++) await null;
      await run.store.installUpdate(); await settle();
      assert.deepEqual([writes.length, run.downloads], [1, 0], `depth ${depth}`);
      writes[0].resolve(); await settle();
      assert.equal(work.library.managing, false);
    } finally { panel.unmount(); }
  }
});

test("a failed import releases the library and skips remembering", async () => {
  const panel = await mountPanel("ImportPanel", { mode: "roots" });
  const { run, root, writes, button } = panel;
  try {
    run.onAdd = async () => { work.library.error = "匯入失敗"; };
    await button("匯入所選").props.onClick(); await settle();
    assert.deepEqual([writes.length, panel.closes(), work.library.managing, work.library.importing], [0, 0, false, false]);
    assert.match(textContent(root), /匯入失敗/);
  } finally { panel.unmount(); }
});

test("the release page fallback reports when it cannot be opened", async () => {
  const run = await boot();
  await run.store.openReleasePage();
  assert.deepEqual([run.opened, run.store.releasePageError], [["https://github.com/Racious/MangaFolio/releases/latest"], null]);
  run.onOpen = async () => { throw new Error("no browser"); };
  await run.store.openReleasePage();
  assert.match(run.store.releasePageError, /no browser/);
});

test("the dialog opens modally, runs each choice once and shows notes as text", async () => {
  const previous = { document: globalThis.document, Element: globalThis.Element };
  const listeners = {};
  globalThis.Element = class {};
  globalThis.document = {
    addEventListener: (type, listener) => { listeners[type] = listener; },
    removeEventListener: (type) => { delete listeners[type]; },
  };
  const press = (repeat = false) => {
    const event = { key: "Escape", repeat, stopped: 0, preventDefault() {}, stopImmediatePropagation() { event.stopped++; } };
    listeners.keydown(event);
    return event.stopped === 1;
  };
  let app;
  try {
    const Dialog = await compileComponent(directory, "UpdateDialog", {
      "../stores/update": "./update.mjs", "../lib/updateNotes": "../src/lib/updateNotes.ts",
    });
    const run = launch(), root = { children: [] };
    run.onCheck = async () => run.make("0.4.0", { body: "- <img src=x onerror=alert(1)>" });
    app = makeRenderer().createApp(Dialog);
    app.mount(root);
    const dialog = find(root, (node) => node.type === "dialog");
    const button = (label) => find(root, (node) => node.type === "button" && textContent(node).trim() === label);
    assert.ok(!dialog.open);
    assert.equal(press(), false, "a closed dialog leaves Escape to others");

    await run.silent(); await nextTick();
    assert.deepEqual([dialog.open, dialog.modal], [true, true]);
    assert.match(textContent(root), /目前版本v0\.3\.2.*最新版本v0\.4\.0.*<img src=x onerror=alert\(1\)>/s);
    assert.equal(find(root, (node) => node.type === "img"), undefined);

    assert.equal(press(), true); await nextTick();
    assert.equal(dialog.open, false);
    assert.equal(press(true), true, "a held Escape must not reach the layer below");
    listeners.keyup({ key: "Escape" });
    assert.equal(press(), false);

    await run.manual(); await nextTick();
    button("不再提醒此版本").props.onClick(); await nextTick();
    assert.deepEqual([dialog.open, run.storage.get(KEY)], [false, "0.4.0"]);
    await run.manual(); await nextTick();
    button("下次啟動再提醒").props.onClick(); await nextTick();
    assert.deepEqual([dialog.open, run.storage.size], [false, 0]);

    run.onCheck = async () => run.make("0.4.0", { body: "" });
    await run.manual(); await nextTick();
    assert.match(textContent(root), /此版本未提供更新說明/);
    const gate = deferred();
    run.onDownload = () => gate.promise;
    button("立即更新").props.onClick(); await settle();
    for (const label of ["更新中…", "下次啟動再提醒", "不再提醒此版本"]) assert.equal(button(label).props.disabled, true);
    assert.equal(press(), true, "Escape is swallowed while installing");
    dialog.close(); dialog.props.onClose();
    assert.equal(dialog.open, true, "a native close while installing reopens the dialog");
    gate.reject(new Error("broken")); await settle();
    assert.match(textContent(root), /更新失敗：broken/);
    assert.ok(button("重試") && button("前往下載頁"));
    dialog.props.onCancel({ preventDefault() {} }); await nextTick();
    assert.equal(dialog.open, false);

    run.onDownload = undefined;
    await run.manual(); await nextTick();
    work.backup.pending = true;
    button("立即更新").props.onClick(); await settle();
    assert.match(textContent(root), /正在備份/);
    assert.ok(!button("立即更新").props.disabled && !button("下次啟動再提醒").props.disabled);
    run.storage.set(KEY, "0.4.0");
    flakyStorage(run.storage, ["removeItem", "setItem"]);
    assert.equal(press(), true); await nextTick();
    assert.equal(dialog.open, true);
    assert.match(textContent(root), /可能仍會略過此版本.*檢查更新/s);
    press(); await nextTick();
    assert.equal(dialog.open, false);

    run.onCheck = async () => { throw new Error("offline"); };
    await run.manual(); await nextTick();
    assert.match(textContent(root), /檢查更新失敗.*offline/s);
    button("前往下載頁").props.onClick(); button("關閉").props.onClick(); await nextTick();
    assert.deepEqual([dialog.open, run.opened.length, run.downloads, run.relaunches], [false, 1, 1, 0]);
  } finally {
    app?.unmount();
    Object.assign(globalThis, previous);
  }
});
