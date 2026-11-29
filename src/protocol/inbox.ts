import type { ItemEvent } from "./events";
import { REQUEST_KINDS } from "./message";

export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export const repliedKey = (itemId: string): string => `replied:${itemId}`;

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
  claimed: boolean,
  replied: boolean,
): boolean {
  return (
    (isDirectRequest(item) && !replied) ||
    (item.kind === "message" && item.event === "reply" && !claimed)
  );
}
