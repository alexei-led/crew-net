import type { ItemEvent } from "./events";
import { REQUEST_KINDS } from "./message";

export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export const repliedKey = (itemId: string): string => `replied:${itemId}`;
export const shownKey = (itemId: string): string => `shown:${itemId}`;

export const isMatchedReply = (item: ItemEvent): boolean =>
  item.kind === "message" && item.event === "reply";

export function isDirectRequest(item: ItemEvent): boolean {
  return (
    item.kind === "message" &&
    item.addressed &&
    REQUEST_KINDS.some((kind) => kind === item.event)
  );
}

/** Accepting a request is an acknowledgement, not a terminal reply. */
export function replyIsTerminal(marker: unknown): boolean {
  if (typeof marker !== "object" || marker === null || !("status" in marker))
    return false;
  return (
    marker.status === "done" ||
    marker.status === "answered" ||
    marker.status === "declined"
  );
}

export function keepExpiredItem(
  item: ItemEvent,
  shown: boolean,
  terminalReply: boolean,
): boolean {
  return (
    (isDirectRequest(item) && !terminalReply) ||
    (isMatchedReply(item) && !shown)
  );
}
