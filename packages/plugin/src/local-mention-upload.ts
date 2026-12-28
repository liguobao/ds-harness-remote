import { lstat, readFile } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import type { ConnectedRemote } from './client-runtime-contract.js'
import { uploadRemoteFile } from './remote-file-upload.js'
import type { RemoteTypertGatewayTarget } from './typert-gateway-contract.js'

const MAX_MENTION_BYTES = 192 * 1024 * 1024
const LOCAL_MENTION = /(^|\s)@(?:"([^"\r\n]+)"|([^\s"]+))/gu

interface WorkspaceUpload {
  resolveRoot(sessionId: string, signal: AbortSignal): Promise<string>
  remote: ConnectedRemote
  assertCurrent: () => void
}

/** Both Gateway entry points receive the same Desktop picker, drop and typed references. */
export function withLocalMentions(gateway: RemoteTypertGatewayTarget, workspace?: WorkspaceUpload): RemoteTypertGatewayTarget {
  const prepare = (payload: unknown, signal: AbortSignal) =>
    uploadLocalMentions(payload, gateway, signal, process.platform, { lstat, readFile }, workspace)
  return {
    async invoke(request) {
      if (request.namespace !== 'session' || request.method !== 'prompt') return gateway.invoke(request)
      const signal = request.signal ?? new AbortController().signal
      const payload = await prepare({ args: request.args }, signal)
      return gateway.invoke({ ...request, args: (payload as { args: typeof request.args }).args })
    },
    async dispatch(endpoint, payload, signal) {
      return gateway.dispatch(endpoint, endpoint === 'session/prompt'
        ? await prepare(payload, signal) : payload, signal)
    },
    open: (endpoint, payload, signal) => gateway.open(endpoint, payload, signal),
  }
}

/** Stage client-local absolute @file mentions before the prompt crosses to a different Host. */
export async function uploadLocalMentions(
  payload: unknown,
  remote: RemoteTypertGatewayTarget,
  signal: AbortSignal,
  platform = process.platform,
  fileIO: Pick<typeof import('node:fs/promises'), 'lstat' | 'readFile'> = { lstat, readFile },
  workspace?: WorkspaceUpload,
): Promise<unknown> {
  if (!isMentionRecord(payload) || !isMentionRecord(payload.args) || !isMentionRecord(payload.args.request)) return payload
  const request = payload.args.request
  const sessionId = request.sessionId
  if (typeof sessionId !== 'string' || !Array.isArray(request.content)) return payload
  const paths = platform === 'win32' ? win32 : posix
  const content: unknown[] = []
  const uploadedPaths = new Map<string, string>()
  let uploaded = 0
  let staged = 0
  let cwd: string | undefined
  const stage = async (path: string) => {
    if (platform === 'win32' && !/^[a-z]:[\\/]/iu.test(path)) return undefined
    const cached = uploadedPaths.get(path)
    if (cached !== undefined) return cached
    const name = paths.basename(path)
    if (workspace) {
      workspace.assertCurrent()
      cwd ??= await workspace.resolveRoot(sessionId, signal)
      // Never send an unrelated local absolute path in a remote lookup.
      const relative = paths.relative(cwd, path)
      if (paths.isAbsolute(cwd) && !paths.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + paths.sep)) {
        const stat = await remote.dispatch('workspaceFiles/stat', { args: {
          workspaceFileScopeId: sessionId, path: relative,
        } }, signal)
        if (stat.ok && isMentionRecord(stat.value) && typeof stat.value.absolutePath === 'string') return undefined
      }
    } else {
      const candidates = await remote.dispatch('fileReferences/list', { args: { agentId: sessionId, query: path } }, signal)
      if (candidates.ok && Array.isArray(candidates.value) && candidates.value.some(candidate =>
        isMentionRecord(candidate) && candidate.kind === 'file' && candidate.path === path)) return undefined
    }
    let file: Awaited<ReturnType<typeof fileIO.lstat>>
    try { file = await fileIO.lstat(path) }
    catch (error) {
      if (isMentionRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined
      if (!workspace) throw error
      throw new Error('The selected local file is unavailable.')
    }
    if (staged >= 4) throw new Error('Remote supports at most four absolute local file mentions per message.')
    if (!file.isFile() || file.isSymbolicLink() || uploaded + file.size > MAX_MENTION_BYTES) {
      throw new Error('The selected local file is unavailable or exceeds the Remote transfer limit.')
    }
    staged++
    uploaded += file.size
    signal.throwIfAborted()
    if (workspace) {
      const { remote: connection, assertCurrent } = workspace
      assertCurrent()
      if (!connection.features.workspaceUpload) throw new Error('The Host does not support workspace uploads.')
      const result = await uploadRemoteFile(connection.client, sessionId, path, name, signal, assertCurrent, connection.features, file)
      if (result.status !== 'accepted') throw new Error(result.status === 'unknown'
        ? 'The upload result is uncertain. Check the remote workspace before retrying.'
        : 'The selected file could not be uploaded to the remote workspace.')
      const replacement = '@' + JSON.stringify(result.path)
      uploadedPaths.set(path, replacement)
      return replacement
    }
    const data = (await fileIO.readFile(path, { signal })).toString('base64')
    const result = await remote.dispatch('fileUploads/upload', { args: { agentId: sessionId, request: { data, name } } }, signal)
    if (!result.ok) throw new Error(result.error.message)
    const receiptId = isMentionRecord(result.value) ? result.value.receiptId : undefined
    if (typeof receiptId !== 'string' || !receiptId) throw new Error('The Remote Host did not return a file receipt.')
    return { type: 'file', receiptId }
  }

  for (const block of request.content) {
    if (!isMentionRecord(block) || block.type !== 'text' || typeof block.text !== 'string') { content.push(block); continue }
    let cursor = 0
    let text = ''
    for (const match of block.text.matchAll(LOCAL_MENTION)) {
      const path = match[2] ?? match[3]!
      if (!paths.isAbsolute(path)) continue
      signal.throwIfAborted()
      const replacement = await stage(path)
      if (replacement === undefined) continue
      const start = match.index! + match[1]!.length
      text += block.text.slice(cursor, start)
      if (typeof replacement === 'string') text += replacement
      else {
        if (text) content.push({ ...block, text })
        content.push(replacement)
        text = ''
      }
      cursor = match.index! + match[0].length
    }
    text += block.text.slice(cursor)
    if (text || !cursor) content.push(cursor ? { ...block, text } : block)
  }
  signal.throwIfAborted()
  workspace?.assertCurrent()
  return staged === 0 ? payload : { ...payload, args: { ...payload.args, request: { ...request, content } } }
}

function isMentionRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
