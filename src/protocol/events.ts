export const ITEM_KINDS = ["message", "finding", "digest"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/** What the mod did with an item. `shown` confirms a reply reached a normal prompt. */
export const ACK_OUTCOMES = [
  "context",
  "band",
  "wake",
  "ignored",
  "shown",
] as const;
export type AckOutcome = (typeof ACK_OUTCOMES)[number];

interface Tagged<T extends string> {
  type: T;
}

export interface ReadyEvent extends Tagged<"ready"> {}

/** An inbound message, finding or digest. `id` is stable across replays so the mod can dedupe. */
export interface ItemEvent extends Tagged<"item"> {
  id: string;
  kind: ItemKind;
  text: string;
  /** True when the item is addressed to this session's developer. */
  addressed: boolean;
  /** GitHub login of the sender, for messages. */
  from?: string;
  /** `owner/repo` of the thread the item sits on. Optional: older builds omit it. */
  repo?: string;
  /** Issue or PR number of that thread. */
  thread?: number;
  /**
   * What happened, for the digest and the inbox: a message kind (`ask`,
   * `review`, `fix`, `bug`, `info`, `reply`), `comment`, `review-comment`,
   * `unblocked`, `dependency-closed`, `waits-on-you` or a finding kind.
   */
  event?: string;
  /** Marker `id` of a crew request, for `crew-net reply` to answer with `re=`. */
  msgId?: string;
  /** Canonical repository identity for local routing. */
  repoKey?: string;
  /** The source confirmed this thread is a PR. */
  pull?: boolean;
  /** Verified target for findings on a local branch, even before a PR exists. */
  branch?: string;
  /** Delivery scope stamped by the watcher, not by a peer. */
  delivery?: {
    repoKey: string;
    worktree: string;
    branch: string;
    expiresAtMs: number;
  };
  /** Only a new addressed request with matching work context can wake. */
  wakeable?: boolean;
  /** The receiving session's branch has an open PR (a wake turn may update its state). */
  ownPr?: boolean;
}

export interface StatusEvent extends Tagged<"status"> {
  text: string;
}

export interface ErrorEvent extends Tagged<"error"> {
  message: string;
}

export type HelperEvent = ReadyEvent | ItemEvent | StatusEvent | ErrorEvent;

export const SESSION_ROLES = ["lead", "worker"] as const;
export type SessionRole = (typeof SESSION_ROLES)[number];

/** First event of a session: who the watcher serves. */
export interface HelloEvent extends Tagged<"hello"> {
  session: string;
  role: SessionRole;
  /** `claude-code`, `pi`, `codex`, ... */
  harness: string;
  /** `owner/name`, when the working copy has a GitHub remote. */
  repo?: string;
  worktree: string;
  /** Checked-out branch, absent on a detached HEAD. */
  branch?: string;
  /** Process id of the harness session. */
  pid: number;
  settings: { autoWake: boolean };
}

export interface AckEvent extends Tagged<"ack"> {
  id: string;
  outcome: AckOutcome;
}

export interface ByeEvent extends Tagged<"bye"> {}

export type ModEvent = HelloEvent | AckEvent | ByeEvent;

export type CrewEvent = HelperEvent | ModEvent;

export type DecodeEventResult =
  | { ok: true; event: CrewEvent }
  | { ok: false; reason: "malformed"; detail: string };

/** One NDJSON line, without the trailing newline. */
export function encodeEvent(event: CrewEvent): string {
  return JSON.stringify(event);
}

type Fields = Record<string, unknown>;

const isString = (value: unknown): value is string => typeof value === "string";
const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";
const isInt = (value: unknown): value is number => Number.isInteger(value);
const oneOf =
  <T extends string>(options: readonly T[]) =>
  (value: unknown): value is T =>
    options.some((option) => option === value);

/** Required fields of each event type with their checks. Unknown fields are ignored. */
const SHAPES: Record<
  CrewEvent["type"],
  Record<string, (value: unknown) => boolean>
> = {
  ready: {},
  item: {
    id: isString,
    kind: oneOf(ITEM_KINDS),
    text: isString,
    addressed: isBoolean,
  },
  status: { text: isString },
  error: { message: isString },
  hello: {
    session: isString,
    role: oneOf(SESSION_ROLES),
    harness: isString,
    worktree: isString,
    pid: isInt,
  },
  ack: { id: isString, outcome: oneOf(ACK_OUTCOMES) },
  bye: {},
};

const malformed = (detail: string): DecodeEventResult => ({
  ok: false,
  reason: "malformed",
  detail,
});

/** Parse one NDJSON line. Never throws. Unknown fields, `v` included, are ignored. */
export function decodeEvent(line: string): DecodeEventResult {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return malformed("not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return malformed("not an object");
  }
  const fields = raw as Fields;
  const type = fields.type;
  if (!isString(type) || !Object.hasOwn(SHAPES, type))
    return malformed("unknown type");
  const shape = SHAPES[type as CrewEvent["type"]];
  for (const [name, check] of Object.entries(shape)) {
    if (!check(fields[name])) return malformed(`bad ${name}`);
  }
  if (type === "item") {
    for (const name of [
      "from",
      "repo",
      "event",
      "msgId",
      "repoKey",
      "branch",
    ]) {
      if (fields[name] !== undefined && !isString(fields[name]))
        return malformed(`bad ${name}`);
    }
    if (fields.thread !== undefined && !isInt(fields.thread))
      return malformed("bad thread");
    if (fields.delivery !== undefined) {
      const delivery = fields.delivery as Fields | null;
      if (
        !delivery ||
        !isString(delivery.repoKey) ||
        !isString(delivery.worktree) ||
        !isString(delivery.branch) ||
        !isInt(delivery.expiresAtMs)
      )
        return malformed("bad delivery");
    }
    for (const name of ["wakeable", "ownPr", "pull"]) {
      if (fields[name] !== undefined && !isBoolean(fields[name]))
        return malformed(`bad ${name}`);
    }
  }
  if (type === "hello") {
    for (const name of ["repo", "branch"]) {
      if (fields[name] !== undefined && !isString(fields[name]))
        return malformed(`bad ${name}`);
    }
    const settings = fields.settings as Fields | null | undefined;
    if (
      typeof settings !== "object" ||
      settings === null ||
      !isBoolean(settings.autoWake)
    ) {
      return malformed("bad settings");
    }
  }
  return { ok: true, event: fields as unknown as CrewEvent };
}
