#!/usr/bin/env bash
set -euo pipefail
if (( EUID != 0 )); then
  exec sudo --preserve-env=PATH -- bash "$0" "$@"
fi
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
var_work=$(mktemp -d -p /var/tmp)
run_work=$(mktemp -d -p /run)
trap 'rm -rf "$work" "$var_work" "$run_work"' EXIT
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
    DSH_PROFILE=web DSH_REMOTE_AUTOSTART=0 DSH_TEST_PNPM_MODE=$mode DSH_TEST_PROFILE=$case_home/profiles/web \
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

run_runtime_yaml_and_path_isolation_case() {
  local name=runtime-yaml-and-path-isolation case_dir=$work/runtime-yaml status=0
  local real_node
  real_node=$(command -v node || true)
  if [[ -z "$real_node" ]]; then
    printf 'SKIP %s (requires node)\n' "$name"
    return 0
  fi
  mkdir -p "$case_dir/opt/bin" "$case_dir/opt/runtime.a/node/bin" \
    "$case_dir/opt/runtime.a/harness/node_modules/.bin" \
    "$case_dir/opt/runtime.a/harness/node_modules/pnpm" \
    "$case_dir/opt/runtime.a/harness/node_modules/js-yaml" \
    "$case_dir/home/profiles/web/node_modules/ds-harness-remote" \
    "$var_work/user-nvm/bin" "$run_work/fnm/bin"
  cp -L "$real_node" "$case_dir/opt/runtime.a/node/bin/node"
  chmod 755 "$case_dir/opt/runtime.a/node/bin/node"
  printf '{"name":"harness","private":true}\n' > "$case_dir/opt/runtime.a/harness/package.json"
  printf '{"version":"12.25.1"}\n' > "$case_dir/opt/runtime.a/harness/node_modules/pnpm/package.json"
  printf '{"name":"js-yaml","main":"./index.js"}\n' > "$case_dir/opt/runtime.a/harness/node_modules/js-yaml/package.json"
  cat > "$case_dir/opt/runtime.a/harness/node_modules/js-yaml/index.js" <<'JS'
class Type { constructor(tag, opts) { this.tag = tag; this.opts = opts; } }
const DEFAULT_SCHEMA = { extend() { return {}; } };
const load = () => [{ name: 'ds-harness-remote', config: {} }];
module.exports = { Type, DEFAULT_SCHEMA, load };
JS
  printf '{"name":"web","private":true}\n' > "$case_dir/home/profiles/web/package.json"
  printf '{"name":"ds-harness-remote","type":"module","main":"./index.js"}\n' > "$case_dir/home/profiles/web/node_modules/ds-harness-remote/package.json"
  cat > "$case_dir/home/profiles/web/node_modules/ds-harness-remote/index.js" <<'JS'
export const resolveConfig = () => ({ enabled: true, role: 'host', serverUrl: 'https://dsh.example.test', deviceName: 'host-1', hostControl: { enabled: true } });
export const prepareDefaultIdentityDirectory = async () => process.env.DSH_HOME + '/ds-harness-remote';
export const serverStorageDirectory = root => root + '/server';
export class IdentityStore { async loadOrCreate() { return { deviceId: 'dev-1' }; } }
export class ServerCredentialStore {
  constructor(dir) { this.path = dir + '/creds.json'; }
  async withRefreshLock(fn) { return fn(); }
  async load() { return null; }
}
JS
  for bad_dir in "$var_work/user-nvm/bin" "$run_work/fnm/bin"; do
    printf '#!/usr/bin/env bash\necho "UNSAFE PATH DSH USED" >&2\nexit 97\n' > "$bad_dir/dsh"
    chmod 755 "$bad_dir/dsh"
  done
  chown 65534:65534 "$var_work/user-nvm/bin/dsh"
  mkdir -p "$case_dir/mock-curl"
  printf '#!/usr/bin/env bash\nexit 44\n' > "$case_dir/mock-curl/curl"
  chmod 755 "$case_dir/mock-curl/curl"
  local -a problems=()
  for bad_dir in "$var_work/user-nvm/bin" "$run_work/fnm/bin"; do
    status=0
    PATH="$bad_dir:$case_dir/mock-curl:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      DSH_INSTALL_ROOT="$case_dir/fresh-opt" DSH_HOME="$case_dir/home" DSH_PROFILE=web \
      DSH_REMOTE_AUTOSTART=0 \
      bash "$repo/scripts/install.sh" >"$case_dir/bootstrap.log" 2>&1 || status=$?
    (( status == 44 )) || problems+=("expected private bootstrap curl exit 44 for $bad_dir, got $status")
    if grep -q 'UNSAFE PATH DSH USED' "$case_dir/bootstrap.log"; then
      problems+=("unsafe caller PATH dsh in $bad_dir was executed")
    fi
  done
  cat > "$case_dir/opt/runtime.a/harness/node_modules/.bin/dsh" <<'DSH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" = --profile && "${3:-}" = --dump-config ]]; then printf 'stub\n'; exit 0; fi
if [[ "${1:-}" = plugin && "${4:-}" = add ]]; then exit 0; fi
if [[ "${1:-}" = plugin && "${4:-}" = exec ]]; then cd "${DSH_HOME}/profiles/$3"; shift 4; exec "$@"; fi
exit 84
DSH
  {
    printf '#!/usr/bin/env bash\n# ds-harness-remote managed private runtime\n'
    printf 'export PATH=%q:"$PATH"\n' "$case_dir/opt/runtime.a/node/bin:$case_dir/opt/runtime.a/harness/node_modules/.bin"
    printf 'exec %q "$@"\n' "$case_dir/opt/runtime.a/harness/node_modules/.bin/dsh"
  } > "$case_dir/opt/bin/dsh"
  chmod 755 "$case_dir/opt/runtime.a/harness/node_modules/.bin/dsh" "$case_dir/opt/bin/dsh"

  status=0
  PATH="$var_work/user-nvm/bin:$run_work/fnm/bin:$PATH" \
    DSH_INSTALL_ROOT="$case_dir/opt" DSH_HOME="$case_dir/home" DSH_PROFILE=web \
    DSH_REMOTE_AUTOSTART=0 DSH_REMOTE_REGISTRATION_TOKEN='' \
    bash "$repo/scripts/install.sh" >"$case_dir/empty-token.log" 2>&1 || status=$?
  (( status == 1 )) || problems+=("empty token should fail closed, got $status")

  status=0
  PATH="$var_work/user-nvm/bin:$run_work/fnm/bin:$PATH" \
    DSH_INSTALL_ROOT="$case_dir/opt" DSH_HOME="$case_dir/home" DSH_PROFILE=web \
    DSH_REMOTE_AUTOSTART=0 \
    bash "$repo/scripts/install.sh" >"$case_dir/install.log" 2>&1 || status=$?
  (( status == 0 )) || problems+=("install exited $status")
  # Also exercise preflight directly (triggered when autostart=1 or token supplied) against runtime-only js-yaml.
  status=0
  DSH_HOME="$case_dir/home" "$case_dir/opt/bin/dsh" plugin --profile web exec \
    "$case_dir/opt/runtime.a/node/bin/node" -e "$(sed -n '/^IFS= read -r -d .* helper <<'\''NODE'\''/,/^NODE$/{/^IFS=/d;/^NODE$/d;p;}' "$repo/scripts/install.sh")" \
    "$case_dir/opt/bin/dsh" web register 0 "$case_dir/systemd" </dev/null >>"$case_dir/install.log" 2>&1 || status=$?
  (( status == 0 )) || problems+=("runtime js-yaml helper exited $status")
  grep -q 'No Token supplied' "$case_dir/install.log" || problems+=('helper did not complete register preflight')

  if (( ${#problems[@]} )); then
    failures=$((failures + 1))
    printf 'FAIL %s: %s\n' "$name" "${problems[*]}" >&2
    sed 's/^/  /' "$case_dir/install.log" >&2
  else
    printf 'PASS %s\n' "$name"
  fi
}

run_case install-failure fail 1
run_case interrupted term 143
run_runtime_yaml_and_path_isolation_case
(( failures == 0 ))
