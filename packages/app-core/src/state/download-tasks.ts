import { create } from 'zustand'
import type { WorkspaceFileStat } from '../services/session-tools'
import type { DownloadRef } from '../services/download-cache'
import type { WorkspaceDownloadProgress } from '../services/workspace-file-preview'

export type DownloadRequest = {
  ref: DownloadRef
  sessionId: string
  path: string
  filename: string
  backend: string
  totalBytes?: number
}

export type DownloadTask = DownloadRequest & WorkspaceDownloadProgress & {
  state: 'running' | 'finished' | 'attention'
  controller: AbortController
  read?: boolean
  speed?: number
  publishing?: boolean
  uri?: string
  stat?: WorkspaceFileStat
  error?: string
}

export const useDownloadTasks = create<{ tasks: DownloadTask[] }>(() => ({ tasks: [] }))

export function clearDownloadTasks() {
  const { tasks } = useDownloadTasks.getState()
  useDownloadTasks.setState({ tasks: [] })
  for (const task of tasks) task.controller.abort()
}

export function dismissDownload(task: DownloadTask) {
  const { tasks } = useDownloadTasks.getState()
  const current = tasks.find(item => item.controller === task.controller)
  if (!current || current.publishing) return
  useDownloadTasks.setState({ tasks: tasks.filter(item => item !== current) })
  if (current.state === 'running') current.controller.abort()
}

export function beginDownload(request: DownloadRequest) {
  const { tasks } = useDownloadTasks.getState()
  if (tasks.some(item => item.ref.key === request.ref.key && item.state === 'running')) return
  const controller = new AbortController()
  const task: DownloadTask = {
    ref: request.ref, sessionId: request.sessionId, path: request.path, filename: request.filename,
    backend: request.backend, totalBytes: request.totalBytes, receivedBytes: 0, state: 'running', controller,
  }
  let retained = 0
  useDownloadTasks.setState({ tasks: [task, ...tasks.filter(item =>
    item.ref.key !== request.ref.key && (item.state === 'running' || retained++ < 19))] })
  const update = (patch: Partial<DownloadTask>) => {
    if (controller.signal.aborted) return
    useDownloadTasks.setState(current => ({
      tasks: current.tasks.map(item => item.controller === controller && item.state === 'running' ? { ...item, ...patch } : item),
    }))
  }
  let sampledAt = Date.now()
  let sampledBytes = 0
  let last = 0
  let speed: number | undefined
  return {
    signal: controller.signal,
    cancel: () => dismissDownload(task),
    progress(value: WorkspaceDownloadProgress) {
      const now = Date.now()
      if (now - last < 150 && value.receivedBytes !== value.totalBytes) return
      last = now
      if (now - sampledAt >= 500) {
        speed = Math.round((value.receivedBytes - sampledBytes) * 1000 / (now - sampledAt))
        sampledAt = now
        sampledBytes = value.receivedBytes
      }
      update({ ...value, speed })
    },
    publishing: () => update({ publishing: true }),
    complete: (uri: string | undefined, stat?: WorkspaceFileStat) => update({ state: 'finished', uri, stat, publishing: false }),
    fail: (error: string) => update({ state: 'attention', error, publishing: false }),
  }
}

export function markDownloadsRead(task?: DownloadTask) {
  useDownloadTasks.setState(({ tasks }) => ({
    tasks: tasks.map(item => item.state === 'running' || (task && item.controller !== task.controller)
      ? item : { ...item, read: true }),
  }))
}
