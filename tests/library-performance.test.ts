import { test } from "node:test";
import assert from "node:assert/strict";
import type { LibraryBook } from "../src/api/library";

// 計算比較器建立次數；須在載入模組前替換。不以耗時作門檻，避免受機器影響。
let built = 0;
const RealCollator = Intl.Collator;
Intl.Collator = new Proxy(RealCollator, {
  construct(target, args) {
    built++;
    return new target(...(args as [string, Intl.CollatorOptions]));
  },
}) as typeof Intl.Collator;
const { sortBooks } = await import("../src/lib/library.ts");
const { groupSeries, sortVolumes, numericVolume } = await import("../src/lib/series.ts");

const book = (id: number, title: string, series = "", volume = "", lastReadAt: number | null = null) =>
  ({ id, title, series, volume, lastReadAt, format: "cbz", available: true, readingStatus: "unread", lastIndex: 0, pageCount: 9 }) as unknown as LibraryBook;
const ids = (books: LibraryBook[]) => books.map((b) => b.id);

// 改動前的比較方式，作為逐 ID 對照
const old = (a: string, b: string) => a.localeCompare(b, "zh-TW", { numeric: true });
const oldTitle = (books: LibraryBook[]) => [...books].sort((a, b) => old(a.title, b.title));
const oldSeries = (books: LibraryBook[]) =>
  [...books].sort((a, b) => old(a.series, b.series) || old(a.volume, b.volume) || old(a.title, b.title));
const oldVolumes = (books: LibraryBook[]) =>
  [...books].sort((a, b) => {
    const x = numericVolume(a.volume), y = numericVolume(b.volume);
    if (x !== null && y !== null && x !== y) return x - y;
    if ((x === null) !== (y === null)) return x === null ? 1 : -1;
    return old(a.volume, b.volume) || old(a.title, b.title) || a.id - b.id;
  });

const words = ["漫畫", "ワンピース", "わんぴーす", "One Piece", "one piece", "ＯＮＥ", "銃夢", "進撃の巨人", "élan", "Zoo", "臺北", "台北", "", " 前空白"];
const tails = ["2", "10", "02", "002", "２", "第2卷", "第10卷", "上", ""];
const volumes = ["", "2", "10", "02", "１０", "特別篇2", "特別篇10"];
const mixed = Array.from({ length: 1200 }, (_, i) => {
  const k = (i * 997) % 1200;
  return book(i, words[k % 14] + tails[k % 9], words[(k >> 3) % 14], volumes[k % 7], k % 5 ? k : null);
});

test("sorting keeps the previous order for every language, width and duplicate", () => {
  const before = JSON.stringify(mixed);
  assert.deepEqual(ids(sortBooks(mixed, "title")), ids(oldTitle(mixed)));
  assert.deepEqual(ids(sortBooks(mixed, "series")), ids(oldSeries(mixed)));
  assert.deepEqual(ids(sortVolumes(mixed)), ids(oldVolumes(mixed)));
  assert.deepEqual(
    ids(sortBooks(mixed, "recent")),
    ids([...mixed].sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0) || b.id - a.id)),
  );
  const groups = groupSeries(mixed);
  assert.deepEqual(groups.map((g) => g.name), groups.map((g) => g.name).sort(old));
  for (const group of groups) assert.deepEqual(ids(group.books), ids(oldVolumes(group.books)));
  assert.equal(JSON.stringify(mixed), before, "the input is never changed");
});

test("numbers sort naturally and equal titles keep their original order", () => {
  assert.deepEqual(ids(sortBooks([book(1, "第10卷"), book(2, "第2卷"), book(3, "第1卷")], "title")), [3, 2, 1]);
  assert.deepEqual(ids(sortBooks([book(9, "同名"), book(3, "同名"), book(5, "同名")], "title")), [9, 3, 5]);
  assert.deepEqual(ids(sortVolumes([book(9, "同名", "a", "1"), book(3, "同名", "a", "1")])), [3, 9]);
});

test("one comparer serves every sort", () => {
  for (let i = 0; i < 3; i++) {
    sortBooks(mixed, "title");
    sortBooks(mixed, "series");
    groupSeries(mixed);
  }
  assert.equal(built, 1);
});
