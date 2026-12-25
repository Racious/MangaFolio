<script setup lang="ts">
// 更新視窗：發現新版時呈現版本、更新內容、進度與選項；手動檢查失敗時提供手動下載退路。
// 使用原生 showModal：設定等視窗也在瀏覽器頂層，一般浮層不論 z-index 都會被蓋住。
import { computed, h, onBeforeUnmount, onMounted, ref, watch, type FunctionalComponent } from "vue";
import { PhX } from "@phosphor-icons/vue";
import { useUpdateStore } from "../stores/update";
import { parseUpdateNotes, type NoteText } from "../lib/updateNotes";

const update = useUpdateStore();
const dialog = ref<HTMLDialogElement>();
const notes = ref<HTMLElement>();
const closeButton = ref<HTMLButtonElement>();

const blocks = computed(() => parseUpdateNotes(update.releaseNotes, update.latestVersion ?? ""));
const progressText = computed(() => {
  if (update.installPhase === "preparing") return "正在確認作業並儲存閱讀進度…";
  if (update.installPhase === "restarting") return "安裝完成，正在重新啟動…";
  if (update.downloadProgress === null) return "正在下載並安裝…（完成後自動重新啟動）";
  if (update.downloadProgress >= 100) return "下載完成，正在安裝…（完成後自動重新啟動）";
  return `正在下載… ${update.downloadProgress}%（完成後自動重新啟動）`;
});

/** 行內片段只輸出文字節點，外部內容不會被當成 HTML。 */
const NoteInline: FunctionalComponent<{ content: NoteText[] }> = ({ content }) =>
  content.map((part) => {
    const text = part.code ? h("code", part.text) : part.text;
    return part.bold ? h("strong", [text]) : text;
  });
NoteInline.props = ["content"];

function sync() {
  const element = dialog.value;
  const open = update.dialog !== null;
  if (!element || element.open === open) return;
  if (!open) return element.close(); // 瀏覽器會把焦點還給開啟前的元素
  element.showModal();
  if (notes.value) notes.value.scrollTop = 0;
  // 焦點放在說明區：可直接以方向鍵捲動，也避免正在輸入時誤觸更新
  (notes.value ?? closeButton.value)?.focus();
}
/** 連按 Esc 時瀏覽器可能略過 cancel 直接關閉；更新中須重新顯示，其餘視為使用者關閉。 */
function onNativeClose() {
  if (!update.dialog || dialog.value?.open) return;
  update.dismiss();
  sync();
}

let escapeHeld = false;
/**
 * 在捕獲階段攔下 Esc：關閉視窗後，同一次按鍵（含按住的重複事件）
 * 不得再傳到下層的設定視窗、作品資訊或閱讀器熱鍵。
 */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  if (!event.repeat) escapeHeld = false;
  if (!update.dialog && !escapeHeld) return;
  // 之後才開啟、疊在上面的視窗自行處理 Esc
  const owner = event.target instanceof Element ? event.target.closest("dialog[open]") : null;
  if (update.dialog && owner && owner !== dialog.value) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  escapeHeld = true;
  if (!event.repeat) update.dismiss();
}
function onKeyup(event: KeyboardEvent) {
  if (event.key === "Escape") escapeHeld = false;
}
/** Tab 在視窗內循環。 */
function trapTab(event: KeyboardEvent) {
  if (event.key !== "Tab" || !dialog.value) return;
  const items = [
    ...dialog.value.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex="0"]'),
  ];
  const edge = event.shiftKey ? items[0] : items[items.length - 1];
  if (document.activeElement !== edge) return;
  event.preventDefault();
  (event.shiftKey ? items[items.length - 1] : items[0])?.focus();
}

watch(() => update.dialog, sync, { flush: "post" });
// 更新開始後按鈕會停用，先把焦點移到說明區以免遺失
watch(() => update.installing, (busy) => { if (busy) notes.value?.focus(); }, { flush: "sync" });
onMounted(() => {
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("keyup", onKeyup, true);
  sync();
});
onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown, true);
  document.removeEventListener("keyup", onKeyup, true);
});
</script>

<template>
  <dialog
    ref="dialog"
    class="update-dialog"
    aria-labelledby="update-title"
    @cancel.prevent="update.dismiss()"
    @close="onNativeClose"
    @keydown="trapTab"
  >
    <header>
      <h2 id="update-title">{{ update.dialog === "error" ? "檢查更新失敗" : "發現新版本" }}</h2>
      <button
        ref="closeButton"
        type="button"
        class="close"
        :aria-label="update.dialog === 'error' ? '關閉' : '關閉，下次啟動再提醒'"
        :disabled="update.installing"
        @click="update.dismiss()"
      >
        <PhX :size="20" aria-hidden="true" />
      </button>
    </header>

    <template v-if="update.dialog === 'error'">
      <div class="body">
        <p class="message error" role="alert">{{ update.errorMessage }}</p>
        <p v-if="update.releasePageError" class="message error" role="alert">
          {{ update.releasePageError }}
        </p>
      </div>
      <footer>
        <div class="actions">
          <button type="button" @click="update.openReleasePage()">前往下載頁</button>
          <button type="button" @click="update.dismiss()">關閉</button>
        </div>
      </footer>
    </template>

    <template v-else>
      <dl class="versions">
        <div><dt>目前版本</dt><dd>v{{ update.currentVersion }}</dd></div>
        <div><dt>最新版本</dt><dd class="latest">v{{ update.latestVersion }}</dd></div>
      </dl>
      <div ref="notes" class="notes" tabindex="0" role="region" aria-label="更新內容">
        <p v-if="!blocks.length" class="empty">此版本未提供更新說明。</p>
        <template v-for="(block, index) in blocks" :key="index">
          <h3 v-if="block.type === 'heading'"><NoteInline :content="block.content" /></h3>
          <p v-else-if="block.type === 'paragraph'"><NoteInline :content="block.content" /></p>
          <ul v-else>
            <li
              v-for="(item, itemIndex) in block.items"
              :key="itemIndex"
              :style="{ paddingLeft: `${item.depth * 20}px` }"
            >
              <span class="marker">{{ item.marker }}</span>
              <span class="item"><NoteInline :content="item.content" /></span>
            </li>
          </ul>
        </template>
      </div>
      <footer>
        <div v-if="update.installing" class="progress-area">
          <p role="status">{{ progressText }}</p>
          <progress v-if="update.installPhase !== 'preparing'" max="100" :value="update.downloadProgress ?? undefined" aria-label="下載進度" />
        </div>
        <!-- 剛發生的提示在前；合計高度有上限，窄視窗也不會把按鈕擠出畫面 -->
        <div class="messages">
          <p v-if="update.installBlocked" class="error" role="alert">
            {{ update.installPhase === "failed" ? "" : "尚未開始更新。" }}{{ update.installBlocked }}
          </p>
          <p v-if="update.remindFailed" class="error" role="alert">
            無法確認已恢復提醒，下次啟動可能仍會略過此版本。屆時可到「設定」的「版本與更新」按「檢查更新」查看。再按一次「下次啟動再提醒」即可關閉。
          </p>
          <p v-if="update.skipFailed" class="error" role="alert">
            無法儲存「不再提醒」的設定，下次啟動仍會提醒。可改選其他選項。
          </p>
          <p v-if="update.releasePageError" class="error" role="alert">
            {{ update.releasePageError }}
          </p>
          <p v-if="update.installError" class="error" role="alert">{{ update.installError }}</p>
        </div>
        <div class="actions">
          <button
            type="button"
            class="primary"
            :disabled="update.installing"
            @click="update.installUpdate()"
          >
            {{ update.installing ? "更新中…" : update.installPhase === "failed" ? "重試" : "立即更新" }}
          </button>
          <button
            v-if="update.installPhase === 'failed'"
            type="button"
            @click="update.openReleasePage()"
          >
            前往下載頁
          </button>
          <button type="button" :disabled="update.installing" @click="update.remindLater()">
            下次啟動再提醒
          </button>
          <button type="button" :disabled="update.installing" @click="update.skipVersion()">
            不再提醒此版本
          </button>
        </div>
      </footer>
    </template>
  </dialog>
</template>

<style scoped>
.update-dialog {
  margin: auto;
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100dvh - 32px);
  padding: 0;
  overflow: hidden;
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: 0 24px 80px #0005;
}
.update-dialog[open] {
  display: flex;
  flex-direction: column;
}
.update-dialog::backdrop {
  background: #0009;
  backdrop-filter: blur(4px);
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 16px 16px 8px 24px;
}
h2 {
  font-size: 20px;
}
.close {
  display: flex;
  padding: 10px;
  border: 0;
  background: transparent;
}
.versions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 28px;
  flex-shrink: 0;
  padding: 0 24px 14px;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.versions div {
  display: flex;
  gap: 8px;
}
.versions dt,
.empty,
.marker,
.progress-area p {
  color: var(--text-dim);
}
.versions dd {
  overflow-wrap: anywhere;
}
.latest {
  color: var(--accent-soft);
  font-weight: 600;
}
/* 只有說明區捲動，標題與按鈕固定可見 */
.notes {
  flex: 1 1 auto;
  min-height: 64px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 24px;
  background: var(--bg-soft);
  border-block: 1px solid var(--line);
  font-size: 14px;
  line-height: 1.7;
}
.notes:focus-visible {
  outline: 2px solid var(--focus, var(--accent-soft));
  outline-offset: -2px;
}
.notes h3 {
  margin: 14px 0 6px;
  font-size: 15px;
}
.notes > :first-child {
  margin-top: 0;
}
.notes p,
.item {
  white-space: pre-line;
  overflow-wrap: anywhere;
}
.notes p,
.notes ul {
  margin-bottom: 10px;
}
.notes ul {
  list-style: none;
}
.notes li {
  display: flex;
  gap: 8px;
  margin-bottom: 4px;
}
.marker {
  flex-shrink: 0;
}
.item {
  min-width: 0;
}
.notes :deep(code) {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--panel);
  font-size: 0.92em;
}
.body {
  padding: 4px 24px 0;
  overflow-y: auto;
}
footer {
  flex-shrink: 0;
  padding: 16px 24px 20px;
}
.messages {
  max-height: 108px;
  overflow-y: auto;
}
.message,
.messages p {
  margin-bottom: 12px;
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.6;
}
.error {
  color: var(--red);
}
.progress-area {
  margin-bottom: 14px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
progress {
  display: block;
  width: 100%;
  height: 8px;
  margin-top: 8px;
  accent-color: var(--accent);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
}
</style>
