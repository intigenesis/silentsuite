#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
set -euo pipefail

# Reuse the pinned toolchain provisioned by build-etebase-client-16kb.sh.
# Keep these comparison libraries out of the app, the AAR and the upload staging area.
cd "$(dirname "$0")/.."
source scripts/reproducible-build-contract.sh
ss_require_clean_toolchain_env
ss_canonical_rust_env
work=$(mktemp -d "${RUNNER_TEMP:?}/sync-core.XXXXXXXX")
trap 'rm -r -- "$work"' EXIT
export CARGO_TARGET_DIR="$work/target"
build=(cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" build --manifest-path sync-core/jni/Cargo.toml --release --locked --offline)

# A successful cross-build alone cannot detect a mismatched Java method signature.
"${build[@]}"
javac -d "$work" sync-core/jni/RustSyncPolicy.java
java -Xcheck:jni -Djava.library.path="$CARGO_TARGET_DIR/release" -cp "$work" io.silentsuite.sync.syncadapter.RustSyncPolicy

bin="${ANDROID_NDK_HOME:?}/toolchains/llvm/prebuilt/linux-x86_64/bin"
lib=libsilentsuite_sync_jni.so
build_android() {
    local abi=$1 target=$2 clang=$3
    RUSTFLAGS="-Clinker=$bin/$clang -Clink-arg=-Wl,-z,max-page-size=16384 -Clink-arg=-Wl,-z,common-page-size=16384" \
        "${build[@]}" --target "$target"
    mkdir -p "$work/jni/$abi"
    cp "$CARGO_TARGET_DIR/$target/release/$lib" "$work/jni/$abi/"
}
build_android arm64-v8a aarch64-linux-android aarch64-linux-android21-clang
build_android armeabi-v7a armv7-linux-androideabi armv7a-linux-androideabi21-clang
build_android x86 i686-linux-android i686-linux-android21-clang
build_android x86_64 x86_64-linux-android x86_64-linux-android21-clang

(cd "$work" && zip -qr comparison.zip jni)
python3 scripts/verify-native-16kb.py --require-lib "$lib" --require-android-ndk-major "$lib=28" "$work/comparison.zip"

# Package the arm64 library and the classes checked above as a test-only APK for a phone
# (sync-core/jni/policytest/README.md). The signing key is throwaway: it is deleted with $work.
tools="${ANDROID_HOME:?}/build-tools/36.0.0"
android_jar="$ANDROID_HOME/platforms/android-36/android.jar"
policytest=sync-core/jni/policytest
stage="$work/policytest"
apk_dir="$RUNNER_TEMP/sync-policy-test-only"
apk="$apk_dir/sync-policy-test-only-arm64.apk"
mkdir -p "$stage/classes" "$stage/lib/arm64-v8a"
mkdir "$apk_dir"

javac -cp "$work:$android_jar" -d "$stage/classes" "$policytest/SyncPolicyInstrumentation.java"
"$tools/d8" --min-api 29 --lib "$android_jar" --output "$stage" \
    "$work/io/silentsuite/sync/syncadapter/RustSyncPolicy.class" \
    "$stage/classes/io/silentsuite/sync/policytest/SyncPolicyInstrumentation.class"
"$tools/aapt2" link --manifest "$policytest/AndroidManifest.xml" -I "$android_jar" -o "$stage/unaligned.apk"
cp "$work/jni/arm64-v8a/$lib" "$stage/lib/arm64-v8a/"
# extractNativeLibs=false: Android maps the library from the APK, so store it uncompressed and 16 KB aligned.
(cd "$stage" && zip -qX unaligned.apk classes.dex && zip -qX0 unaligned.apk "lib/arm64-v8a/$lib")
"$tools/zipalign" -P 16 4 "$stage/unaligned.apk" "$stage/aligned.apk"

keytool -genkeypair -keystore "$stage/throwaway.p12" -storetype PKCS12 -storepass throwaway \
    -alias throwaway -keyalg RSA -keysize 2048 -dname "CN=Sync policy test only"
"$tools/apksigner" sign --ks "$stage/throwaway.p12" --ks-pass pass:throwaway \
    --v4-signing-enabled false --out "$apk" "$stage/aligned.apk"
"$tools/apksigner" verify "$apk"
"$tools/zipalign" -c -P 16 4 "$apk"
sha256sum "$apk"
