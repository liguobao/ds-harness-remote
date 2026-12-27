"""Resolve a fixed pair of DSH releases for the entire acceptance run."""
import json
import re
import subprocess
import sys
from datetime import datetime, timezone

VERSION = re.compile(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?")


def select_versions(metadata):
    if not isinstance(metadata, dict):
        raise ValueError("Invalid npm publication metadata")
    releases = []
    for version, published in metadata.items():
        if version in ("created", "modified"):
            continue
        if not VERSION.fullmatch(version):
            raise ValueError("Invalid DSH version")
        timestamp = datetime.fromisoformat(published.replace("Z", "+00:00"))
        if timestamp.tzinfo is None:
            raise ValueError("Missing publication timezone")
        releases.append((timestamp.astimezone(timezone.utc), version))
    releases.sort(reverse=True)
    if len(releases) < 2 or releases[0][0] == releases[1][0] or (
        len(releases) > 2 and releases[1][0] == releases[2][0]
    ):
        raise ValueError("Need two unambiguous DSH publications")
    return [version for _, version in releases[:2]]


def main():
    try:
        result = subprocess.run(
            ["npm", "view", "@deepseek-ai/dsh", "time", "--json",
             "--registry=https://registry.npmjs.org"],
            check=True, capture_output=True, text=True, timeout=60,
        )
        versions = select_versions(json.loads(result.stdout))
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        print("Could not resolve two distinct published DSH versions", file=sys.stderr)
        return 1
    print("versions=" + json.dumps(versions))
    return 0


if __name__ == "__main__":
    sys.exit(main())
