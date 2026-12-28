import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
let ts = null;
function loadTypeScript() {
  if (!ts) ts = createRequire(import.meta.url)('typescript');
  return ts;
}

// Root exports not already verified by scripts/verify-dsh-plugin.mjs.
const REQUIRED_ROOT_EXPORTS = new Map([
  ['./cordis.patch.yml', './cordis.patch.yml'],
  ['./locale/*.json', './locale/*.json'],
  ['./package.json', './package.json'],
  ['./icon', './icon.png'],
]);
const REQUIRED_STATIC_TRACKED_FILES = [
  'dsh-plugin.json',
  'apps/ios/ios/ci_scripts/ci_post_clone.sh',
  'apps/ios/ios/DSHRemote.xcodeproj/project.pbxproj',
];
const ALLOWED_DIST_FILES = new Set([
  'packages/plugin/dist/index.js',
  'packages/plugin/dist/client.github.js',
]);
// Deliberately scoped paths, not a blanket ban on native source, build*, or generated*.
const ARTIFACT_DIRECTORIES = [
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
const FORBIDDEN_SCOPE_DIRECTORIES = [
  'apps/server-web',
  'apps/web',
  'examples/mock-host',
  'k8s',
  'terraform',
];
const CRYPTO_PACKAGES = ['@ds-harness-remote/crypto', '@dsh-remote/crypto'];
const FORBIDDEN_SERVER_PACKAGES = new Set([
  ...CRYPTO_PACKAGES,
  'prisma', '@prisma/client', 'drizzle-orm', 'typeorm', 'sequelize', 'mongoose',
  'pg', 'mysql2', 'better-sqlite3', 'sqlite3',
  'redis', 'ioredis', 'bullmq', 'kafkajs', 'amqplib', 'knex',
]);

// Static architecture capability allowlists (AGENTS.md §2, §4, §5).
// Kept file-scoped (not directory-wide) so new business handlers cannot silently acquire
// FS writes, listening sockets, or subprocess execution; add/update entries only when
// introducing or splitting a dedicated boundary owner.
//
// Capability boundary: static AST checks catch import-surface drift, non-read-only fs.open()
// flags, wildcard/missing .listen() hosts, and forbidden child_process APIs or inline shell
// options (including promisify(execFile) and destructured dynamic imports). They intentionally
// do NOT perform inter-procedural dataflow analysis over options variables/spreads or dynamic
// argv values; those guarantees live in runtime wrappers (e.g. windows-spawn.ts) and tests.
export const ALLOWED_PLUGIN_FS_WRITE_FILES = new Map([
  // Local Host state storage ($DSH_HOME/ds-harness-remote & ACP catalog)
  ['packages/plugin/src/identity-store.ts', 'local Host identity & migration storage'],
  ['packages/plugin/src/server-credentials.ts', 'local Host credentials & V2 refresh lock'],
  ['packages/plugin/src/host-pairing.ts', 'local Host pairing state'],
  ['packages/plugin/src/host-log-store.ts', 'local Host log store'],
  ['packages/plugin/src/model-share/settings-store.ts', 'local model-sharing policy storage'],
  ['packages/plugin/src/acp/workspace-store.ts', 'local Host ACP workspace catalog'],
  ['packages/plugin/src/acp/backend-probe-cache.ts', 'local Host backend negative probe cache'],
  // AGENTS.md §4 remote write exceptions (#4 uses local HTTP; #6 delegates to Harness service)
  ['packages/plugin/src/workspace-upload.ts', 'remote write exception #1 (workspace.upload)'],
  ['packages/plugin/src/remote-directory-browser.ts', 'remote write exception #2 (workspace/create & directoryPicker/createDirectory)'],
  ['packages/plugin/src/acp/adapters/antigravity/image-store.ts', 'remote write exception #3 (AGY private tmp image cache)'],
  ['packages/plugin/src/remote-file-download.ts', 'remote write exception #5 (remote_download_file)'],
]);

export const ALLOWED_PLUGIN_LISTEN_FILES = new Map([
  // AGENTS.md §2 bounded listeners (loopback, RFC1918 LAN, verified Linux on-link IPv6)
  ['packages/plugin/src/loopback-preview.ts', 'Desktop Client 127.0.0.1 loopback.ports preview'],
  ['packages/plugin/src/lan-upload.ts', 'Host RFC1918 LAN upload ephemeral listener'],
  ['packages/plugin/src/dsh-web-lan.ts', 'Host LAN/loopback/on-link IPv6 DSH Web listener'],
  // Ephemeral local probes (no inbound public listener)
  ['packages/plugin/src/acp/adapters/opencode-native-api.ts', 'OpenCode 127.0.0.1 ephemeral port probe'],
  ['packages/plugin/src/werift-rtc.ts', 'WebRTC UDP outbound route IPv4 probe (no inbound bind)'],
]);

export const ALLOWED_PLUGIN_CHILD_PROCESS_FILES = new Map([
  // ACP backend launch, binary discovery & Antigravity CLI/sqlite3 probes
  ['packages/plugin/src/acp.ts', 'ACP backend launcher'],
  ['packages/plugin/src/acp/windows-spawn.ts', 'Windows shim-free spawn wrapper'],
  ['packages/plugin/src/acp/backend-installer.ts', 'ACP backend binary version/path probe'],
  ['packages/plugin/src/acp/adapters/antigravity/models.ts', 'Antigravity model catalog probe'],
  ['packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts', 'Antigravity sqlite3 CLI read fallback'],
  // Host runtime, terminal & network/RTC probes
  ['packages/plugin/src/ipv6-on-link.ts', 'Linux on-link IPv6 route/neighbor verification'],
  ['packages/plugin/src/windows-gateway-routes.ts', 'Windows read-only IPv4 default-gateway route verification'],
  ['packages/plugin/src/native-rtc-helper.ts', 'Isolated external native WebRTC helper probe'],
  ['packages/plugin/src/remote-terminal-provider.ts', 'Validated candidate shell terminal spawner'],
  // Git inspection & worktree route guard
  ['packages/plugin/src/workspace-git.ts', 'Read-only Git change inspection runner'],
  ['packages/plugin/src/worktree-route-guard.ts', 'Git worktree route guard verification'],
]);

const FS_READ_ONLY_EXPORTS = new Set([
  'readFile', 'readFileSync', 'readdir', 'readdirSync',
  'stat', 'statSync', 'lstat', 'lstatSync',
  'realpath', 'realpathSync', 'access', 'accessSync', 'existsSync',
  'statfs', 'statfsSync', 'watch', 'constants', 'createReadStream',
]);
const LISTEN_EXPORTS = new Set(['createServer', 'createSecureServer', 'Server', 'WebSocketServer', 'createSocket']);
const LISTEN_BUILTINS = new Set(['http', 'https', 'net', 'tls', 'http2', 'dgram']);
const SAFE_HTTP_CLIENT_PROPS = new Set([
  'request', 'get', 'Agent', 'globalAgent',
  'ClientRequest', 'IncomingMessage', 'ServerResponse', 'IncomingHttpHeaders', 'OutgoingHttpHeaders', 'RequestOptions',
]);
const SAFE_WS_CLIENT_PROPS = new Set(['WebSocket']);
const SAFE_CHILD_PROCESS_EXPORTS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);
const FORBIDDEN_CHILD_PROCESS_EXPORTS = new Set(['exec', 'execSync', 'fork']);
const WILDCARD_LISTEN_HOSTS = new Set(['', '0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0']);
const SOURCE_SCAN_DIRECTORIES = ['packages/plugin/src', 'apps/server/src', 'packages/app-core/src'];

// App-core screens/ui must take colors from ThemeColors tokens so every surface
// follows the palettes and the high-contrast variants. Files that DEFINE colors
// (token tables, data palettes computed elsewhere, brand/icon artwork) are
// exempt wholesale (data definitions only — logic in those files must not add
// new surface colors); everything else needs an explicit per-literal exemption.
// Scope limits (intentional): only whole-string color literals in screens/ui are
// scanned — definition files outside those trees, CSS named colors (which collide
// with data identifiers like avatar color names), and colors assembled from
// non-literal fragments beyond the static-skeleton checks below are out of scope.
const APP_CORE_COLOR_LITERAL_FILES = new Set([
  'packages/app-core/src/ui/theme.ts', // token definitions
  'packages/app-core/src/ui/syntax-highlight.ts', // code palettes
  'packages/app-core/src/ui/file-glyph.ts', // file-category palette (high-contrast aware)
  'packages/app-core/src/ui/mermaid/mermaid-theme.ts', // normal series data; HC series come from chartSeriesPalette
  'packages/app-core/src/ui/dsh-icons.tsx', // official icon artwork defaults; callers pass theme colors
  'packages/app-core/src/ui/brand-icons.tsx', // brand artwork
  'packages/app-core/src/screens/bot/ds-bot-usage-data.ts', // brand data palette, text ink computed for contrast
  'packages/app-core/src/screens/bot/agent-badge.tsx', // brand logo data
  'packages/app-core/src/screens/bot/avatar.tsx', // character artwork incl. high-contrast gradient stops
]);
// `${path}|${normalized literal}` pairs that are not theme surfaces.
const APP_CORE_COLOR_LITERAL_ALLOWLIST = new Set([
  'packages/app-core/src/screens/setup-screens.tsx|#1772f6', // Zhihu brand mark
  'packages/app-core/src/screens/pdf-preview.tsx|rgba(15,15,15,0.62)', // badge over document thumbnails
  'packages/app-core/src/screens/pdf-preview.tsx|rgba(15,15,15,0.14)', // thumbnail chrome over page content
  'packages/app-core/src/screens/bot/avatar-look.ts|#4d6bfe', // DeepSeek fallback ink when the ink table misses
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const owns = (value, key) => isObject(value) && Object.hasOwn(value, key);
const under = (path, directory) => path === directory || path.startsWith(`${directory}/`);
const isLocaleFile = (name) => /^README\..+\.md$/.test(name) || name.endsWith('.json');
const isSourceFile = (name) => /\.(?:ts|tsx|js|mjs|cjs)$/.test(name) && !name.endsWith('.d.ts');
const normalizeBuiltin = (specifier) => (specifier.startsWith('node:') ? specifier.slice(5) : specifier);
const isFsModule = (specifier) => {
  const base = normalizeBuiltin(specifier);
  return base === 'fs' || base === 'fs/promises';
};
const isListenModule = (specifier) => specifier === 'ws' || LISTEN_BUILTINS.has(normalizeBuiltin(specifier));
const isChildProcessModule = (specifier) => normalizeBuiltin(specifier) === 'child_process';

function collectRootTargetFiles(pkg) {
  if (!isObject(pkg)) return [];
  const targets = new Set();
  const addTarget = (value) => {
    if (typeof value !== 'string' || !value.startsWith('./') || value.includes('*')) return;
    targets.add(value.slice(2));
  };
  addTarget(pkg.main);
  addTarget(pkg.types);
  if (isObject(pkg.bin)) {
    for (const value of Object.values(pkg.bin)) addTarget(value);
  }
  if (isObject(pkg.dsh) && isObject(pkg.dsh.bundle)) addTarget(pkg.dsh.bundle.patch);
  if (isObject(pkg.exports)) {
    const walkExport = (entry) => {
      if (typeof entry === 'string') addTarget(entry);
      else if (isObject(entry)) {
        for (const nested of Object.values(entry)) walkExport(nested);
      }
    };
    for (const entry of Object.values(pkg.exports)) walkExport(entry);
  }
  return [...targets].sort();
}

// --- Layer 1: Deterministic Manifest, Locale, Peer, iOS & Tracked-File Contracts ---

export function validateRootPackage(pkg) {
  if (!isObject(pkg)) return ['root: package.json must be an object'];
  const errors = [];
  // main, bin, dsh.bundle.patch, and exports["./client"] are verified by scripts/verify-dsh-plugin.mjs.
  if (owns(pkg, 'scripts')) errors.push('root: package.json must not have a scripts property (even empty/null)');
  if (pkg.private === true) errors.push('root: package.json must not set private: true');
  if (owns(pkg.repository, 'directory')) errors.push('root: package.json must not have repository.directory (even empty/null)');
  if (pkg.types !== './packages/plugin/public.d.ts') errors.push('root: package.json types must be "./packages/plugin/public.d.ts"');
  if (!isObject(pkg.exports)) {
    errors.push('root: package.json exports must be an object');
  } else {
    const dot = pkg.exports['.'];
    if (!isObject(dot) || dot.import !== './index.js' || dot.default !== './index.js' || dot.types !== './packages/plugin/public.d.ts') {
      errors.push('root: package.json exports["."] must map import/default to "./index.js" and types to "./packages/plugin/public.d.ts"');
    }
    for (const [key, expected] of REQUIRED_ROOT_EXPORTS) {
      if (pkg.exports[key] !== expected) {
        errors.push(`root: package.json exports[${JSON.stringify(key)}] must be ${JSON.stringify(expected)}`);
      }
    }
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
          if (FORBIDDEN_SERVER_PACKAGES.has(dep)) {
            errors.push(`packages: apps/server ${field} must not include ${dep} (server stays minimal zero-decryption blind forwarder)`);
          }
        }
      }
    }
  }
  return errors;
}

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

export function validateTrackedFiles(trackedFiles, presentFiles, rootPackage) {
  const errors = [];
  const tracked = new Set(trackedFiles);
  for (const path of [...tracked].sort()) {
    const segments = path.split('/');
    let reason;
    if (segments.includes('node_modules')) reason = 'node_modules';
    else if (segments.includes('dist') && !ALLOWED_DIST_FILES.has(path)) reason = 'non-allowlisted dist output';
    else if (ARTIFACT_DIRECTORIES.some((directory) => under(path, directory))) reason = 'generated/local data directory';
    else if (FORBIDDEN_SCOPE_DIRECTORIES.some((directory) => under(path, directory))) reason = 'out-of-scope directory';
    else if (path === 'apps/ios/ios/.xcode.env.local') reason = 'machine-local Xcode environment';
    else if (/(^|\/)\.env(?:\.|$)/.test(path) && path !== 'apps/server/.env.example') reason = 'local environment file';
    else if (/^apps\/(?:android|ios)\/.*\.(?:p8|p12|key|jks|mobileprovision)$/.test(path)) reason = 'mobile signing material';
    else if (/(^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(path)) reason = 'SSH private key';
    if (reason) errors.push(`tracked: forbidden ${reason}: ${JSON.stringify(path)}`);
  }
  const required = [...new Set([...REQUIRED_STATIC_TRACKED_FILES, ...collectRootTargetFiles(rootPackage)])];
  for (const path of required) {
    const label = path.startsWith('apps/ios/') ? 'required iOS source' : 'required root export/install file';
    if (!tracked.has(path)) errors.push(`tracked: ${label} must be tracked: ${path}`);
    if (!presentFiles.has(path)) errors.push(`tracked: ${label} is missing on disk: ${path}`);
  }
  return errors;
}

// --- Layer 2: Static Architecture Checks (TypeScript AST + Node isBuiltin) ---

function scriptKindFromPath(path) {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (path.endsWith('.ts')) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

const COLOR_LITERAL_RE = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|rgba|hsl|hsla)\([^)]*\))$/i;

function normalizeColorLiteral(value) {
  // Collapse formatting differences (comma spacing, space-separated syntax)
  // without destroying the separators the channel parser relies on.
  return value.toLowerCase()
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\/\s*/g, '/')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
}

// Pure black/white (any alpha) are monochrome constants, not theme surfaces:
// QR canvases, image lightboxes, and mix targets legitimately use them.
function isMonochromeColorLiteral(value) {
  const normalized = normalizeColorLiteral(value);
  if (/^#(?:000|000[0-9a-f]|000000(?:[0-9a-f]{2})?|fff|fff[0-9a-f]|ffffff(?:[0-9a-f]{2})?)$/.test(normalized)) return true;
  const fn = /^rgba?\(([^)]*)\)$/.exec(normalized);
  if (!fn) return false;
  const channels = fn[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3).map(part => (
    part.endsWith('%') ? Math.round((Number.parseFloat(part) / 100) * 255) : Number.parseInt(part, 10)
  ));
  if (channels.length !== 3 || channels.some(Number.isNaN)) return false;
  const [r, g, b] = channels;
  return (r === 0 && g === 0 && b === 0) || (r === 255 && g === 255 && b === 255);
}

// Fully static string value of a literal/concatenation node, or null when any
// part is dynamic. Used to catch `'#FF' + '0000'` assembly.
function staticStringOf(node) {
  const expr = unwrapExpr(node);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) {
    let text = expr.head.text;
    for (const span of expr.templateSpans) {
      const part = staticStringOf(span.expression);
      if (part === null) return null;
      text += part + span.literal.text;
    }
    return text;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticStringOf(expr.left);
    const right = expr.operatorToken.kind === ts.SyntaxKind.PlusToken ? staticStringOf(expr.right) : null;
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

// Skeleton of a template with dynamic holes replaced by `0`, e.g.
// `rgba(255, ${x}, 0, 0.5)` -> `rgba(255, 0, 0, 0.5)`, so assembled functional
// colors still match COLOR_LITERAL_RE.
function templateSkeleton(node) {
  let text = node.head.text;
  for (const span of node.templateSpans) {
    text += (staticStringOf(span.expression) ?? '0') + span.literal.text;
  }
  return text;
}

function hardcodedColorLiterals(path, source) {
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKindFromPath(path));
  const found = [];
  const visit = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const joined = staticStringOf(node);
      if (joined !== null) {
        if (COLOR_LITERAL_RE.test(joined)) found.push({ text: joined, fullyStatic: true });
        return;
      }
    } else if (ts.isTemplateExpression(node)) {
      const skeleton = templateSkeleton(node);
      // Mono/allowlist exemptions only apply to fully static literals: a
      // dynamic hole could substitute any channel (e.g. `rgb(${r},${g},${b})`
      // whose `rgb(0,0,0)` skeleton would otherwise pass as monochrome).
      const fullyStatic = node.templateSpans.every(span => staticStringOf(span.expression) !== null);
      if (COLOR_LITERAL_RE.test(skeleton)) found.push({ text: skeleton, fullyStatic });
      // Span expressions may themselves contain literals worth visiting.
      for (const span of node.templateSpans) visit(span.expression);
      return;
    } else if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && COLOR_LITERAL_RE.test(node.text)) {
      found.push({ text: node.text, fullyStatic: true });
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return found;
}

function unwrapExpr(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function staticStringValue(node) {
  const expr = unwrapExpr(node);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  return null;
}

function isReadOnlyOpenFlagNode(node) {
  const expr = unwrapExpr(node);
  const str = staticStringValue(expr);
  if (str !== null) return str === 'r';
  let sawRdonly = false;
  const check = (current) => {
    const n = unwrapExpr(current);
    if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.BarToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      return check(n.left) && check(n.right);
    }
    if (ts.isNumericLiteral(n)) return n.text === '0';
    if (ts.isIdentifier(n)) {
      if (n.text === 'O_RDONLY') {
        sawRdonly = true;
        return true;
      }
      return n.text === 'O_NOFOLLOW' || n.text === 'O_NONBLOCK';
    }
    if (ts.isPropertyAccessExpression(n)) {
      if (n.name.text === 'O_RDONLY') {
        sawRdonly = true;
        return true;
      }
      return n.name.text === 'O_NOFOLLOW' || n.name.text === 'O_NONBLOCK';
    }
    return false;
  };
  return check(expr) && sawRdonly;
}

function isSafeFalseOrUndefined(node) {
  const expr = unwrapExpr(node);
  return expr.kind === ts.SyntaxKind.FalseKeyword
    || (ts.isIdentifier(expr) && expr.text === 'undefined');
}

function checkListenCall(callNode) {
  const args = callNode.arguments;
  if (args.length === 0) return '.listen() omits host';
  const first = unwrapExpr(args[0]);
  if (ts.isObjectLiteralExpression(first)) {
    let hostProp;
    for (const prop of first.properties) {
      if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === 'host') {
        hostProp = prop.initializer;
      } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'host') {
        hostProp = prop.name;
      }
    }
    if (!hostProp) return '.listen({ ... }) omits explicit host';
    const hostVal = unwrapExpr(hostProp);
    if (hostVal.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(hostVal) && hostVal.text === 'undefined')) {
      return '.listen({ host: undefined/null }) defaults to wildcard';
    }
    const lit = staticStringValue(hostVal);
    if (lit !== null && WILDCARD_LISTEN_HOSTS.has(lit)) {
      return `.listen({ host: ${JSON.stringify(lit)} }) binds wildcard interface`;
    }
    return null;
  }
  if (args.length < 2) return '.listen(port) omits explicit host';
  const second = unwrapExpr(args[1]);
  if (
    ts.isArrowFunction(second)
    || ts.isFunctionExpression(second)
    || ts.isNumericLiteral(second)
    || second.kind === ts.SyntaxKind.TrueKeyword
    || second.kind === ts.SyntaxKind.FalseKeyword
    || second.kind === ts.SyntaxKind.NullKeyword
    || (ts.isIdentifier(second) && second.text === 'undefined')
  ) {
    return '.listen(port, non-host) omits explicit host';
  }
  const lit = staticStringValue(second);
  if (lit !== null && WILDCARD_LISTEN_HOSTS.has(lit)) {
    return `.listen(port, ${JSON.stringify(lit)}) binds wildcard interface`;
  }
  return null;
}

function hasUnsafeShellOption(callNode) {
  for (const arg of callNode.arguments) {
    const expr = unwrapExpr(arg);
    if (!ts.isObjectLiteralExpression(expr)) continue;
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === 'shell') {
        if (!isSafeFalseOrUndefined(prop.initializer)) return true;
      } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'shell') {
        return true;
      }
    }
  }
  return false;
}

function isBrowserOnlyLayer(path) {
  return under(path, 'packages/plugin/src/client')
    || under(path, 'packages/app-core/src')
    || /^packages\/plugin\/src\/acp\/virtual-[^/]+\.(?:ts|tsx|js|mjs|cjs)$/.test(path);
}

function parseDynamicBinding(callNode) {
  let parent = callNode.parent;
  while (parent && (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent))) parent = parent.parent;
  if (!parent || !ts.isVariableDeclaration(parent)) {
    return { named: [], namespaceName: null, unsafeDynamicBinding: true };
  }
  if (ts.isIdentifier(parent.name)) {
    return { named: [], namespaceName: parent.name.text, unsafeDynamicBinding: false };
  }
  if (ts.isObjectBindingPattern(parent.name)) {
    const named = [];
    let namespaceName = null;
    for (const el of parent.name.elements) {
      if (el.dotDotDotToken || !ts.isIdentifier(el.name)) {
        return { named, namespaceName: null, unsafeDynamicBinding: true };
      }
      const prop = el.propertyName;
      const imported = prop
        ? (ts.isIdentifier(prop) || ts.isStringLiteral(prop) ? prop.text : null)
        : el.name.text;
      if (imported === null) return { named, namespaceName: null, unsafeDynamicBinding: true };
      if (imported === 'default' && !namespaceName) namespaceName = el.name.text;
      else named.push({ imported, local: el.name.text });
    }
    return { named, namespaceName, unsafeDynamicBinding: false };
  }
  return { named: [], namespaceName: null, unsafeDynamicBinding: true };
}

function parseSourceSummary(path, source) {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKindFromPath(path));
  const imports = [];
  const calls = [];
  const promisifyBindings = [];
  const nsAccesses = new Map(); // alias -> Array<{ prop: string | null, reason: string }>

  const recordAliasUse = (alias, entry) => {
    let list = nsAccesses.get(alias);
    if (!list) {
      list = [];
      nsAccesses.set(alias, list);
    }
    list.push(entry);
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) continue;
      const named = [];
      let defaultName = null;
      let namespaceName = null;
      if (clause?.name) defaultName = clause.name.text;
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          namespaceName = clause.namedBindings.name.text;
        } else {
          for (const spec of clause.namedBindings.elements) {
            if (spec.isTypeOnly) continue;
            const imported = (spec.propertyName ?? spec.name).text;
            if (imported === 'default' && !defaultName) defaultName = spec.name.text;
            else named.push({ imported, local: spec.name.text });
          }
          if (named.length === 0 && defaultName === null) continue;
        }
      }
      imports.push({ kind: 'import', specifier: stmt.moduleSpecifier.text, named, defaultName, namespaceName, dynamic: false, unsafeDynamicBinding: false });
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause) && stmt.exportClause.elements.every((el) => el.isTypeOnly)) {
        continue;
      }
      imports.push({ kind: 'export', specifier: stmt.moduleSpecifier.text, named: [], defaultName: null, namespaceName: null, dynamic: false, unsafeDynamicBinding: false });
    }
  }

  const collectCallsAndBindings = (node) => {
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const spec = staticStringValue(node.arguments[0]);
        if (spec !== null) imports.push({ kind: 'import', specifier: spec, defaultName: null, dynamic: true, ...parseDynamicBinding(node) });
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length >= 1) {
        const spec = staticStringValue(node.arguments[0]);
        if (spec !== null) imports.push({ kind: 'import', specifier: spec, defaultName: null, dynamic: true, ...parseDynamicBinding(node) });
      }
      calls.push(node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (ts.isCallExpression(init) && init.arguments.length >= 1) {
        const callee = init.expression;
        const isPromisify = (ts.isIdentifier(callee) && callee.text === 'promisify')
          || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'promisify');
        if (isPromisify) promisifyBindings.push({ local: node.name.text, target: unwrapExpr(init.arguments[0]) });
      }
    }
    ts.forEachChild(node, collectCallsAndBindings);
  };
  collectCallsAndBindings(sf);

  const trackedAliases = new Set();
  for (const entry of imports) {
    if (entry.defaultName) trackedAliases.add(entry.defaultName);
    if (entry.namespaceName) trackedAliases.add(entry.namespaceName);
    for (const b of entry.named) {
      if (b.imported === 'promises' && isFsModule(entry.specifier)) trackedAliases.add(b.local);
    }
  }

  if (trackedAliases.size > 0) {
    const collectAliasUses = (node) => {
      if (ts.isIdentifier(node) && trackedAliases.has(node.text)) {
        const parent = node.parent;
        // Ignore declaration sites, type references (`fs.FileHandle`), and property/member names.
        const isDecl = ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isImportSpecifier(parent)
          || (ts.isVariableDeclaration(parent) && parent.name === node);
        const isPropName = (
          ts.isPropertyAccessExpression(parent)
          || ts.isPropertyAssignment(parent)
          || ts.isPropertySignature(parent)
          || ts.isMethodSignature(parent)
          || ts.isMethodDeclaration(parent)
          || ts.isPropertyDeclaration(parent)
        ) && parent.name === node;
        const isTypeName = ts.isQualifiedName(parent) || ts.isTypeReferenceNode(parent);
        if (!isDecl && !isPropName && !isTypeName) {
          if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
            recordAliasUse(node.text, { prop: parent.name.text, reason: `${node.text}.${parent.name.text}` });
          } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
            recordAliasUse(node.text, { prop: null, reason: `${node.text}[...]` });
          } else if (ts.isConditionalExpression(parent) && (parent.whenTrue === node || parent.whenFalse === node)) {
            let outer = parent.parent;
            while (outer && ts.isParenthesizedExpression(outer)) outer = outer.parent;
            if (outer && ts.isPropertyAccessExpression(outer)) {
              recordAliasUse(node.text, { prop: outer.name.text, reason: `${node.text}.${outer.name.text}` });
            } else {
              recordAliasUse(node.text, { prop: null, reason: `bare/escaped reference to ${node.text}` });
            }
          } else {
            recordAliasUse(node.text, { prop: null, reason: `bare/destructured reference to ${node.text}` });
          }
        }
      }
      ts.forEachChild(node, collectAliasUses);
    };
    collectAliasUses(sf);
  }

  return { imports, calls, promisifyBindings, nsAccesses };
}

export function validateStaticArchitecture(sourceFiles) {
  if (!sourceFiles || sourceFiles.size === 0) return [];
  loadTypeScript();
  const errors = [];
  const fsNsAllowed = new Set([...FS_READ_ONLY_EXPORTS, 'open']);

  for (const [path, source] of [...sourceFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const { imports, calls, promisifyBindings, nsAccesses } = parseSourceSummary(path, source);

    // 1. Cross-layer isolation (apps/server & browser/UI/virtual-harness).
    if (under(path, 'apps/server/src')) {
      for (const entry of imports) {
        if (
          CRYPTO_PACKAGES.some((name) => entry.specifier === name || entry.specifier.startsWith(`${name}/`)) ||
          /(?:^|\/)packages\/crypto(?:\/|$)/.test(entry.specifier)
        ) {
          errors.push(`isolation: ${path} must not import ${entry.specifier} (apps/server is a zero-decryption blind forwarder)`);
        }
        if (isChildProcessModule(entry.specifier)) {
          errors.push(`isolation: ${path} must not import ${entry.specifier} (apps/server must not spawn subprocesses)`);
        }
      }
    }
    if (isBrowserOnlyLayer(path)) {
      for (const entry of imports) {
        if (isBuiltin(entry.specifier) || entry.specifier === 'ws') {
          errors.push(`isolation: ${path} must not import Node runtime module ${entry.specifier}`);
        }
      }
    }

    // 1b. App-core screens/ui take colors from ThemeColors tokens, never literals.
    if (
      (under(path, 'packages/app-core/src/screens') || under(path, 'packages/app-core/src/ui'))
      && !APP_CORE_COLOR_LITERAL_FILES.has(path)
    ) {
      for (const { text: literal, fullyStatic } of hardcodedColorLiterals(path, source)) {
        if (fullyStatic && isMonochromeColorLiteral(literal)) continue;
        if (fullyStatic && APP_CORE_COLOR_LITERAL_ALLOWLIST.has(`${path}|${normalizeColorLiteral(literal)}`)) continue;
        errors.push(`theme-color: ${path} hardcodes color literal ${JSON.stringify(literal)}; use ThemeColors tokens from packages/app-core/src/ui/theme.ts`);
      }
    }

    if (!under(path, 'packages/plugin/src')) continue;

    // 2. Plugin filesystem write surface (allowlist-only outside ALLOWED_PLUGIN_FS_WRITE_FILES).
    const readOnlyOpenLocals = new Set();
    const readOnlyFsAliases = new Set();
    if (!ALLOWED_PLUGIN_FS_WRITE_FILES.has(path)) {
      for (const entry of imports) {
        if (!isFsModule(entry.specifier)) continue;
        if (entry.kind === 'export' || entry.dynamic) {
          errors.push(`plugin-write: ${path} must not re-export or dynamically import ${entry.specifier} outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          continue;
        }
        for (const b of entry.named) {
          if (b.imported === 'open') readOnlyOpenLocals.add(b.local);
          else if (b.imported === 'promises') readOnlyFsAliases.add(b.local);
          else if (!FS_READ_ONLY_EXPORTS.has(b.imported)) {
            errors.push(`plugin-write: ${path} imports non-read-only FS API "${b.imported}" from ${entry.specifier} outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          }
        }
        if (entry.defaultName) readOnlyFsAliases.add(entry.defaultName);
        if (entry.namespaceName) readOnlyFsAliases.add(entry.namespaceName);
      }
      for (const alias of readOnlyFsAliases) {
        for (const use of nsAccesses.get(alias) ?? []) {
          if (use.prop === null || !fsNsAllowed.has(use.prop)) {
            errors.push(`plugin-write: ${path} uses disallowed FS access (${use.reason}) outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
          }
        }
      }
    }

    // 3. Plugin network listen surface + explicit host binding on .listen().
    let importsListenModule = false;
    for (const entry of imports) {
      if (isListenModule(entry.specifier)) importsListenModule = true;
    }
    if (!ALLOWED_PLUGIN_LISTEN_FILES.has(path)) {
      for (const entry of imports) {
        if (!isListenModule(entry.specifier)) continue;
        if (entry.kind === 'export' || entry.dynamic) {
          errors.push(`plugin-listen: ${path} must not re-export or dynamically import ${entry.specifier} outside ALLOWED_PLUGIN_LISTEN_FILES`);
          continue;
        }
        for (const b of entry.named) {
          if (LISTEN_EXPORTS.has(b.imported)) {
            errors.push(`plugin-listen: ${path} imports listener API "${b.imported}" from ${entry.specifier} outside ALLOWED_PLUGIN_LISTEN_FILES`);
          }
        }
        const base = normalizeBuiltin(entry.specifier);
        const allowedProps = (base === 'http' || base === 'https')
          ? SAFE_HTTP_CLIENT_PROPS
          : entry.specifier === 'ws'
            ? SAFE_WS_CLIENT_PROPS
            : new Set();
        for (const alias of [entry.defaultName, entry.namespaceName].filter(Boolean)) {
          if (entry.specifier === 'ws' && entry.defaultName === alias) continue;
          for (const use of nsAccesses.get(alias) ?? []) {
            if (use.prop === null || !allowedProps.has(use.prop)) {
              errors.push(`plugin-listen: ${path} uses disallowed network API (${use.reason}) from ${entry.specifier} outside ALLOWED_PLUGIN_LISTEN_FILES`);
            }
          }
        }
      }
    }

    // 4. Plugin subprocess surface (allowlist + no shell/fork + inline shell option check).
    const execLocals = new Set();
    const execAliases = new Set();
    for (const entry of imports) {
      if (!isChildProcessModule(entry.specifier)) continue;
      if (entry.kind === 'export') {
        errors.push(`plugin-exec: ${path} must not re-export from ${entry.specifier}`);
        continue;
      }
      if (!ALLOWED_PLUGIN_CHILD_PROCESS_FILES.has(path)) {
        errors.push(`plugin-exec: ${path} must not import ${entry.specifier} outside ALLOWED_PLUGIN_CHILD_PROCESS_FILES`);
        continue;
      }
      if (entry.dynamic && entry.unsafeDynamicBinding) {
        errors.push(`plugin-exec: ${path} must destructure or bind dynamic ${entry.specifier} import explicitly`);
        continue;
      }
      for (const b of entry.named) {
        if (FORBIDDEN_CHILD_PROCESS_EXPORTS.has(b.imported)) {
          errors.push(`plugin-exec: ${path} must not import shell/fork API "${b.imported}" from ${entry.specifier}`);
        } else if (SAFE_CHILD_PROCESS_EXPORTS.has(b.imported)) {
          execLocals.add(b.local);
        }
      }
      for (const alias of [entry.defaultName, entry.namespaceName].filter(Boolean)) {
        execAliases.add(alias);
        for (const use of nsAccesses.get(alias) ?? []) {
          if (use.prop === null || !SAFE_CHILD_PROCESS_EXPORTS.has(use.prop)) {
            errors.push(`plugin-exec: ${path} uses disallowed child_process API (${use.reason})`);
          }
        }
      }
    }
    for (const binding of promisifyBindings) {
      const target = binding.target;
      const wrapsSafeExec = (ts.isIdentifier(target) && execLocals.has(target.text))
        || (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && execAliases.has(target.expression.text) && SAFE_CHILD_PROCESS_EXPORTS.has(target.name.text));
      if (wrapsSafeExec) execLocals.add(binding.local);
    }

    // AST call-site checks (open flags, .listen host, child_process shell option).
    const checksListenCalls = ALLOWED_PLUGIN_LISTEN_FILES.has(path) || importsListenModule;
    for (const callNode of calls) {
      const callee = callNode.expression;
      if (ts.isIdentifier(callee) && readOnlyOpenLocals.has(callee.text)) {
        if (callNode.arguments.length < 2 || !isReadOnlyOpenFlagNode(callNode.arguments[1])) {
          errors.push(`plugin-write: ${path} calls ${callee.text}() with non-read-only flags outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
        }
      } else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && readOnlyFsAliases.has(callee.expression.text) && callee.name.text === 'open') {
        if (callNode.arguments.length < 2 || !isReadOnlyOpenFlagNode(callNode.arguments[1])) {
          errors.push(`plugin-write: ${path} calls ${callee.expression.text}.open() with non-read-only flags outside ALLOWED_PLUGIN_FS_WRITE_FILES`);
        }
      }
      if (checksListenCalls && ts.isPropertyAccessExpression(callee) && callee.name.text === 'listen') {
        const listenErr = checkListenCall(callNode);
        if (listenErr) errors.push(`plugin-listen: ${path} has unsafe listener bind: ${listenErr}`);
      }
      const isExecCall = (ts.isIdentifier(callee) && execLocals.has(callee.text))
        || (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && execAliases.has(callee.expression.text) && SAFE_CHILD_PROCESS_EXPORTS.has(callee.name.text));
      if (isExecCall && hasUnsafeShellOption(callNode)) {
        errors.push(`plugin-exec: ${path} must not pass a truthy/dynamic shell option to child_process`);
      }
    }
  }
  return errors;
}

// Pure entry point: a caller can inject a snapshot without Git, disk, or processes.
export function validateRepositoryContracts(snapshot) {
  return [
    ...validateRootPackage(snapshot.rootPackage),
    ...validatePackageBoundaries(snapshot.pluginPackage, snapshot.tuiPackage, snapshot.serverPackage),
    ...validateLocales(snapshot.rootLocale, snapshot.pluginLocale),
    ...validateAppCore(snapshot.appCorePackage, snapshot.androidPackage, snapshot.iosPackage),
    ...validateIOS(snapshot.iosApp, snapshot.iosPackage),
    ...validateTrackedFiles(snapshot.trackedFiles, snapshot.presentFiles, snapshot.rootPackage),
    ...(snapshot.sourceFiles ? validateStaticArchitecture(snapshot.sourceFiles) : []),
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
    let entries;
    try {
      entries = readdirSync(join(root, directory), { withFileTypes: true });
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
  const locations = new Set([
    'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE',
  ]);
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !locations.has(name.toUpperCase())));
}

export function readRepository(root = defaultRoot, options = {}) {
  const { manifestsOnly = false } = options;
  root = resolve(root);
  const rootPackage = readJSON(root, 'package.json');
  const trackedFiles = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
    env: repositoryGitEnvironment(),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).split('\0').filter(Boolean);
  const requiredFiles = [...new Set([...REQUIRED_STATIC_TRACKED_FILES, ...collectRootTargetFiles(rootPackage)])];
  const presentFiles = new Set(requiredFiles.filter((path) => {
    try {
      return statSync(join(root, path)).isFile();
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  }));
  return {
    rootPackage,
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
    ...(manifestsOnly ? {} : { sourceFiles: readSourceFiles(root) }),
  };
}

export function checkRepository(root = defaultRoot, options = {}) {
  return validateRepositoryContracts(readRepository(root, options));
}

function parseCliArgs(args) {
  let root = defaultRoot;
  let seenRoot = false;
  let manifestsOnly = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--manifests-only' && !manifestsOnly) {
      manifestsOnly = true;
    } else if (args[i] === '--root' && !seenRoot && args[i + 1] && !args[i + 1].startsWith('--')) {
      seenRoot = true;
      root = args[++i];
    } else {
      return null;
    }
  }
  return { root, manifestsOnly };
}

function main(args) {
  const parsed = parseCliArgs(args);
  if (!parsed) {
    console.error('Usage: node scripts/check-repository-contracts.mjs [--root <repository>] [--manifests-only]');
    process.exitCode = 2;
    return;
  }
  try {
    const errors = checkRepository(parsed.root, { manifestsOnly: parsed.manifestsOnly });
    if (errors.length) {
      console.error(`Repository contracts failed (${errors.length}):\n${errors.map((error) => `- ${error}`).join('\n')}`);
      process.exitCode = 1;
    } else {
      const scope = parsed.manifestsOnly
        ? 'manifests, exports, locales, peers, iOS config, tracked files'
        : 'manifests, exports, locales, peers, iOS config, tracked files, static architecture';
      console.log(`Repository contracts passed (${scope}).`);
    }
  } catch (error) {
    console.error(`Repository contracts could not be read: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2));
}
