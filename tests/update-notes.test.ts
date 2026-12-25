import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseUpdateNotes, type NoteBlock, type NoteText } from "../src/lib/updateNotes.ts";

const script = fileURLToPath(new URL("../scripts/extract-changelog.mjs", import.meta.url));
const changelog = fileURLToPath(new URL("../CHANGELOG.md", import.meta.url));
const directory = mkdtempSync(join(tmpdir(), "mangafolio-update-notes-"));
after(() => rmSync(directory, { recursive: true, force: true }));

/** 以 CI 使用的同一支腳本產生 Release 內文；腳本寫入 cwd，故在專屬暫存目錄執行。 */
function releaseBody(version: string, text?: string) {
  const target = join(directory, "CHANGELOG.md");
  if (text === undefined) copyFileSync(changelog, target);
  else writeFileSync(target, text);
  execFileSync(process.execPath, [script, `v${version}`], { cwd: directory, stdio: "pipe" });
  return readFileSync(join(directory, "release-body.md"), "utf8");
}
const plain = (content: NoteText[]) => content.map((part) => part.text).join("");
const flat = (blocks: NoteBlock[]) =>
  blocks.map((block) =>
    block.type === "list"
      ? block.items.map((item) => `${"  ".repeat(item.depth)}${item.marker} ${plain(item.content)}`).join("\n")
      : `${block.type === "heading" ? "# " : ""}${plain(block.content)}`,
  );

test("real release bodies lose the download preamble and repeated version only", () => {
  const body = releaseBody("0.3.2");
  assert.match(body, /## 下載[\s\S]*## v0\.3\.2/, "fixture must contain what is being removed");
  const blocks = parseUpdateNotes(body, "0.3.2");
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0].type === "list" && blocks[0].items.length === 3);
  assert.match(flat(blocks)[0], /^• 書庫網格卡片的長標題/);

  const sections = flat(parseUpdateNotes(releaseBody("0.2.0"), "0.2.0"));
  assert.match(sections[0], /^書庫資料庫升級至 schema v4：/);
  assert.ok(sections.includes("# 本機書庫"));
  assert.ok(!sections.join("\n").includes("| 類型 |"));
});

test("a release without a changelog section has nothing to show", () => {
  assert.deepEqual(parseUpdateNotes(releaseBody("9.9.9"), "9.9.9"), []);
  assert.deepEqual(parseUpdateNotes(releaseBody("1.0.0", "# Changelog\n\n## v1.0.0\n"), "1.0.0"), []);
  for (const body of [undefined, null, "", " \n\n", "---"]) assert.deepEqual(parseUpdateNotes(body, "1.0.0"), []);
});

test("sections, nested lists, ordered steps and inline marks are kept", () => {
  const text = "## v1.0.0\r\n\r\n### 新增\r\n- 甲 **粗 `碼`**\r\n  - 乙\r\n    續行\r\n1. 一\r\n\r\n段落\r\n## v0.9.0 相容\r\n- 丙\r\n";
  const blocks = parseUpdateNotes(text, "v1.0.0");
  assert.deepEqual(flat(blocks), ["# 新增", "• 甲 粗 碼\n  • 乙\n續行\n1. 一", "段落", "# v0.9.0 相容", "• 丙"]);
  assert.ok(blocks[1].type === "list");
  assert.deepEqual(blocks[1].items[0].content, [
    { text: "甲 ", bold: false, code: false },
    { text: "粗 ", bold: true, code: false },
    { text: "碼", bold: true, code: true },
  ]);
});

test("unfamiliar tables, headings and external markup stay as literal text", () => {
  const kept = flat(parseUpdateNotes("## 下載\n\n請至官網\n\n## v2.0.0\n- x", "1.0.0"));
  assert.deepEqual(kept, ["# 下載", "請至官網", "# v2.0.0", "• x"]);
  const hostile = '<img src=x onerror=alert(1)> [連結](javascript:alert(1)) ![圖](https://example.com/a.png)';
  assert.deepEqual(flat(parseUpdateNotes(`- ${hostile}\n\n${hostile}`, "1.0.0")), [`• ${hostile}`, hostile]);
});
