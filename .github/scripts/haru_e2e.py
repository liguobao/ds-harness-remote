"""Stream only known CI markers and publish diagnostics from a closed vocabulary."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

CHECKS = {
    "BUILD": ["build_failed", "host_offline", "server_start_failed"],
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
PROMPT = """Use the installed $dsh-e2e skill on haru, testing the exact checked-out HARU_TARGET_SHA.
Build isolated Server and Host. Create a fresh Android user and use the installed phone APK.
Test saving the server URL, disabling and restoring that user's app network permission.
Verify actual LAN and forced Relay, session creation/rename/readback by ID, and automatic
recovery of the original foreground app after a Server restart with the same session ID.
Clean up all run resources and verify the original user, owner state and closed ports.
Before each stage send a standalone progress message containing exactly the stage key
from the schema. On observing a failure immediately emit STAGE=failed:reason as a
standalone message using the enum for that stage, before moving to cleanup.
In the final object mark unobserved checks unverified. Use cause_undetermined only
when the cause could not be established.
"""


def run():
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
                 "- Android client: device-installed APK", f"- Last reported stage: {stage}",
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
                proc.stdin.write(PROMPT.encode())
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


if __name__ == "__main__":
    sys.exit(run())
