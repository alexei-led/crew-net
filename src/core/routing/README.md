# routing

Picks exactly one local session for an inbound item, or none (design: Delivery). Pure.

`route(item, sessions) → { session, step, wakeable } | { session: null, step: "none", wakeable: false }`

Input: the item's canonical `host/owner/repo`, verified branch when known,
and whether the item permits repo fallback. The live sessions provide the same
repo key, role, branch, clone root and last activity. See the
[delivery policy](../../../docs/design.md#delivery) for match order and waking.

- Workers (`role: "worker"`) are never a target; their branches still route to their lead.
- `clone` sees a worktree only through the live session in it. A worktree with no
  session does not qualify for a clone match.
- Several matches in one step: the most recently active, ties broken by id.
- Repos compare case-insensitively; branches exactly.
