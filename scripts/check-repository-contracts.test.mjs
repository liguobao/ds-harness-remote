import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkRepository, readRepository, repositoryGitEnvironment, validateRepositoryContracts } from './check-repository-contracts.mjs';

const checker = fileURLToPath(new URL('./check-repository-contracts.mjs', import.meta.url));
const rootEntry = 'index.js';
const pluginManifest = 'dsh-plugin.json';
const cordisPatch = 'cordis.patch.yml';
const cliBin = 'packages/plugin/bin/ds-harness-remote.js';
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
  const required = [rootEntry, pluginManifest, cordisPatch, cliBin, hook, project];
  return {
    rootPackage: {
      main: './index.js',
      bin: { 'ds-harness-remote': './packages/plugin/bin/ds-harness-remote.js' },
      exports: {
        '.': './index.js',
        './client': './packages/plugin/dist/client.github.js',
        './cordis.patch.yml': './cordis.patch.yml',
      },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      repository: { type: 'git', url: 'https://example.invalid/repo' },
    },
    pluginPackage: { dependencies: { ws: '^8.21.3' }, devDependencies: { werift: '0.26.0' } },
    tuiPackage: { name: 'ds-harness-remote-tui', dependencies: { 'ds-harness-remote': 'workspace:0.6.10' } },
    serverPackage: { dependencies: { '@dsh-remote/protocol': 'workspace:*', ws: '^8.21.3', zod: '^4.6.7' } },
    appCorePackage: { dependencies: { 'lucide-react-native': '^1.0.0' }, peerDependencies: peers },
    androidPackage: { dependencies: { ...peers } },
    iosPackage: { dependencies: { ...peers }, scripts: { 'generate:ios': generate } },
    iosApp: { expo: { plugins: [grace, 'expo-localization', [scene, {}]] } },
    rootLocale: locale(),
    pluginLocale: locale(),
    trackedFiles: [...required, 'packages/plugin/dist/index.js', 'packages/plugin/dist/client.github.js'],
    presentFiles: new Set(required),
    sourceFiles: new Map([
      ['packages/plugin/src/workspace-git.ts', 'import { constants } from "node:fs"\nimport { open, readFile } from "node:fs/promises"\nconst h = await open(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))\n'],
      ['packages/plugin/src/hostc/streams.ts', 'import http from "node:http"\nexport type Req = http.ClientRequest\n'],
      ['packages/plugin/src/acp/virtual-harness.ts', 'export const pure = true\n'],
      ['packages/plugin/src/client/shell.ts', 'export const ui = true\n'],
      ['packages/app-core/src/state/store.ts', 'export const state = {}\n'],
      ['apps/server/src/gateway.ts', 'import { WebSocketServer } from "ws"\nexport { WebSocketServer }\n'],
    ]),
  };
}

function mutation(name, change, error) {
  void test(name, () => {
    const input = snapshot();
    change(input);
    const errors = validateRepositoryContracts(input);
    if (error) assert.ok(errors.some((message) => error.test(message)), JSON.stringify(errors));
    else assert.deepEqual(errors, []);
  });
}

void test('baseline: validates an injected snapshot without mutating it', () => {
  const input = structuredClone(snapshot());
  const before = structuredClone(input);
  assert.deepEqual(validateRepositoryContracts(input), []);
  assert.deepEqual(input, before);
});

for (const [label, value] of [['empty object', {}], ['null', null], ['false', false], ['empty string', ''], ['undefined', undefined]]) {
  mutation(`root: rejects scripts property with ${label}`, (s) => { s.rootPackage.scripts = value; }, /root:.*scripts/);
  mutation(`root: rejects repository.directory with ${label}`, (s) => { s.rootPackage.repository.directory = value; }, /root:.*repository.directory/);
}
mutation('root: rejects private true', (s) => { s.rootPackage.private = true; }, /root:.*private/);
for (const value of [false, null, '', 'true']) {
  mutation(`root: private ${JSON.stringify(value)} is not boolean true`, (s) => { s.rootPackage.private = value; });
}
for (const value of [null, 'https://example.invalid/repo', {}]) {
  mutation(`root: directory is absent on ${JSON.stringify(value)}`, (s) => { s.rootPackage.repository = value; });
}
mutation('root: rejects a non-object manifest', (s) => { s.rootPackage = null; }, /root:.*object/);

for (const side of ['rootLocale', 'pluginLocale']) {
  for (const name of ['README.en.md', 'en.json']) {
    mutation(`locale: detects deletion of ${side}/${name}`, (s) => { s[side].delete(name); }, /locale:.*missing/);
  }
  for (const name of ['README.fr.md', 'fr.json', 'nested/extra.json']) {
    mutation(`locale: detects addition of ${side}/${name}`, (s) => { s[side].set(name, Buffer.from('new')); }, /locale:.*missing/);
  }
  mutation(`locale: requires JSON files on ${side}`, (s) => { s[side].delete('en.json'); }, /locale:.*at least one JSON/);
  mutation(`locale: detects non-UTF8 byte drift on ${side}`, (s) => {
    s.rootLocale.set('en.json', Buffer.from([0xff]));
    s.pluginLocale.set('en.json', Buffer.from([0xff]));
    s[side].set('en.json', Buffer.from([0xfe]));
  }, /locale: bytes differ for en.json/);
}
mutation('locale: accepts both README sets absent', (s) => {
  s.rootLocale.delete('README.en.md');
  s.pluginLocale.delete('README.en.md');
});
mutation('locale: does not pass two empty sets', (s) => {
  s.rootLocale.clear();
  s.pluginLocale.clear();
}, /locale:.*at least one JSON/);
mutation('locale: does not pass README-only sets', (s) => {
  s.rootLocale.delete('en.json');
  s.pluginLocale.delete('en.json');
}, /locale:.*at least one JSON/);
mutation('locale: accepts symmetric new JSON and README files', (s) => {
  for (const map of [s.rootLocale, s.pluginLocale]) {
    map.set('README.ja.md', Buffer.from('# 日本語\n'));
    map.set('ja.json', Buffer.from('{"label":"日本語"}\n'));
  }
});
mutation('locale: accepts matching CRLF without normalization', (s) => {
  for (const map of [s.rootLocale, s.pluginLocale]) map.set('README.en.md', Buffer.from('# Hello\r\n'));
});
mutation('locale: detects CRLF versus LF', (s) => {
  s.rootLocale.set('README.en.md', Buffer.from('# Hello\r\n'));
}, /locale: bytes differ for README.en.md/);
mutation('locale: detects filenames changing case', (s) => {
  s.rootLocale.set('EN.json', s.rootLocale.get('en.json'));
  s.rootLocale.delete('en.json');
}, /locale:.*missing/);

for (const name of ['react', 'react-native', 'react-native-webrtc', 'expo', 'expo-file-system', '@react-native-community/netinfo', '@react-native-async-storage/async-storage', '@react-native/assets-registry']) {
  mutation(`peers: forbids framework dependency ${name}`, (s) => { s.appCorePackage.dependencies[name] = '*'; }, /peers:.*must not own/);
}
for (const name of ['lucide-react-native', 'my-react-native-tools', 'react-nativeish', 'exposition', 'my-expo-helper', '@types/react-native']) {
  mutation(`peers: does not substring-match pure JS name ${name}`, (s) => { s.appCorePackage.dependencies[name] = '*'; });
}
for (const host of ['androidPackage', 'iosPackage']) {
  mutation(`peers: required dependency missing on ${host}`, (s) => { delete s[host].dependencies.react; }, /peers:.*supply required peer react/);
  mutation(`peers: devDependency is not a provider on ${host}`, (s) => {
    s[host].devDependencies = { react: s[host].dependencies.react };
    delete s[host].dependencies.react;
  }, /peers:.*supply required peer react/);
  mutation(`peers: rejects range drift on ${host}`, (s) => { s[host].dependencies.react = '^19.2.3'; }, /peers:.*must equal app-core peer range/);
  mutation(`peers: rejects empty provider range on ${host}`, (s) => { s[host].dependencies.react = null; }, /peers:.*must equal app-core peer range/);
  mutation(`peers: rejects null dependency map on ${host}`, (s) => { s[host].dependencies = null; }, /peers:.*dependencies must be an object/);
}
function optionalPeer(s) {
  s.appCorePackage.peerDependencies['expo-intent-launcher'] = '~57.0.1';
  s.appCorePackage.peerDependenciesMeta = { 'expo-intent-launcher': { optional: true } };
}
for (const host of ['androidPackage', 'iosPackage']) {
  mutation(`peers: optional peer can be provided only by ${host}`, (s) => {
    optionalPeer(s);
    s[host].dependencies['expo-intent-launcher'] = '~57.0.1';
  });
}
mutation('peers: optional peer can be supplied by both hosts', (s) => {
  optionalPeer(s);
  s.androidPackage.dependencies['expo-intent-launcher'] = '~57.0.1';
  s.iosPackage.dependencies['expo-intent-launcher'] = '~57.0.1';
});
mutation('peers: optional peer needs at least one host', optionalPeer, /peers: optional peer.*at least one host/);
mutation('peers: optional peer still checks every present host range', (s) => {
  optionalPeer(s);
  s.androidPackage.dependencies['expo-intent-launcher'] = '~57.0.1';
  s.iosPackage.dependencies['expo-intent-launcher'] = '~57.0.2';
}, /peers: ios.*must equal/);
mutation('peers: optional peer cannot be supplied only by devDependencies', (s) => {
  optionalPeer(s);
  s.androidPackage.devDependencies = { 'expo-intent-launcher': '~57.0.1' };
}, /peers: optional peer.*at least one host/);
for (const value of [false, null, 'true']) {
  mutation(`peers: optional metadata ${JSON.stringify(value)} does not exempt a required peer`, (s) => {
    s.appCorePackage.peerDependenciesMeta = { react: { optional: value } };
    delete s.iosPackage.dependencies.react;
  }, /peers: ios.*supply required peer react/);
}
mutation('peers: metadata alone does not declare a peer (current app-core layout)', (s) => {
  s.appCorePackage.peerDependenciesMeta = { 'expo-intent-launcher': { optional: true } };
});
for (const value of ['', null, {}]) {
  mutation(`peers: rejects invalid declared range ${JSON.stringify(value)}`, (s) => { s.appCorePackage.peerDependencies.react = value; }, /peers:.*nonempty range/);
}
mutation('peers: rejects deletion of the peer map', (s) => { delete s.appCorePackage.peerDependencies; }, /peers:.*missing\/empty/);
mutation('peers: all declared peers, not just framework names, need hosts', (s) => { s.appCorePackage.peerDependencies['some-js-library'] = '^1'; }, /peers:.*supply required peer some-js-library/);

for (const plugins of [[grace, scene], [[grace, {}], scene], [`${grace}.js`, [`${scene}.js`, {}]]]) {
  mutation(`ios: accepts valid string/tuple plugin forms ${JSON.stringify(plugins)}`, (s) => { s.iosApp.expo.plugins = plugins; });
}
for (const [label, plugins] of [
  ['swapped', [scene, grace]], ['missing grace', [scene]], ['missing scene', [grace]],
  ['duplicate grace', [grace, grace, scene]], ['duplicate scene', [grace, scene, scene]],
  ['suffix impostor', [`${grace}-backup`, scene]], ['null', null], ['empty', []], ['invalid entry', [null, scene]],
]) {
  mutation(`ios: rejects ${label} plugins`, (s) => { s.iosApp.expo.plugins = plugins; }, /ios:.*(?:startup plugin|plugins must)/);
}
for (const command of [generate, 'expo prebuild --no-clean --platform ios', 'expo prebuild -p ios --no-clean', 'expo prebuild --no-clean --platform=ios', '  expo\tprebuild  --platform ios --no-clean  ']) {
  mutation(`ios: accepts safe command ${JSON.stringify(command)}`, (s) => { s.iosPackage.scripts['generate:ios'] = command; });
}
for (const command of [undefined, null, '', 'expo prebuild --platform ios', 'expo prebuild --no-clean', 'expo prebuild --platform android --no-clean', 'expo prebuild --platform ios --no-clean --clean', 'expo prebuild --platform ios --no-clean=false', 'echo expo prebuild --platform ios --no-clean', `${generate} && expo prebuild --platform ios`, `${generate}; true`, `${generate}\r\nexpo prebuild`, 'expo prebuild --platform ios # --no-clean', `${generate} --platform android`, `${generate} --no-clean`]) {
  mutation(`ios: rejects unsafe command ${JSON.stringify(command)}`, (s) => { s.iosPackage.scripts['generate:ios'] = command; }, /ios: generate:ios/);
}

for (const path of [
  'node_modules/pkg/index.js', 'packages/plugin/node_modules/pkg/index.js', 'locale/node_modules/a.json',
  'dist/index.js', 'packages/plugin/dist/client.js', 'packages/plugin/dist/index.js.map',
  'packages/plugin/dist/nested/index.js', 'packages/protocol/dist/index.js',
  'apps/ios/ios/Pods/Manifest.lock', 'apps/ios/ios/build/output.o', 'apps/ios/ios/DerivedData/cache',
  'apps/ios/ios/.xcode.env.local', 'apps/android/android/app/build/output.apk', 'apps/android/ios/Podfile',
  'apps/android/.expo/settings.json', 'apps/ios/.expo/settings.json', '.pnpm-store/v3/data',
  'apps/android/web-build/index.html', 'apps/ios/web-build/index.html',
  'packages/app-core/src/generated/terminal.ts', 'apps/android/src/generated/pdf.ts',
  'apps/server/data/users.json', 'apps/server/.env', 'apps/server/.env.production', '.env', '.env.local',
  'apps/ios/.env.development.local', 'apps/server/.env.example.backup',
  'apps/ios/AuthKey_TEST.p8', 'apps/ios/signing/release.p12', 'apps/android/signing/release.jks',
  'apps/ios/signing/private.key', 'apps/ios/signing/release.mobileprovision', 'secrets/id_ed25519',
  'apps/server/data', 'packages/app-core/src/generated',
]) {
  mutation(`tracked: rejects ${path}`, (s) => { s.trackedFiles.push(path); }, /tracked: forbidden/);
}
for (const path of [
  'apps/ios/ios/Podfile', 'apps/ios/ios/Podfile.lock', 'apps/ios/ios/.xcode.env',
  'apps/ios/ios/DSHRemote/AppDelegate.swift', 'apps/ios/ios/DSHRemote/Info.plist',
  'apps/ios/ios/DSHRemote/DSHRemote.entitlements', 'apps/ios/ios/DSHRemote.xcworkspace/contents.xcworkspacedata',
  'apps/android/modules/remote-transport/android/src/RemoteTransport.kt',
  'apps/ios/plugins/with-background-connection-grace.js', 'apps/server/.env.example',
  'fixtures/crypto/certificate.pem', 'packages/crypto/tests/fixtures/private-key.pem',
  'apps/ios/tests/fixtures/certificate.pem', 'packages/crypto/src/key.ts',
  'packages/plugin/dist/index.js', 'packages/plugin/dist/client.github.js',
  'packages/plugin/dist-extra/index.js', 'docs/dist.md', 'tools/build/source.js', 'fixtures/generated/input.json',
  'packages/app-core/src/generated-helper.ts', 'apps/server/database/schema.json', 'apps/server/data-example/state.json',
  'apps/ios/ios/Pods-helper.swift', 'apps/ios/ios/build-tools/helper.sh', 'apps/ios/ios/.xcode.env.local.example',
  'node_modules-not/source.js', 'docs/node_modules.md', 'apps/server/.environment', 'fixtures/id_ed25519.pub',
]) {
  mutation(`tracked: allows source or boundary lookalike ${path}`, (s) => { s.trackedFiles.push(path); });
}
mutation('tracked: safely reports NUL-delimited filenames containing newlines', (s) => {
  s.trackedFiles.push('apps/server/data/a\nfile.json');
}, /tracked: forbidden.*a\\nfile/);
for (const path of [hook, project]) {
  mutation(`tracked: rejects untracking required source ${path}`, (s) => { s.trackedFiles = s.trackedFiles.filter((name) => name !== path); }, /tracked: required iOS source must be tracked/);
  mutation(`tracked: rejects deleting required source ${path}`, (s) => { s.presentFiles.delete(path); }, /tracked: required iOS source file is missing/);
}
for (const path of [rootEntry, pluginManifest, cordisPatch, cliBin]) {
  mutation(`tracked: rejects untracking required root install file ${path}`, (s) => { s.trackedFiles = s.trackedFiles.filter((name) => name !== path); }, /tracked: required root install file must be tracked/);
  mutation(`tracked: rejects deleting required root install file ${path}`, (s) => { s.presentFiles.delete(path); }, /tracked: required root install file file is missing/);
}
for (const path of ['apps/server-web/index.html', 'apps/web/package.json', 'examples/mock-host/index.ts', 'k8s/deploy.yaml', 'terraform/main.tf']) {
  mutation(`tracked: rejects forbidden out-of-scope path ${path}`, (s) => { s.trackedFiles.push(path); }, /tracked: forbidden out-of-scope directory/);
}

mutation('root: rejects missing main entrypoint', (s) => { s.rootPackage.main = './dist/index.js'; }, /root:.*main/);
mutation('root: rejects missing CLI bin entrypoint', (s) => { delete s.rootPackage.bin['ds-harness-remote']; }, /root:.*bin/);
mutation('root: rejects missing dsh.bundle.patch', (s) => { delete s.rootPackage.dsh.bundle.patch; }, /root:.*dsh\.bundle\.patch/);
mutation('root: rejects missing client export', (s) => { delete s.rootPackage.exports['./client']; }, /root:.*exports/);

mutation('packages: rejects werift in plugin runtime dependencies', (s) => { s.pluginPackage.dependencies.werift = '0.26.0'; }, /packages:.*dependencies must not include werift/);
mutation('packages: rejects missing werift in plugin devDependencies', (s) => { delete s.pluginPackage.devDependencies.werift; }, /packages:.*devDependencies must declare werift/);
mutation('packages: rejects scripts on packages/tui', (s) => { s.tuiPackage.scripts = {}; }, /packages:.*packages\/tui.*must not define scripts/);
for (const dep of ['@dsh-remote/crypto', 'prisma', 'better-sqlite3', 'ioredis', 'bullmq']) {
  mutation(`packages: rejects forbidden server dependency ${dep}`, (s) => { s.serverPackage.dependencies[dep] = '^1.0.0'; }, /packages: apps\/server.*must not include/);
}

// Plugin filesystem write surface allowlist contracts.
for (const snippet of [
  'import { writeFile } from "node:fs/promises"\nawait writeFile(a, b)\n',
  'import { writeFile as save } from "node:fs/promises"\nawait save(a, b)\n',
  'import { mkdir } from "fs/promises"\nawait mkdir(a)\n',
  'import { rm } from "node:fs/promises"\nawait rm(a)\n',
  'import { createWriteStream } from "node:fs"\ncreateWriteStream(a)\n',
  'import * as fs from "node:fs/promises"\nawait fs.unlink(a)\n',
  'import fs from "node:fs"\nawait fs.promises.rename(a, b)\n',
  'import { promises as fs } from "node:fs"\nawait fs["writeFile"](a, b)\n',
  'import { open } from "node:fs/promises"\nawait open(a, "w")\n',
  'import { open } from "node:fs/promises"\nawait open(a, "r+")\n',
  'import { open } from "node:fs/promises"\nawait open(a, constants.O_RDWR)\n',
  'import { open } from "node:fs/promises"\nawait open(a, modeVar)\n',
  'import { open } from "node:fs/promises"\nawait open(a)\n',
  'import { promises as fs } from "node:fs"\nawait fs.open(a, "a")\n',
  'const mod = await import("node:fs/promises")\n',
  'const mod = require("node:fs")\n',
]) {
  mutation(`plugin-write: rejects unallowlisted write ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/new-feature.ts', snippet);
  }, /plugin-write:/);
}
for (const snippet of [
  'import type { FileHandle } from "node:fs/promises"\nexport type H = FileHandle\n',
  'import { type FileHandle, readFile, stat, lstat, realpath } from "node:fs/promises"\n',
  'export type F = Pick<typeof import("node:fs/promises"), "lstat" | "readFile">\n',
  'import { promises as fs } from "node:fs"\n// fs.writeFile("comment")\nconst msg = "fs.unlink(x)"\nawait fs.open(p, "r")\nawait fs.readFile(p, "utf8")\n',
  'import { open } from "node:fs/promises"\nexport class X { async open(endpoint: string) { return this.client.open(endpoint) } }\nawait open(p, "r")\n',
]) {
  mutation(`plugin-write: accepts safe read-only or type-only usage ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/read-only.ts', snippet);
  });
}
mutation('plugin-write: allows write APIs inside documented allowlisted files', (s) => {
  s.sourceFiles.set('packages/plugin/src/workspace-upload.ts', 'import { open, link, unlink } from "node:fs/promises"\nawait open(p, "wx")\n');
});

// Plugin network server listener allowlist contracts.
for (const snippet of [
  'import { createServer } from "node:http"\ncreateServer()\n',
  'import { createServer as start } from "node:net"\nstart()\n',
  'import { Server } from "node:net"\nnew Server()\n',
  'import { WebSocketServer } from "ws"\nnew WebSocketServer()\n',
  'import { createSocket } from "node:dgram"\ncreateSocket("udp4")\n',
  'import http from "node:http"\nhttp.createServer()\n',
  'import * as ws from "ws"\nnew ws["WebSocketServer"]()\n',
  'const dg = await import("node:dgram")\n',
]) {
  mutation(`plugin-listen: rejects unallowlisted listener ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/rogue-server.ts', snippet);
  }, /plugin-listen:/);
}
for (const snippet of [
  'import type { Server, ServerResponse } from "node:http"\nexport type S = Server\n',
  'import { request } from "node:http"\nimport { WebSocket } from "ws"\n// createServer() in comment\nconst s = "http.createServer()"\n',
  'import http from "node:http"\nconst req = http.request("http://127.0.0.1")\n',
]) {
  mutation(`plugin-listen: accepts client-only or type-only network usage ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/outbound-only.ts', snippet);
  });
}
mutation('plugin-listen: allows listener APIs inside documented allowlisted files', (s) => {
  s.sourceFiles.set('packages/plugin/src/lan-upload.ts', 'import { createServer } from "node:http"\nimport { WebSocketServer } from "ws"\n');
});

// Zero-decryption server & zero-Node UI/virtual-harness isolation contracts.
for (const snippet of [
  'import { NoiseIkSession } from "@dsh-remote/crypto"\n',
  'const c = await import("@dsh-remote/crypto")\n',
  'import { x } from "../../../packages/crypto/src/index.js"\n',
]) {
  mutation(`isolation: rejects server crypto import ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('apps/server/src/relay.ts', snippet);
  }, /isolation:.*zero-decryption/);
}
for (const target of [
  'packages/plugin/src/acp/virtual-harness.ts',
  'packages/plugin/src/client/workspaces.ts',
  'packages/app-core/src/services/connection.ts',
]) {
  for (const mod of ['node:fs/promises', 'node:path', 'node:crypto', 'fs', 'child_process', 'ws']) {
    mutation(`isolation: rejects ${mod} in ${target}`, (s) => {
      s.sourceFiles.set(target, `import x from "${mod}"\nexport { x }\n`);
    }, /isolation:.*Node runtime module/);
  }
}
mutation('isolation: ignores type-only and comment node mentions in virtual-harness', (s) => {
  s.sourceFiles.set('packages/plugin/src/acp/virtual-harness.ts', 'import type { Readable } from "node:stream"\n// import "node:fs"\nconst s = "from \'node:path\'"\nexport type R = Readable\n');
});

// Red-team bypass resistance: namespace destructuring, re-export proxies, unknown FS APIs,
// dynamic code/module escapes, regex-quote confusion, wildcard .listen(), and child_process/shell bans.
for (const snippet of [
  'import * as fs from "node:fs/promises"\nconst { writeFile } = fs\n',
  'import { promises as fs } from "node:fs"\nconst leaked = fs\n',
  'import { mkdtempDisposable } from "node:fs/promises"\n',
  'export { writeFile } from "node:fs/promises"\n',
  'export * from "node:fs"\n',
  'const re = /\x27/\nimport { writeFile } from "node:fs/promises"\n',
]) {
  mutation(`plugin-write red-team: blocks bypass ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/bypass.ts', snippet);
  }, /plugin-write:/);
}

for (const snippet of [
  'import http from "node:http"\nconst { createServer } = http\n',
  'import http from "node:http"\nimport https from "node:https"\n(secure ? http : https).createServer()\n',
  'export { createServer } from "node:http"\n',
  'export * from "node:net"\n',
  'server.listen(0)\n',
  'server.listen(0, () => {})\n',
  'server.listen(0, "0.0.0.0")\n',
  'server.listen(0, "::")\n',
  'server.listen({ port: 0 })\n',
  'server.listen({ port: 0, host: "0.0.0.0" })\n',
]) {
  mutation(`plugin-listen red-team: blocks bypass ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/bypass-listen.ts', snippet);
  }, /plugin-listen:/);
}
mutation('plugin-listen red-team: allows ternary http/https outbound request and explicit loopback listen', (s) => {
  s.sourceFiles.set('packages/plugin/src/hostc/streams.ts', 'import http from "node:http"\nimport https from "node:https"\nconst req = (secure ? https : http).request({})\n');
  s.sourceFiles.set('packages/plugin/src/loopback-preview.ts', 'import { createServer } from "node:http"\nconst server = createServer()\nserver.listen(0, "127.0.0.1", () => {})\n');
  s.sourceFiles.set('packages/plugin/src/dsh-web-lan.ts', 'import { createServer } from "node:http"\nconst server = createServer()\nserver.listen({ host: address, port: 0 })\n');
});

for (const snippet of [
  'const m = "node:" + "fs"\nawait import(m)\n',
  'const m = "node:fs"\nrequire(m)\n',
  'eval("1 + 1")\n',
  'new Function("return 1")()\n',
  'Function("return 1")()\n',
  'process.getBuiltinModule("node:fs")\n',
  'import vm from "node:vm"\nexport { vm }\n',
  'import { createRequire } from "node:module"\n',
  'const re = /"/\nawait import(dynMod)\n',
]) {
  mutation(`escape red-team: blocks ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/escape.ts', snippet);
  }, /escape:/);
}
mutation('escape red-team: allows createRequire inside template literal string and allowlisted files', (s) => {
  s.sourceFiles.set('packages/plugin/src/native-rtc-helper.ts', 'const helper = `import { createRequire } from "node:module";`\nexport { helper }\n');
  s.sourceFiles.set('packages/plugin/src/harness-version.ts', 'import { createRequire } from "node:module"\nexport { createRequire }\n');
});

mutation('plugin-exec red-team: rejects child_process outside allowlist', (s) => {
  s.sourceFiles.set('packages/plugin/src/rogue-exec.ts', 'import { spawn } from "node:child_process"\nspawn("ls", [])\n');
}, /plugin-exec:/);
for (const snippet of [
  'import { exec } from "node:child_process"\nexec("ls")\n',
  'import { execSync } from "node:child_process"\nexecSync("ls")\n',
  'import { fork } from "node:child_process"\nfork("./a.js")\n',
  'import { spawn } from "node:child_process"\nspawn("ls", [], { shell: true })\n',
  'export { spawn } from "node:child_process"\n',
]) {
  mutation(`plugin-exec red-team: rejects shell/exec/fork even in allowlisted file ${JSON.stringify(snippet.slice(0, 48))}`, (s) => {
    s.sourceFiles.set('packages/plugin/src/workspace-git.ts', snippet);
  }, /plugin-exec:/);
}
mutation('plugin-exec red-team: allows argv-only spawn/execFile in allowlisted file and type-only anywhere', (s) => {
  s.sourceFiles.set('packages/plugin/src/workspace-git.ts', 'import { spawn } from "node:child_process"\nspawn("git", ["status"], { shell: false })\n');
  s.sourceFiles.set('packages/plugin/src/acp/adapters/cursor-process.ts', 'import type { ChildProcessWithoutNullStreams } from "node:child_process"\nexport type P = ChildProcessWithoutNullStreams\n');
});
mutation('isolation red-team: rejects child_process in apps/server', (s) => {
  s.sourceFiles.set('apps/server/src/server.ts', 'import { spawn } from "node:child_process"\nspawn("sh", [])\n');
}, /isolation:.*must not spawn subprocesses/);

// Isolated disposable Git indexes exercise real loading and CLI failure codes.
// No npm installation, commits, user Git config changes, or writes to the checkout.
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
  const files = [];
  for (const [path, data] of json) {
    put(root, path, `${JSON.stringify(data, null, 2)}\n`.replaceAll('\n', '\r\n'));
    files.push(path);
  }
  for (const directory of ['locale', 'packages/plugin/locale']) {
    for (const [name, bytes] of s.rootLocale) {
      const path = `${directory}/${name}`;
      put(root, path, bytes);
      files.push(path);
    }
  }
  for (const path of s.trackedFiles) {
    // Presence only: dummy native contents must not pretend to validate Xcode.
    put(root, path, 'fixture source\n');
    files.push(path);
  }
  for (const [path, content] of s.sourceFiles) {
    put(root, path, content);
    files.push(path);
  }
  git(root, 'init', '--quiet');
  git(root, 'add', '-f', '--', ...files);
  return root;
}
function cli(root, ...args) {
  return spawnSync(process.execPath, [checker, '--root', root, ...args], { env: repositoryGitEnvironment(), cwd: tmpdir(), encoding: 'utf8' });
}

void test('Git environment: clears repository locators without changing unrelated settings', () => {
  const input = { PATH: '/tools', GIT_INDEX_FILE: '/other/index', git_dir: '/other/.git', GIT_TRACE: '1' };
  assert.deepEqual(repositoryGitEnvironment(input), { PATH: '/tools', GIT_TRACE: '1' });
  assert.equal(input.GIT_INDEX_FILE, '/other/index');
});

void test('Git environment: fixtures and CLI cannot alter a caller-provided external index', (t) => {
  const caller = fixture(t);
  const index = join(caller, '.git', 'index');
  const before = readFileSync(index);
  const injected = {
    GIT_DIR: join(caller, '.git'),
    GIT_WORK_TREE: caller,
    GIT_COMMON_DIR: join(caller, '.git'),
    GIT_INDEX_FILE: index,
    GIT_OBJECT_DIRECTORY: join(caller, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(caller, '.git', 'objects'),
  };
  const prior = Object.fromEntries(Object.keys(injected).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, injected);
    const isolated = fixture(t);
    assert.deepEqual(checkRepository(isolated), []);
    assert.equal(cli(isolated).status, 0);
    assert.deepEqual(readFileSync(index), before);
    assert.ok(readFileSync(join(isolated, '.git', 'index')).length > 0);
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

void test('reader/CLI: specified root works from another cwd; CRLF JSON and nonlocale files are accepted', (t) => {
  const root = fixture(t);
  put(root, 'locale/notes.txt', 'not part of the locale contract');
  put(root, 'locale/README.md', 'not a translated README');
  put(root, 'locale/nested/ja.json', '{"locale":"ja"}\r\n');
  put(root, 'packages/plugin/locale/nested/ja.json', '{"locale":"ja"}\r\n');
  assert.deepEqual(checkRepository(root), []);
  assert.ok(Buffer.isBuffer(readRepository(root).rootLocale.get('en.json')));
  const result = cli(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Repository contracts passed/);
});

void test('reader: real file deletion, addition, empty JSON set and byte drift are detected', (t) => {
  const root = fixture(t);
  unlinkSync(join(root, 'locale/README.en.md'));
  assert.match(checkRepository(root).join('\n'), /missing locale\/README.en.md/);
  unlinkSync(join(root, 'packages/plugin/locale/README.en.md'));
  assert.deepEqual(checkRepository(root), []);
  put(root, 'locale/extra.json', '{}');
  assert.match(checkRepository(root).join('\n'), /missing packages\/plugin\/locale\/extra.json/);
  unlinkSync(join(root, 'locale/extra.json'));
  put(root, 'locale/en.json', Buffer.from([0xff]));
  put(root, 'packages/plugin/locale/en.json', Buffer.from([0xfe]));
  assert.match(checkRepository(root).join('\n'), /bytes differ for en.json/);
  unlinkSync(join(root, 'locale/en.json'));
  unlinkSync(join(root, 'packages/plugin/locale/en.json'));
  assert.match(checkRepository(root).join('\n'), /at least one JSON/);
});

void test('reader: forbidden artifacts are checked from Git index, not untracked disk contents', (t) => {
  const root = fixture(t);
  const path = 'node_modules/测试 package/index.js';
  put(root, path, 'not yet tracked');
  put(root, 'apps/server/data/untracked.json', '{}');
  put(root, 'locale/node_modules/ignored.json', '{}');
  assert.deepEqual(checkRepository(root), []);
  git(root, 'add', '-f', '--', path);
  assert.ok(readRepository(root).trackedFiles.includes(path));
  assert.match(checkRepository(root).join('\n'), /forbidden node_modules/);
  const result = cli(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /node_modules/);
});

void test('reader: unstaged deletion of tracked iOS source fails without inspecting native semantics', (t) => {
  const root = fixture(t);
  unlinkSync(join(root, hook));
  const errors = checkRepository(root);
  assert.match(errors.join('\n'), /required iOS source file is missing/);
  assert.ok(!errors.some((error) => error.includes('must be tracked')));
  assert.equal(cli(root).status, 1);
});

void test('reader/CLI: missing or malformed manifests and missing locale directories fail closed', (t) => {
  const root = fixture(t);
  put(root, 'package.json', '{');
  assert.throws(() => checkRepository(root), /Invalid JSON in package.json/);
  assert.equal(cli(root).status, 1);
  unlinkSync(join(root, 'package.json'));
  assert.throws(() => checkRepository(root), /Cannot read package.json/);
  put(root, 'package.json', '{}');
  rmSync(join(root, 'locale'), { recursive: true });
  assert.throws(() => checkRepository(root), /ENOENT/);
  assert.equal(cli(root).status, 1);
});

void test('CLI: bad arguments and a non-Git root cannot silently pass', (t) => {
  const root = temporaryRoot(t);
  const noGit = cli(root);
  assert.equal(noGit.status, 1, noGit.stderr);
  assert.match(noGit.stderr, /could not be read/);
  const badArgs = cli(root, '--unknown');
  assert.equal(badArgs.status, 2, badArgs.stderr);
  assert.match(badArgs.stderr, /Usage:/);
});
