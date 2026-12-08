#!/usr/bin/env bash
# Compiles the JNI glue (app/src/main/cpp/node-glue.cpp) into libnodeglue.so for each ABI, linking it
# against the bundled libnode.so. Needs the NDK; override NDK_HOME if yours lives elsewhere.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" # android/
NDK="${NDK_HOME:-/c/Users/Admin/AppData/Local/Android/Sdk/ndk/28.2.13676358}"
BIN="$NDK/toolchains/llvm/prebuilt/windows-x86_64/bin"
JNI="$HERE/app/src/main/jniLibs"

if [ ! -x "$BIN/clang++.exe" ]; then
  echo "NDK clang++ not found at: $BIN" >&2
  echo "Set NDK_HOME to your NDK (the project was built with 28.2.13676358)." >&2
  exit 1
fi

for pair in "arm64-v8a:aarch64-linux-android26" "x86_64:x86_64-linux-android26"; do
  ABI="${pair%%:*}"
  TARGET="${pair##*:}"
  if [ ! -f "$JNI/$ABI/libnode.so" ]; then
    echo "missing libnode.so for $ABI — run scripts/setup-deps.sh first" >&2
    exit 1
  fi
  "$BIN/clang++.exe" --target="$TARGET" -O2 -std=c++17 -fPIC -shared \
    -I"$HERE/deps/include/node" \
    -o "$JNI/$ABI/libnodeglue.so" \
    "$HERE/app/src/main/cpp/node-glue.cpp" \
    -L"$JNI/$ABI" -lnode -llog \
    -Wl,-rpath,'$ORIGIN'
  echo "built libnodeglue.so for $ABI"
done