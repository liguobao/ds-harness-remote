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
// The packaged desktop client ships its own Chinese and English copy.
const client = (await read('lib/client.js'))
  .replaceAll('电脑自带', '手机自带')
  .replaceAll('On this computer (free)', 'On this device (free)')
  .replaceAll('资料只存在这台电脑上。', '资料会传到已连接的电脑上。')
  .replaceAll('Your files stay on this computer.', 'Files are sent to the connected computer.')
  .replaceAll('拍的照片，文件夹也行，可以直接拖进来', '照片，单份最多 32 MiB')
  .replaceAll('photos or a whole folder. You can also drop them here', 'photos. Up to 32 MiB per upload')
const script = outputFiles[0].text + '\n' + client
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">
<style>html,body,#root{height:100%;margin:0;overflow:hidden;font:15px system-ui,sans-serif}*{box-sizing:border-box}
/* Leave out desktop-only actions that have no Remote capability. */
.dt2-chat-col,.dt2-obsidian-put,.dt2-kept > button:last-child,
[data-dt2-tts="dialog"] .dt2-tabs,[data-dt2-tts="dialog"] .dt2-tabs ~ *,[data-dt2-tts="fix-voice-dsh"],
[data-dt2-action="put-folder"],[data-dt2-action="web-open"],[data-dt2-action="erase"],
[data-dt2-book-choice="3"],[data-dt2-book-choice="4"]{display:none!important}
@media(max-width:600px){
  .dt2-bar-right{gap:2px!important}
  .dt2-bar-right button{padding-inline:6px!important}
  .dt2-about-open{margin-bottom:4px!important;justify-content:flex-start!important;gap:2px!important}
  .dt2-model-open{max-width:44vw!important}
  .dt2-releases{display:none!important}
  .dt2-home-body{padding-top:8px!important}
  .dt2-wb-bar:has(.dt2-btn-lg) .dt2-wb-main{grid-column:1/-1;grid-row:1;flex-wrap:wrap}
  .dt2-wb-bar:has(.dt2-btn-lg) .dt2-wb-side{grid-column:-2/-1}
  [data-dt2-book-choice] > :first-child{display:none}
  .dt2-set-dialog{max-width:96vw!important}
}
</style>
<div id="root"></div><script>${script.replace(/<\/script/gi, '<\\/script')}
</script>`
const out = resolve(import.meta.dirname, '../src/generated')
await mkdir(out, { recursive: true })
await writeFile(resolve(out, 'grind-html.ts'), '// Generated from dsh-grind.\nexport const grindInfo = ' + JSON.stringify(info) + '\nexport const grindHtml = ' + JSON.stringify(html) + '\nexport const grindNotices = ' + JSON.stringify(notices.join('\n')) + '\n')
