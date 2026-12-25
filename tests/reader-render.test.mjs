import { test } from "node:test";
import assert from "node:assert/strict";
import { tick, withReader } from "./reader-harness.mjs";

const double = { pageMode: "double", transition: "book", direction: "rtl" };
const pages = (reader) => reader.slots.map((slot) => slot.index);

await withReader(async ({ ipc, live, doubleRevokes, open, mount }) => {
  const start = async (state) => {
    const { reader, pinia } = await open({ ...double, ...state });
    const view = await mount(pinia);
    /** 畫面上的圖都未被釋放，且沒有其他遺留。 */
    const clean = () => {
      const used = new Set(view.images());
      assert.deepEqual([...live].sort(), [...used].sort());
      assert.deepEqual(doubleRevokes, []);
    };
    return { reader, view, clean };
  };

  await test("a page flip shows both spreads and hands its pages over at the end", async () => {
    const { reader, view, clean } = await start();
    view.press("ArrowRight");
    await tick();
    assert.ok(view.sheet());
    assert.equal(live.size, 4);
    clean();
    await view.frame();
    assert.doesNotMatch(String(view.stage().props.class), /turned/);
    await view.frame();
    assert.match(String(view.stage().props.class), /turned/);
    const sent = ipc.requests.length;
    await view.finishFlip();
    assert.ok(!view.sheet());
    assert.deepEqual([reader.index, pages(reader), ipc.requests.length], [2, [3, 2], sent]);
    clean();
    view.unmount();
  });

  await test("keys pressed during a flip continue from it instead of being ignored", async () => {
    const { reader, view, clean } = await start();
    view.press("ArrowRight");
    await tick();
    view.press("ArrowRight"); // 動畫中：前一次落定，接著播放下一次
    await tick();
    assert.deepEqual([reader.index, pages(reader), !!view.sheet()], [2, [3, 2], true]);
    clean();
    await view.finishFlip();
    assert.equal(reader.index, 4);

    ipc.hold = true;
    for (let i = 0; i < 30; i++) view.press("ArrowRight"); // 取圖中：連翻
    while (ipc.active) await ipc.release();
    assert.deepEqual([reader.index, pages(reader)], [64, [65, 64]]);
    assert.ok(ipc.peak <= 4, `peak ${ipc.peak}`);
    clean();
    ipc.hold = false;
    view.press("ArrowLeft");
    await tick();
    await view.finishFlip();
    assert.equal(reader.index, 62);
    clean();
    view.unmount();
  });

  await test("alternating and repeated keys share pages in flight within one fixed limit", async () => {
    for (const rounds of [15, 150]) {
      for (const last of ["ArrowLeft", "ArrowRight"]) {
        const { reader, view, clean } = await start();
        ipc.hold = true;
        for (let i = 0; i < rounds; i++) { view.press("ArrowRight"); view.press("ArrowLeft"); }
        if (last === "ArrowRight") view.press(last);
        await tick();
        assert.deepEqual(ipc.requests.map((r) => r.index), [2, 3], `${rounds} rounds`);
        ipc.hold = false;
        await ipc.release();
        if (last === "ArrowRight") {
          assert.ok(view.sheet(), "the last turn is still animated");
          await view.finishFlip();
        }
        assert.deepEqual([reader.index, pages(reader)], last === "ArrowRight" ? [2, [3, 2]] : [0, [1, 0]]);
        assert.equal(ipc.requests.length, 2);
        clean();
        view.unmount();
      }
    }
    // 同向連按，最後改方向；一般與動畫索取合計不超過兩個跨頁
    for (const rounds of [15, 39]) {
      const { reader, view, clean } = await start();
      ipc.hold = true;
      for (let i = 0; i < rounds; i++) { view.press("ArrowRight"); await tick(); }
      view.press("ArrowLeft");
      while (ipc.active) await ipc.release((r) => r === ipc.held[0].req);
      assert.equal(reader.index, (rounds - 1) * 2);
      assert.deepEqual(pages(reader), [reader.index + 1, reader.index]);
      assert.ok(ipc.peak <= 4, `peak ${ipc.peak}`);
      clean();
      view.unmount();
    }
  });

  await test("a page shared by two layouts is fetched once and freed by its last user", async () => {
    const { reader, view, clean } = await start({ index: 2 });
    ipc.hold = true;
    void reader.goto(10); // 10、11
    await tick();
    reader.toggleDoubleCover(); // 9、10
    await tick();
    assert.deepEqual(ipc.requests.map((r) => r.index), [10, 11, 9]);
    await ipc.release((r) => r.index !== 9);
    await ipc.release();
    assert.deepEqual(pages(reader), [10, 9]);
    clean();
    view.unmount();
  });

  await test("a half-failed flip can be retried, and switching books meanwhile stays clean", async () => {
    for (const bad of [2, 3]) {
      const { reader, view, clean } = await start();
      ipc.hold = true;
      ipc.fail = (r) => r.index === bad;
      for (let i = 0; i < 5; i++) { view.press("ArrowRight"); view.press("ArrowLeft"); }
      view.press("ArrowRight");
      await tick();
      await ipc.release((r) => r.index === bad);
      await ipc.release();
      while (ipc.active) await ipc.release();
      assert.deepEqual([reader.error, pages(reader)], [`壞頁 ${bad}`, [1, 0]]);
      clean();
      Object.assign(ipc, { hold: false, fail: () => false });
      await reader.render();
      assert.deepEqual([reader.error, pages(reader)], ["", [3, 2]]);
      clean();

      ipc.hold = true;
      for (let i = 0; i < 15; i++) { view.press("ArrowRight"); view.press("ArrowLeft"); }
      view.press("ArrowRight");
      const opening = reader.openBook(9800 + bad);
      await tick();
      await ipc.release((r) => r.sessionId === 9800 + bad);
      assert.equal(await opening, true);
      await ipc.release();
      assert.deepEqual(pages(reader), [0]);
      clean();
      ipc.hold = false;
      view.unmount();
    }
  });

  await test("jumping always wins over an unfinished flip, even back to the same spread", async () => {
    const cases = [
      // [起點, 翻頁鍵, 指令, 最後頁碼]
      [0, "ArrowRight", (_r, v) => v.press("Home"), 0],
      [78, "ArrowLeft", (_r, v) => v.press("End"), 78],
      [0, "ArrowRight", (r) => r.goto(1), 0],
      [20, "ArrowLeft", (r) => r.goto(21), 20],
      [20, "ArrowRight", (r) => r.goto(41), 40],
      [20, "ArrowRight", (r) => r.goto(22), 22],
    ];
    for (const phase of ["fetching", "flipping"]) {
      for (const [from, key, jump, index] of cases) {
        const { reader, view, clean } = await start({ index: from });
        ipc.hold = phase === "fetching";
        view.press(key);
        await tick();
        assert.equal(!!view.sheet(), phase === "flipping");
        jump(reader, view);
        await tick();
        ipc.hold = false;
        while (ipc.active) await ipc.release();
        const label = `${from} ${key} → ${index} while ${phase}`;
        assert.deepEqual([reader.index, pages(reader), !!view.sheet()], [index, [index + 1, index], false], label);
        await reader.flushProgress();
        assert.equal(ipc.saved.at(-1).index, index, label);
        clean();
        view.unmount();
      }
    }
  });

  await test("toolbar turns and layout changes build on an unfinished flip", async () => {
    const changes = [
      [(r) => r.next(), 24], [(r) => r.prev(), 20], [(r) => r.toggleDoubleCover(), 21], [(r) => r.togglePageMode(), 22],
      [(r) => r.setZoom("width"), 22], [(r) => r.setViewport(900, 700), 22],
    ];
    for (const phase of ["fetching", "flipping"]) {
      for (const [change, index] of changes) {
        const { reader, view, clean } = await start({ index: 20 });
        ipc.hold = phase === "fetching";
        view.press("ArrowRight");
        await tick();
        change(reader);
        ipc.hold = false;
        while (ipc.active) await ipc.release();
        await tick();
        assert.equal(reader.index, index, `${change} while ${phase}`);
        assert.deepEqual(pages(reader).sort(), [...reader.viewIndices].sort());
        clean();
        view.unmount();
      }
    }
  });

  await test("resizing, zooming, layout changes and jumps settle a flip on the right page", async () => {
    const changes = {
      resize: [(r) => r.setViewport(1000, 700), 2],
      zoom: [(r) => r.setZoom("width"), 2],
      layout: [(r) => r.togglePageMode(), 2],
      cover: [(r) => r.toggleDoubleCover(), 1],
      jump: [(r) => r.goto(40), 40],
    };
    for (const [name, [change, index]] of Object.entries(changes)) {
      for (const phase of ["fetching", "flipping"]) {
        const { reader, view, clean } = await start();
        ipc.hold = phase === "fetching";
        view.press("ArrowRight");
        await tick();
        change(reader);
        ipc.hold = false;
        while (ipc.active) await ipc.release();
        await tick();
        assert.equal(reader.index, index, `${name} while ${phase}`);
        assert.deepEqual(pages(reader).sort(), [...reader.viewIndices].sort(), name);
        assert.ok(!view.sheet());
        clean();
        view.unmount();
      }
    }
  });

  await test("leaving, closing and switching books mid-flip release every page", async () => {
    for (const phase of ["fetching", "flipping"]) {
      for (const leave of ["unmount", "discard", "switch"]) {
        const { reader, view } = await start();
        ipc.hold = phase === "fetching";
        view.press("ArrowRight");
        await tick();
        if (leave === "unmount") view.unmount();
        if (leave === "discard") reader.discardBook();
        const opening = leave === "switch" ? reader.openBook(9900) : null;
        await tick();
        ipc.hold = false;
        while (ipc.active) await ipc.release();
        await opening;
        await tick();
        const label = `${leave} while ${phase}`;
        assert.deepEqual([...live].sort(), reader.slots.map((s) => s.url).sort(), label);
        assert.deepEqual(pages(reader), { unmount: [3, 2], discard: [], switch: [0] }[leave], label);
        assert.deepEqual(doubleRevokes, []);
        if (leave !== "unmount") view.unmount();
      }
    }
  });

  await test("a page that fails while flipping reports the error and keeps the reader usable", async () => {
    const { reader, view, clean } = await start();
    ipc.fail = (r) => r.index === 3;
    view.press("ArrowRight");
    await tick(); await tick();
    assert.deepEqual([reader.error, reader.index, pages(reader)], ["壞頁 3", 2, [1, 0]]);
    clean();
    view.press("ArrowRight"); // 沒有可翻的畫面，直接換到下一跨頁
    await tick(); await tick();
    assert.deepEqual([reader.error, pages(reader)], ["", [5, 4]]);
    clean();
    view.unmount();
  });
});
