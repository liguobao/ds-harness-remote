// Keep a stable event target across native voice discovery. WKWebView also
// exposes a read-only synthesizer, but lacks the lesson lookahead hook.
export function installGrindSpeech(window, send) {
  let current
  let serial = 0
  class Utterance {
    constructor(text) { this.text = text; this.volume = 1; this.rate = 1 }
  }
  const synth = new EventTarget()
  let installed = []
  window.grindVoices = voices => {
    installed = voices.map(voice => ({ ...voice, localService: true, voiceURI: voice.name }))
    synth.dispatchEvent(new Event('voiceschanged'))
  }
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
      if (!word.voice?.name) { word.onerror?.(); return }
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
