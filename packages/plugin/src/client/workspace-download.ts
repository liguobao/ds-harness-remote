import type { Translate } from '../client-locale.js'
import type { StatusFeed } from '../status-stream.js'
import type { RemoteStatus } from './types.js'

interface DownloadTarget {
  sessionId?: string
  path?: string
}

export interface WorkspaceDownloadMenus {
  register(contribution: {
    id: string
    target: 'file' | 'image'
    order: number
    resolve(target: DownloadTarget): Array<{ id: string; label: string; failureLabel: string; run(): Promise<void> }>
  }): () => void
}

export function installWorkspaceDownload(
  menus: WorkspaceDownloadMenus,
  status: StatusFeed<RemoteStatus>,
  control: <T>(endpoint: string, payload: unknown) => Promise<T>,
  t: Translate,
): () => void {
  const disposers = (['file', 'image'] as const).map(target => menus.register({
    id: `ds-harness-remote.workspace-download.${target}`,
    target,
    order: 190,
    resolve: ({ sessionId, path }) => {
      const current = status.getSnapshot()
      if (!sessionId || !path || current?.mode !== 'remote' || current.backend !== 'harness'
        || current.connected !== true || !current.binaryWorkspaceDownload) return []
      const targetDeviceId = current.connectedTargetDeviceId
      if (!targetDeviceId) return []
      return [{
        id: 'download-original',
        label: t('downloadRemoteOriginal'),
        failureLabel: t('downloadRemoteOriginalFailed'),
        run: async () => {
          const { ticket } = await control<{ ticket: string }>('workspace.download.ticket', { sessionId, path, targetDeviceId })
          if (!/^[0-9a-f-]{36}$/u.test(ticket)) throw new Error(t('downloadRemoteOriginalFailed'))
          const a = document.createElement('a')
          a.href = new URL(`ds-harness-remote/workspace.download/${ticket}`, document.baseURI).href
          a.download = ''
          a.referrerPolicy = 'no-referrer'
          document.body.append(a)
          try {
            a.click()
          } finally {
            a.remove()
          }
        },
      }]
    },
  }))
  return () => { for (const dispose of disposers) dispose() }
}
