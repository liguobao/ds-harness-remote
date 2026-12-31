import React from 'react'
import * as dom from 'react-dom'
import * as jsx from 'react/jsx-runtime'
import { createRoot } from 'react-dom/client'

const send = message => window.ReactNativeWebView.postMessage(JSON.stringify(message))
const pending = new Map()
let sequence = 0
window.grindReply = (id, status, json) => pending.get(id)?.(new Response(JSON.stringify(json), {
  status, headers: { 'content-type': 'application/json' },
}))
window.fetch = async (path, init = {}) => {
  if (typeof path !== 'string' || !path.startsWith('/diagnostic-tutor/')) throw Error('Unsupported request')
  const [operation, search] = path.slice('/diagnostic-tutor/'.length).split('?')
  const method = init.method ?? 'GET'
  const body = method === 'GET' ? { method, operation, query: Object.fromEntries(new URLSearchParams(search)) }
    : { method, operation, payload: JSON.parse(init.body) }
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const finish = () => {
      pending.delete(id)
      init.signal?.removeEventListener('abort', abort)
    }
    const abort = () => { finish(); reject(new DOMException('Cancelled', 'AbortError')) }
    if (init.signal?.aborted) return abort()
    init.signal?.addEventListener('abort', abort, { once: true })
    pending.set(id, response => { finish(); resolve(response) })
    send({ id, body })
  })
}

// Provide the Cordis panel slots used by the published Grind client. The
// session is retained only for the lifetime of this isolated document.
window.__ModuleLoader__ = { load({ factory }) {
  const plugin = factory(name => ({ react: React, 'react-dom': dom, 'react/jsx-runtime': jsx })[name])
  window.startGrind = (workspaceId, language) => {
    const panels = new Map()
    const noop = () => {}
    let sessionId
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

// Adapt Grind's system-voice interface on Android. Speech never goes over RPC.
window.grindVoices = voices => {
  if (!voices.length || window.speechSynthesis) return
  let current
  let serial = 0
  window.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.volume = 1; this.rate = 1 }
  }
  const synth = new EventTarget()
  const installed = voices.map(voice => ({ ...voice, localService: true, voiceURI: voice.name }))
  window.speechSynthesis = Object.assign(synth, {
    getVoices: () => installed, speaking: false, pending: false,
    cancel() {
      current = undefined
      synth.speaking = false
      send({ speech: 'stop' })
    },
    speak(word) {
      if (!word.volume) { word.onend?.(); return }
      current = word
      synth.speaking = true
      send({ speech: 'speak', id: String(++serial), name: word.voice.name, text: word.text, rate: word.rate })
    },
  })
  window.grindSpeechEvent = ({ id, event }) => {
    if (!current || id !== String(serial)) return
    const word = current
    if (event !== 'start') { current = undefined; synth.speaking = false }
    word['on' + event]?.()
  }
}
