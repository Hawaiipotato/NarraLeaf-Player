# NarraLeaf Player 1.0.0

NarraLeaf Player runs compiled `.nlgame` games on Windows, macOS and Android.

## Downloads

- Windows x64: NSIS installer or portable executable.
- macOS Apple Silicon: DMG or ZIP.
- Android 8.0 (API 26) and later: universal release APK. The AAB is supplied for store distribution.
- `SHA256SUMS` lists every published binary. Verify a download before opening it.

## Highlights

- Desktop and Android launchers with English, Simplified Chinese and Japanese UI.
- Install and update compiled games, with publisher signature checks and integrity verification.
- SQLite save slots, captures, `.nlsave` import/export, backups and desktop version rollback.
- Desktop booth mode, portable/profile data locations and `.nlgame` file association.
- Android save import/export, external package opening and system back gesture support.

## Compatibility and limitations

- This release uses manual updates from GitHub Releases. It has no in-app updater or telemetry.
- Windows builds are not Authenticode-signed; SmartScreen may warn about an unknown publisher. Choose More info → Run anyway to continue.
- macOS builds are signed with NarraLeaf's self-signed certificate and are not notarized by Apple. On first launch, right-click the app and choose Open, or allow it in System Settings → Privacy & Security.
- The Android APK and AAB are signed with NarraLeaf's release key.
- Android does not support booth mode, version rollback, moving the save directory or cross-version progress transfer.
- Android cannot roll back to an older installed version. Export saves before replacing or uninstalling the app.
- Some Android document providers cannot confirm durable writes. A limited-durability warning means the exported file should be checked before removing the source data.
- Windows ARM64, macOS Intel, Linux and iOS binaries are not part of the 1.0 release.

## Requirements

- Windows or macOS version supported by Electron 38.
- Android 8.0 / API 26 or later.

## Verify

```sh
sha256sum --check SHA256SUMS
```

On macOS, use `shasum -a 256 -c SHA256SUMS`.

## Source and licenses

NarraLeaf Player is licensed under MPL-2.0. The desktop and Android packages include `LICENSE`, `THIRD_PARTY_NOTICES.md` and `SOURCE_CODE.md`. Source code is available at <https://github.com/NarraLeaf/NarraLeaf-Player>.
