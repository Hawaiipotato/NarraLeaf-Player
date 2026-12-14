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
