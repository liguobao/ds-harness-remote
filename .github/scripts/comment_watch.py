"""Inspect public discussion text as data. Never log bodies or fetch links."""
import json
import os
import re
import subprocess
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = "liguobao/ds-harness-remote"
ROOT = f"repos/{REPO}"
PS_FETCH = r"\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|downloadfile)\b"
PS_RUN = r"\b(?:iex|invoke-expression)\b"
PIPE = re.compile(
    r"\b(?:curl|wget)\b([^|\n]{1,1000})\|\s*(?:sudo\s+)?(?:/bin/)?(?:bash|sh|zsh|pwsh|python3?)\b"
)


def detect(body):
    text = unicodedata.normalize("NFKC", body or "").lower()
    text = re.sub(r"[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff`^'\"]", "", text)
    text = re.sub(r"\\\r?\n", "", text)
    if re.search(PS_RUN, text) and re.search(PS_FETCH, text):
        return "PowerShell 下载并执行"
    if re.search(r"\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]{0,180}\s-(?:e|ec|enc(?:odedcommand)?)\s+[a-z0-9+/=]{16,}", text):
        return "PowerShell 编码命令"
    if re.search(r"\b(?:mshta|regsvr32|rundll32)(?:\.exe)?\b[^\n]{0,180}https?://", text):
        return "Windows 远程脚本调用"
    if re.search(r"\b(?:bash|sh|zsh)\s+<\(\s*(?:curl|wget)\b", text):
        return "Shell 下载并执行"
    for match in PIPE.finditer(text):
        # Only exempt the documented single-URL installer forms.
        if not re.fullmatch(r"\s+(?:-[a-z]+\s+)?https://dsh\.r2049\.cn/(?:app/)?install\.sh\s*", match[1]):
            return "下载内容直接传给解释器"
    if re.search(r"\bsyslog\.sbs\b|\{0\}yslog\.\{1\}bs", text):
        return "已知可疑下载地址"
    return None


def api(*args):
    # No shell, no user-provided URLs and no API response bodies on failure.
    result = subprocess.run(["gh", "api", *args], capture_output=True, timeout=180)
    if result.returncode:
        raise RuntimeError("GitHub API request failed")
    return json.loads(result.stdout)


def pages(path):
    for page in api(path, "--paginate", "--slurp"):
        yield from page


def recent(since):
    for endpoint, field, anchor in [
        ("issues", "issue_url", "issuecomment-"),
        ("pulls", "pull_request_url", "discussion_r"),
    ]:
        for item in pages(f"{ROOT}/{endpoint}/comments?per_page=100&since={since}"):
            yield int(item[field].rsplit("/", 1)[1]), anchor, item

    # Editing a review need not bump the PR timestamp. Page all PRs and
    # filter on the review itself, falling back to REST for long threads.
    query = """
    query($endCursor: String) {
      repository(owner: "liguobao", name: "ds-harness-remote") {
        pullRequests(first: 60, after: $endCursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            number
            reviews(first: 50) {
              pageInfo { hasNextPage }
              nodes { databaseId body submittedAt updatedAt }
            }
          }
        }
      }
    }"""
    for page in api("graphql", "-f", f"query={query}", "--paginate", "--slurp"):
        for pr in page["data"]["repository"]["pullRequests"]["nodes"]:
            number = int(pr["number"])
            reviews = pr["reviews"]
            if reviews["pageInfo"]["hasNextPage"]:
                for review in pages(f"{ROOT}/pulls/{number}/reviews?per_page=100"):
                    if review.get("submitted_at"):
                        yield number, "pullrequestreview-", review
            else:
                for review in reviews["nodes"]:
                    if review["submittedAt"] and review["updatedAt"] >= since:
                        yield number, "pullrequestreview-", dict(review, id=review["databaseId"])


def inspect(number, anchor, item):
    reason = detect(item.get("body"))
    if not reason:
        return False
    fragment = f"{anchor}{int(item['id'])}"
    marker = f"<!-- comment-watch:{fragment} -->"
    path = f"{ROOT}/issues/{number}/comments"
    for prior in pages(f"{path}?per_page=100"):
        if (prior.get("user") or {}).get("login") == "github-actions[bot]" and marker in prior["body"]:
            return False
    kind = "issues" if anchor == "issuecomment-" else "pull"
    link = f"https://github.com/{REPO}/{kind}/{number}#{fragment}"
    message = (f"@liguobao [这条评论]({link}) 命中「{reason}」规则，请人工核查。"
               f"核查前请勿运行其中的命令。自动检测可能误报，原评论未改动。\n\n{marker}")
    api(path, "--method", "POST", "-f", f"body={message}")
    return True


def main():
    if os.environ["GITHUB_EVENT_NAME"] == "issue_comment":
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        items = [(int(event["issue"]["number"]), "issuecomment-", event["comment"])]
    else:
        since = datetime.now(timezone.utc) - timedelta(hours=24)
        items = recent(since.strftime("%Y-%m-%dT%H:%M:%SZ"))
    scanned = alerts = 0
    for entry in items:
        scanned += 1
        alerts += inspect(*entry)
    print(f"Scanned {scanned}, posted {alerts} alerts")


if __name__ == "__main__":
    main()
