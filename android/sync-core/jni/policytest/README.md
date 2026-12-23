# Sync policy test on a phone

CI packages the ARM64 `libsilentsuite_sync_jni.so` and `RustSyncPolicy.java` as a
test-only APK, `io.silentsuite.sync.policytest`. It runs the same 95 sync policy checks
on Android that CI runs on the desktop JVM. It is separate from the SilentSuite app:
it has no permissions, launcher icon or backup, and touches no account or calendar data.

Same-repository pull requests upload it for three days as `sync-policy-test-only-arm64-<sha>`,
in the "Build Etebase 16 KB AAR once per run" job of the Android build workflow. `<sha>` is
GitHub's test merge commit, not the branch head. The "Check sync policy" step prints the
APK's SHA-256. It never goes into the app, the
Etebase AAR or a release.

## Run it

Download and unzip the artifact. Connect one ARM64 phone running Android 10 or newer
with USB debugging on. In the unzipped folder, fill in the SHA-256 from the CI log and
paste the whole block into bash. It stops if the package is already on the phone, never
replaces an installed copy, and uninstalls only the exact APK it installed.

```bash
(
set -euo pipefail
expected='<SHA-256 from the CI log>'
apk=sync-policy-test-only-arm64.apk
package=io.silentsuite.sync.policytest

echo "$expected  $apk" | sha256sum --check --strict
[ "$(adb shell getprop ro.product.cpu.abi | tr -d '\r')" = arm64-v8a ]
adb shell 'getprop ro.product.model; getprop ro.build.version.release; getconf PAGE_SIZE'

packages=$(adb shell pm list packages | tr -d '\r')
if grep -qx "package:$package" <<<"$packages"; then
  echo "STOP: $package is already installed; leaving it alone"; exit 1
fi
adb install -R -t "$apk"   # -R refuses to replace an existing package

status=0
timeout 60 adb shell am instrument -w -r \
  "$package/.SyncPolicyInstrumentation" >policy-test.txt || status=$?
echo '--- raw output'; cat policy-test.txt
echo "--- adb exit status: $status"
output=$(tr -d '\r' <policy-test.txt)
result=FAIL
if [ "$status" = 0 ] \
  && grep -qx 'INSTRUMENTATION_RESULT: stream=95 sync policy checks passed' <<<"$output" \
  && grep -qx 'INSTRUMENTATION_CODE: -1' <<<"$output"
then result=PASS; fi
echo "$result"

# Clean up only if the installed file is the APK checked above.
installed=$(adb shell pm path "$package" | tr -d '\r')
actual=$(adb shell sha256sum "${installed#package:}" | cut -d' ' -f1)
if [ "$actual" != "$expected" ]; then
  echo "STOP: the installed APK is not the one tested; leaving it alone"; exit 1
fi
adb uninstall "$package"
[ "$result" = PASS ]
)
```

Accept only `PASS` followed by a successful uninstall. Keep the full output with the
result: the raw `INSTRUMENTATION_RESULT` and `INSTRUMENTATION_CODE` lines, the adb exit
status, the phone details and the APK's SHA-256. `am instrument` can exit with status 0
after a failed check, so the exit status alone proves nothing.

## When it fails

| Output | Meaning |
| --- | --- |
| `INSTRUMENTATION_CODE: 1` with `FAIL ...` lines and `N of 95 sync policy checks failed` | Rust returned a different decision |
| `INSTRUMENTATION_CODE: 1` with `UnsatisfiedLinkError` | The library did not load, or its method name does not match |
| `INSTRUMENTATION_CODE: 0` with `Process crashed` | A native crash; see `adb logcat -b crash -d` |
| `INSTRUMENTATION_FAILED` | The package is not installed |
| No `INSTRUMENTATION_CODE` | The run hung for 60 seconds (adb exit status 124) or the phone disconnected. If the block stopped before cleanup, compare the installed APK's SHA-256 before uninstalling |
| `INSTALL_FAILED_TEST_ONLY` | `-t` is missing |
| `STOP: ... already installed` or `INSTALL_FAILED_ALREADY_EXISTS` | A copy is on the phone that this run did not install. Find out whose it is before removing it |
| `INSTALL_FAILED_NO_MATCHING_ABIS` | Not an ARM64 phone |
