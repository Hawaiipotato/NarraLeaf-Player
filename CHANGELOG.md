# Changelog

All notable changes to NarraLeaf Player are recorded here. Version numbers follow the release tag and every packaged target must match the root package version.

## [1.0.0] - 2026-12-20

### Added

- Desktop and Android launchers for NarraLeaf `.nlgame` packages, with en/zh/ja copy and desktop/phone-native layouts.
- SQLite save slots, persistence, capture metadata, `.nlsave` import/export, backups, custom desktop save locations, and version retention.
- Publisher signatures, fingerprint trust prompts, package integrity checks, booth mode, rotation queue, portable/profile modes, and cross-platform progress/save contracts.
- Signed release pipeline for Windows, macOS, and Android; Android release APK/AAB artifacts; version consistency checks; release-size enforcement; actual packaged launcher smoke tests; Android UI smoke helper.

### Changed

- Standardized every workspace, desktop package, Android `versionName`, and Android `versionCode` for the 1.0.0 release.
- Release tags now require a successful verify job, desktop signing/notarization credentials, Android signing credentials, and signed Android artifact checks.
- Portable, `--data-dir`, and `--profile` runs isolate Electron `userData`, session data, and the single-instance lock before app ready.
- Android WebViews follow system font scale; the launcher also supports pinch zoom.

### Fixed

- Existing zero-byte or empty-database save files are treated as corrupt instead of silently recreated.
- A corrupt live save no longer blocks importing a validated `.nlsave`; the damaged file is retained for recovery.
- Exporting over an existing `.nlsave` writes and verifies a temporary file before atomic replacement, preserving the old file on failure.
- Failed imports clean up hidden temporary candidates; save relocation rolls back when source cleanup fails.
- Corrupt launcher settings are preserved and reported instead of silently losing a custom save directory.
- Desktop and Android package installation revalidate the full package identity/content after user prompts.
- Android external `.nlgame`/`.nlsave` copies are bounded before validation, and a single externally opened package launches after installation.
- Android SAF exports report limited durability when the provider cannot confirm persistence; failed writes restore the previous target.
- Android game-start failures and WebView crashes show a recoverable message and back action.
- Mobile dialogs share one focus/Escape stack; touch tiles expose a visible 48px more-actions button; touch targets meet 44/48px minimums; Japanese quick-start text wraps on narrow phones.
- Launcher theme tokens meet WCAG AA contrast in dark and light themes; focus rings, tooltips, context menus, and booth dialogs have improved keyboard and screen-reader behavior.

### Release notes

- 1.0 uses manual updates from GitHub Releases; there is no in-app updater or telemetry.
- See [docs/release-1.0.md](docs/release-1.0.md) for signing credentials, release checklist, platform scope, and known limitations.
