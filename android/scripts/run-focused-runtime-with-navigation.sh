#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "usage: $0 <api-level> <shard> <navigation-mode>" >&2
  exit 2
fi

api_level="$1"
shard="$2"
navigation_mode="$3"

if [[ -n "$navigation_mode" ]]; then
  case "$navigation_mode" in
    2) adb shell cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural ;;
    0) adb shell cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.threebutton ;;
    *) echo "unsupported requested navigation mode: $navigation_mode" >&2; exit 1 ;;
  esac

  actual_navigation_mode=""
  for _ in {1..10}; do
    actual_navigation_mode="$(adb shell settings get secure navigation_mode | tr -d '\r')"
    [[ "$actual_navigation_mode" == "$navigation_mode" ]] && break
    sleep 1
  done
  if [[ "$actual_navigation_mode" != "$navigation_mode" ]]; then
    echo "navigation mode activation failed: expected $navigation_mode, got $actual_navigation_mode" >&2
    exit 1
  fi
fi

# On API 35 the unlock key sent at boot sometimes takes longer than Android's five second input timeout.
# Most runs in which the app never got window focus started that way, so a leftover "not responding"
# dialog is the likely cause. Print what has focus, close such a dialog and prevent new ones. The app is
# not installed yet. If it hangs during a test, Android now kills it, which still fails the run.
if [[ "$api_level" == "35" ]]; then
  adb shell settings put global hide_error_dialogs 1
  echo "Window focus and last ANR before the tests:"
  adb shell dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' || true
  adb shell dumpsys window lastanr | grep -E 'no ANR|ANR time|at fault|Reason:' || true
  adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS
fi

exec bash "$(dirname "$0")/run-focused-runtime-tests.sh" "$api_level" "$shard"
