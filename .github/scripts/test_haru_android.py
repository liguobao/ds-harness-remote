import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import haru_android as android
import haru_e2e

WORKSPACE = str(Path(__file__).resolve().parents[2])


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

    def test_physical_requires_a_phone_and_never_provisions_an_emulator(self):
        with (patch.dict(os.environ, GITHUB_WORKSPACE=WORKSPACE, HARU_ANDROID_TARGET="physical"),
              patch.object(android, "connected_device") as choose,
              patch.object(android, "launch_emulator") as launch):
            for device in (None, ("emulator", "existing")):
                choose.return_value = device
                with self.subTest(device=device), self.assertRaises(android.DeviceError):
                    with android.android_target():
                        self.fail("physical mode accepted an ineligible device")
            choose.return_value = ("physical", "phone")
            with android.android_target() as selected:
                self.assertEqual(selected, choose.return_value)
            launch.assert_not_called()

    def test_checkout_never_uses_installed_app_or_falls_back_on_missing_image(self):
        with (tempfile.TemporaryDirectory() as home,
              patch.dict(os.environ, HOME=home, GITHUB_WORKSPACE=WORKSPACE, HARU_ANDROID_TARGET="checkout"),
              patch.object(android, "connected_device", return_value=("physical", "phone")) as choose,
              self.assertRaises(android.DeviceError)):
            with android.android_target():
                self.fail("checkout mode reused a device")
        choose.assert_not_called()

    def test_auto_keeps_the_installed_emulator_fallback(self):
        with (patch.dict(os.environ, GITHUB_WORKSPACE=WORKSPACE, HARU_ANDROID_TARGET="auto"),
              patch.object(android, "connected_device", return_value=("emulator", "existing")),
              android.android_target() as selected):
            self.assertEqual(selected, ("emulator", "existing"))

    def test_disposable_device_requires_owned_avd_and_is_removed_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            image = home / ".cache/dsh-haru-android/sdk/system-images/android-35/default/x86_64/system.img"
            image.parent.mkdir(parents=True)
            image.touch()
            with (patch.dict(os.environ, HOME=tmp, RUNNER_TEMP=tmp, GITHUB_WORKSPACE=WORKSPACE,
                             HARU_ANDROID_TARGET="auto"),
                  patch.object(android, "adb", side_effect=[
                      "", "emulator-5584 device", "unrelated", "dsh-haru-test", "1"]),
                  patch.object(android.secrets, "token_hex", return_value="test"),
                  patch.object(android.time, "sleep") as sleep,
                  patch.object(android, "launch_emulator", return_value="owned-id"),
                  patch.object(android, "prepare_emulator") as prepare,
                  patch.object(android.subprocess, "run") as stop):
                with self.assertRaisesRegex(RuntimeError, "test failure"):
                    with android.android_target() as device:
                        self.assertEqual(device, ("disposable emulator", "emulator-5582"))
                        raise RuntimeError("test failure")
                sleep.assert_called_once()
                prepare.assert_called_once()
                self.assertEqual(stop.call_args.args[0], ["docker", "rm", "-f", "owned-id"])

    def test_no_install_on_replaced_emulator(self):
        with (patch.dict(os.environ, GITHUB_WORKSPACE="."),
              patch.object(android, "adb", return_value="another-avd"),
              patch.object(android.subprocess, "run") as command):
            with self.assertRaises(android.DeviceError):
                android.prepare_emulator("emulator-5584", "owned", "app")
            command.assert_not_called()

    def test_launcher_readiness_and_failed_launch(self):
        for launch, pid in [("Status: ok", "42"), ("Status: ok", ""), ("Error", "42")]:
            with (self.subTest(launch=launch, pid=pid),
                  patch.dict(os.environ, GITHUB_WORKSPACE="."),
                  patch.object(android, "adb", side_effect=[
                      "owned", "owned", "owned", "owned", "No activity found",
                      "owned", "app/.Launcher", launch, pid]) as adb,
                  patch.object(android.subprocess, "run"),
                  patch.object(android.time, "sleep") as sleep,
                  patch("builtins.print")):
                if launch == "Status: ok" and pid:
                    android.prepare_emulator("emulator-5584", "owned", "app")
                else:
                    with self.assertRaises(android.DeviceError):
                        android.prepare_emulator("emulator-5584", "owned", "app")
                sleep.assert_called_once()
                adb.assert_any_call("-s", "emulator-5584", "shell", "am", "start", "-W",
                                    "-n", "app/.Launcher", timeout=60)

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
