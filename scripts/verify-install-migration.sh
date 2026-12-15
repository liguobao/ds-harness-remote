#!/usr/bin/env bash
set -euo pipefail
if (( EUID != 0 )); then
  exec sudo --preserve-env=PATH -- bash "$0" "$@"
fi
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
chmod 755 "$work"
trap 'rm -rf "$work"' EXIT
failures=0

record_result() {
  local name=$1 log=$2
  shift 2
  if (( $# )); then
    failures=$((failures + 1))
    printf 'FAIL %s: %s\n' "$name" "$*" >&2
    if [[ -f "$log" ]]; then sed 's/^/  /' "$log" >&2; fi
  else
    printf 'PASS %s\n' "$name"
  fi
}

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

run_rollback_case() {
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
  record_result "$name" "$work/$name.log" "${problems[@]}"
}

run_preflight_root_unit_rejection_case() {
  local name=preflight-rejects-root-unit case_dir=$work/preflight-reject status=0
  mkdir -p "$case_dir/fake-bin" "$case_dir/systemd"
  cat > "$case_dir/systemd/ds-harness-remote-web.service" <<'UNIT'
# ds-harness-remote managed home="/root/.dsh"
[Service]
User=root
UNIT
  for trapped in curl useradd; do
    cat > "$case_dir/fake-bin/$trapped" <<EOF
#!/usr/bin/env bash
printf '%s\n' '$trapped' >> "$case_dir/trapped"
exit 99
EOF
    chmod 755 "$case_dir/fake-bin/$trapped"
  done
  cat > "$case_dir/fake-bin/systemctl" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" = show-environment ]]; then exit 0; fi
if [[ "\${1:-}" = show ]]; then
  printf 'LoadState=loaded\nActiveState=active\nFragmentPath=%s\n' "$case_dir/systemd/ds-harness-remote-web.service"
  exit 0
fi
exit 0
EOF
  chmod 755 "$case_dir/fake-bin/systemctl"
  PATH="$case_dir/fake-bin:$PATH" DSH_INSTALL_ROOT="$case_dir/empty-opt" DSH_SYSTEMD_DIR="$case_dir/systemd" \
    DSH_PROFILE=web DSH_REMOTE_AUTOSTART=1 \
    bash "$repo/scripts/install.sh" >"$case_dir/run.log" 2>&1 || status=$?
  local -a problems=()
  (( status == 1 )) || problems+=("install.sh exited $status, expected 1")
  grep -q 'The existing service uses another user or home' "$case_dir/run.log" || problems+=('missing existing-service rejection message')
  [[ ! -e "$case_dir/trapped" ]] || problems+=("unexpectedly ran $(tr '\n' ',' < "$case_dir/trapped") before unit check")
  [[ ! -e "$case_dir/empty-opt" ]] || problems+=('bootstrap directory was created before unit check')
  local cmd_status=0
  PATH="$case_dir/fake-bin:$PATH" DSH_INSTALL_ROOT="$case_dir/empty-opt" DSH_COMMAND=/usr/bin/true \
    DSH_REMOTE_AUTOSTART=0 bash "$repo/scripts/install.sh" >"$case_dir/cmd.log" 2>&1 || cmd_status=$?
  (( cmd_status == 1 )) || problems+=("custom DSH_COMMAND exited $cmd_status, expected 1")
  grep -q 'The dedicated dsh service uses the managed private runtime' "$case_dir/cmd.log" || problems+=('missing custom DSH_COMMAND rejection')
  record_result "$name" "$case_dir/run.log" "${problems[@]}"
}

run_root_canonical_home_case() {
  local name=root-canonical-dsh-home case_dir=$work/root-canonical status=0
  mkdir -p "$case_dir/fake-bin" "$case_dir/systemd" "$case_dir/real-home/.dsh"
  ln -s "$case_dir/real-home" "$case_dir/link-home"
  local real_dsh
  real_dsh=$(cd -P "$case_dir/real-home/.dsh" && pwd)
  cat > "$case_dir/systemd/ds-harness-remote-web.service" <<EOF
# ds-harness-remote managed home="${real_dsh}"
[Service]
User=root
EOF
  cat > "$case_dir/fake-bin/systemctl" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" = show-environment ]]; then exit 0; fi
if [[ "\${1:-}" = show ]]; then
  printf 'LoadState=loaded\nActiveState=active\nFragmentPath=%s\n' "$case_dir/systemd/ds-harness-remote-web.service"
  exit 0
fi
exit 0
EOF
  cat > "$case_dir/fake-bin/dsh" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" = plugin && "${4:-}" = add ]]; then exit 0; fi
exit 42
EOF
  chmod 755 "$case_dir/fake-bin/systemctl" "$case_dir/fake-bin/dsh"
  PATH="$case_dir/fake-bin:$PATH" DSH_SERVICE_USER=root DSH_HOME="$case_dir/link-home/.dsh/" \
    DSH_SYSTEMD_DIR="$case_dir/systemd" DSH_PROFILE=web DSH_REMOTE_AUTOSTART=1 \
    bash "$repo/scripts/install.sh" >"$case_dir/run.log" 2>&1 || status=$?
  local -a problems=()
  (( status == 42 )) || problems+=("expected helper exit 42 after passing canonical unit check, got $status")
  if grep -q 'The existing service uses another user or home' "$case_dir/run.log"; then
    problems+=('canonical symlinked DSH_HOME was falsely rejected')
  fi
  record_result "$name" "$case_dir/run.log" "${problems[@]}"
}

run_dedicated_dsh_user_isolation_case() {
  local name=dedicated-dsh-user-isolation case_dir=$work/dsh-isolation status=0
  local real_node
  real_node=$(command -v node || true)
  if [[ -z "$real_node" ]] || ! command -v unshare >/dev/null 2>&1; then
    printf 'SKIP %s (requires node and unshare)\n' "$name"
    return 0
  fi
  mkdir -p "$case_dir/opt/bin" "$case_dir/opt/runtime.a/node/bin" \
    "$case_dir/opt/runtime.a/harness/node_modules/.bin" \
    "$case_dir/opt/runtime.a/harness/node_modules/pnpm" \
    "$case_dir/fake-bin" "$case_dir/systemd" "$case_dir/root-nvm/bin" "$case_dir/root-cwd"
  chmod 755 "$case_dir" "$case_dir/fake-bin" "$case_dir/systemd"
  chmod 700 "$case_dir/root-nvm" "$case_dir/root-cwd"
  cp -L "$real_node" "$case_dir/opt/runtime.a/node/bin/node"
  chmod 755 "$case_dir/opt/runtime.a/node/bin/node"
  printf '{"version":"12.25.1"}\n' > "$case_dir/opt/runtime.a/harness/node_modules/pnpm/package.json"

  cat > "$case_dir/root-nvm/bin/dsh" <<'EOF'
#!/usr/bin/env bash
echo "CALLER NVM DSH SHOULD NOT BE USED" >&2
exit 97
EOF
  chmod 700 "$case_dir/root-nvm/bin/dsh"

  cat > "$case_dir/fake-bin/systemctl" <<EOF
#!/usr/bin/env bash
unit_file="$case_dir/systemd/ds-harness-remote-web.service"
case "\${1:-}" in
  show-environment) exit 0 ;;
  show)
    if [[ -f "\$unit_file" ]]; then
      printf 'LoadState=loaded\nActiveState=active\nFragmentPath=%s\n' "\$unit_file"
      exit 0
    fi
    printf 'LoadState=not-found\nActiveState=inactive\nFragmentPath=\n'
    exit 4
    ;;
  daemon-reload|enable|restart|is-active) exit 0 ;;
esac
exit 0
EOF
  chmod 755 "$case_dir/fake-bin/systemctl"

  cat > "$case_dir/opt/runtime.a/harness/node_modules/.bin/pnpm" <<'PNPM'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$(id -u)" = 0 ]]; then echo "pnpm ran as root" >&2; exit 91; fi
for leaked in NVM_DIR PNPM_HOME NPM_CONFIG_CACHE XDG_DATA_HOME XDG_CACHE_HOME; do
  if [[ -n "${!leaked-}" ]]; then echo "leaked env $leaked=${!leaked}" >&2; exit 92; fi
done
pwd -P >/dev/null
dir=''
while (( $# )); do
  if [[ "$1" = --dir ]]; then dir=$2; shift 2; else shift; fi
done
[[ -n "$dir" ]] || exit 93
mkdir -p "$dir/node_modules"
printf 'storeDir: /var/lib/ds-harness-remote/.local/share/pnpm/store/v10\npackageManager: pnpm@12.25.1\n' > "$dir/node_modules/.modules.yaml"
printf 'REBUILT_AS_%s\n' "$(id -un)" > "$dir/node_modules/rebuilt-marker"
PNPM

  cat > "$case_dir/opt/runtime.a/harness/node_modules/.bin/dsh" <<'DSH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$(id -u)" = 0 ]]; then echo "dsh ran as root" >&2; exit 81; fi
for leaked in NVM_DIR PNPM_HOME NPM_CONFIG_CACHE XDG_DATA_HOME XDG_CACHE_HOME; do
  if [[ -n "${!leaked-}" ]]; then echo "leaked env $leaked=${!leaked}" >&2; exit 82; fi
done
if [[ "$(pwd -P)" != /var/lib/ds-harness-remote && "$(pwd -P)" != /var/lib/ds-harness-remote/* ]]; then
  echo "unexpected cwd $(pwd -P)" >&2
  exit 83
fi
if [[ "${1:-}" = --version ]]; then
  printf '0.3.0\n'
  exit 0
fi
if [[ "${1:-}" = --profile && "${3:-}" = --dump-config ]]; then
  printf 'stub-config\n'
  exit 0
fi
if [[ "${1:-}" = plugin && "${2:-}" = --profile ]]; then
  profile=$3
  action=$4
  profile_dir="${DSH_HOME}/profiles/${profile}"
  if [[ "$action" = add ]]; then
    mkdir -p "$profile_dir/node_modules/ds-harness-remote" \
      "$profile_dir/node_modules/@deepseek-ai/cordis-plugin-include/node_modules/js-yaml"
    [[ -f "$profile_dir/package.json" ]] || printf '{"name":"%s","private":true}\n' "$profile" > "$profile_dir/package.json"
    printf '{"name":"ds-harness-remote","type":"module","main":"./index.js"}\n' > "$profile_dir/node_modules/ds-harness-remote/package.json"
    cat > "$profile_dir/node_modules/ds-harness-remote/index.js" <<'JS'
if (process.geteuid && process.geteuid() === 0) {
  const err = new Error('profile module loaded as root');
  err.installerSafe = true;
  throw err;
}
export function resolveConfig() {
  return {
    enabled: true,
    role: 'host',
    serverUrl: 'https://dsh.example.test',
    deviceName: 'dsh-isolated-host',
    hostControl: { enabled: true },
  };
}
export async function prepareDefaultIdentityDirectory() { return process.env.DSH_HOME + '/ds-harness-remote'; }
export function serverStorageDirectory(root) { return root + '/server'; }
export class IdentityStore { async loadOrCreate() { return { deviceId: 'dev-1' }; } }
export class ServerCredentialStore {
  constructor(dir) { this.path = dir + '/creds.json'; }
  async withRefreshLock(fn) { return fn(); }
  async load() { return null; }
}
JS
    printf '{"name":"@deepseek-ai/cordis-plugin-include","main":"./index.js"}\n' > "$profile_dir/node_modules/@deepseek-ai/cordis-plugin-include/package.json"
    printf 'module.exports = {};\n' > "$profile_dir/node_modules/@deepseek-ai/cordis-plugin-include/index.js"
    printf '{"name":"js-yaml","main":"./index.js"}\n' > "$profile_dir/node_modules/@deepseek-ai/cordis-plugin-include/node_modules/js-yaml/package.json"
    cat > "$profile_dir/node_modules/@deepseek-ai/cordis-plugin-include/node_modules/js-yaml/index.js" <<'JS'
class Type { constructor(tag, opts) { this.tag = tag; this.opts = opts; } }
const DEFAULT_SCHEMA = { extend() { return {}; } };
function load() {
  return [
    { name: '@deepseek-ai/dsh-web-app/startup', config: {} },
    { name: '@deepseek-ai/dsh-host-webserver', config: {} },
    { name: '@deepseek-ai/dsh-web-app', config: {} },
    { name: 'ds-harness-remote', config: {} },
  ];
}
module.exports = { Type, DEFAULT_SCHEMA, load };
JS
    exit 0
  fi
  if [[ "$action" = exec ]]; then
    shift 4
    cd "$profile_dir"
    exec "$@"
  fi
fi
echo "unexpected dsh args: $*" >&2
exit 84
DSH

  {
    printf '#!/usr/bin/env bash\n'
    printf '# ds-harness-remote managed private runtime\n'
    printf 'export PATH=%q:"$PATH"\n' "$case_dir/opt/runtime.a/node/bin:$case_dir/opt/runtime.a/harness/node_modules/.bin"
    printf 'exec %q "$@"\n' "$case_dir/opt/runtime.a/harness/node_modules/.bin/dsh"
  } > "$case_dir/opt/bin/dsh"
  chmod 755 "$case_dir/opt/runtime.a/harness/node_modules/.bin/pnpm" \
    "$case_dir/opt/runtime.a/harness/node_modules/.bin/dsh" "$case_dir/opt/bin/dsh"

  unshare --mount -- bash -c '
    set -euo pipefail
    case_dir=$1 repo=$2
    mount --make-rprivate /
    mkdir -p "$case_dir/etc-upper" "$case_dir/etc-work" "$case_dir/var-lib"
    chmod 755 "$case_dir/var-lib"
    if ! mount -t overlay overlay -o "lowerdir=/etc,upperdir=$case_dir/etc-upper,workdir=$case_dir/etc-work" /etc 2>/dev/null; then
      mkdir -p "$case_dir/etc-copy"
      cp -a /etc/. "$case_dir/etc-copy/"
      mount --bind "$case_dir/etc-copy" /etc
    fi
    mount --bind "$case_dir/var-lib" /var/lib
    # Scrub any inherited dsh entry in the isolated /etc mount without userdel,
    # avoiding host PID checks or touching unmounted home paths.
    for db in passwd shadow group gshadow subuid subgid; do
      [[ -f "/etc/$db" ]] || continue
      cp -a "/etc/$db" "$case_dir/$db.clean"
      awk -F: '\''$1 != "dsh"'\'' "/etc/$db" > "$case_dir/$db.clean"
      mv -f "$case_dir/$db.clean" "/etc/$db"
    done

    cd "$case_dir/root-cwd"
    env \
      PATH="$case_dir/root-nvm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      HOME="$case_dir/root-cwd" \
      NVM_DIR="$case_dir/root-nvm" \
      PNPM_HOME="$case_dir/root-cwd/.local/share/pnpm" \
      NPM_CONFIG_CACHE="$case_dir/root-cwd/.npm" \
      XDG_DATA_HOME="$case_dir/root-cwd/.local/share" \
      XDG_CACHE_HOME="$case_dir/root-cwd/.cache" \
      DSH_INSTALL_ROOT="$case_dir/opt" \
      DSH_SYSTEMD_DIR="$case_dir/systemd" \
      DSH_REMOTE_AUTOSTART=0 \
      bash "$repo/scripts/install.sh"
    [[ ! -e "$case_dir/systemd/ds-harness-remote-web.service" ]] || { echo "autostart=0 wrote unit" >&2; exit 70; }

    env \
      PATH="$case_dir/root-nvm/bin:$case_dir/fake-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      HOME="$case_dir/root-cwd" \
      NVM_DIR="$case_dir/root-nvm" \
      PNPM_HOME="$case_dir/root-cwd/.local/share/pnpm" \
      NPM_CONFIG_CACHE="$case_dir/root-cwd/.npm" \
      XDG_DATA_HOME="$case_dir/root-cwd/.local/share" \
      XDG_CACHE_HOME="$case_dir/root-cwd/.cache" \
      DSH_INSTALL_ROOT="$case_dir/opt" \
      DSH_SYSTEMD_DIR="$case_dir/systemd" \
      DSH_REMOTE_TERMINAL_ENABLED=1 \
      bash "$repo/scripts/install.sh"

    # Seed a pnpm 9 modules file owned by dsh and rerun to verify non-root profile rebuild + idempotent update.
    runuser -u dsh -- bash -c "printf '\''storeDir: /var/lib/pnpm/store/v3\npackageManager: pnpm@9.15.4\n'\'' > /var/lib/ds-harness-remote/.dsh/profiles/web/node_modules/.modules.yaml"
    env \
      PATH="$case_dir/root-nvm/bin:$case_dir/fake-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      HOME="$case_dir/root-cwd" \
      NVM_DIR="$case_dir/root-nvm" \
      PNPM_HOME="$case_dir/root-cwd/.local/share/pnpm" \
      NPM_CONFIG_CACHE="$case_dir/root-cwd/.npm" \
      XDG_DATA_HOME="$case_dir/root-cwd/.local/share" \
      XDG_CACHE_HOME="$case_dir/root-cwd/.cache" \
      DSH_INSTALL_ROOT="$case_dir/opt" \
      DSH_SYSTEMD_DIR="$case_dir/systemd" \
      bash "$repo/scripts/install.sh"

    non_dsh=$(find /var/lib/ds-harness-remote ! -user dsh -print)
    [[ -z "$non_dsh" ]] || { echo "non-dsh files found: $non_dsh" >&2; exit 71; }
    grep -Fxq "REBUILT_AS_dsh" /var/lib/ds-harness-remote/.dsh/profiles/web/node_modules/rebuilt-marker || { echo "missing dsh rebuild marker" >&2; exit 72; }
  ' _ "$case_dir" "$repo" >"$case_dir/run.log" 2>&1 || status=$?

  local -a problems=()
  (( status == 0 )) || problems+=("isolated dsh install exited $status")
  local unit_file="$case_dir/systemd/ds-harness-remote-web.service"
  if [[ ! -f "$unit_file" ]]; then
    problems+=('service unit was not written')
  else
    grep -Fxq '# ds-harness-remote managed home="/var/lib/ds-harness-remote/.dsh"' "$unit_file" || problems+=('wrong unit home marker')
    grep -Fxq 'User=dsh' "$unit_file" || problems+=('unit missing User=dsh')
    grep -Fxq 'WorkingDirectory=/var/lib/ds-harness-remote/.dsh' "$unit_file" || problems+=('unit missing WorkingDirectory')
    grep -Fxq 'Environment="HOME=/var/lib/ds-harness-remote"' "$unit_file" || problems+=('unit missing dsh HOME')
    grep -Fxq 'Environment="DSH_REMOTE_SERVER=https://dsh.example.test"' "$unit_file" || problems+=('unit missing serverUrl')
    grep -Fxq 'Environment="DSH_REMOTE_DEVICE_NAME=dsh-isolated-host"' "$unit_file" || problems+=('unit missing deviceName')
  fi
  grep -q 'Rebuilding the web profile with the private runtime pnpm 12' "$case_dir/run.log" || problems+=('pnpm 12 rebuild as dsh did not run')
  record_result "$name" "$case_dir/run.log" "${problems[@]}"
}

run_rollback_case install-failure fail 1
run_rollback_case interrupted term 143
run_preflight_root_unit_rejection_case
run_root_canonical_home_case
run_dedicated_dsh_user_isolation_case
(( failures == 0 ))
