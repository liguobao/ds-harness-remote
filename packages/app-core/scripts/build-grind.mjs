import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
const require = createRequire(import.meta.url)
const dir = dirname(require.resolve('dsh-grind/package.json'))
const read = file => readFile(resolve(dir, file), 'utf8')
// Grind detects the host's KaTeX stylesheet before choosing HTML or native MathML.
// Use its own KaTeX dependency and inline only WOFF2 for the offline WebView.
const katexPath = createRequire(resolve(dir, 'package.json')).resolve('katex/dist/katex.min.css')
const katexCss = (await readFile(katexPath, 'utf8')).replace(/src:url\((fonts\/[\w-]+\.woff2)\)[^;}]+/g, (_, file) =>
  `src:url(data:font/woff2;base64,${readFileSync(resolve(dirname(katexPath), file)).toString('base64')}) format("woff2")`)
if (katexCss.includes('url(fonts/')) throw new Error('Check Grind KaTeX font embedding')
const { version, homepage } = JSON.parse(await read('package.json'))
const repository = new URL(homepage)
if (repository.origin !== 'https://github.com') throw new Error('Invalid Grind repository')
const info = { version, credit: `Power by ${repository.pathname.slice(1)}`, developer: repository.pathname.split('/')[1], url: repository.origin + repository.pathname }
const { outputFiles } = await build({
  entryPoints: [resolve(import.meta.dirname, 'grind-client.jsx')],
  bundle: true, write: false, minify: true, define: { 'globalThis.grindCredit': JSON.stringify(info.credit), 'process.env.NODE_ENV': '"production"' },
})
const notices = await Promise.all(['LICENSE', 'NOTICE', 'licenses/CC-BY-NC-SA-4.0.txt', 'lib/katex.LICENSE', 'lib/react.LICENSE', 'lib/csdiy.LICENSE'].map(read))
// The packaged desktop client ships its own Chinese and English copy.
const client = (await read('lib/client.js'))
  .replace('dt2-about-title`,children:[`DSH-Grind`', 'dt2-about-title`,children:[`DSH Grind`')
  .replaceAll('电脑自带', '手机自带')
  .replaceAll('On this computer (free)', 'On this device (free)')
  .replaceAll('资料只存在这台电脑上。', '资料会传到已连接的电脑上。')
  .replaceAll('Your files stay on this computer.', 'Files are sent to the connected computer.')
  .replaceAll('拍的照片，文件夹也行，可以直接拖进来', '照片\\n单份最多 32\u00a0MiB')
  .replaceAll('photos or a whole folder. You can also drop them here', 'photos.\\nUp to 32\u00a0MiB per upload')
// Reuse the very same pronunciation transform as speak(), even when the
// upstream minifier renames it. Reject ambiguous or changed factory shapes.
const voiceFactory = 'return{silent:!1,speak('
const transforms = [...client.matchAll(/return\{silent:!1,speak\((\w+),\{rate:\w+,from:(\w+)=0,[^}]+\}\)\{let \w+=(\w+)\?(\w+)\(\1\.slice\(\2\)\):\1\.slice\(\2\)/g)]
if (client.split(voiceFactory).length !== 2 || transforms.length !== 1) throw new Error('Check Grind system voice adapter')
const [, , , normalize, pronounce] = transforms[0]
const adapted = client.replace(voiceFactory, `return{silent:!1,prepare:lines=>globalThis.speechSynthesis?.grindPrepare?.(${normalize}?lines.map(line=>${pronounce}(line)):lines),speak(`)
// Scope the storage facade to the published client, never enable WebView DOM storage.
const script = outputFiles[0].text + '\n;((localStorage)=>{\n' + adapted + '\n})(window.grindStorage)'
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">
<style>${katexCss}
html,body,#root{height:100%;margin:0;overflow:hidden;font:15px system-ui,sans-serif}*{box-sizing:border-box}
/* Leave out desktop-only actions that have no Remote capability. */
.dt2-chat-col,.dt2-obsidian-put,.dt2-kept > button:last-child,
[data-dt2-tts="dialog"] .dt2-tabs,[data-dt2-tts="dialog"] .dt2-tabs ~ *,[data-dt2-tts="fix-voice-dsh"],
[data-dt2-action="put-folder"],[data-dt2-action="put-workspace"],[data-dt2-action="web-open"],[data-dt2-action="erase"],
[data-dt2-book-choice="3"],[data-dt2-book-choice="4"]{display:none!important}
@supports (-webkit-touch-callout:none){input,textarea,select{font-size:16px!important}}
/* Mobile hides the adjacent remove control, so the file is a standalone button. */
.dt2-papers-kept .dt2-kept{max-width:100%;min-width:0;box-shadow:none}
.dt2-papers-kept .dt2-kept > button[data-dt2-kept]{
  display:flex;align-items:center;gap:5px;min-width:0;min-height:36px;padding:5px 9px;
  position:relative;isolation:isolate;color:var(--dt2-accent-ink);
  font-size:12px;line-height:1.4;font-weight:500;overflow-wrap:anywhere;text-align:left}
/* Inset only the fill, keeping the full 36px touch target. */
.dt2-kept > button[data-dt2-kept]::after{
  content:"";position:absolute;inset:4px 0;z-index:-1;border-radius:8px;background:var(--dt2-tint)}
.dt2-kept > button[data-dt2-kept]::before{
  content:"";flex:none;width:14px;height:14px;background:currentColor;
  -webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5'/%3E%3C/svg%3E") center/contain no-repeat}
.dt2-papers-kept .dt2-kept > button[data-dt2-kept]:active::after{background:var(--dt2-tint-2)}
/* Native navigation replaces only the title row. Keep the lesson tabs and share popup. */
header.dt2-bar[data-native-bar]{display:block;min-height:0;padding:0;border:0}
header[data-native-bar] > .dt2-bar-left,header[data-native-bar] > .dt2-bar-right > button,
header[data-native-bar] .dt2-give > button{display:none}
header[data-native-bar] > .dt2-seg{display:grid;margin:4px 14px 8px}
header[data-native-bar] .dt2-give > .dt2-menu{position:fixed;right:14px;top:6px;max-width:calc(100vw - 28px);z-index:20}
/* Touch WebViews draw a rectangular tap flash and may retain desktop :hover after release. */
@media (hover:none), (pointer:coarse) {
  /* The isolated document includes dialogs mounted outside #root. Leave canvas gestures alone. */
  :where(button,a[href],summary,label,select,input,[role=button],[role=radio],[role=tab],[role=menuitem],[role=option]){
    -webkit-tap-highlight-color:transparent}
  :where(button,a[href],summary){touch-action:manipulation}
  :where(button,a[href],summary,[role=button],[role=radio],[role=tab],[role=menuitem],[role=option]):active:not(
    :disabled,[aria-disabled=true],.dt2-choice,.dt2-btn-accent,.dt2-wb-round,.dt2-seg-item,:has(button:active)){opacity:.72}
  .dt2-seg .dt2-seg-item:active:not(:disabled,[aria-disabled=true],:has(input:disabled)){background:var(--dt2-tint-2)}
  .dt2-btn.dt2-btn-quiet:hover:not(:active,:disabled,[aria-pressed=true],[aria-expanded=true],[data-hint]){
    background:transparent;color:var(--dt2-muted)}
  .dt2-btn.dt2-btn-accent:hover:not(:active,:disabled){background:var(--dt2-fill)}
  .dt2-btn.dt2-btn-quiet:active:enabled{background:var(--dt2-press)}
  .dt2-btn.dt2-btn-accent:active:enabled{background:var(--dt2-fill-hover)}
  button.dt2-choice:enabled:active:not([aria-pressed=true]){
    background:var(--dt2-tint-2);box-shadow:inset 0 0 0 1px var(--dt2-accent);transform:none;transition-duration:60ms}
  button.dt2-choice:enabled:active:not([aria-pressed=true]) .dt2-choice-key{
    color:var(--dt2-accent-ink);box-shadow:none}
  .dt2-wb-dock .dt2-wb-bar .dt2-wb-main > .dt2-wb-round:not(:disabled):not([data-synthesizing]){
    background:var(--dt2-accent);color:white;box-shadow:none}
  .dt2-wb-dock .dt2-wb-bar .dt2-wb-main > .dt2-wb-round:active:not(:disabled):not([data-synthesizing]){
    background:var(--dt2-fill-hover);transform:scale(.94)}
  .dt2-wb-dock .dt2-wb-bar .dt2-btn-quiet:is([aria-label],.dt2-btn-icon):not(:disabled){
    border-radius:50%;transition:background-color 100ms,color 100ms,transform 100ms}
  .dt2-wb-dock .dt2-wb-bar .dt2-btn-quiet:hover:not(:active):not(:disabled):not([aria-pressed=true]):not([aria-expanded=true]):not([data-hint]){
    background:transparent;color:var(--dt2-muted)}
  .dt2-wb-dock .dt2-wb-bar .dt2-btn-quiet:active:not(:disabled){
    color:var(--dt2-accent-ink);background:var(--dt2-tint-2);transform:scale(.94)}
}
.dt2-home-credit,.dt2-about .dt2-about-credit{text-wrap:balance;line-height:1.7}
.dt2-home-credit .grind-repository{
  display:block;margin:auto;padding:0 6px;min-height:44px;border:0;background:none;
  color:var(--dt2-accent-ink);font:inherit;text-decoration:underline;text-underline-offset:3px;
  cursor:pointer;overflow-wrap:anywhere
}
.dt2-credit-line{display:block}
.dt2-credit-line > span{display:inline-block;white-space:nowrap}
@media(min-width:360px){.dt2-credit-line > span::before{content:"· "}}
.dt2-papers-put > small{white-space:pre-line;text-wrap:balance}
@media(max-width:600px){
  /* Keep short labels together. Wider tables scroll inside their figure, never the board. */
  .dt2-slip:has(> table){padding-inline:12px;min-width:0;overflow-x:auto}
  .dt2-slip > table :is(th,td){min-width:3.6em;overflow-wrap:break-word}
  .dt2-wb-versus:has(> table){padding:6px 12px;overflow-x:auto}
  .dt2-wb-versus > table :is(th,td){padding-inline:0 9px}
  .dt2-wb-versus > table tr > :is(th,td) + :is(th,td){padding-inline:9px 0}
  .dt2-ol-scroll > table.dt2-ol-table{min-width:360px}
  .dt2-wb-versus > table,.dt2-slip > table,.dt2-wb-table[data-style="table"] > table{
    font:14px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums}
  .dt2-slip > table :is(th,td),.dt2-wb-table[data-style="table"] > table :is(th,td){
    padding:8px clamp(4px,1.6vw,8px);vertical-align:middle;line-height:1.45}
  .dt2-slip > table th,.dt2-wb-table[data-style="table"] > table th{
    background:var(--dt2-tint);color:var(--dt2-accent-ink);border-bottom:1px solid var(--dt2-tint-line);font-weight:600}
  .dt2-slip > table th,.dt2-wb-table[data-style="table"] th{text-wrap:balance}
  /* Dense number grids keep one column per candidate, including two-character labels. */
  :is(.dt2-slip,.dt2-wb-table[data-style="table"]) > table:has(th:nth-child(6)) tr > :is(th,td){
    min-width:2.5em;padding:7px 2px;font-size:13px;text-align:center}
  .dt2-wb-table[data-style="table"] th:first-child{border-top-left-radius:12px}
  .dt2-wb-table[data-style="table"] th:last-child{border-top-right-radius:12px}
  .dt2-wb-table[data-style="table"] :is([data-brief],[data-brief] .dt2-rich-text){white-space:nowrap}
  .dt2-wb-table[data-style="table"] :is(th,td):not([data-brief]){min-width:6em}

  .dt2-seg > .dt2-seg-item,.dt2-quiz-steps > button.dt2-btn,button.dt2-sel-opt,.dt2-sel > button.dt2-sel-btn,
  .dt2-sel[data-compact] > button.dt2-sel-btn{min-height:38px}
  .dt2-about-open:has(.dt2-model-open){
    display:grid;grid-template-columns:repeat(2,minmax(0,1fr)) 42px;width:100%;margin-bottom:4px;gap:4px}
  .dt2-about-open > button.dt2-btn{min-height:42px;padding-inline:5px;gap:5px}
  .dt2-about-open > [data-dt2-action="new-version"]{grid-column:1/-1}
  .dt2-about-open > button[data-dt2-action="about"],.dt2-notes-tools > button[data-dt2-action="copy-notes"]{
    width:42px;font-size:0;gap:0;padding:0}
  .dt2-notes .dt2-notes-tools{gap:4px;padding:5px;width:100%;border-radius:14px}
  .dt2-notes-tools > .dt2-btn:not([data-dt2-action="copy-notes"]){
    flex:1 1 auto;min-width:0;min-height:40px;padding:4px 6px;gap:4px;white-space:normal}
  .dt2-notes-tools > button[data-dt2-action="copy-notes"]{min-height:40px}
  :is(.dt2-set-head,.dt2-about-body > header) > button.dt2-btn-icon{width:44px;height:44px;border-radius:50%}
  :is(.dt2-set-head,.dt2-about-body > header,.dt2-about-open,.dt2-notes-tools) > button.dt2-btn > svg{
    width:19px;height:19px}
  .dt2-about-body > header h2{font-size:17px}
  .dt2-set-dialog .dt2-set-body{gap:12px;padding:12px 20px 20px}
  .dt2-set-dialog .dt2-set-head{margin-right:-10px}
  .dt2-set-dialog .dt2-set-head h2{font-size:17px}
  .dt2-set-dialog .dt2-tray,.dt2-set-dialog .dt2-tray-in{padding:0;background:transparent;box-shadow:none}
  .dt2-set-dialog .dt2-tray-in{gap:10px}
  .dt2-set-dialog .dt2-set-note{font-size:13px}
  .dt2-set-dialog .dt2-sel > button.dt2-sel-btn{
    min-height:44px;border:1px solid transparent;border-radius:12px;background:var(--dt2-hover);font-size:15px;box-shadow:none}
  .dt2-set-dialog .dt2-sel[data-open] > button.dt2-sel-btn{
    background:var(--dt2-tint);border-color:var(--dt2-accent)}
  .dt2-set-dialog .dt2-model .dt2-sel-btn{padding-block:9px}
  .dt2-set-dialog .dt2-model .dt2-sel-val,.dt2-set-dialog .dt2-sel-opt-text b{
    white-space:normal;overflow-wrap:anywhere;text-wrap:balance}
  .dt2-set-dialog .dt2-sel-arrow > svg{width:17px;height:17px}
  .dt2-set-dialog .dt2-set-pick > button.dt2-btn-icon{
    width:44px;height:44px;border-radius:12px;color:var(--dt2-accent-ink);background:var(--dt2-tint-2)}
  .dt2-set-dialog .dt2-set-pick > button.dt2-btn-icon > svg{width:21px;height:21px}
  .dt2-set-dialog .dt2-set-pick > button.dt2-btn-icon:is(:active,[aria-pressed=true]){
    color:var(--dt2-on-fill);background:var(--dt2-fill)}
  .dt2-set-dialog .dt2-sel-opt{min-height:44px;font-size:14px;padding-inline:10px}
  .dt2-set-dialog button.dt2-sel-opt[aria-selected=true]:enabled{background:var(--dt2-tint-2);color:var(--dt2-accent-ink)}
  .dt2-set-dialog .dt2-sel-grp-label{font-size:12px;color:var(--dt2-muted);padding:7px 10px 4px}
  .dt2-releases{display:none!important}
  .dt2-home-body{padding-top:8px!important}
  .dt2-wb-dock .dt2-wb-bar{--transport-gap:clamp(6px,calc((100vw - 280px) / 7),18px);
    --hit:clamp(34px,calc((100vw - 92px - 2 * var(--transport-gap)) / 6),44px);gap:0;margin-top:6px}
  .dt2-wb-bar :is(.dt2-wb-where,.dt2-wb-side,.dt2-wb-main,.dt2-wb-tune) > button:is([aria-label],.dt2-btn-icon):not(.dt2-btn-lg):not(.dt2-wb-round){
    min-height:var(--hit);width:var(--hit);padding:0;flex-shrink:0}
  .dt2-wb-bar :is(.dt2-wb-where,.dt2-wb-side,.dt2-wb-main,.dt2-wb-tune) > button[data-dt2-wb-act]:not(.dt2-btn-lg) > svg{width:23px;height:23px;flex:none}
  .dt2-wb-bar .dt2-wb-main > .dt2-wb-round{width:50px;height:50px;border-radius:50%;color:white;background:var(--dt2-accent);padding:0}
  .dt2-wb-dock .dt2-wb-bar .dt2-wb-main > .dt2-wb-round[data-dt2-wb-act] > svg{width:29px;height:29px}
  .dt2-wb-dock .dt2-wb-bar .dt2-wb-main > .dt2-btn-icon[data-dt2-wb-act] > svg{width:28px;height:28px}
  .dt2-wb-bar:has(.dt2-wb-round){grid-template-columns:var(--hit) 1fr auto 1fr var(--hit);align-items:center}
  .dt2-wb-bar:has(.dt2-wb-round) > .dt2-wb-side{display:contents}
  .dt2-wb-bar:has(.dt2-wb-round) > *,.dt2-wb-bar:has(.dt2-wb-round) > .dt2-wb-side > *{grid-row:1}
  .dt2-wb-bar:has(.dt2-wb-round) .dt2-wb-where{grid-column:1}
  .dt2-wb-bar:has(.dt2-wb-round) [data-dt2-wb-act="circle"]{grid-column:2}
  .dt2-wb-bar:has(.dt2-wb-round) > .dt2-wb-main{grid-column:3;gap:var(--transport-gap)}
  .dt2-wb-bar:has(.dt2-wb-round) [data-dt2-wb-act="interrupt"]{grid-column:4;justify-self:end}
  .dt2-wb-bar:has(.dt2-wb-round) .dt2-wb-tune{grid-column:5}
  /* Review prompts occupy their own row above the five transport columns. */
  .dt2-wb-dock .dt2-wb-bar:has(.dt2-wb-quick):has(.dt2-wb-round){
    grid-template-columns:var(--hit) 1fr auto 1fr var(--hit);row-gap:6px}
  .dt2-wb-bar:has(.dt2-wb-quick):has(.dt2-wb-round) > .dt2-wb-main,
  .dt2-wb-bar:has(.dt2-wb-quick):has(.dt2-wb-round) > .dt2-wb-side > *{grid-row:2}
  .dt2-wb-bar:has(.dt2-wb-quick) .dt2-wb-note-open{grid-area:2 / 1}
  .dt2-wb-bar .dt2-wb-quick{flex-basis:100%;justify-content:center}
  .dt2-wb-bar .dt2-wb-quick > .dt2-chip{min-height:36px}
  /* Without transport controls, spread the available tools across a single row. */
  .dt2-wb-dock .dt2-wb-bar:not(:has(.dt2-wb-round)){
    display:flex;flex-wrap:wrap;justify-content:space-around;align-items:center;row-gap:6px}
  .dt2-wb-bar:not(:has(.dt2-wb-round)) > :is(.dt2-wb-where,.dt2-wb-side){display:contents}
  .dt2-wb-bar:not(:has(.dt2-wb-round)) > .dt2-wb-main{order:-1;flex:1 0 100%;flex-wrap:wrap}
  .dt2-wb-bar > .dt2-wb-main:empty{display:none}
  .dt2-wb-bar .dt2-wb-main > .dt2-btn-lg:only-child{width:100%;box-shadow:none;border-radius:12px}
  .dt2-wb-dock .dt2-wb-tune{position:static}
  .dt2-wb-dock .dt2-wb-tune .dt2-wb-pop{right:0;bottom:62px;width:100%;max-width:none;max-height:calc(100dvh - 150px)}
  .dt2-wb-pop :is(.dt2-wb-voice > .dt2-btn,.dt2-wb-rates > .dt2-btn){min-height:38px}
  .dt2-wb-pop .dt2-wb-voice > .dt2-btn-icon{width:38px;padding:0}
  .dt2-wb-pop .dt2-wb-rates{gap:0;padding:3px;border-radius:12px;background:var(--dt2-hover)}
  .dt2-wb-pop .dt2-wb-rates > .dt2-btn[aria-pressed=true]{border-radius:9px;background:var(--dt2-raised);color:var(--dt2-text);
    box-shadow:0 0 0 .5px var(--dt2-line),0 2px 6px rgba(31,53,110,.12)}
  .dt2-mobile-effort{margin:8px 0 10px;font-size:13px;color:var(--dt2-text)}
  .dt2-mobile-effort > :first-child{display:flex;justify-content:space-between;align-items:center;margin:0 3px 5px}
  .dt2-mobile-effort small{font-size:12px;color:var(--dt2-muted)}
  .dt2-effort-options{display:flex;flex-wrap:wrap;padding:3px;border-radius:12px;background:var(--dt2-hover)}
  .dt2-effort-options label{position:relative;flex:1 0 auto;min-width:42px;max-width:100%}
  .dt2-effort-options input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;-webkit-tap-highlight-color:transparent}
  .dt2-effort-options span{display:flex;justify-content:center;align-items:center;min-height:40px;padding:0 6px;border-radius:9px;overflow-wrap:anywhere}
  .dt2-effort-options input:checked + span{background:var(--dt2-raised);font-weight:600;color:var(--dt2-accent-ink);
    box-shadow:0 0 0 .5px var(--dt2-line),0 2px 6px rgba(31,53,110,.12)}
  .dt2-effort-options input:active:enabled + span{background:var(--dt2-tint-2)}
  .dt2-effort-options input:focus-visible + span{outline:2px solid var(--dt2-accent-ink);outline-offset:-2px}
  .dt2-effort-options input:disabled + span{opacity:.55}
  .dt2-wb-dock .dt2-wb-raise > .dt2-wb-ways{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:8px 0}
  .dt2-wb-raise .dt2-wb-ways > .dt2-chip{justify-content:center;min-height:36px;padding:4px;white-space:normal;
    border-radius:10px;background:var(--dt2-hover);color:var(--dt2-text);font-size:13px;line-height:1.3}
  .dt2-wb-raise .dt2-wb-ways > .dt2-wb-circle{color:var(--dt2-accent-ink);background:var(--dt2-tint-2)}
  .dt2-wb-raise .dt2-wb-ways > .dt2-wb-doubt{grid-column:1/-1;background:transparent;color:var(--dt2-coral-ink)}
  .dt2-wb-dock .dt2-answer-row > .dt2-btn-icon{width:40px;min-height:40px;border-radius:12px}
  .dt2-wb-dock .dt2-sym-keys{grid-template-columns:repeat(5,minmax(0,1fr))}
  .dt2-wb-dock .dt2-sym-key{min-height:40px;background:var(--dt2-hover);box-shadow:none}
  .dt2-wb-dock :is(.dt2-chip,.dt2-sym-key):active:not(:disabled){background:var(--dt2-tint-2);color:var(--dt2-accent-ink)}
  [data-dt2-book-choice] > :first-child{display:none}
  .dt2-set-dialog{max-width:96vw!important}
}
</style>
<div id="root"></div><script>${script.replace(/<\/script/gi, '<\\/script')}
</script>`
const out = resolve(import.meta.dirname, '../src/generated')
await mkdir(out, { recursive: true })
await writeFile(resolve(out, 'grind-html.ts'), '// Generated from dsh-grind.\nexport const grindInfo = ' + JSON.stringify(info) + '\nexport const grindHtml = ' + JSON.stringify(html) + '\nexport const grindNotices = ' + JSON.stringify(notices.join('\n')) + '\n')
