import type { StatusFeed } from '../status-stream.js'
import type { RemoteStatus } from './types.js'

export interface CommandLocaleSource {
  getLocale(): { active: string }
  subscribe?(listener: () => void): () => void
}

// The gateway caches plain-text command and permission descriptors. Serialize
// changes so a slow earlier control call can't overwrite a newer selection.
export function followCodexLocale(
  locale: CommandLocaleSource,
  status: StatusFeed<RemoteStatus>,
  send: (language: string) => Promise<unknown>,
): () => void {
  let applied: string | undefined
  let sending = false
  let disposed = false
  const current = () => status.getSnapshot()?.backend === 'codex' ? locale.getLocale().active : undefined
  const sync = (): void => {
    if (disposed || sending) return
    const language = current()
    if (!language) { applied = undefined; return }
    if (language === applied) return
    sending = true
    void send(language).then(() => { applied = language }, () => { applied = undefined }).finally(() => {
      sending = false
      if (!disposed && current() !== language) sync()
    })
  }
  const offStatus = status.subscribe(sync)
  const offLocale = locale.subscribe?.(sync)
  sync()
  return () => { disposed = true; offLocale?.(); offStatus() }
}
