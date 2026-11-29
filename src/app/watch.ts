import { type LiveSession, route } from "../core/routing/index";
import type { SessionRecord } from "../ports/index";
import {
  type AckEvent,
  type HelloEvent,
  type HelperEvent,
  type ItemEvent,
  isDirectRequest,
  isMatchedReply,
  RETENTION_MS,
  repliedKey,
  shownKey,
} from "../protocol/index";
import { cachedViewer, readSnapshot } from "./files";
import { sameLogin } from "./items";
import type { AppPorts } from "./ports";
import { isRecord, itemRepoRef, refFromKey, repoKey } from "./repo";
import { beat, end } from "./session";
import { runSync, SYNC_STATUS_KEY } from "./sync";

/** After a restart, items this session claimed within this window are sent again; the mod dedupes by id. */
export const REPLAY_WINDOW_MS = 60 * 60_000;

const NOTICE_PREFIX = /^crew-net: /;
const ACTIONABLE_EVENTS = new Set([
  "conflict",
  "order",
  "unblocked",
  "dependency-closed",
  "auto-merge-off",
]);
/** A notice no sync has refreshed for this long is old news: the jobs since ran fresh. */
export const NOTICE_MAX_AGE_MS = 15 * 60_000;

function liveSession(s: SessionRecord): LiveSession {
  return {
    id: s.sessionId,
    role: s.role,
    repo: s.repo ?? "",
    worktree: s.worktree,
    branch: s.branch ?? "",
    // A heartbeat from a build before clone roots stands alone.
    cloneRoot: s.clone ?? s.worktree,
    lastActiveMs: s.lastPromptAtMs ?? 0,
  };
}

export interface DeliverOptions {
  /** Ids this process already sent; skipped. */
  sent?: ReadonlySet<string>;
  /** Send again the items this session claimed within this many ms (0: never). */
  replayMs: number;
}

/**
 * Claim eligible items for one lead. Replay is scoped to the same checkout and never wakes.
 */
export async function deliverTo(
  ports: AppPorts,
  sessionId: string,
  options: DeliverOptions,
): Promise<ItemEvent[]> {
  const { store, clock } = ports;
  const nowMs = clock.now();
  const records = await store.sessions.live();
  const sessions = records.map(liveSession);
  const self = sessions.find((s) => s.id === sessionId);
  const selfRef = self ? refFromKey(self.repo) : undefined;
  if (self?.role !== "lead" || !selfRef) return [];
  const pulls = (await readSnapshot(store, selfRef))?.pulls ?? [];
  const byNumber = new Map(pulls.map((p) => [p.number, p]));
  const scope = { worktree: self.worktree, branch: self.branch };
  const viewer = await cachedViewer(store, selfRef.host);

  const out: ItemEvent[] = [];
  for (const entry of await store.inbox.list()) {
    const { item, delivered: claim } = entry;
    const expiresAtMs = entry.receivedAtMs + RETENTION_MS;
    if (expiresAtMs <= nowMs || options.sent?.has(item.id)) continue;
    const direct = isDirectRequest(item);
    const reply = isMatchedReply(item);
    // The shell prompt hook cannot confirm which text entered the prompt.
    if (reply && options.replayMs <= 0) continue;
    const repoFallback = direct || reply;
    if (!repoFallback && !ACTIONABLE_EVENTS.has(item.event ?? "")) continue;
    const itemRef = itemRepoRef(item);
    // Legacy IDs identify their repo, but cannot grant a PR match or wake.
    if (!itemRef || repoKey(itemRef) !== self.repo) continue;
    if (direct && (await store.kv.get(repliedKey(item.id))) !== undefined)
      continue;
    if (reply && (await store.kv.get(shownKey(item.id))) === true) continue;
    if (
      claim &&
      (claim.sessionId !== sessionId ||
        claim.scope?.worktree !== scope.worktree ||
        claim.scope.branch !== scope.branch ||
        nowMs - claim.atMs >= options.replayMs)
    )
      continue;
    const pr =
      item.pull && item.thread !== undefined
        ? byNumber.get(item.thread)
        : undefined;
    const branch = item.pull
      ? pr?.fork
        ? undefined
        : pr?.headRef
      : item.branch;
    const routed = route(
      { repo: self.repo, repoFallback, ...(branch ? { branch } : {}) },
      claim
        ? sessions.filter((s) => s.id === sessionId || s.role === "worker")
        : sessions,
    );
    if (routed.session !== sessionId) continue;
    if (!claim) {
      // Hook claims go straight to the prompt; only watcher claims can replay.
      if (
        !(await store.delivered.claim(
          item.id,
          sessionId,
          options.replayMs > 0 ? scope : undefined,
        ))
      )
        continue;
      // Prune may have removed the item and its old claim since the listing.
      if (!(await store.inbox.get(item.id))) continue;
      await store.events.append({
        type: "delivery",
        id: item.id,
        session: sessionId,
        step: routed.step,
        ...(item.repo ? { repo: item.repo } : {}),
        atMs: nowMs,
      });
    }
    out.push({
      ...item,
      delivery: { ...scope, repoKey: self.repo, expiresAtMs },
      wakeable: !claim && direct && routed.wakeable,
      ownPr: !!(
        viewer &&
        pr &&
        !pr.fork &&
        pr.headRef === self.branch &&
        sameLogin(pr.author, viewer)
      ),
    });
  }
  return out;
}

/**
 * The watcher of one session (design: Harness adapters): heartbeat, sync tick, route
 * inbox items to this session and claim them, emit them to the mod. It
 * keeps no durable state: claims are in the store, and `emitted` only
 * avoids sending an item twice in one process.
 */
export class Watcher {
  private hello: HelloEvent | undefined;
  private readonly emitted = new Set<string>();
  private lastStatus = "";

  constructor(
    private readonly ports: AppPorts,
    readonly sessionId: string,
    private readonly emit: (event: HelperEvent) => void,
  ) {}

  private stopped = false;

  get started(): boolean {
    return this.hello !== undefined && !this.stopped;
  }

  /** No more heartbeats or claims: the session ended or the process is stopping. */
  stop(): void {
    this.stopped = true;
  }

  async start(hello: HelloEvent): Promise<void> {
    if (hello.session !== this.sessionId) {
      this.emit({
        type: "error",
        message: `hello for session ${hello.session}, this watcher serves ${this.sessionId}`,
      });
      return;
    }
    this.hello = hello;
    await this.tick();
  }

  /** One tick: heartbeat, sync what is due, deliver. Errors become `error` events. */
  async tick(): Promise<void> {
    const hello = this.hello;
    if (!hello || this.stopped) return;
    const { ports } = this;
    try {
      const heartbeat = await beat(ports, {
        sessionId: hello.session,
        harness: hello.harness,
        role: hello.role,
        pid: hello.pid,
        dir: hello.worktree,
      });
      const ref = heartbeat.repo ? refFromKey(heartbeat.repo) : undefined;
      await runSync(ports, ref ? { ref, dir: heartbeat.worktree } : undefined);
    } catch (error) {
      this.emit({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await this.deliver();
    } catch (error) {
      this.emit({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const status = await this.problem();
    if (status !== this.lastStatus) {
      this.lastStatus = status;
      this.emit({ type: "status", text: status });
    }
  }

  /**
   * What is wrong with sync, for the status line: the notice the last sync
   * stored (rate limit, auth), without the `crew-net: ` prefix the host adds.
   * Empty when sync is healthy: the band says nothing then.
   */
  private async problem(): Promise<string> {
    try {
      const status = await this.ports.store.kv.get(SYNC_STATUS_KEY);
      if (!isRecord(status) || typeof status.notice !== "string") return "";
      const at = typeof status.atMs === "number" ? status.atMs : 0;
      if (this.ports.clock.now() - at > NOTICE_MAX_AGE_MS) return "";
      return status.notice.replace(NOTICE_PREFIX, "");
    } catch {
      return "";
    }
  }

  private async deliver(): Promise<void> {
    for (const item of await deliverTo(this.ports, this.sessionId, {
      sent: this.emitted,
      replayMs: REPLAY_WINDOW_MS,
    })) {
      this.emitted.add(item.id);
      this.emit(item);
    }
  }

  /** The mod reports what it did with an item; logged for `crew-net stats`. */
  async ack(event: AckEvent): Promise<void> {
    const { store } = this.ports;
    if (event.outcome === "shown") {
      const entry = await store.inbox.get(event.id);
      if (
        entry?.delivered?.sessionId === this.sessionId &&
        isMatchedReply(entry.item)
      )
        await store.kv.set(shownKey(event.id), true);
    }
    await store.events.append({
      type: "ack",
      id: event.id,
      session: this.sessionId,
      outcome: event.outcome,
      atMs: this.ports.clock.now(),
    });
  }

  /** The session ends: it is no longer a routing target. */
  async bye(): Promise<void> {
    this.stop();
    await end(this.ports, this.sessionId);
  }
}
