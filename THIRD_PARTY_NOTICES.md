# Third-party notices

NarraLeaf Player is licensed under the Mozilla Public License 2.0. See `LICENSE`.

This file summarizes the direct third-party components used by the desktop and Android
applications. Each component remains under its own license. The license text shipped with the
component controls if this summary differs.

## Desktop

| Component | Version | License | Project |
|---|---:|---|---|
| Electron | 38.8.6 | MIT | <https://github.com/electron/electron> |
| better-sqlite3 | 12.11.1 | MIT | <https://github.com/WiseLibs/better-sqlite3> |
| React | 19.3.1 | MIT | <https://github.com/facebook/react> |
| React DOM | 19.3.1 | MIT | <https://github.com/facebook/react> |
| lucide-react | 0.546.0 | ISC | <https://github.com/lucide-icons/lucide> |
| clsx | 2.1.1 | MIT | <https://github.com/lukeed/clsx> |
| tailwind-merge | 3.7.3 | MIT | <https://github.com/dcastil/tailwind-merge> |
| bindings | 1.5.0 | MIT | <https://github.com/TooTallNate/node-bindings> |
| file-uri-to-path | 1.0.0 | MIT | <https://github.com/TooTallNate/file-uri-to-path> |

## Android

| Component | Version | License | Project |
|---|---:|---|---|
| AndroidX WebKit | 1.18.0 | Apache-2.0 | <https://developer.android.com/jetpack/androidx/releases/webkit> |
| AndroidX SQLite | 2.7.1 | Apache-2.0 | <https://developer.android.com/jetpack/androidx/releases/sqlite> |
| Kotlin | 2.5.0 | Apache-2.0 | <https://github.com/JetBrains/kotlin> |
| kotlinx.serialization | 1.13.0 | Apache-2.0 | <https://github.com/Kotlin/kotlinx.serialization> |
| Bouncy Castle | 1.87 | MIT | <https://www.bouncycastle.org/> |

Transitive dependencies keep the licenses declared in their package metadata and the notices
bundled with the Electron and Gradle distributions. A release build must review this file when a
direct dependency changes.

## Game packages

Games distributed as `.nlgame` packages are separate works. Their authors and publishers control
their own licenses and notices; NarraLeaf Player does not relicense game content.
