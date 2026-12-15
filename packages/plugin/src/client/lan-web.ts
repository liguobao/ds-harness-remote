type Fetch = typeof globalThis.fetch

export function createLanWebProbe(original: Fetch, pageUrl: string): ((signal: AbortSignal) => Promise<boolean>) | undefined {
  const page = new URL(pageUrl)
  if (page.protocol !== 'http:' || !/^(?:[\d.]+|\[[0-9a-f:]+\])$/i.test(page.hostname) || page.searchParams.get('dshDesktop') === '1') return undefined

  let verified: boolean | undefined
  let pending: Promise<boolean> | undefined
  const statusUrl = new URL('/__remote/lan-status', page.origin)

  return async signal => {
    signal.throwIfAborted()
    if (verified !== undefined) return verified
    pending ??= original(statusUrl, {
      credentials: 'same-origin',
      signal: AbortSignal.timeout(10_000),
    }).then(response => {
      if (response.status === 404) verified = false
      if (response.status === 204 && response.headers.get('x-dsh-web-lan') === '1') verified = true
      return verified ?? false
    }).catch(() => false).finally(() => { pending = undefined })

    const probe = pending
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      void probe.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }
}
