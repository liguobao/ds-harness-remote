"""Stream only known CI markers and publish diagnostics from a closed vocabulary."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from haru_android import DISPOSABLE, DeviceError, android_target

CHECKS = {
    "BUILD": ["build_failed", "host_offline", "server_start_failed", "dsh_version_mismatch"],
    "DEVICE": ["adb_offline", "fresh_user_creation_failed", "app_unavailable"],
    "PERMISSION": ["health_timeout", "unexpected_health_response", "address_save_failed",
                   "permission_toggle_failed", "permission_recovery_failed"],
    "LAN": ["connection_timeout", "unexpected_transport"],
    "SESSION": ["session_create_failed", "rename_failed", "title_mismatch", "session_id_mismatch"],
    "RELAY": ["connection_timeout", "unexpected_transport", "session_read_failed", "session_id_mismatch"],
    "RECONNECT": ["server_restart_failed", "recovery_timeout", "unexpected_transport",
                  "app_process_replaced", "session_read_failed", "session_id_mismatch"],
    "CLEANUP": ["user_restore_failed", "temporary_user_remains", "port_still_open",
                "temporary_files_remain", "owner_state_changed"],
}
COMMON = ["blocked_by_prior_failure", "cause_undetermined"]
OPTIONS = {
    stage: ["passed"] + [f"{status}:{reason}" for status in ("failed", "unverified")
                         for reason in reasons + COMMON]
    for stage, reasons in CHECKS.items()
}
SCHEMA = {"type": "object", "additionalProperties": False, "required": list(CHECKS),
          "properties": {s: {"type": "string", "enum": values} for s, values in OPTIONS.items()}}
PROMPT = """Use the installed $dsh-e2e skill on this runner, testing the exact checked-out HARU_TARGET_SHA.
The workflow owns the two-version matrix; run only this job's assigned DSH version.
This job tests exactly @deepseek-ai/dsh@{dsh_version}. Install that exact version in
an isolated runtime and DSH_HOME; do not reuse or upgrade the runner's existing DSH.
Use the same checked-out Remote plugin for both DSH versions. This is a DSH runtime
compatibility check, not a comparison of two Remote plugin versions.
Verify the running Host's DSH package version and executable location before BUILD passes;
if it differs, report BUILD=failed:dsh_version_mismatch. Never substitute another version
or use DSH_REMOTE_HARNESS_VERSION to make a different runtime claim the selected version.
Run every stage for this version even if another matrix job already passed it.
Before building, read AGENTS.md and docs/CONTRIBUTING.zh.md. Select Node satisfying the
checked-out packages/tui/package.json engines and pnpm from root packageManager;
put both on PATH for every build and runtime command, not only the initial shell.
In the isolated source checkout run pnpm install --frozen-lockfile, then
pnpm --filter './packages/**' -r build, then pnpm --filter @ds-harness-remote/server build.
Do not build Plugin with only protocol/server selected: crypto, webrtc, client-core
and the other workspace dependencies must have their generated outputs first.
Build isolated Server and Host. The runner has already selected the Android target.
Use only adb -s "$ANDROID_SERIAL" for all Android operations, including cleanup. Do not
select another device, use reverse/proxies, or report emulator results as physical.
{device_setup}
Test saving the server URL, disabling and restoring application network access. Confirm
the app actually loses access and recovers against the same healthy LAN endpoint.
Verify actual LAN and forced Relay, session creation/rename/readback by ID, and automatic
recovery of the original foreground app after a Server restart with the same session ID.
Expand the app's network details to verify the active connection, not the probe
order. Require LAN and a matching local WebRTC candidate pair for the LAN check.
P2P, TURN and Relay do not count as LAN. Verify actual Server relay after switching.
Keep addresses, identifiers, UI dumps and credentials out of reports and logs.
Clean up all run resources and verify closed ports. {device_cleanup}
Before each stage send a standalone progress message containing exactly the stage key
from the schema. On observing a failure immediately emit STAGE=failed:reason as a
standalone message using the enum for that stage, before moving to cleanup.
In the final object mark unobserved checks unverified. Use cause_undetermined only
when the cause could not be established.

Work efficiently:
- Do not re-check a stage that already passed. Emit the next stage key and continue.
- Keep an ambiguous check bounded: retry at most twice. If it is still unclear, record the
  matching failed or unverified value and finish cleanup rather than looping.
- For PERMISSION, a request already in flight before networking was disabled can still finish
  after it is restored. That does not prove access survived. After toggling, check a newly
  started request with a bounded wait (up to 60 seconds). If the observation is ambiguous,
  retry once with a fresh attempt rather than looping indefinitely.
- Use the live Network details panel for LAN evidence: its Connection method must show
  Direct LAN and its Candidate path must be a matching local pair (for example private →
  private). The Settings diagnostics transport field or an older Connection log entry is not
  authoritative when the live Network details panel is unambiguous. Pass LAN and continue.
- Let a bounded wait finish inside one command (yield_time_ms up to 60000) instead of starting
  repeated short sleeps or polling the same state every few seconds.
"""
INSTALLED = """Create a fresh Android user and use the device-installed APK. Never replace it.
Only change the temporary user's app settings. After install-existing
and switch-user, wait up to 60 seconds for the expected current user to be unlocked and
for that user's package manager to resolve the installed app's launcher activity before
starting it. Treat a readiness timeout as app_unavailable; report any subsequent
launch failure normally rather than suppressing it.
"""
RESTORE_USER = """During cleanup, restore the original user, verify the owner state is unchanged
and wait for the user switch to finish;
use adb shell am switch-user -w when supported. get-current-user alone is not a
completion barrier: it can report the original user while Android still considers
the test user current for removal. Within a bounded 60-second cleanup budget, use
adb shell pm remove-user --wait for only this run's test user. If removal is refused
because that user is still current during the switch, wait for switch completion
and retry removal within the same budget; never target the original or other users.
Confirm the test user is absent from pm list users. Report cleanup failure if the
budget expires or another error remains, not for an intermediate switch refusal.
Android removal is asynchronous without --wait; its Removing state is not completion.
"""
FRESH_AVD = """This is a new, isolated Android phone AVD for this run only. Its initial
user is fresh and will be destroyed with the AVD by the runner. Use this user directly.
The runner has built the checkout APK for this AVD, installed it, checked the launcher
and started the app. Do not rebuild, reinstall or switch users. In DEVICE verify that
the app is running and its UI is usable. For PERMISSION use the AVD's Android debugging
commands 'cmd connectivity set-chain3-enabled true' and 'cmd connectivity
set-package-networking-enabled false PACKAGE' for the app package from apps/android/app.json.
Restore package networking to true and the chain to false even on failure.
"""


def run(target):
    disposable = target == DISPOSABLE
    prompt = PROMPT.format(dsh_version=os.environ["HARU_DSH_VERSION"],
                           device_setup=FRESH_AVD if disposable else INSTALLED,
                           device_cleanup="Leave AVD teardown to the runner." if disposable else RESTORE_USER)
    client = "checkout APK" if disposable else "device-installed APK"
    artifact = Path(os.environ["HARU_REPORT"])
    stage = "STARTUP"
    observed = {}

    def record(name, value):
        previous = observed.get(name)
        if previous is None or previous == "passed" or (
            previous.startswith("unverified:") and value.startswith("failed:")
        ):
            observed[name] = value

    def publish(outcome):
        lines = ["## Haru Android E2E", "", f"- Host and Server commit: `{os.environ['HARU_TARGET_SHA']}`",
                 f"- DSH version: `{os.environ['HARU_DSH_VERSION']}`",
                 f"- Android client: {target} ({client})", f"- Last reported stage: {stage}",
                 f"- Run outcome: {outcome}", ""]
        lines.extend(f"- {name}: {value.replace(':', ' — ').replace('_', ' ')}"
                     for name, value in observed.items())
        tmp = artifact.with_suffix(".tmp")
        tmp.write_text("\n".join(lines) + "\n")
        tmp.replace(artifact)

    publish("Started; no final result received")
    try:
        with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as private:
            schema, result = (Path(private) / n for n in ("schema", "result"))
            schema.write_text(json.dumps(SCHEMA))
            args = ["timeout", "--kill-after=30s", "80m", "codex", "exec", "--sandbox",
                    "danger-full-access", "--json", "--output-schema", str(schema),
                    "--output-last-message", str(result), "-C", os.environ["GITHUB_WORKSPACE"], "-"]
            with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL) as proc:
                proc.stdin.write(prompt.encode())
                proc.stdin.close()
                for raw in proc.stdout:
                    try:
                        item = json.loads(raw).get("item") or {}
                        if item.get("type") != "agent_message":
                            continue
                        marker = item["text"].strip()
                    except (ValueError, KeyError, AttributeError):
                        continue
                    name, sep, value = marker.partition("=")
                    if name not in OPTIONS or (sep and value not in OPTIONS[name]):
                        continue
                    stage = name
                    if sep:
                        record(name, value)
                    print(marker, flush=True)
                    publish("Running; final result pending")
                code = proc.wait()
            if code:
                publish("Codex time budget expired" if code == 124 else f"Codex exited with code {code}")
                return 1
            data = json.loads(result.read_bytes())
            if not isinstance(data, dict) or data.keys() != OPTIONS.keys() or any(
                data[s] not in choices for s, choices in OPTIONS.items()
            ):
                raise ValueError()
            for name, value in data.items():
                record(name, value)
            passed = all(v == "passed" for v in observed.values())
            publish("Passed" if passed else "Failed or incomplete checks")
            return int(not passed)
    except (OSError, ValueError):
        publish("Could not start or read Codex, or final report was missing or invalid")
        return 1


def main():
    selected = False
    try:
        with android_target() as (target, serial):
            selected = True
            os.environ["ANDROID_SERIAL"] = serial
            print(f"Android target: {target}", flush=True)
            return run(target)
    except (OSError, DeviceError, subprocess.SubprocessError) as error:
        # Never forward raw ADB or Docker exceptions to Actions.
        phase = "CLEANUP" if selected else "DEVICE"
        reason = "emulator cleanup failed" if selected else "no ready Android target or emulator startup failed"
        if isinstance(error, DeviceError):
            reason = str(error)
        report = Path(os.environ["HARU_REPORT"])
        # A teardown failure must override a previously successful test outcome.
        lines = report.read_text().splitlines() if selected and report.exists() else []
        lines = [line for line in lines if not line.startswith(("- Run outcome:", f"- {phase}:"))]
        lines.extend(["- Run outcome: Failed or incomplete checks", f"- {phase}: failed — {reason}"])
        report.write_text("\n".join(lines) + "\n")
        print(f"{phase}: {reason}", flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
