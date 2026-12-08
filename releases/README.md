# Release builds

The installable Android builds of the app, kept here as Git LFS objects (the phone build is 107 MB, over
GitHub's 100 MB per-file limit for ordinary git files). The `release` workflow
(`.github/workflows/release.yml`) attaches these same files to the GitHub Release of whichever tag triggers
it (from `v1.1.1` on; the workflow reads the tag off the push), so the release page carries them too — same
bytes, two doors. Older tags keep the builds they were cut with.

| File | For | Notes |
| --- | --- | --- |
| `app-arm64-v8a-release.apk` | phones (every current Android phone is arm64) | full app incl. the embedded tailnet sidecar |
| `app-x86_64-release.apk` | emulators (MuMu etc.) | no tailnet sidecar — Go has no library buildmode for android/x86_64; the app says so in its settings |

Rebuild both from a clean clone with the sequence in [`android/README.md`](../android/README.md)
(`setup-deps.sh` → `build-native.sh` → `build-tailscale.sh` → `copy-assets.sh` → `build-apk.sh`), then
bump `versionCode` in `android/app/build.gradle`, copy the outputs here and commit; then cut a tag
(`git tag vX.Y.Z && git push origin vX.Y.Z`) — pushing the tag is what triggers the release workflow.