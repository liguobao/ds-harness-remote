#!/bin/sh
# Build, install, and execute HarmonyOS native ohosTest (entry_test) on a connected device via hdc.
#
#   apps/harmony/scripts/run-ohos-test.sh [hdc-device-id] [test-class]
#
set -eu
cd "$(dirname "$0")/.."

DEV="${1:-}"
TEST_CLASS="${2:-}"
BUNDLE="dsh.r2049.huawei"
TEST_MODULE="entry_test"

if [ ! -f build-profile.local.json5 ]; then
  echo "缺少 build-profile.local.json5：请在 DevEco Studio 选择 Debug 签名，并把设备 UDID 加入 profile。" >&2
  exit 1
fi

BUILD_COMMAND="${HVIGORW:-hvigorw}"
command -v "$BUILD_COMMAND" >/dev/null 2>&1 || {
  echo "找不到 hvigorw；请配置 DevEco SDK PATH 或 HVIGORW。" >&2
  exit 1
}

HDC_COMMAND="${HDC:-hdc}"
command -v "$HDC_COMMAND" >/dev/null 2>&1 || {
  echo "找不到 hdc；请配置 DevEco SDK PATH 或 HDC。" >&2
  exit 1
}

if [ -z "$DEV" ]; then
  DEV=$("$HDC_COMMAND" list targets 2>/dev/null | tr -d '\r' | awk 'NF && $1 != "[Empty]" {print $1; exit}' || true)
  if [ -z "$DEV" ]; then
    echo "没有可用设备（hdc list targets 为空）。" >&2
    exit 1
  fi
  echo "未指定设备，使用 $DEV"
fi

umask 077
BACKUP=$(mktemp "${TMPDIR:-/tmp}/dsh-harmony-profile.XXXXXX")
cp -p build-profile.json5 "$BACKUP"
restore() {
  cp -p "$BACKUP" build-profile.json5
  rm -f "$BACKUP"
}
trap restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cp build-profile.local.json5 build-profile.json5
"$BUILD_COMMAND" --no-daemon assembleHap -p product=default -p buildMode=debug
"$BUILD_COMMAND" --no-daemon --mode module -p module=entry@ohosTest -p product=default -p buildMode=debug assembleHap

APP_HAP="entry/build/default/outputs/default/entry-default-signed.hap"
TEST_HAP="entry/build/default/outputs/ohosTest/entry-ohosTest-signed.hap"

[ -f "$APP_HAP" ] || {
  echo "缺少已签名的应用 Debug HAP：$APP_HAP" >&2
  exit 1
}
[ -f "$TEST_HAP" ] || {
  echo "缺少已签名的 ohosTest Debug HAP：$TEST_HAP" >&2
  exit 1
}

"$HDC_COMMAND" tconn "$DEV" >/dev/null 2>&1 || true
echo "提示：entry@ohosTest（SecureStore.test.ets）使用隔离命名空间 dshremote.ohostest，不读写生产 dshremote.* 数据。" >&2
INSTALL_OUT=$("$HDC_COMMAND" -t "$DEV" install -r "$APP_HAP" "$TEST_HAP" 2>&1)
printf '%s\n' "$INSTALL_OUT"
printf '%s\n' "$INSTALL_OUT" | grep -q "install bundle successfully" || {
  echo "安装应用或 ohosTest HAP 失败。" >&2
  exit 1
}

set +e
if [ -n "$TEST_CLASS" ]; then
  TEST_OUTPUT=$("$HDC_COMMAND" -t "$DEV" shell aa test -b "$BUNDLE" -m "$TEST_MODULE" -s unittest OpenHarmonyTestRunner -s class "$TEST_CLASS" -s timeout 60000 2>&1)
else
  TEST_OUTPUT=$("$HDC_COMMAND" -t "$DEV" shell aa test -b "$BUNDLE" -m "$TEST_MODULE" -s unittest OpenHarmonyTestRunner -s timeout 60000 2>&1)
fi
TEST_RC=$?
set -e

printf '%s\n' "$TEST_OUTPUT"

if [ "$TEST_RC" -ne 0 ]; then
  echo "aa test 命令返回非零退出码：$TEST_RC" >&2
  exit "$TEST_RC"
fi

if printf '%s\n' "$TEST_OUTPUT" | grep -Eq 'OHOS_REPORT_CODE:[[:space:]]*-[12]|(Failure|Error|Ignore):[[:space:]]*[1-9]'; then
  echo "ohosTest 存在失败、错误或被跳过的用例。" >&2
  exit 1
fi

if ! printf '%s\n' "$TEST_OUTPUT" | grep -Eq 'OHOS_REPORT_RESULT:.*Tests run:[[:space:]]*[1-9][0-9]*,.*Failure:[[:space:]]*0,.*Error:[[:space:]]*0,.*Pass:[[:space:]]*[1-9][0-9]*,.*Ignore:[[:space:]]*0'; then
  echo "未检测到有效 ohosTest 通过摘要（要求 Tests run >= 1, Failure: 0, Error: 0, Pass >= 1, Ignore: 0）。" >&2
  exit 1
fi

echo "HarmonyOS ohosTest 执行通过：$DEV"
