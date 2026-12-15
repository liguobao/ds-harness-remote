#!/usr/bin/env bash
set +x
set +a
set -euo pipefail
umask 077
# Keep the one-use code out of every install/download subprocess environment.
registration_token=${DSH_REMOTE_REGISTRATION_TOKEN-}
export -n registration_token
explicit_token=${DSH_REMOTE_REGISTRATION_TOKEN+x}
unset DSH_REMOTE_REGISTRATION_TOKEN
say() { printf '[dsh-plugin] %s\n' "$*"; }
fail() { say "$*" >&2; exit 1; }

canonical_dir_path() {
  local path=$1 suffix=''
  if [[ "$path" != /* ]]; then path="$(pwd -P)/$path"; fi
  path=${path%/}
  [[ -n "$path" ]] || path=/
  while [[ ! -d "$path" || -L "$path" ]]; do
    if [[ -d "$path" ]]; then
      path=$(cd -P -- "$path" && pwd)
      break
    fi
    [[ "$path" != / && "$path" = */* ]] || break
    suffix=/${path##*/}$suffix
    path=${path%/*}
    [[ -n "$path" ]] || path=/
  done
  if [[ -d "$path" ]]; then
    path=$(cd -P -- "$path" && pwd)
  fi
  if [[ "$path" = / ]]; then printf '/%s\n' "${suffix#/}"; else printf '%s%s\n' "$path" "$suffix"; fi
}

validate_working_dir() {
  local LC_ALL=C dir=$1
  [[ -n "$dir" && "$dir" != *[[:cntrl:]\\]* && "$dir" = "${dir#"${dir%%[![:space:]]*}"}" && "$dir" = "${dir%"${dir##*[![:space:]]}"}" ]] \
    || fail 'Unsupported service working directory'
}

json_quote_home() {
  local val=$1 bslash='\' dquote='"'
  validate_working_dir "$val"
  val=${val//"$dquote"/"$bslash$dquote"}
  printf '"%s"' "$val"
}

systemd_quote() {
  local LC_ALL=C val=$1 is_exec=${2:-0} bslash='\' dquote='"' dollar='$'
  [[ "$val" != *[[:cntrl:]]* ]] || fail 'Unsafe service value'
  val=${val//"$bslash"/"$bslash$bslash"}
  val=${val//"$dquote"/"$bslash$dquote"}
  val=${val//%/%%}
  if [[ "$is_exec" = 1 ]]; then val=${val//"$dollar"/"$dollar$dollar"}; fi
  printf '"%s"' "$val"
}

check_linux_service_owner() {
  canonical_dsh_home=$(canonical_dir_path "$target_dsh_home")
  local quoted_home unit legacy_unit unit_path legacy_path active_rc enabled_rc show_out show_rc unit_exists=0
  local has_not_found=0 has_inactive=0 has_empty_frag=0 has_loaded=0 has_frag=0 line
  quoted_home=$(json_quote_home "$canonical_dsh_home")
  unit="ds-harness-remote-${DSH_PROFILE}.service"
  unit_path="${DSH_SYSTEMD_DIR}/${unit}"
  legacy_unit="dsh-remote-${DSH_PROFILE}.service"
  legacy_path="${DSH_SYSTEMD_DIR}/${legacy_unit}"
  if [[ -e "$legacy_path" || -L "$legacy_path" ]]; then
    if [[ -f "$legacy_path" && ! -L "$legacy_path" ]] && grep -Fxq "# dsh-remote managed home=${quoted_home}" "$legacy_path"; then
      active_rc=0; systemctl is-active --quiet "$legacy_unit" || active_rc=$?
      enabled_rc=0; systemctl is-enabled --quiet "$legacy_unit" || enabled_rc=$?
      case "$active_rc:$enabled_rc" in
        [034]:[0134]) ;;
        *) fail 'Could not inspect the old managed Remote service; no migration was attempted' ;;
      esac
      if [[ "$active_rc" = 0 || "$enabled_rc" = 0 ]]; then
        fail "Stop and disable the old managed service before upgrading: systemctl disable --now ${legacy_unit}"
      fi
    fi
  fi
  if [[ -e "$unit_path" || -L "$unit_path" ]]; then
    unit_exists=1
    [[ -f "$unit_path" && ! -L "$unit_path" ]] || fail 'Refusing a nonregular or linked service unit.'
    if ! grep -Fxq "# ds-harness-remote managed home=${quoted_home}" "$unit_path" || ! grep -Fxq "User=${DSH_SERVICE_USER}" "$unit_path"; then
      if grep -q '^# ds-harness-remote managed home=' "$unit_path"; then
        if [[ "$DSH_SERVICE_USER" = dsh ]]; then
          fail 'The existing service uses another user or home. Stop it and migrate its profile and credentials manually before installing.'
        else
          fail 'The existing service uses another user or home. Select that user and home before installing.'
        fi
      fi
      fail 'Refusing unmanaged, symlinked or other-home systemd unit; inspect it, stop/disable it and migrate manually, or set DSH_REMOTE_AUTOSTART=0'
    fi
  fi
  show_rc=0
  show_out=$(systemctl show "$unit" --property=LoadState,ActiveState,FragmentPath --all) || show_rc=$?
  while IFS= read -r line; do
    case "$line" in
      LoadState=not-found) has_not_found=1 ;;
      ActiveState=inactive) has_inactive=1 ;;
      FragmentPath=) has_empty_frag=1 ;;
      LoadState=loaded) has_loaded=1 ;;
      "FragmentPath=${unit_path}") has_frag=1 ;;
    esac
  done <<EOF
$show_out
EOF
  if [[ "$unit_exists" = 0 && "$has_not_found" = 1 && "$has_inactive" = 1 && "$has_empty_frag" = 1 ]]; then
    return 0
  fi
  if [[ "$show_rc" != 0 || "$unit_exists" != 1 || "$has_loaded" != 1 || "$has_frag" != 1 ]]; then
    fail 'Could not verify ownership of the systemd unit'
  fi
}

if (( $# )); then
  [[ -z "$explicit_token" ]] || fail 'Supply the registration Token only once.'
  if [[ "$1" = --token ]]; then
    [[ $# = 2 ]] || fail 'Usage: install.sh [--token TOKEN | TOKEN]'
    registration_token=$2
  else
    [[ $# = 1 && "$1" != -* ]] || fail 'Usage: install.sh [--token TOKEN | TOKEN]'
    registration_token=$1
  fi
  explicit_token=1
fi
[[ -z "$explicit_token" || -n "${registration_token//[[:space:]]/}" ]] || fail 'An explicit registration Token cannot be empty.'
os=$(uname -s)
[[ "$os" = Linux || "$os" = Darwin ]] || fail 'Only Linux and macOS are supported.'
if [[ "$os" = Linux ]]; then
  [[ $EUID = 0 ]] || fail 'Linux installation requires root (including with autostart disabled).'
fi
DSH_INSTALL_ROOT=${DSH_INSTALL_ROOT:-/opt/ds-harness-remote}
DSH_SYSTEMD_DIR=${DSH_SYSTEMD_DIR:-/etc/systemd/system}
[[ "$DSH_INSTALL_ROOT" = /* && "$DSH_SYSTEMD_DIR" = /* ]] || fail 'Installation and systemd directories must be absolute.'
autostart=0
if [[ "$os" = Linux ]]; then
  autostart=${DSH_REMOTE_AUTOSTART:-1}
  [[ "$autostart" = 0 || "$autostart" = 1 ]] || fail 'DSH_REMOTE_AUTOSTART must be 0 or 1.'
  DSH_SERVICE_USER=${DSH_SERVICE_USER:-dsh}
  [[ "$DSH_SERVICE_USER" = dsh || "$DSH_SERVICE_USER" = root ]] || fail 'DSH_SERVICE_USER must be dsh or root.'
  if [[ "$DSH_SERVICE_USER" = dsh ]]; then
    command -v useradd >/dev/null || fail 'useradd is required for the dedicated dsh user.'
    command -v runuser >/dev/null || fail 'runuser is required for the dedicated dsh user.'
    command -v getent >/dev/null || fail 'getent is required for the dedicated dsh user.'
  fi
  if [[ "$autostart" = 1 ]]; then
    command -v systemctl >/dev/null || fail 'systemctl is required; containers may set DSH_REMOTE_AUTOSTART=0.'
    systemctl show-environment >/dev/null 2>&1 || fail 'A running systemd system manager is required; containers may set DSH_REMOTE_AUTOSTART=0.'
    if [[ "$DSH_SERVICE_USER" = root ]]; then
      say 'WARNING: the managed service runs as root. Remote tools and terminals have root privileges.'
    else
      say 'The managed service runs as the dedicated dsh user. Web binds only to 127.0.0.1.'
    fi
  fi
fi
DSH_COMMAND=${DSH_COMMAND:-}
DSH_PROFILE=${DSH_PROFILE:-}
managed_runtime=''
desktop_command=''
if [[ "$os" = Darwin ]]; then
  for candidate in "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'; do
    if [[ -x "$candidate" ]]; then desktop_command=$candidate; break; fi
  done
fi
if [[ "$os" = Linux && "$DSH_SERVICE_USER" = dsh ]]; then
  [[ -z "$DSH_COMMAND" || "$DSH_COMMAND" = "$DSH_INSTALL_ROOT/bin/dsh" ]] \
    || fail 'The dedicated dsh service uses the managed private runtime; omit DSH_COMMAND or set DSH_SERVICE_USER=root.'
  if [[ -x "$DSH_INSTALL_ROOT/bin/dsh" ]]; then DSH_COMMAND=$DSH_INSTALL_ROOT/bin/dsh; else DSH_COMMAND=''; fi
elif [[ -n "$DSH_COMMAND" ]]; then
  DSH_COMMAND=$(command -v "$DSH_COMMAND") || fail 'DSH_COMMAND was not found.'
elif [[ -n "$desktop_command" ]]; then
  DSH_COMMAND=$desktop_command
elif [[ "$os" = Darwin ]] && command -v dsh >/dev/null 2>&1; then
  DSH_COMMAND=$(command -v dsh)
elif [[ "$os" = Linux && "$DSH_SERVICE_USER" = root ]] && command -v dsh >/dev/null 2>&1; then
  DSH_COMMAND=$(command -v dsh)
elif [[ "$os" = Linux && -x "$DSH_INSTALL_ROOT/bin/dsh" ]]; then
  DSH_COMMAND=$DSH_INSTALL_ROOT/bin/dsh
elif [[ "$os" != Linux ]]; then
  fail "No existing dsh command found. Install via Desktop Extensions / Plugin management (https://github.com/liguobao/ds-harness-remote), or enable Desktop's official dsh launcher."
fi
if [[ -n "$DSH_COMMAND" && "$DSH_COMMAND" != /* ]]; then DSH_COMMAND="$(pwd -P)/$DSH_COMMAND"; fi
if [[ -z "$DSH_PROFILE" ]]; then
  case "$DSH_COMMAND" in
    */runtime/cli/bin/dsh) DSH_PROFILE=desktop ;;
    *) if [[ -n "$desktop_command" && -n "$DSH_COMMAND" ]] && cmp -s "$DSH_COMMAND" "$desktop_command"; then DSH_PROFILE=desktop; else DSH_PROFILE=web; fi ;;
  esac
fi
[[ "$DSH_PROFILE" =~ ^[A-Za-z0-9_-]+$ ]] || fail 'Invalid DSH_PROFILE.'
target_user_home=${HOME:-}
target_dsh_home=${DSH_HOME:-${HOME:-}/.dsh}
canonical_dsh_home=''
if [[ "$os" = Linux ]]; then
  if [[ "$DSH_SERVICE_USER" = dsh ]]; then
    service_home=/var/lib/ds-harness-remote
    service_dsh_home=$service_home/.dsh
    [[ -z "${DSH_HOME:-}" || "$(canonical_dir_path "$DSH_HOME")" = "$(canonical_dir_path "$service_dsh_home")" ]] \
      || fail 'The dedicated dsh service uses /var/lib/ds-harness-remote/.dsh. Migrate an existing home manually.'
    target_user_home=$service_home
    target_dsh_home=$service_dsh_home
  fi
  # Reject conflicting or unmanaged systemd units before downloading runtimes or creating users.
  if [[ "$autostart" = 1 ]]; then check_linux_service_owner; fi
fi
if [[ -z "$DSH_COMMAND" ]]; then
  for prerequisite in curl tar sha256sum; do command -v "$prerequisite" >/dev/null || fail "Required command missing: $prerequisite"; done
  case "$(uname -m)" in
    x86_64) arch=x64; sha=061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2 ;;
    aarch64|arm64) arch=arm64; sha=261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8 ;;
    *) fail 'Private Node bootstrap supports Linux x64 and arm64 only.' ;;
  esac
  version=${DSH_VERSION:-latest}
  [[ "$version" != -* && "$version" != *[[:space:]]* ]] || fail 'Invalid DSH_VERSION.'
  [[ ! -L "$DSH_INSTALL_ROOT" && ! -L "$DSH_INSTALL_ROOT/bin" ]] || fail 'Refusing symlinked runtime directories.'
  mkdir -p "$DSH_INSTALL_ROOT/bin"
  chmod 755 "$DSH_INSTALL_ROOT" "$DSH_INSTALL_ROOT/bin"
  runtime=$(mktemp -d "$DSH_INSTALL_ROOT/runtime.XXXXXXXX")
  say 'Installing private Node.js 24.22.3, Harness and pnpm (system runtime is unchanged).'
  archive=$runtime/node.tar.gz
  curl --fail --location --proto '=https' --tlsv1.2 --output "$archive" "https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-${arch}.tar.gz"
  printf '%s  %s\n' "$sha" "$archive" | sha256sum --check --status || fail 'Node archive checksum mismatch.'
  mkdir "$runtime/node"
  tar --no-same-owner -xzf "$archive" --strip-components=1 -C "$runtime/node"
  # A DSH profile is a pnpm workspace whose node_modules records the store
  # version of the pnpm that created it. Current DSH tooling uses pnpm 12; a
  # different major (pnpm 9 writes a v3 store) makes later operations on the
  # same profile fail with ERR_PNPM_UNEXPECTED_STORE.
  PATH="$runtime/node/bin:$PATH" "$runtime/node/bin/npm" install --prefix "$runtime/harness" --engine-strict "@deepseek-ai/dsh@$version" pnpm@12.25.1
  managed_runtime=$runtime
  DSH_COMMAND=$DSH_INSTALL_ROOT/bin/dsh
  [[ ! -e "$DSH_COMMAND" && ! -L "$DSH_COMMAND" ]] || fail 'Refusing to replace an existing runtime wrapper.'
  { printf '#!/usr/bin/env bash\n# ds-harness-remote managed private runtime\n'; printf 'export PATH=%q:"$PATH"\n' "$runtime/node/bin:$runtime/harness/node_modules/.bin"; printf 'exec %q "$@"\n' "$runtime/harness/node_modules/.bin/dsh"; } > "$DSH_COMMAND"
  chmod 755 "$DSH_COMMAND"
fi
# plugin exec changes cwd; service ExecStart must also use an absolute executable.
if [[ "$DSH_COMMAND" != /* ]]; then DSH_COMMAND="$(pwd -P)/$DSH_COMMAND"; fi
[[ -f "$DSH_COMMAND" && -x "$DSH_COMMAND" ]] || fail 'DSH_COMMAND must resolve to an executable file.'
# The managed wrapper may be selected through DSH_COMMAND, PATH or the install
# root. When an older installer left it behind, its private runtime still
# carries pnpm 9 and must be upgraded before any profile operation. A user's
# own dsh (no marker) is left untouched.
wrapper=''
IFS= read -r -d '' wrapper < "$DSH_COMMAND" || :
case "$wrapper" in
  '#!'*$'\n# ds-harness-remote managed private runtime'$'\n'*)
    for candidate in "$DSH_INSTALL_ROOT"/runtime.*/harness; do
      [[ -d "$candidate" ]] || continue
      case "$wrapper" in *"$candidate"/*) harness=$candidate; break ;; esac
    done
    if [[ -n "${harness:-}" ]]; then
      runtime=${harness%/harness}
      pnpm_major=$("$runtime/node/bin/node" -p 'require(process.argv[1]).version.split(".")[0]' "$harness/node_modules/pnpm/package.json" 2>/dev/null || :)
      if [[ "$pnpm_major" != 12 ]]; then
        PATH="$runtime/node/bin:$PATH" "$runtime/node/bin/npm" install --prefix "$harness" --engine-strict pnpm@12.25.1
        say 'Upgraded the private runtime pnpm to 12.25.1.'
      fi
      managed_runtime=$runtime
    fi
    ;;
esac
if [[ "$os" = Linux && "$DSH_SERVICE_USER" = dsh ]]; then
  [[ -n "$managed_runtime" ]] || fail 'The dedicated dsh service requires the managed private runtime.'
  # The service user reads the private runtime. Profile and credentials stay private.
  chmod -R a+rX "$managed_runtime"
  if ! getent passwd dsh >/dev/null; then
    if getent group dsh >/dev/null; then
      useradd --system --gid dsh --home-dir "$service_home" --create-home --shell /usr/sbin/nologin dsh
    else
      useradd --system --home-dir "$service_home" --create-home --shell /usr/sbin/nologin dsh
    fi
  fi
  IFS=: read -r _ _ service_uid _ _ account_home _ < <(getent passwd dsh)
  [[ "$service_uid" =~ ^[0-9]+$ && "$service_uid" != 0 && "$account_home" = "$service_home" ]] || fail 'The dsh account has an unexpected UID or home.'
  [[ -d "$service_home" && ! -L "$service_home" && "$(stat -c %u "$service_home")" = "$service_uid" ]] || fail 'The dsh home must be a directory owned by dsh.'
  chmod 700 "$service_home"
  service_path=$DSH_INSTALL_ROOT/bin:$managed_runtime/node/bin:$managed_runtime/harness/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  run_as_service_user() {
    local -a clean_env=(
      "HOME=$service_home"
      "DSH_HOME=$service_dsh_home"
      "PATH=$service_path"
      "USER=dsh"
      "LOGNAME=dsh"
    )
    local var
    for var in LANG LC_ALL SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS \
      HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY http_proxy https_proxy no_proxy all_proxy \
      NPM_CONFIG_REGISTRY npm_config_registry; do
      if [[ -n "${!var-}" ]]; then clean_env+=("$var=${!var}"); fi
    done
    ( cd "$service_home" && runuser -u dsh -- env -i "${clean_env[@]}" "$@" )
  }
  if [[ -e "$service_dsh_home" || -L "$service_dsh_home" ]]; then
    [[ -d "$service_dsh_home" && ! -L "$service_dsh_home" && "$(stat -c %u "$service_dsh_home")" = "$service_uid" ]] || fail 'The DSH home must be owned by dsh.'
  fi
  run_as_service_user mkdir -p -m 700 "$service_dsh_home"
  run_as_service_user chmod 700 "$service_dsh_home"
  [[ -d "$service_dsh_home" && ! -L "$service_dsh_home" && "$(stat -c %u "$service_dsh_home")" = "$service_uid" ]] || fail 'The DSH home must be owned by dsh.'
  run_dsh() { run_as_service_user "$DSH_COMMAND" "$@"; }
  run_dsh --version >/dev/null || fail 'The selected dsh command cannot run as dsh. Use the managed private runtime or a dsh-owned Node installation.'
else
  if [[ "$os" = Linux ]]; then
    service_path=$PATH
  fi
  run_as_service_user() { "$@"; }
  run_dsh() { "$DSH_COMMAND" "$@"; }
fi
# A profile's node_modules records the pnpm that created it. pnpm 12 rejects a
# modules directory left by pnpm 9 (v3 store or different hoist settings), so
# rebuild such a profile once with the private runtime as the service user.
if [[ -n "$managed_runtime" ]]; then
  dsh_home=$target_dsh_home
  if [[ "$dsh_home" = /* ]]; then
    IFS= read -r -d '' rebuild_helper <<'SH' || :
set -euo pipefail
dsh_home=$1
profile=$2
managed_runtime=$3
profile_dir=$dsh_home/profiles/$profile
[[ -f "$profile_dir/node_modules/.modules.yaml" && -f "$profile_dir/package.json" ]] || exit 0
profile_pnpm=''
store_dir=''
while IFS= read -r line; do
  case "$line" in
    packageManager:*pnpm@*) profile_pnpm=${line#*pnpm@}; profile_pnpm=${profile_pnpm%%.*} ;;
    storeDir:*) store_dir=${line#storeDir: }; store_dir=${store_dir%%[[:space:]]*} ;;
  esac
done < "$profile_dir/node_modules/.modules.yaml"
if [[ "$store_dir" = */v3 ]] || [[ "$profile_pnpm" =~ ^[0-9]+$ && "$profile_pnpm" -lt 12 ]]; then
  printf '[dsh-plugin] Rebuilding the %s profile with the private runtime pnpm 12.\n' "$profile"
  profile_backup=$profile_dir/node_modules.rebuild-$$
  restore_profile() {
    trap - INT TERM
    [[ -d "$profile_backup" ]] || return 0
    rm -rf "$profile_dir/node_modules"
    mv "$profile_backup" "$profile_dir/node_modules"
  }
  trap 'restore_profile; exit 130' INT
  trap 'restore_profile; exit 143' TERM
  mv "$profile_dir/node_modules" "$profile_backup"
  if PATH="$managed_runtime/node/bin:$PATH" "$managed_runtime/harness/node_modules/.bin/pnpm" --dir "$profile_dir" install --no-frozen-lockfile; then
    trap - INT TERM
    rm -rf "$profile_backup"
  else
    restore_profile
    exit 1
  fi
fi
SH
    rebuild_rc=0
    run_as_service_user bash -c "$rebuild_helper" _ "$dsh_home" "$DSH_PROFILE" "$managed_runtime" || rebuild_rc=$?
    if (( rebuild_rc != 0 )); then
      if (( rebuild_rc == 130 || rebuild_rc == 143 )); then exit "$rebuild_rc"; fi
      fail 'Rebuilding the profile failed; the previous node_modules was restored.'
    fi
  fi
fi
REMOTE_VERSION=${REMOTE_VERSION:-latest}
[[ "$REMOTE_VERSION" != -* && "$REMOTE_VERSION" != *[[:space:]]* ]] || fail 'Invalid REMOTE_VERSION.'
# Optional companion: Intelligent UI renders natively in the Remote clients.
INTELLIGENT_UI=${INTELLIGENT_UI:-0}
[[ "$INTELLIGENT_UI" = 0 || "$INTELLIGENT_UI" = 1 ]] || fail 'INTELLIGENT_UI must be 0 or 1.'
INTELLIGENT_UI_VERSION=${INTELLIGENT_UI_VERSION:-latest}
[[ "$INTELLIGENT_UI_VERSION" != -* && "$INTELLIGENT_UI_VERSION" != *[[:space:]]* ]] || fail 'Invalid INTELLIGENT_UI_VERSION.'
# This helper runs in the actual profile package directory under the service user.
# !!js is represented as inert data, never evaluated.
# Avoid command-substitution heredoc parsing bugs in macOS Bash 3.2. read
# preserves the helper literally and returns nonzero at EOF (there is no NUL).
IFS= read -r -d '' helper <<'NODE' || :
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
function abort(message) { const error = new Error(message); error.installerSafe = true; throw error; }
(async () => {
  const [command, profile, mode, autostart, tag] = process.argv.slice(1);
  const req = createRequire(path.join(process.cwd(), 'package.json'));
  const home = fs.realpathSync(path.resolve(process.cwd(), '../..'));
  if (path.basename(process.cwd()) !== profile || path.basename(path.dirname(process.cwd())) !== 'profiles') abort('Unexpected profile working directory');
  process.env.DSH_HOME = home;
  const pkgPath = req.resolve('ds-harness-remote/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const entry = pkg.exports?.['.']?.import || pkg.main;
  if (typeof entry !== 'string') abort('Remote package has no import entry');
  const remote = await import(pathToFileURL(path.resolve(path.dirname(pkgPath), entry)).href);
  const roots = [path.join(process.cwd(), 'package.json')];
  try { roots.push(fs.realpathSync(command)); } catch {}
  roots.push(path.resolve(process.execPath, '../../../harness/package.json'));
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try { const bin = path.join(dir, 'dsh'); if (fs.existsSync(bin)) roots.push(fs.realpathSync(bin)); } catch {}
  }
  let yaml;
  for (const candidate of roots) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const r = createRequire(candidate);
      try { yaml = createRequire(r.resolve('@deepseek-ai/cordis-plugin-include/package.json'))('js-yaml'); break; } catch {}
      yaml = r('js-yaml'); break;
    } catch {}
  }
  if (!yaml) abort('Could not resolve DSH YAML configuration parser');
  class Expression { constructor(source) { this.source = source; } }
  const schema = yaml.DEFAULT_SCHEMA.extend([new yaml.Type('tag:yaml.org,2002:js', {kind:'scalar', construct: source => new Expression(source)})]);
  const dump = execFileSync(command, ['--profile', profile, '--dump-config'], {encoding:'utf8', stdio:['ignore','pipe','pipe']});
  const tree = yaml.load(dump, {schema});
  const entries = [];
  function walk(nodes, uncertain=false, disabled=false) {
    if (!Array.isArray(nodes)) abort('Unexpected composed configuration');
    for (const node of nodes) {
      if (!node || typeof node !== 'object') abort('Invalid profile entry');
      const unknown = uncertain || (node.disabled !== undefined && typeof node.disabled !== 'boolean');
      const off = disabled || node.disabled === true;
      entries.push({node, uncertain:unknown, ancestorUncertain:uncertain, off});
      if(node.children) walk(node.children, unknown, off);
      if(Array.isArray(node.config)) walk(node.config, unknown, off);
    }
  }
  walk(tree);
  // The bundle inserts exactly one static Host entry in this release (dsh-TUI
  // integration is deferred, so no complementary terminal row exists).
  const remotes = entries.filter(e => e.node.name === 'ds-harness-remote' && !e.off && !e.uncertain);
  if (remotes.length !== 1) abort('Remote configuration is missing, ambiguous or dynamically enabled');
  const input = remotes[0].node.config || {};
  function staticValue(value) { if(value instanceof Expression) abort('Dynamic Remote configuration is unsupported'); if(value && typeof value === 'object') Object.values(value).forEach(staticValue); }
  staticValue(input);
  const config = remote.resolveConfig(input);
  if (!config.enabled || config.role !== 'host' || !config.serverUrl || !config.hostControl?.enabled) abort('Remote must enable Host, serverUrl and hostControl');
  if (autostart === '1') {
    const required = ['@deepseek-ai/dsh-web-app/startup','@deepseek-ai/dsh-host-webserver','@deepseek-ai/dsh-web-app'];
    for (const name of required) if(entries.filter(e => e.node.name === name && !e.off && !e.uncertain).length !== 1) abort('Autostart requires statically active official Web startup, webserver and app');
    if(entries.some(e => !e.off && (e.uncertain && required.includes(e.node.name) || /(?:^|\/)(?:dsh-tui|dsh-headless|dsh-sdk)(?:$|\/)|(?:tui|headless|sdk).*startup/.test(e.node.name || '')))) abort('Mixed or uncertain startup is unsupported');
  }
  if (mode === 'preflight') return;
  if (mode === 'register') {
    const token = fs.readFileSync(0, 'utf8').trim();
    const root = typeof remote.prepareDefaultIdentityDirectory === 'function'
      ? await remote.prepareDefaultIdentityDirectory() : new remote.IdentityStore().directory;
    const directory = remote.serverStorageDirectory(root, config.serverUrl, 'host');
    const identity = await new remote.IdentityStore({directory}).loadOrCreate(config.deviceName);
    const store = new remote.ServerCredentialStore(directory);
    if(typeof store.withRefreshLock !== 'function') abort('Remote version lacks credential locking');
    const shouldAuthorize = await store.withRefreshLock(async () => {
      let credentialsExist = false;
      try { fs.lstatSync(store.path); credentialsExist = true; } catch(error) { if(error.code !== 'ENOENT') throw error; }
      if (credentialsExist) {
        if(token) abort('Host credentials already exist; stop Harness and sign out before registering again');
        if(!await store.load(config.serverUrl, identity.deviceId)) abort('Existing credentials do not match this Host identity');
        process.stdout.write('Existing Host credentials preserved.\n'); return false;
      }
      if(!token) { process.stdout.write('No Token supplied; sign in using Remote before expecting Host connectivity.\n'); return false; }
      return true;
    });
    if (!shouldAuthorize) return;
    if(typeof store.requireNoCredentials !== 'function') abort('Remote version lacks guarded Host registration; upgrade Remote before using a registration Token.');
    // Recheck absence under the API's lock and fence concurrent logins through token saving.
    await new remote.HostServerApi(config.serverUrl, store).authorizeHostWithCode(identity, token, { requireMissingCredentials: true });
    if (!await store.load(config.serverUrl, identity.deviceId)) abort('Host registration did not leave readable credentials for this Server and device.');
    process.stdout.write('Host registration completed.\n');
    return;
  }
  if (mode !== 'service-config' || !tag) abort('Invalid helper mode');
  for (const value of [home, config.serverUrl, config.deviceName]) {
    if (typeof value !== 'string' || value.length === 0 || /[\x00-\x1f\x7f]/.test(value)) abort('Unsafe service value');
  }
  process.stdout.write(`${tag}:home=${home}\n${tag}:server=${config.serverUrl}\n${tag}:device=${config.deviceName}\n`);
})().catch(error => {
  const message = error?.installerSafe ? error.message : 'Profile setup or registration failed; check dependencies, configuration and Token validity. No secret or server response is printed.';
  process.stderr.write('[dsh-plugin] ' + message + '\n'); process.exitCode=1;
});
NODE
run_helper() {
  run_dsh plugin --profile "$DSH_PROFILE" exec node -e "$helper" "$DSH_COMMAND" "$DSH_PROFILE" "$1" "$autostart" "${2:-}"
}
write_linux_service_unit() {
  local cfg_tag="dsh-unit-$$-${RANDOM}" cfg_out cfg_home='' cfg_server='' cfg_device='' cfg_seen=0 line
  cfg_out=$(run_helper service-config "$cfg_tag")
  while IFS= read -r line; do
    case "$line" in
      "${cfg_tag}:home="*) cfg_home=${line#"${cfg_tag}:home="}; cfg_seen=$((cfg_seen + 1)) ;;
      "${cfg_tag}:server="*) cfg_server=${line#"${cfg_tag}:server="}; cfg_seen=$((cfg_seen + 1)) ;;
      "${cfg_tag}:device="*) cfg_device=${line#"${cfg_tag}:device="}; cfg_seen=$((cfg_seen + 1)) ;;
    esac
  done <<EOF
$cfg_out
EOF
  [[ "$cfg_seen" = 3 && -n "$cfg_home" && -n "$cfg_server" && -n "$cfg_device" ]] || fail 'Could not read validated service configuration.'
  canonical_dsh_home=$(canonical_dir_path "$target_dsh_home")
  [[ "$cfg_home" = "$canonical_dsh_home" ]] || fail 'Unexpected profile working directory'
  check_linux_service_owner
  local quoted_home working_dir unit unit_path tmp_unit key val exec_start
  quoted_home=$(json_quote_home "$canonical_dsh_home")
  working_dir=${canonical_dsh_home//%/%%}
  local -a env_lines=(
    "Environment=$(systemd_quote "HOME=${target_user_home}")"
    "Environment=$(systemd_quote "DSH_HOME=${canonical_dsh_home}")"
    "Environment=$(systemd_quote "PATH=${service_path}")"
    "Environment=$(systemd_quote "DSH_REMOTE_SERVER=${cfg_server}")"
    "Environment=$(systemd_quote "DSH_REMOTE_DEVICE_NAME=${cfg_device}")"
  )
  for key in DSH_REMOTE_TERMINAL_ENABLED DSH_REMOTE_CURSOR_BINARY DSH_REMOTE_ACP_BINARY; do
    if [[ -n "${!key+x}" ]]; then
      val=${!key}
      env_lines+=("Environment=$(systemd_quote "${key}=${val}")")
    fi
  done
  exec_start="$(systemd_quote "$DSH_COMMAND" 1) $(systemd_quote "--profile" 1) $(systemd_quote "$DSH_PROFILE" 1) $(systemd_quote "--no-open" 1) $(systemd_quote "--host" 1) $(systemd_quote "127.0.0.1" 1)"
  unit="ds-harness-remote-${DSH_PROFILE}.service"
  unit_path="${DSH_SYSTEMD_DIR}/${unit}"
  mkdir -p "$DSH_SYSTEMD_DIR"
  tmp_unit=$(mktemp "$DSH_SYSTEMD_DIR/.${unit}.tmp.XXXXXXXX")
  trap 'rm -f "$tmp_unit"' EXIT
  chmod 0644 "$tmp_unit"
  printf '%s\n' \
    "# ds-harness-remote managed home=${quoted_home}" \
    '[Unit]' \
    'Description=DeepSeek Harness Remote Host' \
    'After=network-online.target' \
    'Wants=network-online.target' \
    '[Service]' \
    'Type=simple' \
    "User=${DSH_SERVICE_USER}" \
    "WorkingDirectory=${working_dir}" \
    "${env_lines[@]}" \
    "ExecStart=${exec_start}" \
    'Restart=on-failure' \
    'RestartSec=5' \
    'StandardOutput=null' \
    'StandardError=null' \
    '[Install]' \
    'WantedBy=multi-user.target' > "$tmp_unit"
  check_linux_service_owner
  mv -f "$tmp_unit" "$unit_path"
  trap - EXIT
  systemctl daemon-reload
  systemctl enable "$unit"
  systemctl restart "$unit"
  systemctl is-active --quiet "$unit"
  printf 'Managed service %s is active; Host online status has not been verified.\n' "$unit"
}
say "Installing ds-harness-remote@${REMOTE_VERSION} into profile ${DSH_PROFILE} using ${DSH_COMMAND}"
run_dsh plugin --profile "$DSH_PROFILE" add -w "ds-harness-remote@${REMOTE_VERSION}"
if [[ "$INTELLIGENT_UI" = 1 ]]; then
  # Same profile as Remote, before any service restart picks up the new bundles.
  say "Installing deepseek-harness-intelligent-ui@${INTELLIGENT_UI_VERSION} into profile ${DSH_PROFILE}"
  run_dsh plugin --profile "$DSH_PROFILE" add -w "deepseek-harness-intelligent-ui@${INTELLIGENT_UI_VERSION}"
fi
if [[ -n "$explicit_token" || "$autostart" = 1 ]]; then
  run_helper preflight
  printf '%s' "$registration_token" | run_helper register
fi
unset registration_token
if [[ "$autostart" = 1 ]]; then
  write_linux_service_unit
else
  say 'Remote plugin installed. No service was changed; restart the selected Harness instance and use Remote to sign in if needed.'
fi
