import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { parseDiffLines, WORKSPACE_GIT_DIFF_MAX_LINES, type DiffRenderLine } from '../events.js'
import type {
  AgentManager,
  GitDiff,
  GitFileEntry,
  GitFileStatus,
  GitScope,
  GitStatus,
  GitTurns,
  Tab,
  WorkspaceFileListing,
  WorkspaceFileRead,
} from '../model.js'
import { inferLangFromPath, renderHighlightedLines } from '../syntax.js'
import type { SessionTarget } from '../../remote-session-tools.js'
import { keyOf } from '../watch.js'
import type { IconSet } from './icons.js'

export type DrawerMode = 'changes' | 'files'

export type WorkspaceDrawerProps = {
  model: AgentManager
  tab: Tab
  mode: DrawerMode
  copiedKey: string
  onChangeMode: (mode: DrawerMode) => void
  onClose: () => void
  onCopy: (id: string, value: string) => void
  onQuotePath: (path: string) => void
  onStartResize?: (event: MouseEvent) => void
  onResetResize?: () => void
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function statusBadgeOf(status: GitFileStatus): { code: string; cls: string } {
  switch (status) {
    case 'added': return { code: 'A', cls: 'isAdd' }
    case 'deleted': return { code: 'D', cls: 'isDel' }
    case 'renamed': return { code: 'R', cls: 'isRename' }
    case 'copied': return { code: 'C', cls: 'isRename' }
    case 'untracked': return { code: '?', cls: 'isUntracked' }
    case 'unmerged': return { code: 'U', cls: 'isConflict' }
    default: return { code: 'M', cls: 'isMod' }
  }
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function createWorkspaceDrawer(React: ClientReact, t: Translate, icons: IconSet) {
  const h = React.createElement

  return function WorkspaceDrawer(props: WorkspaceDrawerProps) {
    const { model: m, tab, mode } = props
    const sessionId = tab.target.sessionId
    const tabKey = keyOf(tab.target)

    // Git Changes state
    const [changesView, setChangesView] = React.useState<'workspace' | 'turns'>('workspace')
    const [scope, setScope] = React.useState<GitScope>('all')
    const [gitStatus, setGitStatus] = React.useState<GitStatus | null>(null)
    const [gitTurns, setGitTurns] = React.useState<GitTurns | null>(null)
    const [activeTurnId, setActiveTurnId] = React.useState<string | null>(null)
    const [gitLoading, setGitLoading] = React.useState(false)
    const [gitError, setGitError] = React.useState<string | null>(null)
    const [turnsLoading, setTurnsLoading] = React.useState(false)
    const [turnsError, setTurnsError] = React.useState<string | null>(null)
    const [selectedFile, setSelectedFile] = React.useState<GitFileEntry | null>(null)
    const [gitDiff, setGitDiff] = React.useState<GitDiff | null>(null)
    const [diffLoading, setDiffLoading] = React.useState(false)
    const [diffError, setDiffError] = React.useState<string | null>(null)
    const [gitRev, setGitRev] = React.useState(0)

    // Workspace Files state
    const [dirPath, setDirPath] = React.useState('')
    const [listing, setListing] = React.useState<WorkspaceFileListing | null>(null)
    const [filesLoading, setFilesLoading] = React.useState(false)
    const [filesError, setFilesError] = React.useState<string | null>(null)
    const [openFilePath, setOpenFilePath] = React.useState<string | null>(null)
    const [fileContent, setFileContent] = React.useState<WorkspaceFileRead | null>(null)
    const [fileLoading, setFileLoading] = React.useState(false)
    const [fileError, setFileError] = React.useState<string | null>(null)
    const [downloading, setDownloading] = React.useState(false)
    const [downloadError, setDownloadError] = React.useState<string | null>(null)
    const [filesRev, setFilesRev] = React.useState(0)

    const gitStatusReqRef = React.useRef(0)
    const gitDiffReqRef = React.useRef(0)
    const filesListReqRef = React.useRef(0)
    const fileReadReqRef = React.useRef(0)
    const fileReadAbortRef = React.useRef<AbortController | null>(null)
    const downloadAbortRef = React.useRef<AbortController | null>(null)

    const cancelPendingFileRead = React.useCallback(() => {
      fileReadReqRef.current += 1
      fileReadAbortRef.current?.abort()
      fileReadAbortRef.current = null
    }, [])

    const targetRef = React.useRef<SessionTarget | null>(null)
    targetRef.current = sessionId
      ? { hostId: tab.target.hostId, backend: tab.target.backend, workspaceId: tab.target.workspaceId, sessionId }
      : null

    // Reset state when switching session tabs
    React.useEffect(() => {
      cancelPendingFileRead()
      downloadAbortRef.current?.abort()
      downloadAbortRef.current = null
      setChangesView('workspace')
      setScope('all')
      setGitStatus(null)
      setGitTurns(null)
      setActiveTurnId(null)
      setGitLoading(false)
      setGitError(null)
      setTurnsLoading(false)
      setTurnsError(null)
      setSelectedFile(null)
      setGitDiff(null)
      setDiffError(null)
      setDirPath('')
      setListing(null)
      setFilesError(null)
      setOpenFilePath(null)
      setFileContent(null)
      setFileError(null)
      setDownloading(false)
      setDownloadError(null)
    }, [tabKey, cancelPendingFileRead])

    React.useEffect(() => {
      if (mode !== 'files') cancelPendingFileRead()
    }, [mode, cancelPendingFileRead])

    React.useEffect(() => () => {
      cancelPendingFileRead()
      downloadAbortRef.current?.abort()
      downloadAbortRef.current = null
    }, [cancelPendingFileRead])

    // Load Git status when Changes tab or scope changes
    React.useEffect(() => {
      if (mode !== 'changes' || !sessionId || !targetRef.current) return
      const reqId = ++gitStatusReqRef.current
      const ac = new AbortController()
      const target = targetRef.current
      setGitLoading(true)
      setGitError(null)
      void m.getGitStatus(target, { scope }, ac.signal).then(statusRes => {
        if (ac.signal.aborted || gitStatusReqRef.current !== reqId) return
        setGitStatus(statusRes)
        setGitLoading(false)
      }, () => {
        if (ac.signal.aborted || gitStatusReqRef.current !== reqId) return
        setGitError(t('agentDrawerError'))
        setGitLoading(false)
      })
      return () => ac.abort()
    }, [m, mode, tabKey, sessionId, scope, gitRev])

    // Load Git turns independently of scope (turns do not depend on All/Staged/Unstaged)
    React.useEffect(() => {
      if (mode !== 'changes' || !sessionId || !targetRef.current) return
      const ac = new AbortController()
      const target = targetRef.current
      setTurnsLoading(true)
      setTurnsError(null)
      void m.getGitTurns(target, ac.signal).then(turnsRes => {
        if (ac.signal.aborted) return
        setGitTurns(turnsRes)
        setTurnsLoading(false)
        setActiveTurnId(prev => (prev && turnsRes.turns.some(tn => tn.turnId === prev))
          ? prev
          : (turnsRes.turns.at(-1)?.turnId ?? null))
      }, () => {
        if (ac.signal.aborted) return
        setTurnsError(t('agentDrawerError'))
        setTurnsLoading(false)
      })
      return () => ac.abort()
    }, [m, mode, tabKey, sessionId, gitRev])

    // Load Git diff for selected file
    React.useEffect(() => {
      if (mode !== 'changes' || !sessionId || !selectedFile || !targetRef.current) return
      const reqId = ++gitDiffReqRef.current
      const ac = new AbortController()
      const target = targetRef.current
      const turnId = changesView === 'turns' ? (activeTurnId ?? undefined) : undefined
      setDiffLoading(true)
      setDiffError(null)
      setGitDiff(null)
      void m.getGitDiff(target, {
        path: selectedFile.path,
        scope: turnId ? 'all' : scope,
        ...(turnId ? { turnId } : {}),
      }, ac.signal).then(res => {
        if (ac.signal.aborted || gitDiffReqRef.current !== reqId) return
        setGitDiff(res)
        setDiffLoading(false)
      }, () => {
        if (ac.signal.aborted || gitDiffReqRef.current !== reqId) return
        setDiffError(t('agentDrawerError'))
        setDiffLoading(false)
      })
      return () => ac.abort()
    }, [m, mode, tabKey, sessionId, selectedFile, scope, changesView, activeTurnId, gitRev])

    // Load Workspace Files directory when Files tab is active
    React.useEffect(() => {
      if (mode !== 'files' || !sessionId || !targetRef.current) return
      const normDir = (p: string) => (p === '.' ? '' : p)
      setListing(prev => prev && normDir(prev.path) === normDir(dirPath) ? prev : null)
      const reqId = ++filesListReqRef.current
      const ac = new AbortController()
      const target = targetRef.current
      setFilesLoading(true)
      setFilesError(null)
      void m.listWorkspaceFiles(target, dirPath, ac.signal).then(res => {
        if (ac.signal.aborted || filesListReqRef.current !== reqId) return
        setListing(res)
        setFilesLoading(false)
      }, () => {
        if (ac.signal.aborted || filesListReqRef.current !== reqId) return
        setFilesError(t('agentDrawerError'))
        setFilesLoading(false)
      })
      return () => ac.abort()
    }, [m, mode, tabKey, sessionId, dirPath, filesRev])

    // Load opened file text preview
    React.useEffect(() => {
      if (mode !== 'files' || !sessionId || !openFilePath || !targetRef.current) return
      cancelPendingFileRead()
      const reqId = fileReadReqRef.current
      const ac = new AbortController()
      fileReadAbortRef.current = ac
      const target = targetRef.current
      setFileLoading(true)
      setFileError(null)
      setFileContent(null)
      setDownloadError(null)
      void m.readWorkspaceFile(target, openFilePath, 1, 200, ac.signal).then(res => {
        if (ac.signal.aborted || fileReadReqRef.current !== reqId) return
        setFileContent(res)
        setFileLoading(false)
      }, () => {
        if (ac.signal.aborted || fileReadReqRef.current !== reqId) return
        setFileError(t('agentDrawerError'))
        setFileLoading(false)
      }).finally(() => {
        if (fileReadAbortRef.current === ac) fileReadAbortRef.current = null
      })
      return () => {
        ac.abort()
        if (fileReadAbortRef.current === ac) fileReadAbortRef.current = null
      }
    }, [m, mode, tabKey, sessionId, openFilePath, filesRev, cancelPendingFileRead])

    if (!sessionId) return null

    const loadMoreLines = () => {
      if (!fileContent || fileContent.eof || fileLoading || !targetRef.current || !openFilePath) return
      cancelPendingFileRead()
      const reqId = fileReadReqRef.current
      const ac = new AbortController()
      fileReadAbortRef.current = ac
      const target = targetRef.current
      const nextOffset = fileContent.offset + fileContent.lines
      setFileLoading(true)
      void m.readWorkspaceFile(target, openFilePath, nextOffset, 200, ac.signal).then(res => {
        if (ac.signal.aborted || fileReadReqRef.current !== reqId) return
        setFileContent(prev => prev && prev.path === res.path && prev.version === res.version
          ? { ...res, offset: prev.offset, lines: prev.lines + res.lines, text: prev.text + res.text }
          : res)
        setFileLoading(false)
      }, () => {
        if (ac.signal.aborted || fileReadReqRef.current !== reqId) return
        setFileError(t('agentDrawerError'))
        setFileLoading(false)
      }).finally(() => {
        if (fileReadAbortRef.current === ac) fileReadAbortRef.current = null
      })
    }

    const triggerDownload = (path: string) => {
      if (downloading || !targetRef.current) return
      const ac = new AbortController()
      downloadAbortRef.current = ac
      const target = targetRef.current
      setDownloading(true)
      setDownloadError(null)
      void m.downloadWorkspaceFile(target, path, ac.signal).then(res => {
        if (ac.signal.aborted) return
        const bytes = decodeBase64ToBytes(res.data)
        const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = res.name || 'download'
        anchor.rel = 'noopener'
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        setDownloading(false)
      }).catch(() => {
        if (ac.signal.aborted) return
        setDownloadError(t('agentFileDownloadFailed'))
        setDownloading(false)
      }).finally(() => {
        if (downloadAbortRef.current === ac) downloadAbortRef.current = null
      })
    }

    const renderDiff = (lines: DiffRenderLine[], keyPrefix: string) =>
      h('div', { className: 'agDiff' },
        h('div', { className: 'agDiffInner' },
          ...lines.map((line, idx) => {
            if (line.kind === 'meta' || line.kind === 'hunk') {
              return h('div', {
                key: `${keyPrefix}-${idx}`,
                className: 'agDiffRow isFullRow ' + (line.kind === 'hunk' ? 'isHunk' : 'isMeta'),
              }, h('span', { className: 'agDiffFull' }, line.text || ' '))
            }
            const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
            const hasPrefix = line.kind === 'add'
              ? line.text.startsWith('+')
              : line.kind === 'del'
                ? line.text.startsWith('-')
                : line.text.startsWith(' ')
            const body = hasPrefix ? line.text.slice(1) : line.text
            return h('div', {
              key: `${keyPrefix}-${idx}`,
              className: 'agDiffRow' + (line.kind === 'add' ? ' isAdd' : line.kind === 'del' ? ' isDel' : ''),
            },
            h('span', { className: 'agDiffGutter' }, line.oldLine ?? ''),
            h('span', { className: 'agDiffGutter' }, line.newLine ?? ''),
            h('span', { className: 'agDiffSign' }, sign),
            h('span', { className: 'agDiffCode' }, body || ' '))
          })))

    const renderChangesBody = () => {
      const turns = gitTurns?.turns ?? []
      const activeTurn = changesView === 'turns' ? turns.find(tn => tn.turnId === activeTurnId) : undefined
      const files: GitFileEntry[] = changesView === 'turns' ? (activeTurn?.files ?? []) : (gitStatus?.files ?? [])
      const truncated = changesView === 'turns' ? !!activeTurn?.truncated : !!gitStatus?.truncated

      if (selectedFile) {
        const normalizedDiff = gitDiff && !gitDiff.isBinary && gitDiff.diff ? gitDiff.diff.replace(/\r\n/g, '\n') : ''
        const rawDiffLines = normalizedDiff ? normalizedDiff.split('\n') : []
        if (rawDiffLines.length > 1 && rawDiffLines.at(-1) === '') rawDiffLines.pop()
        const diffLines = (normalizedDiff ? parseDiffLines(normalizedDiff, true, WORKSPACE_GIT_DIFF_MAX_LINES) : undefined) ?? []
        const diffTruncated = !!gitDiff?.truncated || rawDiffLines.length > diffLines.length
        const badge = statusBadgeOf(selectedFile.status)
        const fileAdd = selectedFile.additions ?? gitDiff?.additions
        const fileDel = selectedFile.deletions ?? gitDiff?.deletions
        const hasFileStats = !gitDiff?.isBinary && ((fileAdd !== undefined && fileAdd !== null && fileAdd > 0) || (fileDel !== undefined && fileDel !== null && fileDel > 0))
        const copyId = `drawer-git-path:${selectedFile.path}`
        return h('div', { className: 'agDrawerBody' },
          h('div', { className: 'agDrawerSubBar' },
            h('button', {
              type: 'button',
              className: 'agBtn isGhost isSm',
              onClick: () => { setSelectedFile(null); setGitDiff(null); setDiffError(null) },
            }, icons.chevronLeft(12), t('agentDrawerBack')),
            h('span', { className: `agGitBadge ${badge.cls}` }, badge.code),
            h('span', { className: 'agDrawerPath', title: selectedFile.path }, selectedFile.path),
            hasFileStats ? h('span', { className: 'agDiffStat' },
              fileAdd !== undefined && fileAdd !== null && fileAdd > 0 ? h('span', { className: 'agDiffAdd' }, `+${fileAdd}`) : null,
              fileDel !== undefined && fileDel !== null && fileDel > 0 ? h('span', { className: 'agDiffDel' }, `-${fileDel}`) : null) : null,
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('agentCopy'),
              'aria-label': t('agentCopy'),
              onClick: () => props.onCopy(copyId, selectedFile.path),
            }, props.copiedKey === copyId ? icons.check(11) : icons.copy(11)),
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('agentQuotePath'),
              'aria-label': t('agentQuotePath'),
              onClick: () => props.onQuotePath(selectedFile.path),
            }, icons.quote(11))),
          h('div', { className: 'agDrawerScroll' },
            diffLoading ? h('div', { className: 'agDrawerState' }, t('agentWaiting'))
              : diffError ? h('div', { className: 'agDrawerState isErr' }, diffError)
                : gitDiff?.isBinary ? h('div', { className: 'agDrawerState' }, t('agentGitBinaryFile'))
                  : diffLines.length === 0 ? h('div', { className: 'agDrawerState' }, t('agentGitEmptyDiff'))
                    : renderDiff(diffLines, `gd-${selectedFile.path}`),
            diffTruncated ? h('div', { className: 'agDrawerNote' }, t('agentGitTruncated')) : null))
      }

      const totalFiles = changesView === 'turns' ? (activeTurn?.totalFiles ?? files.length) : (gitStatus?.totalFiles ?? files.length)
      const totalAdd = changesView === 'turns' ? (activeTurn?.totalAdditions ?? 0) : (gitStatus?.totalAdditions ?? 0)
      const totalDel = changesView === 'turns' ? (activeTurn?.totalDeletions ?? 0) : (gitStatus?.totalDeletions ?? 0)

      return h('div', { className: 'agDrawerBody' },
        h('div', { className: 'agDrawerControls' },
          h('div', { className: 'agSegGroup' },
            h('button', {
              type: 'button',
              className: 'agSegBtn' + (changesView === 'workspace' ? ' isActive' : ''),
              onClick: () => { setChangesView('workspace'); setSelectedFile(null) },
            }, t('agentGitWorkspace')),
            turns.length > 0 ? h('button', {
              type: 'button',
              className: 'agSegBtn' + (changesView === 'turns' ? ' isActive' : ''),
              onClick: () => { setChangesView('turns'); setSelectedFile(null) },
            }, t('agentGitTurns')) : null),
          changesView === 'workspace' ? h('div', { className: 'agSegGroup' },
            ...(['all', 'staged', 'unstaged'] as const).map(s =>
              h('button', {
                key: s,
                type: 'button',
                className: 'agSegBtn' + (scope === s ? ' isActive' : ''),
                onClick: () => { setScope(s); setSelectedFile(null) },
              }, t(s === 'all' ? 'agentGitScopeAll' : s === 'staged' ? 'agentGitScopeStaged' : 'agentGitScopeUnstaged')))) : null,
          files.length > 0 ? h('span', { className: 'agDrawerSummary' },
            h('span', null, String(totalFiles)),
            totalAdd > 0 ? h('span', { className: 'agDiffAdd' }, `+${totalAdd}`) : null,
            totalDel > 0 ? h('span', { className: 'agDiffDel' }, `-${totalDel}`) : null) : null,
          gitStatus?.branch ? h('span', { className: 'agGitBranch', title: gitStatus.headShortSha ?? '' },
            icons.gitBranch(11),
            gitStatus.branch,
            gitStatus.headShortSha ? ` · ${gitStatus.headShortSha}` : '') : null),
        changesView === 'turns' && turns.length > 0 ? h('div', { className: 'agTurnPills' },
          ...turns.map(tn => h('button', {
            key: tn.turnId,
            type: 'button',
            className: 'agTurnPill' + (activeTurnId === tn.turnId ? ' isActive' : ''),
            onClick: () => { setActiveTurnId(tn.turnId); setSelectedFile(null) },
          }, `#${tn.turnIndex}`, ` +${tn.totalAdditions}/-${tn.totalDeletions}`))) : null,
        h('div', { className: 'agDrawerScroll' },
          changesView === 'turns'
            ? (turnsLoading && !gitTurns ? h('div', { className: 'agDrawerState' }, t('agentWaiting'))
              : turnsError && turns.length === 0 ? h('div', { className: 'agDrawerState isErr' }, turnsError)
                : files.length === 0 ? h('div', { className: 'agDrawerState' }, t('agentGitNoChanges'))
                  : h('div', { className: 'agDrawerList' },
                    ...files.map(entry => {
                      const badge = statusBadgeOf(entry.status)
                      return h('button', {
                        key: `${entry.status}:${entry.path}`,
                        type: 'button',
                        className: 'agGitFileRow',
                        onClick: () => setSelectedFile(entry),
                      },
                      h('span', { className: `agGitBadge ${badge.cls}` }, badge.code),
                      h('span', { className: 'agGitFilePath', title: entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path }, entry.path),
                      entry.isBinary
                        ? h('span', { className: 'agTag' }, 'BIN')
                        : h('span', { className: 'agDiffStat' },
                          entry.additions !== null && entry.additions > 0 ? h('span', { className: 'agDiffAdd' }, `+${entry.additions}`) : null,
                          entry.deletions !== null && entry.deletions > 0 ? h('span', { className: 'agDiffDel' }, `-${entry.deletions}`) : null))
                    })))
            : (gitLoading && !gitStatus ? h('div', { className: 'agDrawerState' }, t('agentWaiting'))
              : gitError ? h('div', { className: 'agDrawerState isErr' }, gitError)
                : gitStatus && !gitStatus.isGitRepo ? h('div', { className: 'agDrawerState' }, t('agentGitNotRepo'))
                  : files.length === 0 ? h('div', { className: 'agDrawerState' }, t('agentGitNoChanges'))
                    : h('div', { className: 'agDrawerList' },
                      ...files.map(entry => {
                        const badge = statusBadgeOf(entry.status)
                        return h('button', {
                          key: `${entry.status}:${entry.path}`,
                          type: 'button',
                          className: 'agGitFileRow',
                          onClick: () => setSelectedFile(entry),
                        },
                        h('span', { className: `agGitBadge ${badge.cls}` }, badge.code),
                        h('span', { className: 'agGitFilePath', title: entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path }, entry.path),
                        entry.isBinary
                          ? h('span', { className: 'agTag' }, 'BIN')
                          : h('span', { className: 'agDiffStat' },
                            entry.additions !== null && entry.additions > 0 ? h('span', { className: 'agDiffAdd' }, `+${entry.additions}`) : null,
                            entry.deletions !== null && entry.deletions > 0 ? h('span', { className: 'agDiffDel' }, `-${entry.deletions}`) : null))
                      }))),
          truncated ? h('div', { className: 'agDrawerNote' }, t('agentGitTruncated')) : null))
    }

    const renderFilesBody = () => {
      if (openFilePath) {
        const lang = inferLangFromPath(openFilePath)
        const copyId = `drawer-file:${openFilePath}`
        const lineRows = fileContent
          ? renderHighlightedLines(React, fileContent.text, lang, fileContent.offset, `fv-${openFilePath}`)
          : undefined
        return h('div', { className: 'agDrawerBody' },
          h('div', { className: 'agDrawerSubBar' },
            h('button', {
              type: 'button',
              className: 'agBtn isGhost isSm',
              onClick: () => {
                cancelPendingFileRead()
                setOpenFilePath(null)
                setFileContent(null)
                setFileError(null)
                setDownloadError(null)
              },
            }, icons.chevronLeft(12), t('agentDrawerBack')),
            h('span', { className: 'agDrawerPath', title: openFilePath }, openFilePath),
            lang ? h('span', { className: 'agDrawerMetaTag' }, lang) : null,
            fileContent ? h('span', { className: 'agDrawerMetaTag' }, `${fileContent.lines}${fileContent.eof ? '' : '+'} L`) : null,
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('agentCopy'),
              'aria-label': t('agentCopy'),
              disabled: !fileContent?.text,
              onClick: () => { if (fileContent) props.onCopy(copyId, fileContent.text) },
            }, props.copiedKey === copyId ? icons.check(11) : icons.copy(11)),
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('agentQuotePath'),
              'aria-label': t('agentQuotePath'),
              onClick: () => props.onQuotePath(openFilePath),
            }, icons.quote(11)),
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('agentFileDownload'),
              'aria-label': t('agentFileDownload'),
              disabled: downloading,
              onClick: () => triggerDownload(openFilePath),
            }, icons.download(11))),
          downloadError ? h('div', { className: 'agDrawerNote isErr' }, downloadError) : null,
          h('div', { className: 'agDrawerScroll' },
            fileLoading && !fileContent ? h('div', { className: 'agDrawerState' }, t('agentWaiting'))
              : fileError ? h('div', { className: 'agDrawerState isErr' }, fileError)
                : fileContent ? h(React.Fragment, null,
                  h('div', { className: 'agFileCode agFileLines' }, ...(lineRows ?? [])),
                  !fileContent.eof ? h('div', { className: 'agDrawerMore' },
                    h('button', {
                      type: 'button',
                      className: 'agBtn isGhost',
                      disabled: fileLoading,
                      onClick: loadMoreLines,
                    }, fileLoading ? t('agentWaiting') : t('agentFileLoadMore'))) : null) : null))
      }

      const crumbs = dirPath ? dirPath.split('/').filter(Boolean) : []
      const parentPath = crumbs.length > 1 ? crumbs.slice(0, -1).join('/') : ''
      const normDir = (p: string) => (p === '.' ? '' : p)
      const activeListing = listing && normDir(listing.path) === normDir(dirPath) ? listing : null
      const entries = activeListing?.entries ?? []

      return h('div', { className: 'agDrawerBody' },
        h('div', { className: 'agDrawerSubBar' },
          h('button', {
            type: 'button',
            className: 'agBtn isGhost isSm',
            onClick: () => setDirPath(''),
          }, t('agentFilesRoot')),
          ...crumbs.map((seg, idx) => {
            const targetPath = crumbs.slice(0, idx + 1).join('/')
            return h(React.Fragment, { key: targetPath },
              h('span', { className: 'agCrumbSep' }, '/'),
              h('button', {
                type: 'button',
                className: 'agBtn isGhost isSm',
                onClick: () => setDirPath(targetPath),
              }, seg))
          })),
        h('div', { className: 'agDrawerScroll' },
          filesLoading && !activeListing ? h('div', { className: 'agDrawerState' }, t('agentWaiting'))
            : filesError ? h('div', { className: 'agDrawerState isErr' }, filesError)
              : h('div', { className: 'agDrawerList' },
                dirPath ? h('button', {
                  type: 'button',
                  className: 'agFileRow',
                  onClick: () => setDirPath(parentPath),
                }, icons.folder(13), h('span', { className: 'agFileRowName' }, '..')) : null,
                entries.length === 0 ? h('div', { className: 'agDrawerState' }, t('agentFilesEmpty'))
                  : entries.map(entry => {
                    const fullRel = dirPath ? `${dirPath}/${entry.name}` : entry.name
                    return h('div', { key: fullRel, className: 'agFileRowWrap' },
                      h('button', {
                        type: 'button',
                        className: 'agFileRow',
                        onClick: () => {
                          if (entry.type === 'directory') setDirPath(fullRel)
                          else if (entry.type === 'file') setOpenFilePath(fullRel)
                        },
                      },
                      entry.type === 'directory' ? icons.folder(13) : icons.fileText(13),
                      h('span', { className: 'agFileRowName', title: fullRel }, entry.name),
                      entry.type === 'file' && entry.size !== undefined
                        ? h('span', { className: 'agFileRowSize' }, formatBytes(entry.size))
                        : null),
                      entry.type === 'file' ? h('button', {
                        type: 'button',
                        className: 'agIconBtn isSm',
                        title: t('agentFileDownload'),
                        'aria-label': t('agentFileDownload'),
                        disabled: downloading,
                        onClick: (e: Event) => { e.stopPropagation(); triggerDownload(fullRel) },
                      }, icons.download(11)) : null)
                  })),
          downloadError ? h('div', { className: 'agDrawerNote isErr' }, downloadError) : null,
          activeListing?.truncated ? h('div', { className: 'agDrawerNote' }, t('agentGitTruncated')) : null))
    }

    return h('aside', { className: 'agDrawer', 'aria-label': t(mode === 'changes' ? 'agentGitChanges' : 'agentFilesTitle') },
      props.onStartResize ? h('div', {
        className: 'agDrawerResizeHandle',
        role: 'separator',
        'aria-orientation': 'vertical',
        title: t('agentResizeResources'),
        onMouseDown: props.onStartResize,
        onDoubleClick: props.onResetResize,
      }) : null,
      h('div', { className: 'agDrawerHead' },
        h('div', { className: 'agDrawerTabs' },
          h('button', {
            type: 'button',
            className: 'agDrawerTab' + (mode === 'changes' ? ' isActive' : ''),
            onClick: () => props.onChangeMode('changes'),
          }, icons.gitBranch(12), t('agentGitChanges')),
          h('button', {
            type: 'button',
            className: 'agDrawerTab' + (mode === 'files' ? ' isActive' : ''),
            onClick: () => props.onChangeMode('files'),
          }, icons.folderTree(12), t('agentFilesTitle'))),
        h('div', { className: 'agDrawerHeadActions' },
          h('button', {
            type: 'button',
            className: 'agIconBtn isSm',
            title: t('refreshRemoteShort'),
            'aria-label': t('refreshRemoteShort'),
            onClick: () => {
              if (mode === 'changes') setGitRev(r => r + 1)
              else setFilesRev(r => r + 1)
            },
          }, icons.refresh(12)),
          h('button', {
            type: 'button',
            className: 'agIconBtn isSm',
            title: t('close'),
            'aria-label': t('close'),
            onClick: props.onClose,
          }, icons.close(12)))),
      mode === 'changes' ? renderChangesBody() : renderFilesBody())
  }
}
