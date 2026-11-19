import { describe, expect, it } from 'vitest'
import { isRemoteWebDefaultBrowserName } from '../src/client/presentation.js'

describe('isRemoteWebDefaultBrowserName', () => {
  it('recognizes the default browser name in each Remote Web language', () => {
    for (const name of ['当前浏览器', 'Current browser', 'Navegador actual', '現在のブラウザー', '現在のブラウザ', 'Текущий браузер']) {
      expect(isRemoteWebDefaultBrowserName(name)).toBe(true)
    }
  })

  it('ignores case, surrounding spaces and Unicode form', () => {
    expect(isRemoteWebDefaultBrowserName('  current Browser ')).toBe(true)
    expect(isRemoteWebDefaultBrowserName('ТЕКУЩИЙ БРАУЗЕР')).toBe(true)
    expect(isRemoteWebDefaultBrowserName('現在のブラウザー'.normalize('NFD'))).toBe(true)
  })

  it('keeps names the user chose', () => {
    expect(isRemoteWebDefaultBrowserName('Work laptop')).toBe(false)
    expect(isRemoteWebDefaultBrowserName('Current browser 2')).toBe(false)
    expect(isRemoteWebDefaultBrowserName('')).toBe(false)
  })
})
