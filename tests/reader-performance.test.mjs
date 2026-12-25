import { test } from "node:test";
import assert from "node:assert/strict";
import { tick, withReader } from "./reader-harness.mjs";

const pages = (reader) => reader.slots.map((slot) => slot.index);

await withReader(async ({ ipc, live, doubleRevokes, open }) => {
  const clean = (reader) => {
    assert.deepEqual([...live].sort(), reader.slots.map((slot) => slot.url).sort(), "only displayed pages keep a URL");
    assert.deepEqual(doubleRevokes, []);
  };

  await test("thirty quick page turns fetch only the first views and the last one", async () => {
    const { reader } = await open();
    await Promise.all(Array.from({ length: 30 }, () => reader.next()));
    assert.deepEqual([reader.index, pages(reader)], [30, [30]]);
    assert.deepEqual(ipc.requests.map((r) => r.index), [1, 2, 30]);
    assert.equal(ipc.peak, 2);
    clean(reader);
    await reader.flushProgress();
    assert.equal(ipc.saved.at(-1).index, 30);
  });

  await test("a stuck view does not block the newest one, whatever order they finish in", async () => {
    const { reader } = await open();
    ipc.hold = true;
    const first = reader.goto(10);
    const second = reader.goto(20);
    const third = reader.goto(30);
    await tick();
    await ipc.release((r) => r.index === 20);
    await ipc.release((r) => r.index === 30);
    assert.deepEqual(pages(reader), [30]);
    await Promise.all([first, second, third]);
    await ipc.release();
    assert.deepEqual(pages(reader), [30]);
    // 回到仍在途的畫面：沿用，不重送
    ipc.requests = [];
    void reader.goto(40); void reader.goto(41); const back = reader.goto(40);
    await tick();
    await ipc.release((r) => r.index === 40);
    await back;
    assert.deepEqual(ipc.requests.map((r) => r.index), [40, 41]);
    await ipc.release();
    assert.deepEqual(pages(reader), [40]);
    clean(reader);
  });

  await test("identical views share one request; unrelated parameters do not refetch", async () => {
    const { reader } = await open();
    await Promise.all(Array.from({ length: 10 }, () => reader.render()));
    assert.equal(ipc.requests.length, 0, "already displayed");
    reader.zoom = "width";
    await Promise.all(Array.from({ length: 10 }, () => reader.render()));
    assert.equal(ipc.requests.length, 1);
    reader.setViewport(1200, 500);
    await reader.render();
    assert.equal(ipc.requests.length, 1, "height is unused when fitting to width");
    reader.setViewport(900, 500);
    await reader.render();
    assert.equal(ipc.requests.at(-1).viewportW, 900);
    for (const [zoom, more] of [["original", 1], ["fixed", 1], ["height", 1], ["window", 1]]) {
      const count = ipc.requests.length;
      reader.setZoom(zoom);
      await reader.render();
      assert.equal(ipc.requests.length, count + more, zoom);
    }
    // 連續拉動視窗：只補最後尺寸
    ipc.requests = [];
    for (let w = 600; w < 700; w++) reader.setViewport(w, 500);
    await reader.render();
    assert.deepEqual(ipc.requests.map((r) => r.viewportW), [600, 601, 699]);
    clean(reader);
  });

  await test("a failed spread releases its other page in either order and can be retried", async () => {
    for (const failFirst of [true, false]) {
      const { reader } = await open({ pageMode: "double" });
      const shown = pages(reader);
      ipc.hold = true;
      ipc.fail = (r) => r.index === 11;
      const turning = reader.goto(10);
      await tick();
      await ipc.release((r) => (r.index === 11) === failFirst);
      await ipc.release();
      await turning;
      assert.equal(reader.error, "壞頁 11");
      assert.deepEqual(pages(reader), shown, "the previous spread stays");
      clean(reader);
      const peek = assert.rejects(reader.peekUrls([10, 11]));
      await tick();
      await ipc.release();
      await peek;
      clean(reader);
      Object.assign(ipc, { hold: false, fail: () => false });
      await reader.render();
      assert.deepEqual([reader.error, pages(reader)], ["", [11, 10]]);
      clean(reader);
    }
  });

  await test("closing or switching the book discards late pages and never waits for them", async () => {
    const { reader } = await open();
    ipc.hold = true;
    const late = [reader.goto(5), reader.goto(6)];
    await tick();
    reader.discardBook();
    await Promise.all(late);
    await ipc.release();
    assert.equal(live.size, 0);
    assert.equal(reader.error, "");

    ipc.hold = false;
    await reader.openBook(9001);
    ipc.hold = true;
    void reader.goto(5); void reader.goto(6); // 兩個名額都被舊書佔用
    await tick();
    const opening = reader.openBook(9002);
    await tick();
    await ipc.release((r) => r.sessionId === 9002);
    assert.equal(await opening, true);
    assert.deepEqual([reader.sessionId, pages(reader)], [9002, [0]]);
    await ipc.release();
    assert.deepEqual(pages(reader), [0]);
    clean(reader);
  });

  await test("preloading follows direction, spreads and the ends of the book", async () => {
    const { reader } = await open();
    const ahead = () => ipc.requests.at(-1).ahead.map((p) => p.index);
    await reader.goto(20);
    assert.deepEqual(ahead(), [21, 22, 23, 24, 19, 18]);
    await reader.prev();
    assert.deepEqual(ahead(), [18, 17, 16, 15, 20, 21]);
    await reader.goto(79);
    assert.deepEqual(ahead(), [0, 1, 2, 3, 78, 77]);
    await reader.next();
    assert.equal(reader.index, 0);
    assert.deepEqual(ahead(), [1, 2, 3, 4, 79, 78], "wrapping forward still looks forward");
    await reader.prev();
    assert.deepEqual([reader.index, ...ahead()], [79, 78, 77, 76, 75, 0, 1]);

    Object.assign(reader, { pageMode: "double", doubleCover: true });
    await reader.goto(5);
    assert.deepEqual(ipc.requests.slice(-2).map((r) => [r.index, r.viewportW]), [[5, 600], [6, 600]]);
    assert.equal(ipc.requests.at(-1).seq, ipc.requests.at(-2).seq);
    await reader.prev();
    assert.deepEqual(ahead(), [1, 2, 0, 5, 6]);
    assert.deepEqual(ipc.requests.at(-1).ahead.map((p) => p.viewportW), [600, 600, 1200, 600, 600], "the cover fills the width");
    for (const direction of ["rtl", "ltr"]) {
      reader.direction = direction;
      await reader.next();
      assert.deepEqual(pages(reader), reader.viewIndices.toSorted((a, b) => (direction === "rtl" ? b - a : a - b)));
    }

    // 頁數很少時不重複、不含目前頁
    ipc.book = { pages: ["a", "b", "c"], pageCount: 3 };
    await reader.openBook(9100);
    assert.deepEqual(ahead().sort(), [1, 2]);
    ipc.book = { pages: ["a"], pageCount: 1 };
    await reader.openBook(9101);
    assert.deepEqual(ahead(), []);
    await reader.next();
    clean(reader);
  });
});
