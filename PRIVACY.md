# Privacy

This document describes NarraLeaf Player 1.0.

NarraLeaf Player is a local game launcher and runtime. The 1.0 release does not include telemetry, analytics, advertising SDKs, automatic crash reporting, background downloads or an in-app update service.

## Data stored on the device

Player handles installed `.nlgame` game packages, game saves (including `.nlsave` files imported or exported by the user), launcher settings, and library state. These files are stored locally on the device. Desktop builds can use portable, profile or custom data-directory modes; Android uses app storage together with the system document picker for user-selected imports and exports.

NarraLeaf Player 1.0 does not upload these local files to NarraLeaf as part of its built-in functionality. A file leaves the device only when the user exports, copies or shares it, or when the operating system includes it in backups or synchronization.

## Updates and external services

Version 1.0 updates are manual: the app does not check an update server or download updates in the background. Downloading a release or visiting the GitHub issue tracker takes place through the user's browser or GitHub client and is subject to that service's own privacy policy.

The Android app manifest does not request the `INTERNET` permission.

## Removing local data

Removing a game deletes the Player-managed files for that game, and clearing app data removes the app's storage. On Android, uninstalling Player removes its app-private storage because backup is disabled. On desktop, uninstalling may leave the user-data directory behind, especially for `--data-dir`, `--profile` or portable runs; delete that directory separately if those settings, logs or saves should not remain. Files previously exported to other locations, shared with other apps, or retained by operating-system backups or synchronization must be removed separately.

For a non-sensitive privacy question, follow [SUPPORT.md](SUPPORT.md). Do not post private save files, credentials or personal information in a public issue.
