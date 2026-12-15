# @narraleaf/player-protocol

Contracts shared by three sides that must agree byte for byte:

- **NarraLeaf Studio** generates `manifest.json` and the package index.
- **NarraLeaf Player** hosts read both and inject the Host API.
- **`player.js`** sits inside every exported game and translates Studio's runtime bridge to that API.

Version 0.1 covers package format v1, manifest schema v1 and Host API v1. See
[`docs/spec/`](../../docs/spec/) for the prose contracts and the Kotlin/Swift reader rules.

## Versions

| Constant | Meaning |
|---|---|
| `PLAYER_PACKAGE_FORMAT_VERSION` | Container bytes: magic, body, JSON index, trailer |
| `PLAYER_MANIFEST_SCHEMA_VERSION` | `manifest.json` object shape |
| `PLAYER_HOST_API_VERSION` | What `window.__NL_PLAYER_HOST__` speaks |

A new optional field is not a bump. A changed meaning or a method a host cannot accept is.

## First-write receipts

On hosts implementing `saves.getOperation`, the game adapter can use
`createPlayerSaveClient(host, gameId, localStorage)` on the game's origin. Supply the adapter's
request timeout **inside** `host.request`. A dropped reply must reject that promise. The Android
bridge uses a page-local transport ID and accepts a separate durable `operationId`. Host API v1
and `saves.file` alone do not guarantee receipt support. Existing calls remain valid.

- At startup and after a timeout, await `client.recoverPending()`. Inspect every settled entry,
  including transport rejections. `entry` identifies the target and original operation. `result`
  reports the journal outcome. Only `complete` confirms the earlier publication. Independently,
  `result.receipt.current` describes the file now. `pending` requires another lookup, `refused`
  carries the refusal, and `aborted` records an empty first-write intent. `unavailable` preserves
  the host error. `noEvidence` can mean an ordinary transaction or an expired record.
- Review the fresh slot or persistence read in `current` when provided. `readError` preserves
  a transport failure alongside the original receipt. Call `acknowledge()` only
  after reviewing that successful read and resolving the outstanding request. This releases the
  local marker for a new decision. A read alone cannot establish a past write's outcome.
- For a new request, call `client.write(input)` or `client.setValue(key, value)` and await its
  `response`. Each call stores a UUID and target before dispatch. Unresolved targets remain
  reserved across page loads. `client.lookup(operationId)` queries a receipt without writing.
  The client stores no payload and never resends a write.

## Reconciling numbered writes

These optional Host API v1 methods cover `saves.write` and `persistence.setValue` with an
`operationId`. The ID is case-sensitive and must match `[A-Za-z0-9_.-]{1,128}` in full.
Unnumbered calls and their replies stay unchanged. Hosts can advertise each new method in
`capabilities` by its full method name. An unavailable method returns `unsupported`.
Neither the protocol version nor receipt support implies these methods.

| Method | JSON parameters | Successful `result` |
|---|---|---|
| `saves.getOperation` | `{operationId}` | Existing first-write `{operationId, phase, current, refusal?}` or `null` |
| `saves.getWriteStatus` | `{operationId}` | `{operationId, state}` with the exact requested ID |
| `saves.closeOperation` | `{operationId}` | Same shape, with `pending`, `ended` or `closed` |
| `saves.listPendingWrites` | `{}` | An array of `{operationId, kind, target, state}` or `[]` |
| `saves.acknowledgeWrite` | `{operationId}` | `null`, including repeat acknowledgements |

`getOperation`, `getWriteStatus` and `listPendingWrites` are read-only. Looking up a request
never registers, closes, acknowledges, publishes or rolls it back.

- `unseen` means the host has no evidence for this ID. A delayed request can still arrive.
- `pending` covers accepted work and any unresolved possibility of publication.
- `ended` means processing has finished and no further commit is possible. The historical
  outcome of an ordinary write stays unknown.
- `closed` means the host durably barred admission of this ID before accepting the write.

Scope all IDs to the authenticated game and installation across host restarts and desktop
origin changes. Both write kinds share one ID namespace. Before accepting a numbered write,
durably associate its ID, kind and target under the same lock as admission and close. Reject
reused IDs with `conflict`, even for a different target or after acknowledgement. Keep the
association available for reconciliation without recording ordinary transaction outcomes.

`closeOperation` atomically checks that evidence and bars a previously unseen ID, including
one whose request has yet to arrive. Return `closed` only after the bar is durable or already
in force. Return `ended` for finished work and `pending` for active or unresolved work.
Preserve accepted writes, first-write evidence, other IDs and concurrent instances. A close
with no known target has no list entry. Its status remains queryable.

List each unacknowledged association once by ID, in any order, including distinct IDs for the
same target. States are `pending`, `ended` or `closed`. For `kind: "slot"`, `target` is the
slot ID after ECMAScript `trim()` (1–200 UTF-16 code units, excluding `.` and `..`, slashes,
backslashes, U+0000–001F and U+007F). For `kind: "persistence"`, use the exact key including
whitespace (1–512 UTF-16 code units). Return only the four fields above. Keep payloads,
installation details and storage paths out of replies and errors.

A received definitive write reply can be acknowledged immediately. After a lost reply, check
the original ID, including IDs rediscovered through the list. First-write evidence takes
precedence. Recheck `getOperation` after a terminal status or close to catch a racing first
write. Review the current slot or key independently. Only `acknowledgeWrite` removes a listed
association, and only for `ended` or `closed`. It preserves the status, ID protection and
receipt. An empty lookup, matching content, restart or timeout never clears an outstanding
request. Keep unresolved requests for later review. These methods do not resend writes,
clear saves, stop instances or change installations.

Use `{ok:true, result}` or `{ok:false, error:{code, message, data?}}`. For the four new methods,
reject malformed or extra parameters with `invalid_argument`. Use `conflict` for contention
or acknowledgement of `unseen` or `pending`, `denied` for access failures, `io_error` for
storage failures and `internal` for unexpected failures. An explicit `unsupported` permits
legacy use without replaying the original write. Errors, missing or malformed replies
and mismatched IDs never confirm finality or acknowledgement.
