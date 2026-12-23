"""The sync policy phone test stays a separate, test-only package.

tests/test_android_ci_speed_static.py pins its artifact upload.
"""

from pathlib import Path
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "android/scripts/test-sync-core-jni.sh"
PACKAGE = "io.silentsuite.sync.policytest"
ANDROID = "{http://schemas.android.com/apk/res/android}"


def test_manifest_declares_only_a_self_targeting_test():
    manifest = ElementTree.parse(ROOT / "android/sync-core/jni/policytest/AndroidManifest.xml").getroot()

    assert manifest.get("package") == PACKAGE
    # No permission, and no component inside the application: so no launcher entry either.
    assert [child.tag for child in manifest] == ["uses-sdk", "application", "instrumentation"]
    application = manifest.find("application")
    assert len(application) == 0
    assert application.get(f"{ANDROID}testOnly") == "true"
    assert application.get(f"{ANDROID}allowBackup") == "false"
    assert manifest.find("instrumentation").get(f"{ANDROID}targetPackage") == PACKAGE


def test_apk_stays_out_of_the_app_the_etebase_artifact_and_releases():
    script = SCRIPT.read_text(encoding="utf-8")
    assert 'apk_dir="$RUNNER_TEMP/sync-policy-test-only"\n' in script
    assert '--out "$apk"' in script
    assert "etebase-16kb-artifact" not in script and "app/" not in script

    for workflow in (ROOT / ".github/workflows").glob("*.y*ml"):
        if workflow.name != "build-android.yml":
            text = workflow.read_text(encoding="utf-8")
            assert "sync-policy-test-only" not in text and SCRIPT.name not in text, workflow.name
    for name in ("build.gradle", "settings.gradle", "app/build.gradle"):
        assert "sync-core" not in (ROOT / "android" / name).read_text(encoding="utf-8"), name


def test_script_signs_with_a_key_that_is_deleted_with_its_work_folder():
    script = SCRIPT.read_text(encoding="utf-8")
    assert "trap 'rm -r -- \"$work\"' EXIT" in script
    assert 'stage="$work/policytest"\n' in script
    assert script.count("--ks ") == 1 and '--ks "$stage/throwaway.p12"' in script
    assert '-keystore "$stage/throwaway.p12"' in script
