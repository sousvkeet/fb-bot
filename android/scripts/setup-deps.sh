#!/usr/bin/env bash
# One-time setup: bring the nodejs-mobile pieces into the project.
#
#   deps/include/node   the Node headers the JNI glue compiles against
#   app/src/main/jniLibs/<abi>/libnode.so   the prebuilt Node runtime (nodejs-mobile v18.20.4)
#
# The upstream release is downloaded once, outside the repo; point NODEJS_MOBILE_DIR at the extracted
# folder (default: ~/Desktop/fb-android-deps/extracted). See android/README.md for the download URL.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" # android/
DEPS="${NODEJS_MOBILE_DIR:-$HOME/Desktop/fb-android-deps/extracted}"

if [ ! -f "$DEPS/bin/arm64-v8a/libnode.so" ]; then
  echo "nodejs-mobile libraries not found in: $DEPS" >&2
  echo "Download nodejs-mobile-v18.20.4-android.zip from" >&2
  echo "  https://github.com/nodejs-mobile/nodejs-mobile/releases/tag/v18.20.4" >&2
  echo "extract it, then re-run with NODEJS_MOBILE_DIR=/path/to/extracted" >&2
  exit 1
fi

mkdir -p "$HERE/deps"
if [ ! -d "$HERE/deps/include/node" ]; then
  cp -r "$DEPS/include" "$HERE/deps/include"
  echo "copied Node headers -> deps/include"
fi

for ABI in arm64-v8a x86_64; do
  mkdir -p "$HERE/app/src/main/jniLibs/$ABI"
  cp -f "$DEPS/bin/$ABI/libnode.so" "$HERE/app/src/main/jniLibs/$ABI/libnode.so"
  echo "copied libnode.so -> app/src/main/jniLibs/$ABI/"
done

# libnode.so (and the JNI glue) link against the C++ runtime as a shared library — Android does not ship
# a loadable libc++ for apps, so it must travel with the APK. Take it from the NDK's sysroot.
NDK="${NDK_HOME:-/c/Users/Admin/AppData/Local/Android/Sdk/ndk/28.2.13676358}"
SYSROOT="$NDK/toolchains/llvm/prebuilt/windows-x86_64/sysroot/usr/lib"
case "$OSTYPE" in msys*|mingw*|cygwin*) ;; *) SYSROOT="$NDK/toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib";; esac
for pair in "arm64-v8a:aarch64-linux-android" "x86_64:x86_64-linux-android"; do
  ABI="${pair%%:*}"; TGT="${pair##*:}"
  cp -f "$SYSROOT/$TGT/libc++_shared.so" "$HERE/app/src/main/jniLibs/$ABI/libc++_shared.so"
  echo "copied libc++_shared.so -> app/src/main/jniLibs/$ABI/"
done

echo "setup-deps: done"