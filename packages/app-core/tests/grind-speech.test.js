import { expect, it, vi } from 'vitest'
import { installGrindSpeech } from '../scripts/grind-speech.js'

it('notifies an already mounted lesson when native offline voices arrive', () => {
  const page = {}
  installGrindSpeech(page, vi.fn())
  const synth = page.speechSynthesis
  const changed = vi.fn(() => synth.getVoices())
  expect(synth.getVoices()).toEqual([])
  const onerror = vi.fn()
  synth.speak({ volume: 1, onerror })
  expect(onerror).toHaveBeenCalledOnce()
  expect(synth.speaking).toBe(false)
  synth.addEventListener('voiceschanged', changed)
  page.grindVoices([{ name: 'Local', lang: 'zh-CN' }])
  expect(changed).toHaveReturnedWith([{ name: 'Local', lang: 'zh-CN', localService: true, voiceURI: 'Local' }])
  expect(page.speechSynthesis).toBe(synth)
  synth.removeEventListener('voiceschanged', changed)
  page.grindVoices([])
  expect(changed).toHaveBeenCalledTimes(1)
  expect(synth.getVoices()).toEqual([])
})
