# `@narraleaf/player-format`

Read, write, validate, sign and extract NarraLeaf Player `.nlgame` packages. The package is the
single TypeScript implementation of the v1 container; Kotlin and Swift hosts implement the same
rules against the JSON schemas and the byte-level fixtures in `fixtures/`.

## Install and import

```sh
yarn add @narraleaf/player-format
```

```ts
import { readPlayerPackage } from "@narraleaf/player-format/node";

const game = await readPlayerPackage("./my-game.nlgame");
console.log(game.manifest.title, game.index.gameId, game.signer?.fingerprint ?? "unsigned");
```

The root export is platform-neutral: it contains the container layout, index validation, package
identity and signing statement. Import `@narraleaf/player-format/node` for filesystem operations.

## API

| Export | Purpose |
|---|---|
| `writePlayerPackage` | Stream a compiled game directory into a new `.nlgame` file |
| `readPlayerPackage` | Read and validate the index and `manifest.json`, including a signature |
| `extractPlayerPackage` | Extract every file after checking its SHA-256 and signature |
| `signPlayerPackage` | Add or replace a publisher signature without rewriting the body |
| `generatePublisherKey` / `loadPublisherKey` | Create or load an Ed25519 publisher key |
| `verifyPlayerPackageSignature` | Verify a decoded index; `null` means unsigned |
| `publisherFingerprint` | Produce the human-comparable fingerprint |

Every reader rejects a truncated body, unsafe path, case-insensitive path collision, mismatched
manifest identity or failed file hash. A malformed signature is an error, never a reason to treat a
signed package as unsigned.

## CLI

```sh
nlgame keygen publisher-key.pem
nlgame sign my-game.nlgame --key publisher-key.pem
nlgame verify my-game.nlgame
```

`keygen` refuses to overwrite an existing key and writes the private key with mode `0600`. Back up
the key: a game installed under a publisher key warns when a later package changes or removes it.

## Format contract

The byte layout, optional Ed25519 signature, manifest requirements and install/update behavior are
specified in [`docs/spec/player-package.md`](../../docs/spec/player-package.md). The JSON shapes are
in `@narraleaf/player-protocol` under `schema/`.

The `fixtures/` directory is a cross-language byte contract. Do not regenerate a fixture without
updating every TS, Kotlin and Swift reader assertion.

## Development

```sh
yarn workspace @narraleaf/player-format build
yarn workspace @narraleaf/player-format typecheck
yarn workspace @narraleaf/player-format test
```

The package is licensed under MPL-2.0. See the repository root `LICENSE`.
