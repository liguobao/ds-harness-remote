import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const requiredIOSSourceFiles = [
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
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const owns = (value, key) => isObject(value) && Object.hasOwn(value, key);
const under = (path, directory) => path === directory || path.startsWith(`${directory}/`);
const isLocaleFile = (name) => /^README\..+\.md$/.test(name) || name.endsWith('.json');

export function validateRootPackage(pkg) {
  if (!isObject(pkg)) return ['root: package.json must be an object'];
  const errors = [];
  if (owns(pkg, 'scripts')) errors.push('root: package.json must not have a scripts property (even empty/null)');
  if (pkg.private === true) errors.push('root: package.json must not set private: true');
  if (owns(pkg.repository, 'directory')) errors.push('root: package.json must not have repository.directory (even empty/null)');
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
    else if (path === 'apps/ios/ios/.xcode.env.local') reason = 'machine-local Xcode environment';
    else if (/(^|\/)\.env(?:\.|$)/.test(path) && path !== 'apps/server/.env.example') reason = 'local environment file';
    // Known mobile signing formats, scoped to the two hosts. Do not reject all
    // .pem files: certificate/public-key and crypto test fixtures can be source.
    else if (/^apps\/(?:android|ios)\/.*\.(?:p8|p12|key|jks|mobileprovision)$/.test(path)) reason = 'mobile signing material';
    else if (/(^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(path)) reason = 'SSH private key';
    if (reason) errors.push(`tracked: forbidden ${reason}: ${JSON.stringify(path)}`);
  }
  for (const path of requiredIOSSourceFiles) {
    if (!tracked.has(path)) errors.push(`tracked: required iOS source must be tracked: ${path}`);
    if (!presentFiles.has(path)) errors.push(`tracked: required iOS source file is missing: ${path}`);
  }
  return errors;
}

// Pure entry point: a caller can inject a snapshot without Git, disk, or processes.
export function validateRepositoryContracts(snapshot) {
  return [
    ...validateRootPackage(snapshot.rootPackage),
    ...validateLocales(snapshot.rootLocale, snapshot.pluginLocale),
    ...validateAppCore(snapshot.appCorePackage, snapshot.androidPackage, snapshot.iosPackage),
    ...validateIOS(snapshot.iosApp, snapshot.iosPackage),
    ...validateTrackedFiles(snapshot.trackedFiles, snapshot.presentFiles),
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
  const presentFiles = new Set(requiredIOSSourceFiles.filter((path) => {
    try {
      return statSync(join(root, path)).isFile();
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  }));
  return {
    rootPackage: readJSON(root, 'package.json'),
    appCorePackage: readJSON(root, 'packages/app-core/package.json'),
    androidPackage: readJSON(root, 'apps/android/package.json'),
    iosPackage: readJSON(root, 'apps/ios/package.json'),
    iosApp: readJSON(root, 'apps/ios/app.json'),
    rootLocale: readLocale(root, 'locale'),
    pluginLocale: readLocale(root, 'packages/plugin/locale'),
    trackedFiles,
    presentFiles,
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
      console.log('Repository contracts passed (root, locales, peers, iOS config, tracked files).');
    }
  } catch (error) {
    console.error(`Repository contracts could not be read: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2));
}
