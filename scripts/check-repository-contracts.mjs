import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const requiredTrackedFiles = [
  'index.js',
  'dsh-plugin.json',
  'cordis.patch.yml',
  'packages/plugin/bin/ds-harness-remote.js',
  'apps/ios/ios/ci_scripts/ci_post_clone.sh',
  'apps/ios/ios/DSHRemote.xcodeproj/project.pbxproj',
];
const allowedDistFiles = new Set([
  'packages/plugin/dist/index.js',
  'packages/plugin/dist/client.github.js',
]);
// Deliberately scoped paths, not a blanket ban on native source, build*, or generated*.
const artifactDirectories = [
  '.pnpm-store',
  'apps/android/android',
  'apps/android/ios',
  'apps/android/.expo',
  'apps/ios/.expo',
  'apps/android/web-build',
  'apps/ios/web-build',
  'apps/ios/ios/Pods',
  'apps/ios/ios/build',
  'apps/ios/ios/DerivedData',
  'apps/android/src/generated',
  'packages/app-core/src/generated',
  'apps/server/data',
];
const forbiddenScopeDirectories = [
  'apps/server-web',
  'apps/web',
  'examples/mock-host',
  'k8s',
  'terraform',
];
const forbiddenServerPackages = new Set([
  '@dsh-remote/crypto',
  'prisma',
  '@prisma/client',
  'drizzle-orm',
  'typeorm',
  'sequelize',
  'mongoose',
  'pg',
  'mysql2',
  'better-sqlite3',
  'sqlite3',
  'redis',
  'ioredis',
  'bullmq',
  'kafkajs',
  'amqplib',
  'knex',
]);

// Explicit closed allowlist of plugin source files permitted to write/mutate the filesystem:
// 5 local Host state stores + 4 documented restricted remote write exceptions (AGENTS.md §4).
export const ALLOWED_PLUGIN_FS_WRITE_FILES = new Map([
  ['packages/plugin/src/identity-store.ts', 'local Host identity & migration storage'],
  ['packages/plugin/src/server-credentials.ts', 'local Host credentials & V2 refresh lock'],
  ['packages/plugin/src/host-pairing.ts', 'local Host pairing state'],
  ['packages/plugin/src/host-log-store.ts', 'local Host log store'],
  ['packages/plugin/src/acp/workspace-store.ts', 'local Host ACP workspace catalog'],
  ['packages/plugin/src/workspace-upload.ts', 'remote write exception #1 (workspace.upload)'],
  ['packages/plugin/src/remote-directory-browser.ts', 'remote write exception #2 (workspace/create & directoryPicker/createDirectory)'],
  ['packages/plugin/src/acp/adapters/antigravity/image-store.ts', 'remote write exception #3 (AGY private tmp image cache)'],
  ['packages/plugin/src/remote-file-download.ts', 'remote write exception #5 (remote_download_file)'],
]);

// Explicit closed allowlist of plugin source files permitted to create network server/UDP sockets (AGENTS.md §2).
export const ALLOWED_PLUGIN_LISTEN_FILES = new Map([
  ['packages/plugin/src/loopback-preview.ts', 'Desktop Client 127.0.0.1 loopback.ports preview'],
  ['packages/plugin/src/lan-upload.ts', 'Host RFC1918 LAN upload ephemeral listener'],
  ['packages/plugin/src/dsh-web-lan.ts', 'Host LAN/loopback/on-link IPv6 DSH Web listener'],
  ['packages/plugin/src/acp/adapters/opencode-native-api.ts', 'OpenCode 127.0.0.1 ephemeral port probe'],
  ['packages/plugin/src/werift-rtc.ts', 'WebRTC UDP outbound route IPv4 probe (no inbound bind)'],
]);

// Explicit closed allowlist of plugin source files permitted to spawn child processes (argv-only; no shell/exec).
export const ALLOWED_PLUGIN_CHILD_PROCESS_FILES = new Map([
  ['packages/plugin/src/acp.ts', 'ACP backend launcher'],
  ['packages/plugin/src/acp/adapters/antigravity/executor.ts', 'Antigravity ACP process executor'],
  ['packages/plugin/src/acp/adapters/antigravity/models.ts', 'Antigravity model catalog probe'],
  ['packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts', 'Antigravity sqlite3 CLI read fallback'],
  ['packages/plugin/src/acp/backend-installer.ts', 'ACP backend binary version/path probe'],
  ['packages/plugin/src/acp/windows-spawn.ts', 'Windows shim-free spawn wrapper'],
  ['packages/plugin/src/control-runtime.ts', 'Local Host control runtime helper'],
  ['packages/plugin/src/ipv6-on-link.ts', 'Linux on-link IPv6 route/neighbor verification'],
  ['packages/plugin/src/native-rtc-helper.ts', 'Isolated external native WebRTC helper probe'],
  ['packages/plugin/src/remote-terminal-provider.ts', 'Validated candidate shell terminal spawner'],
  ['packages/plugin/src/service.ts', 'Host service runtime probe'],
  ['packages/plugin/src/workspace-git.ts', 'Read-only Git change inspection runner'],
  ['packages/plugin/src/worktree-route-guard.ts', 'Git worktree route guard verification'],
]);

// Explicit closed allowlist of source files permitted to call node:module createRequire.
export const ALLOWED_CREATE_REQUIRE_FILES = new Map([
  ['packages/plugin/src/harness-version.ts', 'Resolve local DSH runtime package.json version'],
  ['packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts', 'Load optional node:sqlite read-only reader'],
]);

const FS_MODULES = new Set(['node:fs', 'node:fs/promises', 'fs', 'fs/promises']);
// Fail-closed allowlist for non-write plugin files: every unknown or write FS export is rejected.
const FS_READ_ONLY_EXPORTS = new Set([
  'readFile', 'readFileSync',
  'readdir', 'readdirSync',
  'stat', 'statSync', 'lstat', 'lstatSync',
  'realpath', 'realpathSync',
  'access', 'accessSync', 'existsSync',
  'statfs', 'statfsSync',
  'watch', 'constants', 'createReadStream',
  // TypeScript namespace type references (e.g. fs.FileHandle)
  'FileHandle', 'Stats', 'BigIntStats', 'Dirent',
]);
const LISTEN_MODULES = new Set([
  'node:http', 'node:https', 'node:net', 'node:tls', 'node:http2', 'node:dgram',
  'http', 'https', 'net', 'tls', 'http2', 'dgram', 'ws',
]);
const LISTEN_EXPORTS = new Set([
  'createServer', 'createSecureServer', 'Server', 'WebSocketServer', 'createSocket',
]);
const SAFE_HTTP_CLIENT_PROPS = new Set([
  'request', 'get', 'Agent', 'globalAgent',
  'ClientRequest', 'IncomingMessage', 'ServerResponse', 'IncomingHttpHeaders', 'OutgoingHttpHeaders', 'RequestOptions',
]);
const CHILD_PROCESS_MODULES = new Set(['node:child_process', 'child_process']);
const FORBIDDEN_CHILD_PROCESS_EXPORTS = new Set(['exec', 'execSync', 'fork']);
const MODULE_ESCAPE_SPECIFIERS = new Set(['node:vm', 'vm']);
const WILDCARD_LISTEN_HOSTS = new Set(['', '0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0']);
const BARE_NODE_BUILTINS = new Set([
  'fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'tls', 'http2',
  'dgram', 'os', 'path', 'crypto', 'ws', 'worker_threads', 'cluster', 'module',
  'vm', 'dns', 'readline', 'stream', 'zlib',
]);
const SOURCE_SCAN_DIRECTORIES = [
  'packages/plugin/src',
  'apps/server/src',
  'packages/app-core/src',
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const owns = (value, key) => isObject(value) && Object.hasOwn(value, key);
const under = (path, directory) => path === directory || path.startsWith(`${directory}/`);
const isLocaleFile = (name) => /^README\..+\.md$/.test(name) || name.endsWith('.json');
const isSourceFile = (name) => /\.(?:ts|tsx|js|mjs|cjs)$/.test(name) && !name.endsWith('.d.ts');

export function validateRootPackage(pkg) {
  if (!isObject(pkg)) return ['root: package.json must be an object'];
  const errors = [];
  if (owns(pkg, 'scripts')) errors.push('root: package.json must not have a scripts property (even empty/null)');
  if (pkg.private === true) errors.push('root: package.json must not set private: true');
  if (owns(pkg.repository, 'directory')) errors.push('root: package.json must not have repository.directory (even empty/null)');
  if (pkg.main !== './index.js') errors.push('root: package.json main must be "./index.js"');
  if (!isObject(pkg.bin) || pkg.bin['ds-harness-remote'] !== './packages/plugin/bin/ds-harness-remote.js') {
    errors.push('root: package.json bin["ds-harness-remote"] must point to "./packages/plugin/bin/ds-harness-remote.js"');
  }
  if (!isObject(pkg.dsh) || !isObject(pkg.dsh.bundle) || pkg.dsh.bundle.patch !== './cordis.patch.yml') {
    errors.push('root: package.json dsh.bundle.patch must be "./cordis.patch.yml"');
  }
  if (!isObject(pkg.exports) || !owns(pkg.exports, '.') || !owns(pkg.exports, './client') || pkg.exports['./cordis.patch.yml'] !== './cordis.patch.yml') {
    errors.push('root: package.json exports must expose ".", "./client", and "./cordis.patch.yml"');
  }
  return errors;
}

export function validatePackageBoundaries(pluginPkg, tuiPkg, serverPkg) {
  const errors = [];
  if (pluginPkg !== undefined) {
    if (!isObject(pluginPkg)) {
      errors.push('packages: packages/plugin/package.json must be an object');
    } else {
      if (owns(pluginPkg.dependencies, 'werift')) {
        errors.push('packages: packages/plugin dependencies must not include werift (keep in devDependencies for inline bundling)');
      }
      if (!owns(pluginPkg.devDependencies, 'werift')) {
        errors.push('packages: packages/plugin devDependencies must declare werift');
      }
    }
  }
  if (tuiPkg !== undefined) {
    if (!isObject(tuiPkg)) {
      errors.push('packages: packages/tui/package.json must be an object');
    } else if (owns(tuiPkg, 'scripts')) {
      errors.push('packages: packages/tui/package.json must not define scripts');
    }
  }
  if (serverPkg !== undefined) {
    if (!isObject(serverPkg)) {
      errors.push('packages: apps/server/package.json must be an object');
    } else {
      for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        if (!isObject(serverPkg[field])) continue;
        for (const dep of Object.keys(serverPkg[field]).sort()) {
          if (forbiddenServerPackages.has(dep)) {
            errors.push(`packages: apps/server ${field} must not include ${dep} (server stays minimal zero-decryption blind forwarder)`);
          }
        }
      }
    }
  }
  return errors;
}

// Maps contain relative filenames and raw Buffer/Uint8Array bytes, never decoded text.
// Both README sets may be empty; JSON sets must each contain at least one file.
export function validateLocales(rootLocale, pluginLocale) {
  const errors = [];
  for (const [label, files] of [['locale', rootLocale], ['packages/plugin/locale', pluginLocale]]) {
    if (![...files.keys()].some((name) => name.endsWith('.json'))) {
      errors.push(`locale: ${label} must contain at least one JSON file`);
    }
  }
  const names = [...new Set([...rootLocale.keys(), ...pluginLocale.keys()])].sort();
  for (const name of names) {
    if (!rootLocale.has(name)) errors.push(`locale: missing locale/${name}`);
    else if (!pluginLocale.has(name)) errors.push(`locale: missing packages/plugin/locale/${name}`);
    else if (!Buffer.from(rootLocale.get(name)).equals(Buffer.from(pluginLocale.get(name)))) {
      errors.push(`locale: bytes differ for ${name}`);
    }
  }
  return errors;
}

const isHostFramework = (name) => name === 'react'
  || /^react-native(?:-|$)/.test(name)
  || /^expo(?:-|$)/.test(name)
  || /^@react-native(?:-[^/]+)?\//.test(name);

export function validateAppCore(core, android, ios) {
  const errors = [];
  for (const [label, pkg] of [['app-core', core], ['android', android], ['ios', ios]]) {
    if (!isObject(pkg)) errors.push(`peers: ${label} package.json must be an object`);
    for (const field of ['dependencies', 'peerDependencies', 'peerDependenciesMeta']) {
      if (owns(pkg, field) && !isObject(pkg[field])) errors.push(`peers: ${label}.${field} must be an object`);
    }
  }
  if (errors.length) return errors;
  for (const name of Object.keys(core.dependencies ?? {})) {
    if (isHostFramework(name)) errors.push(`peers: app-core dependencies must not own ${name}; use a host-supplied peer`);
  }
  if (!Object.keys(core.peerDependencies ?? {}).length) {
    errors.push('peers: app-core peerDependencies must not be missing/empty');
  }
  // Only declared peers participate. Metadata alone does not declare a peer.
  // Compare range strings exactly; this is not a semver resolver or autolinking test.
  for (const [name, range] of Object.entries(core.peerDependencies ?? {})) {
    if (typeof range !== 'string' || !range.trim()) {
      errors.push(`peers: app-core peer ${name} must have a nonempty range`);
      continue;
    }
    const optional = core.peerDependenciesMeta?.[name]?.optional === true;
    let providers = 0;
    for (const [label, host] of [['android', android], ['ios', ios]]) {
      if (owns(host.dependencies, name)) {
        providers++;
        if (host.dependencies[name] !== range) errors.push(`peers: ${label} dependencies.${name} must equal app-core peer range ${range}`);
      } else if (!optional) {
        errors.push(`peers: ${label} dependencies must supply required peer ${name}`);
      }
    }
    if (optional && providers === 0) errors.push(`peers: optional peer ${name} must be supplied by at least one host dependency`);
  }
  return errors;
}

function isSafeIOSGeneration(command) {
  // Intentionally accept one simple command, not shell fragments that merely mention
  // --no-clean. Extend this grammar explicitly if the generation command changes.
  if (typeof command !== 'string' || /[\r\n]/.test(command)) return false;
  const tokens = command.trim().split(/[ \t]+/);
  if (tokens.shift() !== 'expo' || tokens.shift() !== 'prebuild') return false;
  let platform = 0;
  let noClean = 0;
  while (tokens.length) {
    const token = tokens.shift();
    if (token === '--no-clean') noClean++;
    else if (token === '--platform=ios') platform++;
    else if ((token === '--platform' || token === '-p') && tokens.shift() === 'ios') platform++;
    else return false;
  }
  return platform === 1 && noClean === 1;
}

export function validateIOS(app, pkg) {
  const errors = [];
  const plugins = app?.expo?.plugins;
  if (!Array.isArray(plugins)) {
    errors.push('ios: app.json expo.plugins must be an array');
  } else {
    const indexes = (name) => plugins.flatMap((entry, index) => {
      const path = Array.isArray(entry) ? entry[0] : entry;
      return path === `./plugins/${name}` || path === `./plugins/${name}.js` ? [index] : [];
    });
    const grace = indexes('with-background-connection-grace');
    const scene = indexes('with-ios-scene-lifecycle');
    if (grace.length !== 1 || scene.length !== 1 || grace[0] >= scene[0]) {
      errors.push('ios: include each startup plugin exactly once, with-background-connection-grace before with-ios-scene-lifecycle');
    }
  }
  if (!isSafeIOSGeneration(pkg?.scripts?.['generate:ios'])) {
    errors.push('ios: generate:ios must be a single expo prebuild --platform ios --no-clean command (no --clean or shell chaining)');
  }
  return errors;
}

export function validateTrackedFiles(trackedFiles, presentFiles) {
  const errors = [];
  const tracked = new Set(trackedFiles);
  for (const path of [...tracked].sort()) {
    const segments = path.split('/');
    let reason;
    if (segments.includes('node_modules')) reason = 'node_modules';
    else if (segments.includes('dist') && !allowedDistFiles.has(path)) reason = 'non-allowlisted dist output';
    else if (artifactDirectories.some((directory) => under(path, directory))) reason = 'generated/local data directory';
    else if (forbiddenScopeDirectories.some((directory) => under(path, directory))) reason = 'out-of-scope directory';
    else if (path === 'apps/ios/ios/.xcode.env.local') reason = 'machine-local Xcode environment';
    else if (/(^|\/)\.env(?:\.|$)/.test(path) && path !== 'apps/server/.env.example') reason = 'local environment file';
    // Known mobile signing formats, scoped to the two hosts. Do not reject all
    // .pem files: certificate/public-key and crypto test fixtures can be source.
    else if (/^apps\/(?:android|ios)\/.*\.(?:p8|p12|key|jks|mobileprovision)$/.test(path)) reason = 'mobile signing material';
    else if (/(^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(path)) reason = 'SSH private key';
    if (reason) errors.push(`tracked: forbidden ${reason}: ${JSON.stringify(path)}`);
  }
  for (const path of requiredTrackedFiles) {
    const label = path.startsWith('apps/ios/') ? 'required iOS source' : 'required root install file';
    if (!tracked.has(path)) errors.push(`tracked: ${label} must be tracked: ${path}`);
    if (!presentFiles.has(path)) errors.push(`tracked: ${label} file is missing: ${path}`);
  }
  return errors;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do',
]);

function canPrecedeRegex(out) {
  let k = out.length - 1;
  while (k >= 0 && /\s/.test(out[k])) k--;
  if (k < 0) return true;
  const prev = out[k];
  if ('([{:;,=!?&|+-*%^~<>'.includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/.test(out[start - 1])) start--;
    return REGEX_PRECEDING_KEYWORDS.has(out.slice(start, k + 1));
  }
  return false;
}

function padSpaces(text) {
  return text.replace(/[^\n]/g, ' ');
}

// Stateful lexical cleaner preserving 1:1 character offsets with `source`:
// - `blankLiterals=false` strips comments (replacing with same-length spaces) while keeping literals intact.
// - `blankLiterals=true` additionally replaces string, template-text, and regex interiors with spaces so
//   structural regexes never match code inside literals while exact offsets map back into `clean`.
function scanSource(source, blankLiterals) {
  let out = '';
  let i = 0;
  const n = source.length;
  const templateDepths = [];
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      out += padSpaces(source.slice(start, i));
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < n) i += 2;
      out += padSpaces(source.slice(start, i));
      continue;
    }
    if (ch === '/' && next !== '/' && next !== '*' && canPrecedeRegex(out)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && source[j] !== '\n' && source[j] !== '\r') {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass) {
          closed = true;
          j++;
          break;
        }
        j++;
      }
      if (closed) {
        const bodyEnd = j - 1;
        while (j < n && /[a-z]/i.test(source[j])) j++;
        if (blankLiterals) {
          out += `/${padSpaces(source.slice(i + 1, bodyEnd))}/${source.slice(bodyEnd + 1, j)}`;
        } else {
          out += source.slice(i, j);
        }
        i = j;
        continue;
      }
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
      }
      const end = i < n ? i + 1 : i;
      if (blankLiterals && end > start + 1) {
        const hasClose = i < n && source[i] === quote;
        const inner = source.slice(start + 1, hasClose ? i : end);
        out += quote + padSpaces(inner) + (hasClose ? quote : '');
      } else {
        out += source.slice(start, end);
      }
      i = end;
      continue;
    }
    if (ch === '`') {
      out += '`';
      i++;
      while (i < n && source[i] !== '`') {
        if (source[i] === '\\' && i + 1 < n) {
          out += blankLiterals ? '  ' : source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          templateDepths.push(1);
          out += '${';
          i += 2;
          break;
        }
        out += blankLiterals && source[i] !== '\n' ? ' ' : source[i];
        i++;
      }
      if (templateDepths.length === 0 && i < n && source[i] === '`') {
        out += '`';
        i++;
      }
      continue;
    }
    if (templateDepths.length > 0) {
      if (ch === '{') {
        templateDepths[templateDepths.length - 1]++;
        out += ch;
        i++;
        continue;
      }
      if (ch === '}') {
        templateDepths[templateDepths.length - 1]--;
        out += ch;
        i++;
        if (templateDepths[templateDepths.length - 1] === 0) {
          templateDepths.pop();
          while (i < n && source[i] !== '`') {
            if (source[i] === '\\' && i + 1 < n) {
              out += blankLiterals ? '  ' : source.slice(i, i + 2);
              i += 2;
              continue;
            }
            if (source[i] === '$' && source[i + 1] === '{') {
              templateDepths.push(1);
              out += '${';
              i += 2;
              break;
            }
            out += blankLiterals && source[i] !== '\n' ? ' ' : source[i];
            i++;
          }
          if (templateDepths.length === 0 && i < n && source[i] === '`') {
            out += '`';
            i++;
          }
        }
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function parseNamedBindings(block) {
  const bindings = [];
  for (const rawPart of block.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    if (/^type\s+/.test(part)) continue;
    const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
    if (match) bindings.push({ imported: match[1], local: match[2] ?? match[1] });
  }
  return bindings;
}

function readCallArguments(source, openParenIndex) {
  let depth = 1;
  let i = openParenIndex + 1;
  let quote = null;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === '\\') i += 2;
      else {
        if (ch === quote) quote = null;
        i++;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    i++;
  }
  return { inner: source.slice(openParenIndex + 1, i - 1), end: i };
}

export function parseModuleImports(source) {
  const clean = scanSource(source, false);
  const codeNoStrings = scanSource(source, true);
  const imports = [];
  const dynamicNonLiterals = [];
  const importSpanRanges = [];

  // Static import / export ... from '...' — strict O(n) clause grammar (no cross-statement backtracking),
  // matched on codeNoStrings so literals never trigger, then reading the exact specifier from `clean`.
  const staticRe = /\b(import|export)\s+(type\s+)?(\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^;{}()=]*\}))?|\{[^;{}()=]*\})\s+from\s+(['"])[^'"\r\n]*\4/g;
  for (const match of codeNoStrings.matchAll(staticRe)) {
    const kind = match[1];
    const typeOnly = Boolean(match[2]);
    const clause = match[3].trim();
    const spanStart = match.index;
    const spanEnd = spanStart + match[0].length;
    importSpanRanges.push([spanStart, spanEnd]);
    const specMatch = /from\s+(['"])([^'"\r\n]+)\1$/.exec(clean.slice(spanStart, spanEnd));
    if (!specMatch) continue;
    const specifier = specMatch[2];
    if (typeOnly) continue;
    const named = [];
    let defaultName = null;
    let namespaceName = null;
    const braceMatch = /\{([\s\S]*)\}/.exec(clause);
    if (braceMatch) {
      named.push(...parseNamedBindings(braceMatch[1]));
      const beforeBrace = clause.slice(0, braceMatch.index).replace(/,\s*$/, '').trim();
      if (kind === 'import' && /^[A-Za-z_$][\w$]*$/.test(beforeBrace)) defaultName = beforeBrace;
      if (named.length === 0 && defaultName === null) continue;
    } else {
      const nsMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clause);
      if (nsMatch) {
        namespaceName = nsMatch[1];
      } else if (kind === 'import' && /^[A-Za-z_$][\w$]*$/.test(clause)) {
        defaultName = clause;
      } else if (kind === 'export' && clause === '*') {
        namespaceName = '*';
      }
    }
    imports.push({ kind, specifier, named, defaultName, namespaceName, dynamic: false });
  }

  // Side-effect imports: import 'spec'
  const sideEffectRe = /(?:^|[;\n])\s*import\s+(['"])[^'"\r\n]*\1/g;
  for (const match of codeNoStrings.matchAll(sideEffectRe)) {
    const raw = clean.slice(match.index, match.index + match[0].length);
    const specMatch = /import\s+(['"])([^'"\r\n]+)\1$/.exec(raw);
    if (specMatch) {
      imports.push({ kind: 'import', specifier: specMatch[2], named: [], defaultName: null, namespaceName: null, dynamic: false });
    }
  }

  // Dynamic import(...) — capture both literal and non-literal specifiers; skip TS type queries (`typeof import(...)`, `: import('...').X`).
  const dynamicCallRe = /(?<![.\w$])import\s*\(/g;
  for (const match of codeNoStrings.matchAll(dynamicCallRe)) {
    const openParen = match.index + match[0].length - 1;
    const { end } = readCallArguments(codeNoStrings, openParen);
    const innerClean = clean.slice(openParen + 1, end - 1).trim();
    const before = codeNoStrings.slice(Math.max(0, match.index - 24), match.index);
    const after = codeNoStrings.slice(end, Math.min(codeNoStrings.length, end + 8));
    const lit = /^(['"])([^'"\r\n]+)\1$/.exec(innerClean);
    if (/\btypeof\s+$/.test(before)) continue;
    if (lit && /^\s*\./.test(after) && !/\bawait\s+$/.test(before)) continue;
    if (lit) {
      imports.push({ kind: 'import', specifier: lit[2], named: [], defaultName: null, namespaceName: null, dynamic: true });
    } else {
      dynamicNonLiterals.push(`import(${innerClean.slice(0, 64)})`);
    }
  }

  // CommonJS require(...) — capture both literal and non-literal specifiers (ignore `.require(...)`).
  const requireCallRe = /(?<![.\w$])require\s*\(/g;
  for (const match of codeNoStrings.matchAll(requireCallRe)) {
    const openParen = match.index + match[0].length - 1;
    const { end } = readCallArguments(codeNoStrings, openParen);
    const innerClean = clean.slice(openParen + 1, end - 1).trim();
    const lit = /^(['"])([^'"\r\n]+)\1$/.exec(innerClean);
    if (lit) {
      imports.push({ kind: 'import', specifier: lit[2], named: [], defaultName: null, namespaceName: null, dynamic: true });
    } else {
      dynamicNonLiterals.push(`require(${innerClean.slice(0, 64)})`);
    }
  }

  // Blank static import statements using exact spans so namespace-escape checks never match import lines.
  let bodyNoStrings = codeNoStrings;
  if (importSpanRanges.length > 0) {
    const chars = [...bodyNoStrings];
    for (const [start, end] of importSpanRanges) {
      for (let idx = start; idx < end; idx++) {
        if (chars[idx] !== '\n') chars[idx] = ' ';
      }
    }
    bodyNoStrings = chars.join('');
  }

  return { clean, codeNoStrings, bodyNoStrings, imports, dynamicNonLiterals };
}

function splitTopLevelArgs(argList) {
  const args = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < argList.length; i++) {
    const ch = argList[i];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && i + 1 < argList.length) {
        current += argList[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) args.push(current.trim());
  return args;
}

function isReadOnlyOpenFlag(flagExpr) {
  if (!flagExpr) return false;
  const trimmed = flagExpr.trim();
  if (trimmed === '\'r\'' || trimmed === '"r"') return true;
  if (!/\bO_RDONLY\b/.test(trimmed)) return false;
  const stripped = trimmed
    .replace(/\b(?:[A-Za-z_$][\w$]*\.)?(?:O_RDONLY|O_NOFOLLOW|O_NONBLOCK)\b/g, '')
    .replace(/\b0\b/g, '')
    .replace(/[|()?&\s]/g, '');
  return stripped.length === 0;
}

function findNonReadOnlyOpenCalls(clean, calleePattern) {
  const violations = [];
  const callRe = new RegExp(`${calleePattern}\\s*\\(`, 'g');
  for (const match of clean.matchAll(callRe)) {
    const before = clean.slice(Math.max(0, match.index - 24), match.index);
    if (/\b(?:async|function)\s+$/.test(before)) continue;
    const { inner } = readCallArguments(clean, match.index + match[0].length - 1);
    const args = splitTopLevelArgs(inner);
    if (args.length < 2 || !isReadOnlyOpenFlag(args[1])) {
      violations.push(args[1] ?? '<missing flags>');
    }
  }
  return violations;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Fail-closed check for a namespace/default binding (e.g. `fs` or `http`):
// every single occurrence in the module body MUST be `<alias>.<allowedProp>` (or a
// directly dereferenced ternary `(cond ? a : b).<allowedProp>`), preventing destructuring
// (`const { writeFile } = fs`), bracket lookup (`fs[k]`), or re-aliasing (`const x = fs`).
function findDisallowedNamespaceUses(bodyNoStrings, alias, allowedProps) {
  const violations = [];
  const escaped = escapeRegExp(alias);
  const identRe = new RegExp(`(?<![.\\w$])${escaped}(?![\\w$])`, 'g');
  for (const match of bodyNoStrings.matchAll(identRe)) {
    const after = bodyNoStrings.slice(match.index + match[0].length);
    const before = bodyNoStrings.slice(Math.max(0, match.index - 24), match.index);
    // Ignore object property keys like `{ fs: value }`.
    if (/^\s*:/.test(after) && /[{,]\s*$/.test(before)) continue;
    let propMatch = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(after);
    if (!propMatch) {
      // Allow `(cond ? https : http).request(...)` when the enclosing paren immediately accesses an allowed member.
      const ternaryMatch = /^(?:\s*:\s*[A-Za-z_$][\w$]*)?\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/.exec(after);
      if (ternaryMatch && /[?:]\s*$/.test(before)) {
        propMatch = ternaryMatch;
      }
    }
    if (!propMatch) {
      violations.push(`bare/destructured reference to ${alias}`);
      continue;
    }
    const prop = propMatch[1];
    if (!allowedProps.has(prop)) {
      violations.push(`${alias}.${prop}`);
    }
  }
  return violations;
}

function unquoteStringLiteral(expr) {
  const match = /^(['"])([^'"\r\n]*)\1$/.exec(expr.trim());
  return match ? match[2] : null;
}

function findUnsafeListenCalls(clean, codeNoStrings) {
  const violations = [];
  const listenRe = /\.listen\s*\(/g;
  for (const match of codeNoStrings.matchAll(listenRe)) {
    const openParen = match.index + match[0].length - 1;
    const { end } = readCallArguments(codeNoStrings, openParen);
    const inner = clean.slice(openParen + 1, end - 1);
    const args = splitTopLevelArgs(inner);
    if (args.length === 0) {
      violations.push('.listen() without host');
      continue;
    }
    if (args[0].startsWith('{')) {
      const hostMatch = /\bhost\s*:\s*([^,}]+)/.exec(args[0]);
      if (!hostMatch) {
        violations.push('.listen({ ... }) without explicit host');
        continue;
      }
      const litHost = unquoteStringLiteral(hostMatch[1]);
      if (litHost !== null && WILDCARD_LISTEN_HOSTS.has(litHost)) {
        violations.push(`.listen({ host: ${JSON.stringify(litHost)} }) binds wildcard interface`);
      }
      continue;
    }
    if (args.length < 2) {
      violations.push(`.listen(${args[0]}) omits explicit host (defaults to wildcard)`);
      continue;
    }
    const second = args[1].trim();
    // If 2nd arg is a callback `() =>` or `function`, host was omitted.
    if (/^(?:\(|async\s*\(|function\b|[A-Za-z_$][\w$]*\s*=>)/.test(second)) {
      violations.push(`.listen(${args[0]}, <callback>) omits explicit host (defaults to wildcard)`);
      continue;
    }
    const litHost = unquoteStringLiteral(second);
    if (litHost !== null && WILDCARD_LISTEN_HOSTS.has(litHost)) {
      violations.push(`.listen(${args[0]}, ${JSON.stringify(litHost)}) binds wildcard interface`);
    }
  }
  return violations;
}

function getParsed(sourceFiles, path, source, cache) {
  if (cache?.has(path)) return cache.get(path);
  const parsed = parseModuleImports(source);
  cache?.set(path, parsed);
  return parsed;
}

export function validateExecutionEscapes(sourceFiles, parsedCache) {
  const errors = [];
  for (const [path, source] of [...sourceFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const { codeNoStrings, imports, dynamicNonLiterals } = getParsed(sourceFiles, path, source, parsedCache);
    for (const expr of dynamicNonLiterals) {
      errors.push(`escape: ${path} uses non-literal dynamic module load ${expr}`);
    }
    if (/(?<![.\w$])eval\s*\(/.test(codeNoStrings)) {
      errors.push(`escape: ${path} must not call eval()`);
    }
    if (/\bnew\s+Function\s*\(/.test(codeNoStrings) || /(?<![.\w$])Function\s*\(/.test(codeNoStrings)) {
      errors.push(`escape: ${path} must not construct dynamic Function()`);
    }
    if (/\bgetBuiltinModule\s*\(/.test(codeNoStrings)) {
      errors.push(`escape: ${path} must not call process.getBuiltinModule()`);
    }
    for (const entry of imports) {
      if (MODULE_ESCAPE_SPECIFIERS.has(entry.specifier)) {
        errors.push(`escape: ${path} must not import ${entry.specifier}`);
      }
      if ((entry.specifier === 'node:module' || entry.specifier === 'module') && !ALLOWED_CREATE_REQUIRE_FILES.has(path)) {
        errors.push(`escape: ${path} must not import ${entry.specifier} outside ALLOWED_CREATE_REQUIRE_FILES`);
      }
    }
  }
  return errors;
}

export function validatePluginCapabilities(sourceFiles, parsedCache) {
  const errors = [];
  const fsNamespaceReadAllowed = new Set([...FS_READ_ONLY_EXPORTS, 'open']);
  for (const [path, source] of [...sourceFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!under(path, 'packages/plugin/src')) continue;
    const { clean, codeNoStrings, bodyNoStrings, imports } = getParsed(sourceFiles, path, source, parsedCache);

    // 1. Filesystem write surface (fail-closed read-only allowlist).
    if (!ALLOWED_PLUGIN_FS_WRITE_FILES.has(path)) {
      for (const entry of imports) {
        if (!FS_MODULES.has(entry.specifier)) continue;
        if (entry.kind === 'export') {
          errors.push(`plugin-write: ${path} must not re-export from ${entry.specifier} outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          continue;
        }
        if (entry.dynamic) {
          errors.push(`plugin-write: ${path} must not dynamically import ${entry.specifier} outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          continue;
        }
        for (const binding of entry.named) {
          if (binding.imported === 'open') {
            for (const badFlag of findNonReadOnlyOpenCalls(clean, `(?<![.\\w$])${escapeRegExp(binding.local)}`)) {
              errors.push(`plugin-write: ${path} calls ${binding.local}() with non-read-only flags (${badFlag}) outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
            }
          } else if (binding.imported === 'promises') {
            for (const badUse of findDisallowedNamespaceUses(bodyNoStrings, binding.local, fsNamespaceReadAllowed)) {
              errors.push(`plugin-write: ${path} uses disallowed FS access (${badUse}) outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
            }
            for (const badFlag of findNonReadOnlyOpenCalls(clean, `(?<![.\\w$])${escapeRegExp(binding.local)}\\s*\\.\\s*open`)) {
              errors.push(`plugin-write: ${path} calls ${binding.local}.open() with non-read-only flags (${badFlag}) outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
            }
          } else if (!FS_READ_ONLY_EXPORTS.has(binding.imported)) {
            errors.push(`plugin-write: ${path} imports non-read-only FS API "${binding.imported}" from ${entry.specifier} outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          }
        }
        for (const alias of [entry.defaultName, entry.namespaceName].filter(Boolean)) {
          for (const badUse of findDisallowedNamespaceUses(bodyNoStrings, alias, fsNamespaceReadAllowed)) {
            errors.push(`plugin-write: ${path} uses disallowed FS access (${badUse}) from ${entry.specifier} outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          }
          for (const badFlag of findNonReadOnlyOpenCalls(clean, `(?<![.\\w$])${escapeRegExp(alias)}\\s*\\.\\s*open`)) {
            errors.push(`plugin-write: ${path} calls ${alias}.open() with non-read-only flags (${badFlag}) outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          }
        }
      }
    }

    // 2. Network server listener surface + no wildcard public binds anywhere in plugin.
    if (!ALLOWED_PLUGIN_LISTEN_FILES.has(path)) {
      for (const entry of imports) {
        if (!LISTEN_MODULES.has(entry.specifier)) continue;
        if (entry.kind === 'export') {
          errors.push(`plugin-listen: ${path} must not re-export from ${entry.specifier} outside ALLOWED_PLUGIN_LISTEN_FILES`);
          continue;
        }
        if (entry.dynamic && entry.specifier !== 'ws') {
          errors.push(`plugin-listen: ${path} must not dynamically import ${entry.specifier} outside ALLOWED_PLUGIN_LISTEN_FILES`);
          continue;
        }
        for (const binding of entry.named) {
          if (LISTEN_EXPORTS.has(binding.imported)) {
            errors.push(`plugin-listen: ${path} imports server listener API "${binding.imported}" from ${entry.specifier} outside ALLOWED_PLUGIN_LISTEN_FILES`);
          }
        }
        const allowedNsProps = (entry.specifier === 'node:http' || entry.specifier === 'node:https' || entry.specifier === 'http' || entry.specifier === 'https')
          ? SAFE_HTTP_CLIENT_PROPS
          : new Set();
        for (const alias of [entry.defaultName, entry.namespaceName].filter(Boolean)) {
          if (entry.specifier === 'ws' && entry.defaultName === alias) continue;
          for (const badUse of findDisallowedNamespaceUses(bodyNoStrings, alias, allowedNsProps)) {
            errors.push(`plugin-listen: ${path} uses disallowed network API (${badUse}) from ${entry.specifier} outside ALLOWED_PLUGIN_LISTEN_FILES`);
          }
        }
      }
    }
    for (const badListen of findUnsafeListenCalls(clean, codeNoStrings)) {
      errors.push(`plugin-listen: ${path} has unsafe listener bind: ${badListen}`);
    }

    // 3. Subprocess surface (closed allowlist + global ban on shell/exec/fork).
    const hasChildProcessImport = imports.some((entry) => CHILD_PROCESS_MODULES.has(entry.specifier));
    if (hasChildProcessImport) {
      if (/\bshell\s*:\s*true\b/.test(codeNoStrings)) {
        errors.push(`plugin-exec: ${path} must not set shell: true on child_process calls`);
      }
      for (const entry of imports) {
        if (!CHILD_PROCESS_MODULES.has(entry.specifier)) continue;
        if (entry.kind === 'export') {
          errors.push(`plugin-exec: ${path} must not re-export from ${entry.specifier}`);
          continue;
        }
        if (!ALLOWED_PLUGIN_CHILD_PROCESS_FILES.has(path)) {
          errors.push(`plugin-exec: ${path} must not import ${entry.specifier} outside ALLOWED_PLUGIN_CHILD_PROCESS_FILES`);
          continue;
        }
        for (const binding of entry.named) {
          if (FORBIDDEN_CHILD_PROCESS_EXPORTS.has(binding.imported)) {
            errors.push(`plugin-exec: ${path} must not import shell/fork API "${binding.imported}" from ${entry.specifier} (use argv-array spawn/execFile)`);
          }
        }
        const safeExecProps = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'ChildProcess', 'ChildProcessWithoutNullStreams']);
        for (const alias of [entry.defaultName, entry.namespaceName].filter(Boolean)) {
          for (const badUse of findDisallowedNamespaceUses(bodyNoStrings, alias, safeExecProps)) {
            errors.push(`plugin-exec: ${path} uses disallowed child_process access (${badUse})`);
          }
        }
      }
    }
  }
  return errors;
}

function isBrowserOnlyLayer(path) {
  return under(path, 'packages/plugin/src/client')
    || under(path, 'packages/app-core/src')
    || /^packages\/plugin\/src\/acp\/virtual-[^/]+\.(?:ts|tsx|js|mjs|cjs)$/.test(path);
}

export function validateLayerIsolation(sourceFiles, parsedCache) {
  const errors = [];
  for (const [path, source] of [...sourceFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const { imports } = getParsed(sourceFiles, path, source, parsedCache);
    if (under(path, 'apps/server/src')) {
      for (const entry of imports) {
        if (entry.specifier === '@dsh-remote/crypto' || entry.specifier.startsWith('@dsh-remote/crypto/') || /(?:^|\/)packages\/crypto(?:\/|$)/.test(entry.specifier)) {
          errors.push(`isolation: ${path} must not import ${entry.specifier} (apps/server is a zero-decryption blind forwarder)`);
        }
        if (CHILD_PROCESS_MODULES.has(entry.specifier)) {
          errors.push(`isolation: ${path} must not import ${entry.specifier} (apps/server must not spawn subprocesses)`);
        }
      }
    }
    if (isBrowserOnlyLayer(path)) {
      for (const entry of imports) {
        if (entry.specifier.startsWith('node:') || BARE_NODE_BUILTINS.has(entry.specifier)) {
          errors.push(`isolation: ${path} must not import Node runtime module ${entry.specifier}`);
        }
      }
    }
  }
  return errors;
}

// Pure entry point: a caller can inject a snapshot without Git, disk, or processes.
export function validateRepositoryContracts(snapshot) {
  const parsedCache = snapshot.sourceFiles ? new Map() : undefined;
  return [
    ...validateRootPackage(snapshot.rootPackage),
    ...validatePackageBoundaries(snapshot.pluginPackage, snapshot.tuiPackage, snapshot.serverPackage),
    ...validateLocales(snapshot.rootLocale, snapshot.pluginLocale),
    ...validateAppCore(snapshot.appCorePackage, snapshot.androidPackage, snapshot.iosPackage),
    ...validateIOS(snapshot.iosApp, snapshot.iosPackage),
    ...validateTrackedFiles(snapshot.trackedFiles, snapshot.presentFiles),
    ...(snapshot.sourceFiles ? validateExecutionEscapes(snapshot.sourceFiles, parsedCache) : []),
    ...(snapshot.sourceFiles ? validatePluginCapabilities(snapshot.sourceFiles, parsedCache) : []),
    ...(snapshot.sourceFiles ? validateLayerIsolation(snapshot.sourceFiles, parsedCache) : []),
  ];
}

function readJSON(root, path) {
  let bytes;
  try {
    bytes = readFileSync(join(root, path), 'utf8');
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${error.code}`, { cause: error });
  }
  try {
    return JSON.parse(bytes);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}`, { cause: error });
  }
}

function readLocale(root, directory) {
  const files = new Map();
  const walk = (relative = '') => {
    for (const entry of readdirSync(join(root, directory, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      // No node_modules disk traversal, even if one is accidentally placed here.
      if (entry.name === 'node_modules') continue;
      if (entry.isDirectory()) walk(name);
      else if (isLocaleFile(entry.name)) {
        if (!entry.isFile()) throw new Error(`Locale entry must be a regular file: ${directory}/${name}`);
        files.set(name, readFileSync(join(root, directory, name)));
      }
    }
  };
  walk();
  return files;
}

function readSourceFiles(root) {
  const files = new Map();
  const walk = (directory) => {
    const absDir = join(root, directory);
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'generated') continue;
      const relPath = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(relPath);
      else if (entry.isFile() && isSourceFile(entry.name)) {
        files.set(relPath, readFileSync(join(root, relPath), 'utf8'));
      }
    }
  };
  for (const directory of SOURCE_SCAN_DIRECTORIES) walk(directory);
  return files;
}

export function repositoryGitEnvironment(environment = process.env) {
  // A hook may supply an absolute index/object/worktree path. `git -C` alone
  // would still use that caller's repository, even for a disposable fixture.
  const locations = new Set([
    'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE',
  ]);
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !locations.has(name.toUpperCase())));
}

export function readRepository(root = defaultRoot) {
  root = resolve(root);
  // NUL separation preserves spaces, newlines and non-ASCII Git filenames.
  // Only inspect the index for artifacts: never walk the repository/node_modules.
  const trackedFiles = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
    env: repositoryGitEnvironment(),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).split('\0').filter(Boolean);
  const presentFiles = new Set(requiredTrackedFiles.filter((path) => {
    try {
      return statSync(join(root, path)).isFile();
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  }));
  return {
    rootPackage: readJSON(root, 'package.json'),
    pluginPackage: readJSON(root, 'packages/plugin/package.json'),
    tuiPackage: readJSON(root, 'packages/tui/package.json'),
    serverPackage: readJSON(root, 'apps/server/package.json'),
    appCorePackage: readJSON(root, 'packages/app-core/package.json'),
    androidPackage: readJSON(root, 'apps/android/package.json'),
    iosPackage: readJSON(root, 'apps/ios/package.json'),
    iosApp: readJSON(root, 'apps/ios/app.json'),
    rootLocale: readLocale(root, 'locale'),
    pluginLocale: readLocale(root, 'packages/plugin/locale'),
    trackedFiles,
    presentFiles,
    sourceFiles: readSourceFiles(root),
  };
}

export function checkRepository(root = defaultRoot) {
  return validateRepositoryContracts(readRepository(root));
}

function main(args) {
  if (args.length !== 0 && !(args.length === 2 && args[0] === '--root' && args[1])) {
    console.error('Usage: node scripts/check-repository-contracts.mjs [--root <repository>]');
    process.exitCode = 2;
    return;
  }
  try {
    const errors = checkRepository(args[1] ?? defaultRoot);
    if (errors.length) {
      console.error(`Repository contracts failed (${errors.length}):\n${errors.map((error) => `- ${error}`).join('\n')}`);
      process.exitCode = 1;
    } else {
      console.log('Repository contracts passed (root/packages, locales, peers, iOS config, tracked files, escape/write/listen/exec boundaries, layer isolation).');
    }
  } catch (error) {
    console.error(`Repository contracts could not be read: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2));
}
