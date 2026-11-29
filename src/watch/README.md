# watch

`crew-net watch --session <id>`: the Claude Code mod's child process (design: Harness adapters). It is a composition root, like `cli`; the logic is `Watcher` in
[app/watch.ts](../app/watch.ts).

Protocol: NDJSON on stdin and stdout, the events of
[protocol/events.ts](../protocol/events.ts).

| Direction   | Event    | Meaning                                                                                                                          |
| ----------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| watch → mod | `ready`  | Started; send `hello`                                                                                                            |
| mod → watch | `hello`  | Session id, role, harness, worktree, pid. Starts heartbeat and ticks                                                             |
| watch → mod | `item`   | An inbox item routed to and claimed by this session                                                                              |
| watch → mod | `status` | A sync problem for the status line, sent when it changes (rate limit, auth). Empty text: healthy again. Never sent while healthy |
| watch → mod | `error`  | A tick failed, or a line from the mod was not a valid event                                                                      |
| mod → watch | `ack`    | What the mod did with an item; logged to `events.ndjson`                                                                         |
| mod → watch | `bye`    | The session ends: its heartbeat is removed and the watcher exits                                                                 |

- Every 30 s while started: heartbeat (repo, branch and clone of the worktree),
  due `crew-net sync` jobs, then [scoped delivery](../../docs/design.md#delivery).
  Items carry the receiving checkout and expiry so the mod can reject them
  if the user's prompt runs in another context.
- After a restart, a watcher can replay its claims from the last hour to the
  same checkout without waking it. Prompt-hook claims do not replay. The mod
  dedupes by item id.
- stdin EOF after `hello` is normal. Exits after `bye`, on SIGTERM or
  SIGINT, or when its parent process is gone (ppid changed or 1, or
  `kill(ppid, 0)` fails). stdin closed before any `hello`: exit 1.
- Heartbeats carry the clone root, so routing step 2 (`clone`) sends a
  worker's branch to the lead in the same clone.
