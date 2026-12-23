import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = join(root, 'dist')
const expectedDistEntries = new Set(['index.js', 'index.js.map', 'client.js', 'client.github.js'])

async function buildBundle(options) {
  const result = await build({ ...options, write: false })
  for (const file of result.outputFiles) {
    // esbuild includes physical dependency locations in module headers and
    // CommonJS wrapper keys (used only to find the module's initializer).
    // Keep committed JS identical across pnpm isolated and hoisted installs;
    // source maps retain the actual paths used by this build for debugging.
    const content = file.path.endsWith('.js')
      ? file.text
        .replace(/^([ \t]*\/\/ )(?:.*\/)?node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(.+)$/gm, '$1node_modules/$2')
        .replace(/^([ \t]*")(?:[^"\r\n]*\/)?node_modules\/(?:\.pnpm\/[^/"\r\n]+\/node_modules\/)?([^"\r\n]+)("\([^\r\n)]*\) \{)$/gm, '$1node_modules/$2$3')
        // esbuild derives source module comments from the process cwd. Keep
        // the committed GitHub bundle stable when CI builds from the repo
        // root while local package builds run from packages/plugin.
        .replace(/^([ \t]*(?:\/\/ |"))src\//gm, '$1packages/plugin/src/')
        .replace(/^([ \t]*\/\/ )\.\.\/(protocol|client-core|crypto|p2p|webrtc)\//gm, '$1packages/$2/')
      : file.contents
    await mkdir(dirname(file.path), { recursive: true })
    await writeFile(file.path, content)
  }
}

await buildBundle({
  entryPoints: [join(root, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  sourcemap: true,
  outfile: join(root, 'dist/index.js'),
  // Inline werift so Desktop's generation validator never walks its `buffer`
  // dependency (Node resolves that name to a builtin id rather than a path).
  // Inline every runtime dependency: the Host entry must be importable from an
  // installation that carries only the bundle files (local-path, unpacked
  // GitHub and generation installs may omit the package's runtime
  // dependencies). A missing `ws` used to abort plugin load with
  // ERR_MODULE_NOT_FOUND, and a missing config schema library failed right
  // after it. The official Connection package stays external because the Host
  // composition must supply that one shared peer instance; `@roamhq/wrtc` stays
  // an optional native load.
  external: ['@deepseek-ai/dsh-client-connection', '@roamhq/wrtc'],
  // Inlined CommonJS dependencies require Node builtins lazily. A lexical
  // require keeps esbuild's __require working in pure ESM without a global shim.
  banner: {
    js: 'import { createRequire as __dshCreateRequire } from "node:module";\nconst require = __dshCreateRequire(import.meta.url);',
  },
})

// The remote page supplies React through its module loader, not a global or a second runtime.
const { outputFiles: switchFiles } = await build({
  absWorkingDir: root,
  entryPoints: ['@deepseek-ai/dsh-client-ui-primitives/src/client/Switch.tsx'],
  bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'primitives',
  outfile: 'switch.js', minifyWhitespace: true, minifySyntax: true,
})
const switchScript = switchFiles.find(file => file.path.endsWith('.js')).text
const switchStyles = switchFiles.find(file => file.path.endsWith('.css')).text

for (const [moduleId, outfile] of [
  ['ds-harness-remote', 'client.js'],
  ['ds-harness-remote', 'client.github.js'],
]) {
  await buildBundle({
    entryPoints: [join(root, 'src/client.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    inject: [join(root, 'src/client/page-globals.ts')],
    banner: { js: `(() => { function createRemoteSwitch(React) { ${switchScript}\nreturn primitives.Switch }` },
    footer: { js: '})();' },
    minifySyntax: true,
    define: {
      DSH_REMOTE_SWITCH_STYLE: JSON.stringify(switchStyles),
      DSH_REMOTE_CLIENT_MODULE_ID: JSON.stringify(moduleId),
    },
    outfile: join(root, 'dist', outfile),
  })
}

// Clean up any stale tsc outputs or retired modules left in dist/ from prior builds.
const distEntries = await readdir(distDir)
await Promise.all(
  distEntries
    .filter(entry => !expectedDistEntries.has(entry))
    .map(entry => rm(join(distDir, entry), { recursive: true, force: true })),
)
