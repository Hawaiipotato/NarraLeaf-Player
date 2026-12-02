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
