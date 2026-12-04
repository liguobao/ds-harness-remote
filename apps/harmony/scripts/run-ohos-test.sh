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
"$BUILD_COMMAND" --no-daemon assembleHap --mode module -p module=entry@ohosTest -p product=default -p buildMode=debug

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

TEST_SUMMARY=$(printf '%s\n' "$TEST_OUTPUT" | awk '
  function parse_int(line, label, out,    rest) {
    if (!match(line, "(^|[^A-Za-z0-9_])" label)) {
      return 0
    }
    rest = substr(line, RSTART + RLENGTH)
    sub(/^[ \t]*/, "", rest)
    if (!match(rest, /^-?[0-9]+/)) {
      return -1
    }
    out[0] = substr(rest, 1, RLENGTH) + 0
    rest = substr(rest, RLENGTH + 1)
    if (rest ~ /^[^ \t,;]/) {
      return -1
    }
    return 1
  }
  {
    sub(/\r$/, "")
    if ($0 ~ /(^|[^A-Za-z0-9_])OHOS_REPORT_CODE:/) {
      rc = parse_int($0, "OHOS_REPORT_CODE:", val)
      if (rc != 1 || val[0] != 0) {
        bad_code = 1
      }
    }
    if ($0 ~ /(^|[^A-Za-z0-9_])OHOS_REPORT_STATUS_CODE:/) {
      rc = parse_int($0, "OHOS_REPORT_STATUS_CODE:", val)
      if (rc != 1 || val[0] < 0) {
        bad_code = 1
      }
    }
    if ($0 ~ /user test finished/) {
      finished = 1
    }
    if ($0 ~ /(^|[^A-Za-z0-9_])Tests run:/) {
      rc_run = parse_int($0, "Tests run:", v_run)
      rc_fail = parse_int($0, "Failure:", v_fail)
      rc_err = parse_int($0, "Error:", v_err)
      rc_pass = parse_int($0, "Pass:", v_pass)
      if (rc_run != 1 || rc_fail != 1 || rc_err != 1 || rc_pass != 1) {
        bad_summary = 1
        next
      }
      run = v_run[0]
      fail = v_fail[0]
      err = v_err[0]
      pass = v_pass[0]
      summaries++
      total_run += run
      total_pass += pass
      if (fail != 0 || err != 0) {
        has_failure = 1
      }
      if ($0 ~ /(^|[^A-Za-z0-9_])Ignore:/) {
        rc_ign = parse_int($0, "Ignore:", v_ign)
        if (rc_ign != 1 || v_ign[0] != 0) {
          has_ignore = 1
        }
      }
      if (run <= 0 || pass <= 0 || pass != run) {
        bad_count = 1
      }
    }
  }
  END {
    if (bad_code || has_failure) {
      print "FAIL:ohosTest 存在失败或错误用例。"
    } else if (has_ignore) {
      print "FAIL:ohosTest 存在被忽略（Ignore）的用例。"
    } else if (bad_summary || summaries == 0) {
      print "FAIL:未检测到明确的 ohosTest 通过摘要（Tests run / Failure / Error / Pass）。"
    } else if (bad_count || total_run <= 0 || total_pass <= 0 || total_pass != total_run) {
      printf "FAIL:ohosTest 未执行有效用例或通过数与执行数不一致（Tests run: %d, Pass: %d）。\n", total_run, total_pass
    } else if (!finished) {
      print "FAIL:未检测到 ohosTest 完成标识（user test finished）。"
    } else {
      printf "PASS:%d/%d\n", total_pass, total_run
    }
  }
')

case "$TEST_SUMMARY" in
  PASS:*)
    echo "HarmonyOS ohosTest 执行通过（${TEST_SUMMARY#PASS:}）：$DEV"
    ;;
  FAIL:*)
    echo "${TEST_SUMMARY#FAIL:}" >&2
    exit 1
    ;;
  *)
    echo "无法解析 ohosTest 输出摘要。" >&2
    exit 1
    ;;
esac
