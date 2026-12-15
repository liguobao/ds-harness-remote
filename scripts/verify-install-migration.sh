#!/usr/bin/env bash
set -euo pipefail
if (( EUID != 0 )); then
  exec sudo --preserve-env=PATH -- bash "$0" "$@"
fi
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

setup_case() {
  local case_root=$1 case_home=$2
  mkdir -p "$case_root/bin" "$case_root/runtime.a/node/bin" \
    "$case_root/runtime.a/harness/node_modules/.bin" \
    "$case_home/profiles/web/node_modules/plugin"
  printf 'PRESERVED\n' > "$case_home/profiles/web/node_modules/plugin/index.js"
  printf '{"name":"web","private":true}\n' > "$case_home/profiles/web/package.json"
  printf 'storeDir: /var/lib/pnpm/store/v3\npackageManager: pnpm@9.15.4\n' > "$case_home/profiles/web/node_modules/.modules.yaml"
  printf '#!/usr/bin/env bash\nprintf "12\\n"\n' > "$case_root/runtime.a/node/bin/node"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$case_root/runtime.a/harness/node_modules/.bin/dsh"
  cat > "$case_root/runtime.a/harness/node_modules/.bin/pnpm" <<'PNPM'
#!/usr/bin/env bash
case "${DSH_TEST_PNPM_MODE:-}" in
  fail) mkdir -p "$DSH_TEST_PROFILE/node_modules"; printf 'partial\n' > "$DSH_TEST_PROFILE/node_modules/junk"; exit 1 ;;
  term) kill -TERM "$PPID"; sleep 0.3; exit 0 ;;
esac
exit 1
PNPM
  {
    printf '#!/usr/bin/env bash\n'
    printf '# ds-harness-remote managed private runtime\n'
    printf 'export PATH=%q:"$PATH"\n' "$case_root/runtime.a/node/bin:$case_root/runtime.a/harness/node_modules/.bin"
    printf 'exec %q "$@"\n' "$case_root/runtime.a/harness/node_modules/.bin/dsh"
  } > "$case_root/bin/dsh"
  chmod 755 "$case_root/runtime.a/node/bin/node" "$case_root/runtime.a/harness/node_modules/.bin/dsh" \
    "$case_root/runtime.a/harness/node_modules/.bin/pnpm" "$case_root/bin/dsh"
}

run_case() {
  local name=$1 mode=$2 expected=$3 case_root=$work/$1 case_home=$work/$1-home status=0
  setup_case "$case_root" "$case_home"
  cp -a "$case_home/profiles/web/node_modules" "$work/$name-original"
  DSH_INSTALL_ROOT=$case_root DSH_HOME=$case_home DSH_COMMAND=$case_root/bin/dsh \
    DSH_PROFILE=web DSH_SERVICE_USER=root DSH_REMOTE_AUTOSTART=0 DSH_TEST_PNPM_MODE=$mode DSH_TEST_PROFILE=$case_home/profiles/web \
    bash "$repo/scripts/install.sh" >"$work/$name.log" 2>&1 || status=$?
  local -a problems=()
  (( status == expected )) || problems+=("install.sh exited $status, expected $expected")
  grep -q 'Rebuilding the web profile with the private runtime pnpm 12' "$work/$name.log" || problems+=('profile migration was not attempted')
  diff -r "$work/$name-original" "$case_home/profiles/web/node_modules" >/dev/null 2>&1 || problems+=('node_modules was not restored')
  if compgen -G "$case_home/profiles/web/node_modules.rebuild-*" >/dev/null; then problems+=('backup directory was left behind'); fi
  if (( ${#problems[@]} )); then
    failures=$((failures + 1))
    printf 'FAIL %s: %s\n' "$name" "${problems[*]}" >&2
    sed 's/^/  /' "$work/$name.log" >&2
  else
    printf 'PASS %s\n' "$name"
  fi
}

run_case install-failure fail 1
run_case interrupted term 143
(( failures == 0 ))
