import { test } from "node:test";
import assert from "node:assert/strict";
import { nextTick } from "vue";
import { createLibraryHarness } from "./library-harness.mjs";
import { makeRenderer, compileComponent, find, textContent } from "./vue-harness.mjs";

const book = (id, extra = {}) => ({ id, title: `書${id}`, path: `D:/${id}.cbz`, format: "cbz", available: false, sourcePending: true, favorite: false, tags: [], series: "", volume: "", notes: "", readingStatus: "unread", lastReadAt: null, pageCount: 9, lastIndex: 0, ...extra });
const settle = async () => { for (let i = 0; i < 12; i++) { await nextTick(); await new Promise(setImmediate); } };
// 每次來源確認都停在這裡，由測試決定何時、以什麼結果放行
const gated = ipc => {
  const requests = [];
  ipc.options.check = ids => new Promise((resolve, reject) => requests.push({
    ids, resolve, reject, answer: (missing = [], path = id => `D:/${id}.cbz`) => resolve(ids.map(id => ({ id, path: path(id), available: !missing.includes(id) }))),
  }));
  return requests;
};
const range = (count, extra) => Array.from({ length: count }, (_, i) => book(i + 1, extra));

test("batches stay bounded at every size and finish with exact missing results", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    for (const count of [0, 1, 63, 64, 65, 1000]) {
      library.books = [];
      const requests = gated(ipc);
      ipc.options.list = async () => range(count);
      await library.refresh(); await settle();
      assert.equal(library.loading, false); assert.equal(library.books.length, count);
      assert.equal(library.checkingSources, count > 0);
      assert.ok(library.books.every(b => b.available && b.sourcePending), "unconfirmed is never shown as missing");
      for (let done = 0; done < requests.length; done++) {
        assert.ok(requests.length - done <= 2, "at most two batches at once");
        requests[done].answer(requests[done].ids.filter(id => id % 3 === 0)); await settle();
      }
      assert.equal(requests.length, Math.ceil(count / 64));
      assert.ok(requests.every(r => r.ids.length <= 64));
      assert.deepEqual(requests.flatMap(r => r.ids), library.books.map(b => b.id), "each source is asked for once");
      assert.equal(library.checkingSources, false); assert.equal(library.pendingSources, 0);
      library.filter = "missing";
      assert.deepEqual(library.visibleBooks.map(b => b.id).sort((a, b) => a - b), range(count).map(b => b.id).filter(id => id % 3 === 0));
      library.filter = "all";
    }
  } finally { await cleanup(); }
});

test("late, relinked, deleted and overlapping results never reach the wrong book", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    const requests = gated(ipc);
    ipc.options.list = async () => range(3);
    await library.refresh(); await settle();
    // 確認途中：1 重新連結、2 刪除、3 更新收藏與進度
    ipc.options.list = async () => [book(1, { path: "E:/new.cbz" }), book(3, { favorite: true, lastIndex: 7, tags: ["新"] })];
    await library.refresh(); await settle();
    requests[0].answer([1, 2, 3]); await settle();
    assert.deepEqual(library.books.map(b => [b.id, b.available, b.sourcePending]), [[1, true, true], [3, true, true]]);
    requests[1].answer([3], id => id === 1 ? "D:/1.cbz" : "D:/3.cbz"); await settle();
    const [first, third] = library.books;
    assert.deepEqual([first.available, first.sourcePending], [true, true], "a result for the old source is ignored");
    assert.deepEqual([third.available, third.favorite, third.lastIndex, third.tags], [false, true, 7, ["新"]]);
    // 重新整理時沿用同一來源的上次狀態，不閃回可用
    ipc.options.list = async () => [book(1, { path: "E:/new.cbz" }), book(3)];
    await library.refresh(); await settle();
    assert.equal(library.books[1].available, false);
    requests[2].answer([], id => id === 1 ? "E:/new.cbz" : "D:/3.cbz"); await settle();
    assert.ok(library.books.every(b => b.available && !b.sourcePending), "a source that comes back recovers");
    // 較舊的清單較晚回來，不得蓋掉較新的
    const lists = []; ipc.options.list = () => new Promise(resolve => lists.push(resolve));
    const older = library.refresh(), newer = library.refresh();
    lists[1]([book(9)]); await newer; lists[0]([book(1)]); await older; await settle();
    assert.deepEqual(library.books.map(b => b.id), [9]);
    requests.at(-1).answer(); await settle();
  } finally { await cleanup(); }
});

test("slow old checks never pile up, and a failed batch can be retried", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    const requests = gated(ipc);
    ipc.options.list = async () => range(130);
    for (let i = 0; i < 5; i++) { await library.refresh(); await settle(); }
    assert.equal(requests.length, 2, "five refreshes still share two slots");
    requests[0].answer(); requests[1].answer(); await settle();
    assert.equal(requests.length, 4);
    requests[2].reject(new Error("offline")); requests[3].answer([65]); await settle();
    requests[4].answer(); await settle();
    assert.equal(requests.length, 5); assert.equal(library.checkingSources, false);
    assert.equal(library.pendingSources, 64); assert.equal(library.error, "");
    assert.deepEqual(library.books.filter(b => !b.available).map(b => b.id), [65], "a failed check is not a missing source");
    void library.checkSources(); await settle();
    assert.equal(requests.at(-1).ids.length, 64, "only the failed batch is asked again");
    requests.at(-1).answer([2]); await settle();
    assert.equal(library.pendingSources, 0);
    assert.deepEqual(library.books.filter(b => !b.available).map(b => b.id), [2, 65]);
    // 單筆確認：不等待其他批次
    library.books = [book(5, { available: true })];
    const single = library.confirmSource(5); await settle(); requests.at(-1).answer([5]); await single;
    assert.deepEqual([library.books[0].available, library.books[0].sourcePending], [false, false]);
    const count = requests.length; await library.confirmSource(5); assert.equal(requests.length, count);
  } finally { await cleanup(); }
});

test("a single check never outruns or outlives the list it belongs to", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    const requests = gated(ipc);
    ipc.options.list = async () => [book(1), book(2)];
    // 舊代的回應（含單筆）晚於新代，同 ID 同路徑也不得採用
    await library.refresh(); await settle();
    let confirmed = false; void library.confirmSource(1).then(() => { confirmed = true; }); await settle();
    assert.equal(requests.length, 1, "a source already being checked is not asked for twice");
    ipc.options.list = async () => [book(1, { favorite: true, lastIndex: 5, tags: ["新"] }), book(2)];
    await library.refresh(); await settle();
    assert.equal(requests.length, 2); assert.equal(confirmed, false, "it waits for the current list instead");
    requests[1].answer(); await settle(); assert.equal(confirmed, true);
    requests[0].answer([1, 2]); await settle();
    assert.deepEqual(library.books.map(b => [b.available, b.sourcePending]), [[true, false], [true, false]]);
    assert.deepEqual([library.books[0].favorite, library.books[0].lastIndex, library.books[0].tags], [true, 5, ["新"]]);
    // 反序：舊代先回，同樣不採用
    await library.refresh(); await library.refresh(); await settle();
    requests[2].answer([1]); await settle(); assert.equal(library.books[0].sourcePending, true);
    requests[3].answer([2]); await settle(); assert.deepEqual(library.books.map(b => b.available), [true, false]);
    // 確認途中書被刪除：等待者仍會結束
    await library.refresh(); await settle(); const gone = library.confirmSource(2);
    ipc.options.list = async () => [book(1)]; await library.refresh(); await gone;
    requests.at(-2).answer([1, 2]); requests.at(-1).answer(); await settle();
    assert.deepEqual(library.books.map(b => [b.id, b.available]), [[1, true]]); assert.equal(library.checkingSources, false);
  } finally { await cleanup(); }
});

test("batches, singles, refreshes and retries share two slots, and a single goes first", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    const requests = gated(ipc); let done = 0;
    const live = () => { assert.ok(requests.length - done <= 2, "at most two requests in flight"); };
    const answer = async (index, missing) => { requests[index].answer(missing); done++; await settle(); live(); };
    ipc.options.list = async () => range(300);
    await library.refresh(); void library.checkSources(); void library.confirmSource(300); void library.confirmSource(300); await settle(); live();
    await answer(0);
    assert.deepEqual(requests[2].ids, [300], "the single check goes ahead of queued batches");
    await answer(2, [300]);
    for (let i = 0; i < 3; i++) { await library.refresh(); void library.confirmSource(200); await settle(); live(); }
    await answer(1); await answer(3);
    for (let i = 4; i < requests.length; i++) await answer(i);
    const current = requests.slice(4).flatMap(r => r.ids);
    assert.deepEqual([...current].sort((a, b) => a - b), range(300).map(b => b.id), "every source is asked for exactly once");
    assert.equal(library.pendingSources, 0); assert.equal(library.checkingSources, false);
  } finally { await cleanup(); }
});

test("each list is indexed once however many batches it takes", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    for (const [count, batches] of [[1000, 16], [5000, 79]]) {
      let reads = 0, sent = 0;
      ipc.options.check = async ids => { sent++; return ids.map(id => ({ id, path: `D:/${id}.cbz`, available: true })); };
      library.books = range(count).map(entry => Object.defineProperty(entry, "id", { enumerable: true, configurable: true, get: (id => () => (reads++, id))(entry.id) }));
      await library.checkSources();
      assert.equal(sent, batches); assert.equal(reads, count); assert.equal(library.pendingSources, 0);
    }
  } finally { await cleanup(); }
});

test("overlapping refreshes keep loading and errors with the request that owns them", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    gated(ipc); let lists; ipc.options.list = () => new Promise((ok, no) => lists.push({ ok, no }));
    // steps：[第幾次, 成功?]；後兩項為每一步之後的 loading 與最後的 error
    const cases = [
      [[true, true], [[0, true], [1, true]], [true, false], ""],
      [[true, true], [[1, true], [0, true]], [true, false], ""],
      [[true, true], [[1, true], [0, false]], [true, false], ""],
      [[true, true], [[0, false], [1, true]], [true, false], ""],
      [[true, true], [[1, false], [0, true]], [true, false], "Error: fail 1"],
      [[true, true], [[1, false], [0, false]], [true, false], "Error: fail 1"],
      [[true, true], [[0, false], [1, false]], [true, false], "Error: fail 1"],
      [[true, false], [[1, true], [0, false]], [true, false], ""],
      [[true, false], [[0, true], [1, false]], [false, false], "Error: fail 1"],
      [[false, true], [[0, true], [1, true]], [true, false], ""],
      [[false, true], [[1, true], [0, false]], [false, false], ""],
      [[false], [[0, false]], [false], "Error: fail 0"],
      [[true], [[0, false]], [false], "Error: fail 0"],
    ];
    for (const [kinds, steps, loading, error] of cases) {
      lists = []; library.error = "先前的錯誤";
      const runs = kinds.map(full => library.refresh(full)); const label = JSON.stringify([kinds, steps]);
      assert.equal(library.loading, kinds.includes(true), label);
      for (const [step, [index, ok]] of steps.entries()) {
        if (ok) lists[index].ok([book(100 + index)]); else lists[index].no(new Error(`fail ${index}`));
        await runs[index]; assert.equal(library.loading, loading[step], label);
      }
      assert.equal(library.error, error, label);
      const newest = Math.max(-1, ...steps.filter(s => s[1]).map(s => s[0]));
      if (newest >= 0) assert.deepEqual(library.books.map(b => b.id), [100 + newest], label);
    }
    // 完整重整被輕量重整超越：書目用新的，封面仍要更新一次
    lists = []; const revision = library.revision, full = library.refresh(), light = library.refresh(false);
    lists[1].ok([book(2)]); await light; assert.equal(library.revision, revision);
    lists[0].ok([book(1)]); await full; assert.equal(library.revision, revision + 1); assert.equal(library.books[0].id, 2);
  } finally { await cleanup(); }
});

test("an unknown source is never missing, keeps its batch intact and recovers alone", async () => {
  const { library, ipc, cleanup } = await createLibraryHarness();
  try {
    const requests = gated(ipc);
    const reply = (request, states) => request.resolve(request.ids.map(id => ({ id, path: `D:/${id}.cbz`, available: states[id] })));
    const missing = () => { library.filter = "missing"; const ids = library.visibleBooks.map(b => b.id); library.filter = "all"; return ids; };
    const state = () => library.books.map(b => [b.available, !!b.sourcePending]);
    ipc.options.list = async () => range(3);
    await library.refresh(); await settle(); reply(requests[0], { 1: false, 2: false, 3: true }); await settle();
    assert.deepEqual(missing(), [1, 2]);
    // 1 這次查不出結果、2 仍遺失、3 可用：同批的其他結果照常套用
    await library.refresh(); await settle(); reply(requests[1], { 1: null, 2: false, 3: true }); await settle();
    assert.deepEqual(state(), [[true, true], [false, false], [true, false]]);
    assert.deepEqual(missing(), [2]); assert.equal(library.isMissing(1), false); assert.equal(library.pendingSources, 1);
    void library.checkSources(); await settle(); assert.deepEqual(requests[2].ids, [1], "only the unknown one is retried");
    reply(requests[2], { 1: false }); await settle(); assert.deepEqual(missing(), [1, 2]);
    // 整批與單筆都被拒絕：前次的遺失不得算成這次的
    await library.refresh(); await settle(); requests[3].reject(new Error("offline")); await settle();
    assert.deepEqual(state(), [[true, true], [true, true], [true, true]]); assert.deepEqual(missing(), []);
    const single = library.confirmSource(1); await settle(); requests[4].reject(new Error("offline")); await single;
    assert.equal(library.isMissing(1), false); assert.equal(library.checkingSources, false); assert.equal(library.pendingSources, 3);
    void library.checkSources(); await settle(); reply(requests[5], { 1: true, 2: false, 3: true }); await settle();
    assert.deepEqual(missing(), [2]); assert.equal(library.pendingSources, 0);
  } finally { await cleanup(); }
});

test("books are on screen and usable while the first check is still blocked, without reloading covers", async () => {
  const harness = await createLibraryHarness(); let app;
  const previous = Object.fromEntries(["window", "document", "requestAnimationFrame", "IntersectionObserver"].map(key => [key, globalThis[key]]));
  globalThis.window = { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} };
  globalThis.document = { activeElement: null, querySelector: () => null };
  globalThis.requestAnimationFrame = callback => { callback(); return 0; };
  globalThis.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  };
  try {
    const { directory, library, ipc, stubs } = harness;
    await compileComponent(directory, "BookCard", { "../api/covers": "./stubs.mjs", "../lib/library": "./stubs.mjs" });
    const replacements = Object.fromEntries(["@tauri-apps/plugin-dialog", "../api/library", "../stores/library", "../stores/reader", "../stores/appearance", "../lib/library", "../lib/series"].map(path => [path, "./stubs.mjs"]));
    for (const name of ["BookDetailsPanel", "SeriesShelf", "BookCover", "ContinueReading", "BookEditor", "LibraryManager", "SettingsDialog", "TutorialDialog", "LibraryNavigation", "ImportPanel"]) replacements[`./${name}.vue`] = "./stubs.mjs";
    replacements["./BookCard.vue"] = "./BookCard.mjs";
    const View = await compileComponent(directory, "LibraryView", replacements);
    const root = { children: [] }; app = makeRenderer().createApp(View); app.mount(root); await settle();
    const requests = gated(ipc);
    ipc.options.list = async () => [book(1), book(2)];
    await library.refresh(); await settle();
    const text = () => textContent(root), card = () => find(root, node => node.type === "article" || node.props?.["data-book-id"] === 1);
    assert.equal(requests.length, 1, "the first check has not answered");
    assert.match(text(), /書1/); assert.match(text(), /書2/);
    const offline = () => find(root, node => node.type === "p" && node.props?.class === "offline-hint");
    assert.ok(!offline(), "unconfirmed cards are not marked as missing");
    const before = card(), covers = stubs.calls.covers; assert.ok(before); assert.equal(covers, 2);
    library.filter = "missing"; await settle();
    assert.match(text(), /正在確認來源/); assert.match(text(), /目前尚未發現失效的來源/);
    library.filter = "all"; await settle();
    const shown = stubs.calls.covers;
    requests[0].answer([2]); await settle();
    assert.equal(stubs.calls.covers, shown, "confirming sources does not reload covers");
    library.filter = "missing"; await settle();
    assert.doesNotMatch(text(), /書1/); assert.match(text(), /書2/); assert.ok(offline()); assert.doesNotMatch(text(), /正在確認來源/);
    // 確認失敗：提示可重試，不說遺失
    library.filter = "all"; await library.refresh(); await settle();
    requests.at(-1).reject(new Error("offline")); await settle();
    assert.match(text(), /2 筆來源尚未確認，不代表已遺失/);
    find(root, node => node.type === "button" && textContent(node) === "重新確認").props.onClick(); await settle();
    requests.at(-1).answer(); await settle();
    assert.doesNotMatch(text(), /尚未確認/);
  } finally {
    app?.unmount(); for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
    await harness.cleanup();
  }
});
