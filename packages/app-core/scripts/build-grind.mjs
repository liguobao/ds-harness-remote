import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
const require = createRequire(import.meta.url)
const dir = dirname(require.resolve('dsh-grind/package.json'))
const read = file => readFile(resolve(dir, file), 'utf8')
const { version, homepage } = JSON.parse(await read('package.json'))
const repository = new URL(homepage)
if (repository.origin !== 'https://github.com') throw new Error('Invalid Grind repository')
const info = { version, developer: repository.pathname.split('/')[1], url: repository.origin + repository.pathname }
const { outputFiles } = await build({
  entryPoints: [resolve(import.meta.dirname, 'grind-client.jsx')],
  bundle: true, write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' },
})
const notices = await Promise.all(['LICENSE', 'NOTICE', 'licenses/CC-BY-NC-SA-4.0.txt', 'lib/katex.LICENSE', 'lib/react.LICENSE', 'lib/csdiy.LICENSE'].map(read))
const script = outputFiles[0].text + '\n' + await read('lib/client.js')
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">
<style>html,body,#root{height:100%;margin:0;overflow:hidden;font:15px system-ui,sans-serif}*{box-sizing:border-box}
/* Leave out desktop-only actions that have no Remote capability. */
.dt2-papers,.dt2-kind:has(input[value="paper"]),.dt2-chat-col,
[data-dt2-action="voice"],[data-dt2-action="model"],[data-dt2-action="show-chat"],
[data-dt2-action="give-course"],[data-dt2-action="toggle-chat"],[data-dt2-action="remove"],[data-dt2-action="restore"],
[data-dt2-book-choice]:not([data-dt2-book-choice="2"]):not([data-dt2-book-choice="1"]){display:none!important}
@media(max-width:600px){
  .dt2-releases{display:none!important}
  .dt2-home-body{padding-top:8px!important}
  .dt2-wb-bar:has(.dt2-btn-lg) .dt2-wb-main{grid-column:1/-1;grid-row:1;flex-wrap:wrap}
  .dt2-wb-bar:has(.dt2-btn-lg) .dt2-wb-side{grid-column:-2/-1}
  [data-dt2-book-choice] > :first-child{display:none}
}
</style>
<div id="root"></div><script>${script.replace(/<\/script/gi, '<\\/script')}
</script>`
const out = resolve(import.meta.dirname, '../src/generated')
await mkdir(out, { recursive: true })
await writeFile(resolve(out, 'grind-html.ts'), '// Generated from dsh-grind.\nexport const grindInfo = ' + JSON.stringify(info) + '\nexport const grindHtml = ' + JSON.stringify(html) + '\nexport const grindNotices = ' + JSON.stringify(notices.join('\n')) + '\n')
