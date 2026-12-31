import React from 'react'
import * as dom from 'react-dom'
import * as jsx from 'react/jsx-runtime'
import { createRoot } from 'react-dom/client'

const send = message => window.ReactNativeWebView.postMessage(JSON.stringify(message))
// Only the board settings may cross the document boundary. Never persist
// course content, drafts, history, or arbitrary keys from the packaged client.
const boardKey = 'dsh-diagnostic-tutor:board'
let boardSettings = null
window.grindStorage = {
  getItem: key => key === boardKey ? boardSettings : null,
  setItem(key, value) {
    if (key !== boardKey || typeof value !== 'string' || value.length > 2048) return
    boardSettings = value
    send({ preferences: JSON.parse(value) })
  },
  removeItem(key) {
    if (key === boardKey) { boardSettings = null; send({ preferences: null }) }
  },
}
const pending = new Map()
let sequence = 0
window.grindReply = (id, status, json) => pending.get(id)?.(new Response(JSON.stringify(json), {
  status, headers: { 'content-type': 'application/json' },
}))
window.fetch = async (path, init = {}) => {
  if (typeof path !== 'string' || !path.startsWith('/diagnostic-tutor/')) throw Error('Unsupported request')
  const [operation, search] = path.slice('/diagnostic-tutor/'.length).split('?')
  const method = init.method ?? 'GET'
  if (method === 'POST' && init.body instanceof Blob && (operation === 'book/add' || operation === 'book/photos')) {
    return upload(operation, search, init.body, init.signal)
  }
  const body = method === 'GET' ? { method, operation, query: Object.fromEntries(new URLSearchParams(search)) }
    : { method, operation, payload: JSON.parse(init.body) }
  const exporting = ['course/share', 'share/lesson', 'share/notes'].includes(operation)
  const reply = await call(body, exporting ? undefined : init.signal)
  if (reply.ok && operation === 'voice/speak') {
    const { audio, mime } = await reply.json()
    return new Response(Uint8Array.from(atob(audio), char => char.charCodeAt(0)), { headers: { 'content-type': mime } })
  }
  if (reply.ok && operation === 'voice/state') {
    const state = await reply.json()
    // Desktop management tabs are hidden. Their mounted components still expect these fields.
    if (state.gptsovits) Object.assign(state.gptsovits, { installDir: '', defaultInstallDir: '', status: { phase: 'uninstalled', logs: [] } })
    return new Response(JSON.stringify(state))
  }
  return reply
}

function call(body, signal) {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const finish = () => {
      pending.delete(id)
      signal?.removeEventListener('abort', abort)
    }
    const abort = () => { finish(); reject(new DOMException('Cancelled', 'AbortError')) }
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    pending.set(id, response => { finish(); resolve(response) })
    send({ id, body })
  })
}

// The native picker saves the validated course response before resolving the RPC.
// Suppress the desktop client's second download of the same file.
const anchorClick = HTMLAnchorElement.prototype.click
HTMLAnchorElement.prototype.click = function () {
  if (this.href.startsWith('blob:') && /\.(json|html)$/i.test(this.download)) return
  return anchorClick.call(this)
}

async function upload(operation, search, blob, signal) {
  const params = new URLSearchParams(search)
  const name = params.get('name')
  const sizes = operation === 'book/photos' ? params.get('sizes').split(',').map(Number) : undefined
  const size = blob.size
  if (!size || size > 32 * 1024 * 1024) return new Response(JSON.stringify({ ok: false, error: { code: 'too-big' } }), { status: 422 })
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
  const step = 768 * 1024
  for (let offset = 0; offset < size; offset += step) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(reader.error)
      reader.onload = () => resolve(reader.result.split(',')[1])
      reader.readAsDataURL(blob.slice(offset, offset + step))
    })
    const reply = await call({ method: 'POST', operation: 'book/chunk', payload: { id, name, size, sizes, offset, data } }, signal)
    if (!reply.ok || offset + step >= size) return reply
    if (!(await reply.json()).pending) throw Error('Unexpected upload response')
  }
}

// Adapt the published tutor's picker while keeping its model choices and preference handlers.
function MobileEffort(props) {
  const group = React.useId()
  const [heading, select] = React.Children.toArray(props.children)
  if (select?.type !== 'select' || !heading?.props) return jsx.jsxs('label', props)
  const { value, disabled, onFocus, onChange, children } = select.props
  const options = React.Children.toArray(children)
  if (!options.length || options.some(option => option.type !== 'option')) return jsx.jsxs('label', props)
  const zh = /推理/.test(heading.props.children)
  const names = new Map(Object.entries({ minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' }))
  const localize = name => zh ? names.get(name.toLowerCase()) ?? name : name
  const current = String(options[0].props.children).match(/[（(](.+)[）)]$/)?.[1]
  return <div className="dt2-mobile-effort" role="radiogroup" aria-label={heading.props.children}>
    <div>{heading}<small>{zh ? '仅影响课堂提问' : 'Questions only'}</small></div>
    <div className="dt2-effort-options">
      {options.map(({ props: option }) => {
        const follow = zh ? '跟随' : 'Auto'
        const label = option.value ? localize(String(option.children))
          : current ? follow + (zh ? '（' + localize(current) + '）' : ' (' + current + ')') : follow
        return <label key={option.value}>
          <input type="radio" name={group} value={option.value} checked={option.value === value}
            aria-label={option.value ? label : option.children} disabled={disabled} onFocus={onFocus} onChange={onChange} />
          <span>{label}</span>
        </label>
      })}
    </div>
  </div>
}

// Project Grind's localized navigation into the native bar. Keep the original
// buttons mounted so navigation and the export menu still belong to Grind.
function MobileBar(props) {
  const ref = React.useRef(null)
  React.useLayoutEffect(() => {
    const bar = ref.current
    let previous
    const sync = () => {
      const heading = bar.querySelector('.dt2-bar-title')
      const back = bar.querySelector('.dt2-bar-left > button[data-dt2-action]')
      if (!heading || !back) return
      const course = bar.querySelector('[data-dt2-crumb="route"]')?.title
      const section = heading.title || heading.textContent
      const title = course && !bar.querySelector('[data-dt2-mode]') ? course + ' · ' + section : section
      const share = bar.querySelector('[data-dt2-action="give-course"]')
      const chat = bar.querySelector('[data-dt2-action="show-chat"],[data-dt2-action="toggle-chat"]')
      const navigation = {
        title: title.slice(0, 512), back: back.getAttribute('aria-label')?.slice(0, 512) || '',
        share: share?.getAttribute('aria-label') || '', chat: chat?.textContent || '',
      }
      const key = JSON.stringify(navigation)
      if (key !== previous) send({ navigation })
      previous = key
      bar.dataset.nativeBar = ''
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(bar, { childList: true, subtree: true, characterData: true, attributeFilter: ['title', 'aria-label'] })
    return () => { observer.disconnect(); send({ navigation: null }) }
  }, [])
  return <header {...props} ref={ref} />
}

const mobileJsx = {
  ...jsx,
  jsx(type, props, key) {
    if (type === 'p' && ['dt2-home-credit', 'dt2-about-credit'].includes(props.className) && typeof props.children === 'string') {
      const parts = props.children.split(' · ')
      if (parts.length === 4) {
        return <p {...props} key={key}>
          <span className="dt2-credit-line">{parts[0]} · {parts[1]}</span>
          <span className="dt2-credit-line">{parts[2]} <span>{parts[3]}</span></span>
        </p>
      }
    }
    return jsx.jsx(type === 'header' && props.className === 'dt2-bar' ? MobileBar : type, props, key)
  },
  jsxs(type, props, key) {
    if (type === 'header' && props.className === 'dt2-bar') return jsx.jsx(MobileBar, props, key)
    if (type === 'div' && props.className === 'dt2-wb-tune') {
      // React bubbles portaled options through their owning panel, but Grind's
      // document pointerdown listener treats them as outside clicks in the DOM.
      return jsx.jsxs(type, { ...props, onPointerDown(event) {
        props.onPointerDown?.(event)
        if (!event.currentTarget.contains(event.target) && event.target.closest?.('.dt2-sel-pop')) {
          event.stopPropagation()
        }
      } }, key)
    }
    return type === 'label' && props.className === 'dt2-wb-effort'
      ? jsx.jsx(MobileEffort, props, key) : jsx.jsxs(type, props, key)
  },
}

// Provide the Cordis panel slots used by the published Grind client. The
// session is retained only for the lifetime of this isolated document.
window.__ModuleLoader__ = { load({ factory }) {
  const plugin = factory(name => ({ react: React, 'react-dom': dom, 'react/jsx-runtime': mobileJsx })[name])
  window.startGrind = (workspaceId, language, preferences) => {
    boardSettings = preferences ? JSON.stringify(preferences) : null
    const panels = new Map()
    const noop = () => {}
    let sessionId
    window.grindNavigate = action => {
      const bar = document.querySelector('header[data-native-bar]')
      const share = bar?.querySelector('[data-dt2-action="give-course"]')
      if (action === 'back') {
        if (share?.getAttribute('aria-expanded') === 'true') share.click()
        else bar?.querySelector('.dt2-bar-left > button[data-dt2-action]')?.click()
      } else if (action === 'share') share?.click()
      else if (action === 'chat') {
        const current = bar?.closest('[data-dt2-session]')?.dataset.dt2Session
        if (current && current === sessionId) send({ chat: current })
      }
    }
    const sessions = {
      retain(id) { sessionId = id; return { sessionId, binding: id, release: noop } },
      binding: id => id,
    }
    const services = {
      sessions,
      workspaces: { list: { subscribe: () => noop, getSnapshot: () => ({
        phase: 'ready', items: workspaceId ? [{ workspaceId, sessionIds: [] }] : [], archivedSessionIds: [],
      }) } },
      locale: { getLocale: () => ({ active: language }) },
    }
    plugin.apply({
      get: name => services[name], on: () => noop, effect: run => run(), inject: noop,
      sidebarRightTabs: { register: noop },
      slots: {
        inject: (name, run) => run(),
        register: ({ name }, component) => { panels.set(name, component); return noop },
      },
    })
    const Main = panels.get('main')
    const Board = panels.get('dtutor.board')
    const SessionProvider = ({ children }) => children
    const renderSlot = (name, props) => name === 'dtutor.board' ? <Board {...props} sessionId={sessionId} /> : null
    createRoot(document.getElementById('root'), { onUncaughtError: () => send({ failed: true }) })
      .render(<Main SessionProvider={SessionProvider} renderSlot={renderSlot} />)
  }
} }

// Install before Grind reads voices. WKWebView exposes a read-only speechSynthesis
// without the lesson lookahead hook, so shadow it on this isolated document.
window.grindVoices = (voices, force = false) => {
  if (!force && (!voices.length || window.speechSynthesis)) return
  // Mobile Safari enables :active on touch when the document observes touchstart.
  if (force) document.addEventListener('touchstart', () => {}, { passive: true })
  let current
  let serial = 0
  class Utterance {
    constructor(text) { this.text = text; this.volume = 1; this.rate = 1 }
  }
  const synth = new EventTarget()
  const installed = voices.map(voice => ({ ...voice, localService: true, voiceURI: voice.name }))
  Object.assign(synth, {
    getVoices: () => installed, speaking: false, pending: false,
    cancel() {
      current = undefined
      synth.speaking = false
      send({ speech: 'stop' })
    },
    grindPrepare(lines) {
      if (current && lines.length) send({ speech: 'prepare', id: String(serial), lines: lines.slice(0, 2) })
    },
    speak(word) {
      if (!word.volume) { word.onend?.(); return }
      current = word
      synth.speaking = true
      send({ speech: 'speak', id: String(++serial), name: word.voice.name, text: word.text, rate: word.rate })
    },
  })
  Object.defineProperties(window, {
    speechSynthesis: { configurable: true, value: synth },
    SpeechSynthesisUtterance: { configurable: true, value: Utterance },
  })
  window.grindSpeechEvent = ({ id, event }) => {
    if (!current || id !== String(serial)) return
    const word = current
    if (event !== 'start') { current = undefined; synth.speaking = false }
    word['on' + event]?.()
    // Native engines may not provide word ranges.
    if (event === 'start') word.onboundary?.({ charIndex: 0 })
  }
}
