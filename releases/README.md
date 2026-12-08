# Release builds

The installable Android builds of the app, kept here as Git LFS objects (the phone build is 107 MB, over
GitHub's 100 MB per-file limit for ordinary git files). The `release` workflow
(`.github/workflows/release.yml`) attaches these same files to the GitHub Release for tag `v1.1.0` whenever
this folder changes, so the release page carries them too — same bytes, two doors.

| File | For | Notes |
| --- | --- | --- |
| `app-arm64-v8a-release.apk` | phones (every current Android phone is arm64) | full app incl. the embedded tailnet sidecar |
| `app-x86_64-release.apk` | emulators (MuMu etc.) | no tailnet sidecar — Go has no library buildmode for android/x86_64; the app says so in its settings |

Rebuild both from a clean clone with the sequence in [`android/README.md`](../android/README.md)
(`setup-deps.sh` → `build-native.sh` → `build-tailscale.sh` → `copy-assets.sh` → `build-apk.sh`), then
bump `versionCode` in `android/app/build.gradle`, copy the outputs here and commit: pushing this folder is
what triggers the release workflow.