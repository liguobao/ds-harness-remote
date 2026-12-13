import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import haru_android as android
import haru_e2e


class AndroidTargetTests(unittest.TestCase):
    def choose(self, devices):
        def adb(*args):
            if args == ("devices",):
                return "\n".join(f"{key}\t{value.get('state', 'device')}" for key, value in devices.items())
            _, serial, _, *command = args
            props = devices[serial]
            if command[0] == "getprop":
                return props.get(command[1], "1" if command[1] == "sys.boot_completed" else "")
            if command == ["pm", "list", "features"]:
                return props.get("features", "feature:android.hardware.touchscreen")
            self.assertEqual(command, ["pm", "path", "app"])
            return props.get("apk", "package:base.apk")

        with patch.object(android, "adb", adb):
            return android.connected_device("app")

    def test_phone_wins_regardless_of_adb_order(self):
        self.assertEqual(self.choose({"emulator-5554": {}, "phone": {}}), ("physical", "phone"))

    def test_emulator_fallback_including_network_adb(self):
        for serial, props in [("emulator-5554", {}), ("network", {"ro.boot.qemu": "1"})]:
            with self.subTest(serial=serial):
                self.assertEqual(self.choose({"phone": {"state": "offline"}, serial: props}),
                                 ("emulator", serial))

    def test_ineligible_devices_are_never_selected(self):
        self.assertIsNone(self.choose({
            "emulator-5554": {"features": "feature:android.hardware.type.automotive"},
            "emulator-5556": {"ro.boot.qemu.avd_name": "dsh-haru-other"},
            "phone": {"apk": ""}, "starting": {"sys.boot_completed": "0"},
            "unknown": {"state": "unauthorized"},
        }))

    def test_disposable_device_requires_owned_avd_and_is_removed_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            image = home / ".cache/dsh-haru-android/sdk/system-images/android-35/default/x86_64/system.img"
            image.parent.mkdir(parents=True)
            image.touch()
            with (patch.dict(os.environ, HOME=tmp, RUNNER_TEMP=tmp,
                             GITHUB_WORKSPACE=str(Path(__file__).resolve().parents[2])),
                  patch.object(android, "adb", side_effect=[
                      "", "emulator-5584 device", "unrelated", "dsh-haru-test", "1"]),
                  patch.object(android.secrets, "token_hex", return_value="test"),
                  patch.object(android.time, "sleep") as sleep,
                  patch.object(android, "launch_emulator", return_value="owned-id"),
                  patch.object(android.subprocess, "run") as stop):
                with self.assertRaisesRegex(RuntimeError, "test failure"):
                    with android.android_target() as device:
                        self.assertEqual(device, ("disposable emulator", "emulator-5582"))
                        raise RuntimeError("test failure")
                sleep.assert_called_once()
                self.assertEqual(stop.call_args.args[0], ["docker", "rm", "-f", "owned-id"])

    def test_cleanup_failure_overrides_success_without_disclosing_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp) / "result.md"
            report.write_text("- Run outcome: Passed\n- CLEANUP: passed\n")
            with (patch.dict(os.environ, HARU_REPORT=str(report)),
                  patch.object(haru_e2e, "android_target") as target,
                  patch.object(haru_e2e, "run", return_value=0),
                  patch("builtins.print") as output):
                target.return_value.__enter__.return_value = (android.DISPOSABLE, "private-id")
                target.return_value.__exit__.side_effect = OSError("private-id")
                self.assertEqual(haru_e2e.main(), 1)
                self.assertNotIn("private-id", str(output.call_args_list) + report.read_text())
                self.assertNotIn("Passed", report.read_text())
