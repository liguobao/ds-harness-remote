"""Choose one Haru Android target without logging ADB identifiers."""
import json
import os
import shutil
import secrets
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

DISPOSABLE = "disposable emulator"

# Preloaded on Haru. Pin the SDK tools that run with access to KVM.
IMAGE = "cimg/android@sha256:579db1dc2cf0caaf25e0776ce3d5ee6260838aff970acc0e308937906ac6250b"
BOOT = """
export HOME=/work ANDROID_AVD_HOME=/work/.android/avd
mkdir -p "$ANDROID_AVD_HOME"
echo no | avdmanager create avd -n "$AVD" -k "$SYSTEM_IMAGE" -d pixel_5
exec timeout 100m emulator -avd "$AVD" -port "$PORT" \
    -no-window -no-snapshot -no-audio -no-boot-anim -gpu swiftshader_indirect -memory 3072
"""


class DeviceError(Exception):
    """Only fixed, non-sensitive reasons may be shown in the report."""


def adb(*args, timeout=8):
    try:
        return subprocess.check_output(["adb", *args], stderr=subprocess.DEVNULL,
                                       timeout=timeout, text=True).strip()
    except (subprocess.SubprocessError, OSError):
        return ""


def connected_device(package):
    fallback = None
    for row in adb("devices").splitlines():
        parts = row.split()
        if len(parts) != 2 or parts[1] != "device":
            continue
        serial = parts[0]
        shell = ("-s", serial, "shell")
        if adb(*shell, "getprop", "sys.boot_completed") != "1":
            continue
        features = adb(*shell, "pm", "list", "features")
        if not features or any("android.hardware.type." + kind in features
                               for kind in ("automotive", "television", "watch")):
            continue
        # A concurrent workflow's disposable device is private to its creator.
        if adb(*shell, "getprop", "ro.boot.qemu.avd_name").startswith("dsh-haru-"):
            continue
        if not adb(*shell, "pm", "path", package).startswith("package:"):
            continue
        if serial.startswith("emulator-") or any(
            adb(*shell, "getprop", prop) == "1" for prop in ("ro.boot.qemu", "ro.kernel.qemu")
        ):
            fallback = ("emulator", serial)
        else:
            return "physical", serial
    return fallback


def launch_emulator(work, images, platform, port, avd):
    android = Path(work) / ".android"
    android.mkdir()
    shutil.copyfile(Path.home() / ".android/adbkey.pub", android / "adbkey.pub")
    return subprocess.check_output([
        "docker", "run", "--pull=never", "--rm", "-d", "--log-driver=none",
        "--network", "host", "--device", "/dev/kvm", "--group-add", "circleci",
        "--group-add", str(Path("/dev/kvm").stat().st_gid), "--user", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{images}:/home/circleci/android-sdk/system-images:ro", "-v", f"{work}:/work",
        "-e", f"PORT={port}", "-e", f"AVD={avd}",
        "-e", f"SYSTEM_IMAGE=system-images;{platform};default;x86_64",
        IMAGE, "bash", "-ec", BOOT,
    ], stderr=subprocess.DEVNULL, text=True).strip()


def prepare_emulator(serial, avd, package):
    """Install only in our disposable AVD. A shell exit alone does not prove launch."""
    workspace = Path(os.environ["GITHUB_WORKSPACE"])
    shell = ("-s", serial, "shell")
    for command, phase in [
        (["pnpm", "install", "--frozen-lockfile"], "dependency installation"),
        (["pnpm", "--filter", "./packages/**", "-r", "build"], "workspace build"),
        (["scripts/install-android-release.sh", serial], "APK build or installation"),
    ]:
        if adb(*shell, "getprop", "ro.boot.qemu.avd_name") != avd:
            raise DeviceError("disposable emulator identity changed")
        print(f"Preparing emulator: {phase}", flush=True)
        try:
            subprocess.run(command, check=True, cwd=workspace, timeout=600,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError) as error:
            raise DeviceError(f"{phase} failed") from error

    intent = ("-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", package)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if adb(*shell, "getprop", "ro.boot.qemu.avd_name") != avd:
            raise DeviceError("disposable emulator identity changed")
        activity = adb(*shell, "cmd", "package", "resolve-activity", "--brief", *intent)
        component = activity.rpartition("\n")[2]
        if component.startswith(package + "/"):
            break
        time.sleep(2)
    else:
        raise DeviceError("APK launcher did not become ready")
    # A launcher need not declare CATEGORY_DEFAULT, so am start can reject
    # the implicit intent even when PackageManager resolved it successfully.
    launch = adb(*shell, "am", "start", "-W", "-n", component, timeout=60)
    if "Status: ok" not in launch.splitlines() or not adb(*shell, "pidof", package):
        raise DeviceError("APK launch failed")


@contextmanager
def android_target():
    config = Path(os.environ["GITHUB_WORKSPACE"]) / "apps/android/app.json"
    package = json.loads(config.read_text())["expo"]["android"]["package"]
    target = os.environ.get("HARU_ANDROID_TARGET", "checkout")
    if target not in ("checkout", "physical", "auto"):
        raise DeviceError("invalid Android target")
    if target != "checkout":
        device = connected_device(package)
        if target == "physical" and (not device or device[0] != "physical"):
            raise DeviceError("no eligible physical phone with the app installed")
        if device:
            yield device
            return

    # Never reuse an unrelated AVD or change its APK. The host's ADB server
    # discovers the new emulator on loopback. Only its public key is needed.
    images = Path.home() / ".cache/dsh-haru-android/sdk/system-images"
    image = next(images.glob("android-*/default/x86_64/system.img"), None)
    if not image:
        raise DeviceError("no eligible device and no cached Android system image")
    avd = "dsh-haru-" + secrets.token_hex(8)
    occupied = {row.split()[0] for row in adb("devices").splitlines() if row.strip()}
    port = next((str(p) for p in range(5584, 5553, -2) if f"emulator-{p}" not in occupied), None)
    if port is None:
        raise DeviceError("no available emulator port")
    serial = f"emulator-{port}"
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as work:
        container = launch_emulator(work, images, image.parents[2].name, port, avd)
        try:
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline:
                shell = ("-s", serial, "shell", "getprop")
                if adb(*shell, "ro.boot.qemu.avd_name") == avd and adb(*shell, "sys.boot_completed") == "1":
                    prepare_emulator(serial, avd, package)
                    yield DISPOSABLE, serial
                    return
                time.sleep(2)
            raise DeviceError("emulator boot timed out")
        finally:
            subprocess.run(["docker", "rm", "-f", container], check=True, timeout=30,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
