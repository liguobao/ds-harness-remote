import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkRepository, readRepository, repositoryGitEnvironment, validateRepositoryContracts } from './check-repository-contracts.mjs';
import { runScenarios } from './test-scenarios.mjs';
import { verifyCordisPatch } from './verify-cordis-patch.mjs';

const checker = fileURLToPath(new URL('./check-repository-contracts.mjs', import.meta.url));
const hook = 'apps/ios/ios/ci_scripts/ci_post_clone.sh';
const project = 'apps/ios/ios/DSHRemote.xcodeproj/project.pbxproj';
const grace = './plugins/with-background-connection-grace';
const scene = './plugins/with-ios-scene-lifecycle';
const generate = 'expo prebuild --platform ios --no-clean';

function snapshot() {
  const peers = { react: '19.2.3', 'react-native': '0.86.2', expo: '~57.0.13' };
  const locale = () => new Map([
    ['en.json', Buffer.from('{"hello":"world"}\n')],
    ['README.en.md', Buffer.from('# Hello\n')],
  ]);
  const required = [
    'package.json', 'index.js', 'dsh-plugin.json', 'cordis.patch.yml', 'icon.png',
    'packages/plugin/public.d.ts', 'packages/plugin/bin/ds-harness-remote.js',
    'packages/plugin/dist/index.js', 'packages/plugin/dist/client.github.js',
    hook, project,
  ];
  return {
    rootPackage: {
      main: './index.js',
      types: './packages/plugin/public.d.ts',
      bin: { 'ds-harness-remote': './packages/plugin/bin/ds-harness-remote.js' },
      exports: {
        '.': { types: './packages/plugin/public.d.ts', import: './index.js', default: './index.js' },
        './client': './packages/plugin/dist/client.github.js',
        './cordis.patch.yml': './cordis.patch.yml',
        './locale/*.json': './locale/*.json',
        './package.json': './package.json',
        './icon': './icon.png',
      },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      repository: { type: 'git', url: 'https://example.invalid/repo' },
    },
    pluginPackage: { dependencies: { ws: '^8.21.3' }, devDependencies: { werift: '0.26.0' } },
    tuiPackage: { name: 'ds-harness-remote-tui', dependencies: { 'ds-harness-remote': 'workspace:0.6.10' } },
    serverPackage: { dependencies: { '@ds-harness-remote/protocol': 'workspace:*', ws: '^8.21.3', zod: '^4.6.7' } },
    appCorePackage: { dependencies: { 'lucide-react-native': '^1.0.0' }, peerDependencies: peers },
    androidPackage: { dependencies: { ...peers } },
    iosPackage: { dependencies: { ...peers }, scripts: { 'generate:ios': generate } },
    iosApp: { expo: { plugins: [grace, 'expo-localization', [scene, {}]] } },
    rootLocale: locale(),
    pluginLocale: locale(),
    trackedFiles: [...required],
    presentFiles: new Set(required),
    sourceFiles: new Map([
      ['packages/plugin/src/workspace-git.ts', 'import { constants } from "node:fs"\nimport { open, readFile } from "node:fs/promises"\nconst h = await open(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))\n'],
      ['packages/plugin/src/hostc/streams.ts', 'import http from "node:http"\nimport https from "node:https"\nconst req = (secure ? https : http).request({})\n'],
      ['packages/plugin/src/acp/virtual-harness.ts', 'export const pure = true\n'],
      ['packages/plugin/src/client/shell.ts', 'export const ui = true\n'],
      ['packages/app-core/src/screens/view.tsx', 'export const View = () => <div />\n'],
      ['apps/server/src/gateway.ts', 'import { WebSocketServer } from "ws"\nexport { WebSocketServer }\n'],
    ]),
  };
}

function assertCases(cases) {
  for (const [label, mutate, expected] of cases) {
    const input = snapshot();
    mutate(input);
    const errors = validateRepositoryContracts(input);
    if (expected) {
      assert.ok(errors.some((message) => expected.test(message)), `${label}: expected ${expected}, got ${JSON.stringify(errors)}`);
    } else {
      assert.deepEqual(errors, [], `${label}: expected no errors, got ${JSON.stringify(errors)}`);
    }
  }
}

void test('baseline: validates an injected snapshot without mutating it', () => {
  const input = structuredClone(snapshot());
  const before = structuredClone(input);
  assert.deepEqual(validateRepositoryContracts(input), []);
  assert.deepEqual(input, before);
});

void test('Cordis patches bind one Host to the package shipped by each installer', async () => {
  for (const [label, path] of [['root', '../'], ['npm', '../packages/plugin/']]) {
    const read = file => readFileSync(new URL(path + file, import.meta.url), 'utf8');
    verifyCordisPatch(label, JSON.parse(read('package.json')), read('cordis.patch.yml'));
  }

  const manifest = { name: 'example', dsh: { bundle: { patch: './cordis.patch.yml' } }, files: ['cordis.patch.yml'] };
  const host = { id: 'example', name: 'example', inject: ['webServer'] };
  const verify = (...entries) => verifyCordisPatch('npm', manifest, JSON.stringify([{ insert: entries }]));
  const patch = JSON.stringify([{ insert: [host] }]);
  await runScenarios([
    { name: 'wrong patch path', run: () => assert.throws(() => verifyCordisPatch('npm', { ...manifest, dsh: { bundle: { patch: './old.yml' } } }, patch), /npm package.*declare/) },
    { name: 'patch missing from package', run: () => assert.throws(() => verifyCordisPatch('npm', { ...manifest, files: [] }, patch), /npm package.*ship/) },
    { name: 'stale id', run: () => assert.throws(() => verify({ ...host, id: 'old' }), /npm patch.*instance id/) },
    { name: 'name prefix', run: () => assert.throws(() => verify({ ...host, name: 'example-old' }), /npm patch.*installed package/) },
    { name: 'extra entry', run: () => assert.throws(() => verify(host, host), /npm patch.*one Host/) },
    { name: 'wrong service', run: () => assert.throws(() => verify({ ...host, inject: ['webServerOld'] }), /npm patch.*webServer/) },
  ]);
});

void test('root manifest: enforces forbidden fields, exact exports targets, and target file presence', () => {
  assertCases([
    ['rejects scripts (empty)', (s) => { s.rootPackage.scripts = {}; }, /root:.*scripts/],
    ['rejects scripts (null)', (s) => { s.rootPackage.scripts = null; }, /root:.*scripts/],
    ['rejects private true', (s) => { s.rootPackage.private = true; }, /root:.*private/],
    ['allows private false', (s) => { s.rootPackage.private = false; }],
    ['rejects repository.directory', (s) => { s.rootPackage.repository.directory = 'packages/plugin'; }, /root:.*repository\.directory/],
    ['rejects non-object manifest', (s) => { s.rootPackage = null; }, /root:.*object/],
    ['rejects wrong types', (s) => { s.rootPackage.types = './index.d.ts'; }, /root:.*types/],
    ['rejects wrong "." export default', (s) => { s.rootPackage.exports['.'].default = './dist/index.js'; }, /root:.*exports\["\."\]/],
    ['rejects missing "./icon" export', (s) => { delete s.rootPackage.exports['./icon']; }, /root:.*exports\["\.\/icon"\]/],
    ['rejects untracked export target file (public.d.ts)', (s) => { s.trackedFiles = s.trackedFiles.filter((f) => f !== 'packages/plugin/public.d.ts'); }, /tracked: required root export\/install file must be tracked: packages\/plugin\/public\.d\.ts/],
    ['rejects missing-on-disk export target file (icon.png)', (s) => { s.presentFiles.delete('icon.png'); }, /tracked: required root export\/install file is missing on disk: icon\.png/],
  ]);
});

void test('workspace package boundaries: plugin werift, tui no scripts, server zero-decryption/no DB', () => {
  assertCases([
    ['plugin: rejects werift in dependencies', (s) => { s.pluginPackage.dependencies.werift = '0.26.0'; }, /packages:.*dependencies must not include werift/],
    ['plugin: requires werift in devDependencies', (s) => { delete s.pluginPackage.devDependencies.werift; }, /packages:.*devDependencies must declare werift/],
    ['tui: rejects scripts', (s) => { s.tuiPackage.scripts = {}; }, /packages:.*packages\/tui.*must not define scripts/],
    ['server: rejects @ds-harness-remote/crypto', (s) => { s.serverPackage.dependencies['@ds-harness-remote/crypto'] = 'workspace:*'; }, /packages: apps\/server.*@ds-harness-remote\/crypto/],
    ['server: rejects @dsh-remote/crypto', (s) => { s.serverPackage.dependencies['@dsh-remote/crypto'] = 'workspace:*'; }, /packages: apps\/server.*@dsh-remote\/crypto/],
    ['server: rejects DB/queue deps', (s) => { s.serverPackage.dependencies.prisma = '^6.0.0'; }, /packages: apps\/server.*prisma/],
  ]);
});

void test('locales: requires symmetric filenames, exact bytes, and at least one JSON file', () => {
  assertCases([
    ['missing in pluginLocale', (s) => { s.pluginLocale.delete('README.en.md'); }, /locale: missing packages\/plugin\/locale\/README\.en\.md/],
    ['missing in rootLocale', (s) => { s.rootLocale.delete('en.json'); }, /locale: missing locale\/en\.json/],
    ['byte drift (CRLF vs LF)', (s) => { s.rootLocale.set('README.en.md', Buffer.from('# Hello\r\n')); }, /locale: bytes differ for README\.en\.md/],
    ['non-UTF8 byte drift', (s) => { s.rootLocale.set('en.json', Buffer.from([0xff])); s.pluginLocale.set('en.json', Buffer.from([0xfe])); }, /locale: bytes differ for en\.json/],
    ['case mismatch', (s) => { s.rootLocale.set('EN.json', s.rootLocale.get('en.json')); s.rootLocale.delete('en.json'); }, /locale:.*missing/],
    ['README-only fails', (s) => { s.rootLocale.delete('en.json'); s.pluginLocale.delete('en.json'); }, /locale:.*at least one JSON/],
    ['symmetric new files + absent READMEs pass', (s) => {
      for (const map of [s.rootLocale, s.pluginLocale]) {
        map.delete('README.en.md');
        map.set('ja.json', Buffer.from('{"a":1}\r\n'));
      }
    }],
  ]);
});

void test('app-core peers: blocks host framework ownership and enforces host range parity', () => {
  const addOptional = (s) => {
    s.appCorePackage.peerDependencies['expo-intent-launcher'] = '~57.0.1';
    s.appCorePackage.peerDependenciesMeta = { 'expo-intent-launcher': { optional: true } };
  };
  assertCases([
    ['rejects react-native in app-core dependencies', (s) => { s.appCorePackage.dependencies['react-native'] = '0.86.2'; }, /peers:.*must not own react-native/],
    ['rejects expo-* in app-core dependencies', (s) => { s.appCorePackage.dependencies['expo-file-system'] = '~57.0.0'; }, /peers:.*must not own expo-file-system/],
    ['allows pure JS lookalikes', (s) => { s.appCorePackage.dependencies['my-react-native-tools'] = '^1.0.0'; s.appCorePackage.dependencies['@types/react-native'] = '^0.80.0'; }],
    ['rejects missing required peer on ios', (s) => { delete s.iosPackage.dependencies.react; }, /peers: ios.*supply required peer react/],
    ['rejects range drift on android', (s) => { s.androidPackage.dependencies.react = '^19.2.3'; }, /peers: android.*must equal app-core peer range/],
    ['devDependency does not satisfy peer', (s) => { delete s.iosPackage.dependencies.react; s.iosPackage.devDependencies = { react: '19.2.3' }; }, /peers: ios.*supply required peer react/],
    ['optional peer requires at least one host', addOptional, /peers: optional peer.*at least one host/],
    ['optional peer passes with one matching host', (s) => { addOptional(s); s.androidPackage.dependencies['expo-intent-launcher'] = '~57.0.1'; }],
    ['optional peer still rejects mismatched second host', (s) => { addOptional(s); s.androidPackage.dependencies['expo-intent-launcher'] = '~57.0.1'; s.iosPackage.dependencies['expo-intent-launcher'] = '~57.0.2'; }, /peers: ios.*must equal/],
    ['metadata alone does not declare a peer', (s) => { s.appCorePackage.peerDependenciesMeta = { 'expo-intent-launcher': { optional: true } }; }],
  ]);
});

void test('iOS config: enforces startup plugin ordering and safe generate:ios command', () => {
  assertCases([
    ['accepts tuple and .js plugin forms', (s) => { s.iosApp.expo.plugins = [[`${grace}.js`, {}], scene]; }],
    ['rejects swapped plugins', (s) => { s.iosApp.expo.plugins = [scene, grace]; }, /ios:.*startup plugin/],
    ['rejects duplicate grace plugin', (s) => { s.iosApp.expo.plugins = [grace, grace, scene]; }, /ios:.*startup plugin/],
    ['rejects suffix impostor', (s) => { s.iosApp.expo.plugins = [`${grace}-backup`, scene]; }, /ios:.*startup plugin/],
    ['accepts -p ios --no-clean', (s) => { s.iosPackage.scripts['generate:ios'] = 'expo prebuild -p ios --no-clean'; }],
    ['accepts --platform=ios --no-clean', (s) => { s.iosPackage.scripts['generate:ios'] = 'expo prebuild --no-clean --platform=ios'; }],
    ['rejects --clean', (s) => { s.iosPackage.scripts['generate:ios'] = `${generate} --clean`; }, /ios: generate:ios/],
    ['rejects shell chaining', (s) => { s.iosPackage.scripts['generate:ios'] = `${generate} && true`; }, /ios: generate:ios/],
    ['rejects missing --no-clean', (s) => { s.iosPackage.scripts['generate:ios'] = 'expo prebuild --platform ios'; }, /ios: generate:ios/],
  ]);
});

void test('tracked files: rejects forbidden artifacts/secrets/out-of-scope dirs and allows valid source lookalikes', () => {
  const forbidden = [
    'node_modules/pkg/index.js',
    'packages/plugin/dist/client.js',
    'packages/protocol/dist/index.js',
    'apps/ios/ios/Pods/Manifest.lock',
    'apps/ios/ios/.xcode.env.local',
    'packages/app-core/src/generated/terminal.ts',
    'apps/server/data/users.json',
    'apps/server/.env',
    'apps/ios/AuthKey_TEST.p8',
    'secrets/id_ed25519',
    'apps/server-web/index.html',
    'examples/mock-host/index.ts',
    'apps/server/data/a\nfile.json',
  ];
  const allowed = [
    'apps/ios/ios/Podfile.lock',
    'apps/server/.env.example',
    'packages/protocol/fixtures/crypto/certificate.pem',
    'packages/plugin/dist-extra/index.js',
    'apps/server/data-example/state.json',
    'packages/protocol/fixtures/id_ed25519.pub',
  ];
  assertCases([
    ...forbidden.map((p) => [`rejects ${p}`, (s) => { s.trackedFiles.push(p); }, /tracked: forbidden/]),
    ['allows source and fixture lookalikes', (s) => { s.trackedFiles.push(...allowed); }],
    ['rejects untracked iOS source', (s) => { s.trackedFiles = s.trackedFiles.filter((f) => f !== hook); }, /tracked: required iOS source must be tracked/],
    ['rejects missing-on-disk iOS source', (s) => { s.presentFiles.delete(project); }, /tracked: required iOS source is missing on disk/],
  ]);
});

void test('static architecture: cross-layer isolation (server zero-decryption/no-exec, UI isBuiltin)', () => {
  assertCases([
    ['server: rejects @ds-harness-remote/crypto', (s) => { s.sourceFiles.set('apps/server/src/relay.ts', 'import { NoiseIkSession } from "@ds-harness-remote/crypto"\n'); }, /isolation:.*zero-decryption/],
    ['server: rejects @ds-harness-remote/crypto/noise', (s) => { s.sourceFiles.set('apps/server/src/relay.ts', 'import { NoiseIkSession } from "@ds-harness-remote/crypto/noise"\n'); }, /isolation:.*zero-decryption/],
    ['server: rejects @dsh-remote/crypto', (s) => { s.sourceFiles.set('apps/server/src/relay.ts', 'import { NoiseIkSession } from "@dsh-remote/crypto"\n'); }, /isolation:.*zero-decryption/],
    ['server: rejects relative packages/crypto', (s) => { s.sourceFiles.set('apps/server/src/relay.ts', 'const c = await import("../../../packages/crypto/src/index.js")\n'); }, /isolation:.*zero-decryption/],
    ['server: rejects node:child_process', (s) => { s.sourceFiles.set('apps/server/src/server.ts', 'import { spawn } from "node:child_process"\n'); }, /isolation:.*subprocesses/],
    ['virtual-harness: rejects node:fs/promises via isBuiltin', (s) => { s.sourceFiles.set('packages/plugin/src/acp/virtual-harness.ts', 'import { readFile } from "node:fs/promises"\n'); }, /isolation:.*Node runtime module/],
    ['client: rejects bare builtin (zlib) via isBuiltin', (s) => { s.sourceFiles.set('packages/plugin/src/client/shell.ts', 'import { gzipSync } from "zlib"\n'); }, /isolation:.*Node runtime module/],
    ['app-core TSX: rejects ws and node:crypto', (s) => { s.sourceFiles.set('packages/app-core/src/screens/view.tsx', 'import { randomBytes } from "node:crypto"\nexport const V = () => <div />\n'); }, /isolation:.*Node runtime module/],
    ['virtual-harness: ignores type-only imports and comments', (s) => { s.sourceFiles.set('packages/plugin/src/acp/virtual-harness.ts', 'import type { Readable } from "node:stream"\n// import "node:fs"\nconst s = "from \'node:path\'"\nexport type R = Readable\n'); }],
  ]);
});

void test('static architecture: app-core screens/ui must not hardcode color literals', () => {
  assertCases([
    ['rejects hex literal in a screen', (s) => { s.sourceFiles.set('packages/app-core/src/screens/new-view.tsx', 'export const C = { color: "#FF0000" }\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects rgba literal in ui', (s) => { s.sourceFiles.set('packages/app-core/src/ui/new-card.tsx', 'export const C = { backgroundColor: "rgba(10, 20, 30, 0.5)" }\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects hex literal in template literal', (s) => { s.sourceFiles.set('packages/app-core/src/screens/new-view.tsx', 'export const C = { color: `#123456` }\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects template-assembled color', (s) => { s.sourceFiles.set('packages/app-core/src/screens/new-view.tsx', 'export const A = { color: `rgba(255, ${0}, 0, 0.5)` }\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects dynamically assembled color even when its skeleton looks monochrome', (s) => { s.sourceFiles.set('packages/app-core/src/screens/new-view.tsx', 'export const A = (r, g, b) => ({ color: `rgb(${r},${g},${b})` })\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects concatenated color', (s) => { s.sourceFiles.set('packages/app-core/src/screens/new-view.tsx', 'export const B = { color: "#FF" + "0000" }\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects hsl literal', (s) => { s.sourceFiles.set('packages/app-core/src/ui/new-card.tsx', 'export const A = { color: "hsl(120, 50%, 50%)" }\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects 8-digit hex literal', (s) => { s.sourceFiles.set('packages/app-core/src/ui/new-card.tsx', 'export const B = { color: "#FF000080" }\n'); }, /theme-color:.*hardcodes color literal/],
    ['rejects uppercase RGB()', (s) => { s.sourceFiles.set('packages/app-core/src/ui/new-card.tsx', 'export const B = { color: "RGB(255, 0, 0)" }\n'); }, /theme-color:.*hardcodes color literal/],
    ['allows token colors, monochrome constants, palette definitions, and exempt brand literals', (s) => {
      s.sourceFiles.set('packages/app-core/src/screens/new-view.tsx', 'export const C = (colors) => ({ color: colors.ink, backgroundColor: "#FFFFFF", shadowColor: "#000" })\n');
      s.sourceFiles.set('packages/app-core/src/ui/theme.ts', 'export const C = { ink: "#123456" }\n');
      s.sourceFiles.set('packages/app-core/src/screens/setup-screens.tsx', 'export const C = { color: "#1772F6" }\n');
      s.sourceFiles.set('packages/app-core/src/screens/bot/avatar-look.ts', 'export const C = { color: "#4D6BFE", target: "#000000" }\n');
    }],
    ['allows monochrome alpha/percent/space syntaxes and spaceless allowlist forms', (s) => {
      s.sourceFiles.set('packages/app-core/src/screens/new-view.tsx', 'export const A = { a: "#00000080", b: "rgba(255,255,255,50%)", c: "rgb(255 255 255 / 50%)" }\n');
      s.sourceFiles.set('packages/app-core/src/screens/pdf-preview.tsx', 'export const B = { backgroundColor: "rgba(15,15,15,0.62)" }\n');
    }],
    ['ignores color literals outside screens/ui and inside comments', (s) => {
      s.sourceFiles.set('packages/app-core/src/lib/helper.ts', 'export const C = { color: "#FF0000" }\n');
      s.sourceFiles.set('packages/app-core/src/screens/note-view.tsx', '// brand red was #FF0000\nexport const C = "not-a-color #FF0000 inside text"\n');
    }],
  ]);
});

void test('static architecture: plugin FS write allowlist, read-only open(), and Unicode/regex resilience', () => {
  assertCases([
    ['rejects writeFile outside allowlist', (s) => { s.sourceFiles.set('packages/plugin/src/new.ts', 'import { writeFile as save } from "node:fs/promises"\nawait save(a, b)\n'); }, /plugin-write:/],
    ['rejects unknown FS API (fail-closed)', (s) => { s.sourceFiles.set('packages/plugin/src/new.ts', 'import { mkdtempDisposable } from "node:fs/promises"\n'); }, /plugin-write:/],
    ['rejects FS re-export proxy', (s) => { s.sourceFiles.set('packages/plugin/src/new.ts', 'export * from "node:fs"\n'); }, /plugin-write:/],
    ['rejects namespace destructuring', (s) => { s.sourceFiles.set('packages/plugin/src/new.ts', 'import * as fs from "node:fs/promises"\nconst { writeFile } = fs\n'); }, /plugin-write:/],
    ['rejects non-read-only open() flags', (s) => { s.sourceFiles.set('packages/plugin/src/new.ts', 'import { open } from "node:fs/promises"\nawait open(p, "r+")\n'); }, /plugin-write:/],
    ['rejects dynamic open() flag variable', (s) => { s.sourceFiles.set('packages/plugin/src/new.ts', 'import { open } from "node:fs/promises"\nawait open(p, modeVar)\n'); }, /plugin-write:/],
    ['handles emoji/surrogate pairs + regex quote before violation', (s) => { s.sourceFiles.set('packages/plugin/src/new.ts', 'const banner = "🚀🔒"\nconst re = /\x27/\nimport { writeFile } from "node:fs/promises"\nawait writeFile(a, b)\n'); }, /plugin-write:/],
    ['allows read-only FS, type-only, typeof import(), and allowlisted writer', (s) => {
      s.sourceFiles.set('packages/plugin/src/ro.ts', 'import { type FileHandle, open, readFile } from "node:fs/promises"\nexport type F = Pick<typeof import("node:fs/promises"), "readFile">\nexport class C { async open(x: string) { return this.c.open(x) } }\nawait open(p, "r")\n');
      s.sourceFiles.set('packages/plugin/src/workspace-upload.ts', 'import { open, link, unlink } from "node:fs/promises"\nawait open(p, "wx")\n');
    }],
  ]);
});

void test('static architecture: plugin listen allowlist and .listen() host validation', () => {
  assertCases([
    ['rejects createServer outside allowlist', (s) => { s.sourceFiles.set('packages/plugin/src/rogue.ts', 'import { createServer } from "node:http"\ncreateServer()\n'); }, /plugin-listen:/],
    ['rejects WebSocketServer outside allowlist', (s) => { s.sourceFiles.set('packages/plugin/src/rogue.ts', 'import { WebSocketServer } from "ws"\nnew WebSocketServer()\n'); }, /plugin-listen:/],
    ['rejects dynamic import("ws") outside allowlist', (s) => { s.sourceFiles.set('packages/plugin/src/rogue.ts', 'const { WebSocketServer } = await import("ws")\nnew WebSocketServer()\n'); }, /plugin-listen:.*dynamically import ws/],
    ['rejects require("ws") outside allowlist', (s) => { s.sourceFiles.set('packages/plugin/src/rogue.ts', 'const ws = require("ws")\nnew ws.WebSocketServer()\n'); }, /plugin-listen:.*dynamically import ws/],
    ['rejects namespace ws.WebSocketServer outside allowlist', (s) => { s.sourceFiles.set('packages/plugin/src/rogue.ts', 'import * as ws from "ws"\nnew ws.WebSocketServer()\n'); }, /plugin-listen:.*ws\.WebSocketServer/],
    ['rejects ternary http/https createServer', (s) => { s.sourceFiles.set('packages/plugin/src/rogue.ts', 'import http from "node:http"\nimport https from "node:https"\n(secure ? http : https).createServer()\n'); }, /plugin-listen:/],
    ['rejects .listen(0) without host', (s) => { s.sourceFiles.set('packages/plugin/src/loopback-preview.ts', 'server.listen(0)\n'); }, /plugin-listen:.*omits explicit host/],
    ['rejects .listen(0, 511) numeric backlog without host', (s) => { s.sourceFiles.set('packages/plugin/src/loopback-preview.ts', 'server.listen(0, 511)\n'); }, /plugin-listen:.*omits explicit host/],
    ['rejects .listen(0, cb) callback without host', (s) => { s.sourceFiles.set('packages/plugin/src/loopback-preview.ts', 'server.listen(0, () => {})\n'); }, /plugin-listen:.*omits explicit host/],
    ['rejects .listen(0, "0.0.0.0") wildcard', (s) => { s.sourceFiles.set('packages/plugin/src/loopback-preview.ts', 'server.listen(0, "0.0.0.0")\n'); }, /plugin-listen:.*wildcard/],
    ['rejects .listen({ port: 0, host: "::" }) wildcard', (s) => { s.sourceFiles.set('packages/plugin/src/dsh-web-lan.ts', 'server.listen({ port: 0, host: "::" })\n'); }, /plugin-listen:.*wildcard/],
    ['rejects .listen({ port: 0, host: undefined })', (s) => { s.sourceFiles.set('packages/plugin/src/dsh-web-lan.ts', 'server.listen({ port: 0, host: undefined })\n'); }, /plugin-listen:.*wildcard/],
    ['allows explicit listen, client-only ws/http, member names, and non-network .listen()', (s) => {
      s.sourceFiles.set('packages/plugin/src/loopback-preview.ts', 'import { createServer } from "node:http"\ncreateServer().listen(0, "127.0.0.1", () => {})\n');
      s.sourceFiles.set('packages/plugin/src/dsh-web-lan.ts', 'import { createServer } from "node:http"\ncreateServer().listen({ host: address, port: 0 })\n');
      s.sourceFiles.set('packages/plugin/src/outbound.ts', 'import type { Server } from "node:http"\nimport http from "node:http"\nimport * as ws from "ws"\nexport interface Cfg { http: string }\nexport type S = Server\nhttp.request("http://127.0.0.1")\nnew ws.WebSocket("ws://127.0.0.1")\n');
      s.sourceFiles.set('packages/plugin/src/observer.ts', 'export function subscribe(store: { listen(cb: () => void): void }) { store.listen(() => {}) }\n');
    }],
  ]);
});

void test('static architecture: plugin child_process allowlist and shell option validation', () => {
  assertCases([
    ['rejects child_process outside allowlist', (s) => { s.sourceFiles.set('packages/plugin/src/rogue.ts', 'import { spawn } from "node:child_process"\nspawn("ls", [])\n'); }, /plugin-exec:/],
    ['rejects exec/execSync/fork even in allowlisted file', (s) => { s.sourceFiles.set('packages/plugin/src/workspace-git.ts', 'import { exec } from "node:child_process"\nexec("git status")\n'); }, /plugin-exec:.*shell\/fork/],
    ['rejects destructured dynamic exec in allowlisted file', (s) => { s.sourceFiles.set('packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts', 'const { exec } = await import("node:child_process")\nexec("sqlite3")\n'); }, /plugin-exec:.*shell\/fork/],
    ['rejects destructured dynamic default.exec in allowlisted file', (s) => { s.sourceFiles.set('packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts', 'const { default: cp } = await import("node:child_process")\ncp.exec("sqlite3")\n'); }, /plugin-exec:.*cp\.exec/],
    ['rejects unbound dynamic child_process import in allowlisted file', (s) => { s.sourceFiles.set('packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts', '(await import("node:child_process")).exec("sqlite3")\n'); }, /plugin-exec:.*destructure or bind/],
    ['rejects shell: true on spawn', (s) => { s.sourceFiles.set('packages/plugin/src/workspace-git.ts', 'import { spawn } from "node:child_process"\nspawn("git", [], { shell: true })\n'); }, /plugin-exec:.*shell option/],
    ['rejects shell: "/bin/sh" string path on execFile', (s) => { s.sourceFiles.set('packages/plugin/src/workspace-git.ts', 'import { execFile } from "node:child_process"\nexecFile("git", [], { shell: "/bin/sh" })\n'); }, /plugin-exec:.*shell option/],
    ['rejects shell: true through promisify(execFile) alias', (s) => { s.sourceFiles.set('packages/plugin/src/worktree-route-guard.ts', 'import { execFile } from "node:child_process"\nimport { promisify } from "node:util"\nconst run = promisify(execFile)\nawait run("git", ["status"], { shell: true })\n'); }, /plugin-exec:.*shell option/],
    ['rejects dynamic/shorthand shell option', (s) => { s.sourceFiles.set('packages/plugin/src/workspace-git.ts', 'import { spawn } from "node:child_process"\nspawn("git", [], { shell })\n'); }, /plugin-exec:.*shell option/],
    ['allows argv-only spawn/promisify/dynamic execFile and type-only anywhere', (s) => {
      s.sourceFiles.set('packages/plugin/src/workspace-git.ts', 'import { spawn } from "node:child_process"\nspawn("git", ["status"], { shell: false })\nspawn("git", ["status"], { shell: undefined })\n');
      s.sourceFiles.set('packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts', 'const { execFile } = await import("node:child_process")\nconst { promisify } = await import("node:util")\nconst run = promisify(execFile)\nawait run("sqlite3", ["db"], { windowsHide: true })\n');
      s.sourceFiles.set('packages/plugin/src/acp/adapters/cursor-process.ts', 'import type { ChildProcessWithoutNullStreams } from "node:child_process"\nexport type P = ChildProcessWithoutNullStreams\n');
    }],
  ]);
});

// Isolated disposable Git indexes exercise real loading and CLI failure codes.
function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'repository-contracts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function put(root, path, value) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, value);
}
function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { env: repositoryGitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function fixture(t) {
  const root = temporaryRoot(t);
  const s = snapshot();
  const json = [
    ['package.json', s.rootPackage],
    ['packages/plugin/package.json', s.pluginPackage],
    ['packages/tui/package.json', s.tuiPackage],
    ['apps/server/package.json', s.serverPackage],
    ['packages/app-core/package.json', s.appCorePackage],
    ['apps/android/package.json', s.androidPackage],
    ['apps/ios/package.json', s.iosPackage],
    ['apps/ios/app.json', s.iosApp],
  ];
  const files = new Set();
  for (const path of s.trackedFiles) {
    put(root, path, 'fixture source\n');
    files.add(path);
  }
  for (const [path, data] of json) {
    put(root, path, `${JSON.stringify(data, null, 2)}\n`.replaceAll('\n', '\r\n'));
    files.add(path);
  }
  for (const directory of ['locale', 'packages/plugin/locale']) {
    for (const [name, bytes] of s.rootLocale) {
      const path = `${directory}/${name}`;
      put(root, path, bytes);
      files.add(path);
    }
  }
  for (const [path, content] of s.sourceFiles) {
    put(root, path, content);
    files.add(path);
  }
  git(root, 'init', '--quiet');
  git(root, 'add', '-f', '--', ...files);
  return root;
}
function cli(root, ...args) {
  return spawnSync(process.execPath, [checker, '--root', root, ...args], { env: repositoryGitEnvironment(), cwd: tmpdir(), encoding: 'utf8' });
}

void test('Git environment: clears repository locators and cannot alter a caller-provided external index', (t) => {
  const input = { PATH: '/tools', GIT_INDEX_FILE: '/other/index', git_dir: '/other/.git', GIT_TRACE: '1' };
  assert.deepEqual(repositoryGitEnvironment(input), { PATH: '/tools', GIT_TRACE: '1' });
  const caller = fixture(t);
  const index = join(caller, '.git', 'index');
  const before = readFileSync(index);
  const injected = { GIT_DIR: join(caller, '.git'), GIT_WORK_TREE: caller, GIT_INDEX_FILE: index };
  const prior = Object.fromEntries(Object.keys(injected).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, injected);
    const isolated = fixture(t);
    assert.deepEqual(checkRepository(isolated), []);
    assert.equal(cli(isolated).status, 0);
    assert.deepEqual(readFileSync(index), before);
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

void test('reader/CLI: real Git index, locale drift, unstaged target deletion, and error exit codes', (t) => {
  const root = fixture(t);
  put(root, 'locale/notes.txt', 'ignored');
  put(root, 'node_modules/untracked/index.js', 'ignored until staged');
  assert.deepEqual(checkRepository(root), []);
  assert.ok(Buffer.isBuffer(readRepository(root).rootLocale.get('en.json')));
  const ok = cli(root);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Repository contracts passed/);
  const manifestsOk = cli(root, '--manifests-only');
  assert.equal(manifestsOk.status, 0, manifestsOk.stderr);
  assert.doesNotMatch(manifestsOk.stdout, /static architecture/);

  // Staging forbidden artifact fails CLI with exit 1.
  git(root, 'add', '-f', '--', 'node_modules/untracked/index.js');
  assert.match(checkRepository(root).join('\n'), /forbidden node_modules/);
  assert.equal(cli(root).status, 1);
  git(root, 'rm', '--cached', '--quiet', '--', 'node_modules/untracked/index.js');

  // Unstaged deletion of an exported root target file fails closed.
  unlinkSync(join(root, 'icon.png'));
  assert.match(checkRepository(root).join('\n'), /required root export\/install file is missing on disk: icon\.png/);
  put(root, 'icon.png', 'restored\n');

  // Real locale byte drift detected.
  put(root, 'locale/en.json', Buffer.from([0xff]));
  assert.match(checkRepository(root).join('\n'), /bytes differ for en\.json/);

  // Malformed JSON and bad CLI args fail closed.
  put(root, 'package.json', '{');
  assert.throws(() => checkRepository(root), /Invalid JSON in package\.json/);
  assert.equal(cli(root).status, 1);
  assert.equal(cli(temporaryRoot(t)).status, 1);
  assert.equal(cli(root, '--unknown').status, 2);
});
