#!/usr/bin/env bash
# Builds the embedded tailnet sidecar: the Go tsnet component as a shared library per ABI, plus the JNI
# glue that reaches it. Run setup-deps.sh and have the NDK + Go present first.
#
#   bash android/scripts/build-tailscale.sh
#
# Outputs, exactly where the Gradle build picks them up (arm64 only — see the skip note below):
#   app/src/main/jniLibs/arm64-v8a/libtsnetgo.so     the Go sidecar (c-shared; Android cannot exec
#                                                    binaries from app data, so it ships as a library)
#   app/src/main/jniLibs/arm64-v8a/libtscaleglue.so  the JNI bridge that reaches it
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" # android/
GO_DIR="${GO_DIR:-/c/Users/Admin/Desktop/fb-android-deps/go/go}"
NDK="${NDK:-/c/Users/Admin/AppData/Local/Android/Sdk/ndk/28.2.13676358}"
[ -x "$GO_DIR/bin/go.exe" ] || { echo "Go not found at $GO_DIR (set GO_DIR)" >&2; exit 1; }
[ -d "$NDK/toolchains/llvm/prebuilt/windows-x86_64/bin" ] || { echo "NDK not found at $NDK (set NDK)" >&2; exit 1; }
export PATH="$GO_DIR/bin:$PATH"
# tailscale's go.mod asks for a newer toolchain than any given one installed; let Go fetch what it wants
export GOTOOLCHAIN="${GOTOOLCHAIN:-auto}"

TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/windows-x86_64/bin"
# <goarch> <clang target triple> <jniLibs dir>
for SPEC in "arm64 aarch64-linux-android26 arm64-v8a" "x86_64 x86_64-linux-android26 x86_64"; do
  read -r ABI TARGET DIR <<<"$SPEC"
  if [ "$ABI" = "x86_64" ]; then
    # Go has no supported library buildmode for android/x86_64 (neither c-shared nor c-archive), so the
    # emulator APK omits the sidecar; TailscaleBridge then reports "not in this build" and everything
    # else (device-level tailscale, relay) keeps working. Phones are arm64 — the sidecar ships there.
    echo "== $DIR: sidecar skipped (no Go library buildmode for android/x86_64) =="
    continue
  fi
  echo "== $DIR: go sidecar =="
  (
    cd "$HERE/go-tailscale"
    export CGO_ENABLED=1
    export GOOS=android GOARCH="$ABI"
    export CC="$TOOLCHAIN/$TARGET-clang"
    export CXX="$TOOLCHAIN/$TARGET-clang++"
    go build -buildmode=c-shared -o "$HERE/app/src/main/jniLibs/$DIR/libtsnetgo.so" .
    rm -f "$HERE/app/src/main/jniLibs/$DIR/libtsnetgo.h" # c-shared drops a header next to the output; gradle would ship it
  )
  echo "== $DIR: JNI glue =="
  "$TOOLCHAIN/$TARGET-clang++" -O2 -std=c++17 -fPIC -shared \
    "$HERE/app/src/main/cpp/tailnet-glue.cpp" \
    -L "$HERE/app/src/main/jniLibs/$DIR" -ltsnetgo -llog \
    -Wl,-rpath,'$ORIGIN' \
    -o "$HERE/app/src/main/jniLibs/$DIR/libtscaleglue.so"
done
echo "built:"
ls -la "$HERE"/app/src/main/jniLibs/*/libtscaleglue.so