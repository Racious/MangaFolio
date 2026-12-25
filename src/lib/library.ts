import type { LibraryBook, ReadingStatus } from "../api/library";

export type LibraryFilter = "all" | "favorites" | "recent" | "missing";
export type MediaFilter = "all" | "comic" | "video";
export const videoStatusLabels = { unread: "未看", reading: "觀看中", read: "已看" };
export const statusLabels = { unread: "未讀", reading: "閱讀中", read: "已讀" };
export function progressPercent(book: LibraryBook): number {
  return book.lastReadAt === null
    ? 0
    : Math.min(
        100,
        Math.round(((book.lastIndex + 1) / Math.max(1, book.pageCount)) * 100),
      );
}
export function filterBooks(
  books: LibraryBook[],
  query: string,
  filter: LibraryFilter,
  status: ReadingStatus | "all" = "all",
  tagId: number | null = null,
  media: MediaFilter = "all",
): LibraryBook[] {
  const term = query.trim().normalize("NFKC").toLocaleLowerCase();
  return books.filter(
    (book) =>
      (media === "all" || (media === "video" ? book.format === "video" : book.format !== "video")) &&
      (filter !== "favorites" || book.favorite) &&
      (filter !== "recent" || book.lastReadAt !== null) &&
      (filter !== "missing" || !book.available) &&
      (status === "all" || book.readingStatus === status) &&
      (tagId === null || book.tags.some((tag) => tag.id === tagId)) &&
      (!term ||
        [
          book.title,
          book.sourceTitle,
          book.series,
          book.volume,
          book.notes,
          ...book.tags.map((tag) => tag.name),
        ].some((value) =>
          value.normalize("NFKC").toLocaleLowerCase().includes(term),
        )),
  );
}
/** 書名、系列與集數共用的比較；比較器建立成本高，只建一次。 */
export const compareText = new Intl.Collator("zh-TW", { numeric: true }).compare;
export function sortBooks(
  books: LibraryBook[],
  sort: "recent" | "title" | "series",
): LibraryBook[] {
  const sorted = [...books];
  if (sort === "series")
    sorted.sort(
      (a, b) =>
        compareText(a.series, b.series) ||
        compareText(a.volume, b.volume) ||
        compareText(a.title, b.title),
    );
  else if (sort === "title")
    sorted.sort((a, b) =>
      compareText(a.title, b.title),
    );
  else
    sorted.sort(
      (a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0) || b.id - a.id,
    );
  return sorted;
}
/** Keep Windows verbatim paths for IPC/storage; simplify only user-facing text. */
export function displayPath(value: string): string {
  return value.split("\\\\?\\UNC\\").join("\\\\").split("\\\\?\\").join("");
}
