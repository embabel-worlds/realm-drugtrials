import type { CtStudy } from "./model.ts";

/** Why a search stopped before the registry's last page. */
export type StopReason = "pages" | "size" | "time";

const encoder = new TextEncoder();

/** The bytes a text takes in the result, which is UTF-8: "é" is two, most CJK characters three. */
export const utf8Bytes = (text: string): number => encoder.encode(text).length;

/** The leading records whose JSON fits in `room` bytes, and what they take, separators included. */
export function fittingPrefix<T>(records: T[], room: number): { records: T[]; bytes: number } {
  let bytes = 0;
  for (const [index, record] of records.entries()) {
    const size = utf8Bytes(JSON.stringify(record)) + 1;
    if (bytes + size > room) return { records: records.slice(0, index), bytes };
    bytes += size;
  }
  return { records, bytes };
}

/**
 * About how many bytes these records took to read. A record is some 1,500 bytes and 75 for every site it
 * lists. Measuring the text itself would cost a third of what reading it does.
 */
export const registryBytes = (studies: CtStudy[]): number =>
  studies.reduce((sum, s) => sum + 1_500 + 75 * (s.protocolSection?.contactsLocationsModule?.locations?.length ?? 0), 0);

/** 17134 as "17,134". The runtime has no locale data, so toLocaleString can't be relied on. */
const grouped = (count: number): string => String(count).replace(/\B(?=(\d{3})+$)/g, ",");

const REASONS: Record<StopReason, string> = {
  pages: "It stopped at the page limit it was given.",
  size: "That is all that fits in one answer.",
  time: "Reading more would take too long for one answer.",
};

/** What a partial search tells a person: how many trials it read, which ones, why it stopped, what is missing. */
export function partialDetail(stopped: StopReason, read: number, total: number | undefined): string {
  if (read === 0 && total === undefined) {
    return "This search was not read: the other searches in the same request used all the reading time. Search for it on its own.";
  }
  const missing = total === undefined
    ? "The registry has more matching trials."
    : `${grouped(total - read)} matching trials are not included.`;
  const of = total === undefined ? "" : ` of ${grouped(total)}`;
  return `Read ${grouped(read)}${of} matching trials, the most recently updated first. ${REASONS[stopped]} ${missing} Narrow the search to see more of them.`;
}
