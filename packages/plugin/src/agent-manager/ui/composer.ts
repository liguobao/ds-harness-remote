import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import {
  cacheHitRate,
  extractLatestTodos,
  extractMentionQuery,
  extractSlashQuery,
  formatByteLimit,
  formatTokenCount,
} from '../events.js'
import {
  uncertain,
  type AgentManager,
  type FileReferenceItem,
  type ModelOption,
  type SlashCommand,
  type Tab,
} from '../model.js'
import { keyOf, type State } from '../watch.js'
import type { IconSet } from './icons.js'
import type { PopoverMenuProps } from './popover.js'
import { createQueueDock } from './queue-dock.js'
import {
  controlErrorLabelOf,
  isDangerousPermission,
  permissionLabelOf,
  type ConfirmDialog,
  type SendKeyMode,
} from './shared.js'

export type ComposerProps = {
  model: AgentManager
  tab: Tab
  status?: State
  hostLabel: string
  workspaceLabel: string
  sendKeyMode: SendKeyMode
  isHero?: boolean
  dockCards?: unknown
  onRequestConfirm: (dialog: ConfirmDialog) => void
  onRequestInterrupt: (meta: string) => void
  textareaRef?: { current: HTMLTextAreaElement | null }
}

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const RING_RADIUS = 6
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

export function createComposer(
  React: ClientReact,
  t: Translate,
  icons: IconSet,
  PopoverMenu: (props: PopoverMenuProps) => unknown,
) {
  const h = React.createElement
  const QueueDock = createQueueDock(React, t, icons)

  return function Composer(props: ComposerProps) {
    const { model: m, tab, status, sendKeyMode, isHero = false } = props
    const { target, receipt } = tab
    const { hostId, backend, workspaceId, sessionId } = target
    const key = keyOf(target)
    const [caret, setCaret] = React.useState(tab.draft.length)
    const [acIndex, setAcIndex] = React.useState(0)
    const [acDismissed, setAcDismissed] = React.useState('')
    const [fileRefs, setFileRefs] = React.useState<{ tabKey: string; query: string; items: FileReferenceItem[]; loading: boolean; error?: boolean } | null>(null)
    const [uploadErrors, setUploadErrors] = React.useState<Record<string, string>>({})
    const [dragOver, setDragOver] = React.useState(false)
    const fileRefSeqRef = React.useRef(0)
    const localTextareaRef = React.useRef<HTMLTextAreaElement | null>(null)
    const textareaRef = props.textareaRef ?? localTextareaRef
    const fileInputRef = React.useRef<HTMLInputElement | null>(null)

    const mentionMatch = sessionId && backend === 'harness'
      ? extractMentionQuery(tab.draft, Math.min(caret, tab.draft.length))
      : null
    const mentionQuery = mentionMatch?.query ?? null

    const draftLenRef = React.useRef(tab.draft.length)
    draftLenRef.current = tab.draft.length

    React.useEffect(() => {
      setCaret(draftLenRef.current)
      setAcIndex(0)
      setAcDismissed('')
    }, [key])

    // Auto-grow textarea height smoothly up to 240px
    React.useEffect(() => {
      const el = textareaRef.current
      if (!el) return
      el.style.height = 'auto'
      const minH = isHero ? 68 : 44
      el.style.height = `${Math.max(minH, Math.min(240, el.scrollHeight))}px`
    }, [tab.draft, isHero, key, textareaRef])

    React.useEffect(() => {
      if (!sessionId || backend !== 'harness' || mentionQuery === null) {
        setFileRefs(prev => prev ? null : prev)
        return
      }
      const seq = ++fileRefSeqRef.current
      const ac = new AbortController()
      setFileRefs({ tabKey: key, query: mentionQuery, items: [], loading: true })
      const timer = setTimeout(() => {
        void m.listFileReferences(tab, mentionQuery, ac.signal).then(items => {
          if (fileRefSeqRef.current !== seq || ac.signal.aborted) return
          setFileRefs({ tabKey: key, query: mentionQuery, items, loading: false })
        }, () => {
          if (fileRefSeqRef.current !== seq || ac.signal.aborted) return
          setFileRefs({ tabKey: key, query: mentionQuery, items: [], loading: false, error: true })
        })
      }, 200)
      return () => {
        clearTimeout(timer)
        ac.abort()
      }
    }, [m, tab, sessionId, backend, key, mentionQuery])

    const historyRecords = tab.history?.records
    const fallbackTodos = React.useMemo(
      () => (sessionId && historyRecords ? extractLatestTodos(historyRecords) : []),
      [sessionId, historyRecords],
    )

    const setTabUploadError = (msg?: string) => {
      setUploadErrors(prev => {
        if (!msg) {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        }
        return { ...prev, [key]: msg }
      })
    }

    const handlePickedFiles = (files: File[]) => {
      if (!sessionId || !files.length) return
      setTabUploadError(undefined)
      const limits = tab.controls?.uploadLimits ?? {
        maxFileBytes: (backend === 'harness' || backend === 'codex' ? 20 : 8) * 1024 * 1024,
        maxMessageBytes: (backend === 'harness' || backend === 'codex' ? 100 : 32) * 1024 * 1024,
        maxFiles: 4,
        fileMaxBytes: 20 * 1024 * 1024,
        fileSupported: true,
        supported: true,
      }
      const activeExisting = (tab.uploads ?? []).filter(u => u.status === 'ready' || u.status === 'uploading')
      let usedSlots = activeExisting.length
      let usedBytes = activeExisting.reduce((sum, u) => sum + u.bytes, 0)
      const fileMaxBytes = limits.fileMaxBytes ?? Math.min(20 * 1024 * 1024, limits.maxMessageBytes)
      const encodeBase64 = (buf: ArrayBuffer) => {
        const bytes = new Uint8Array(buf)
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        }
        return btoa(binary)
      }
      const sanitizeName = (raw: string, fallback: string) => {
        const cleaned = (raw || fallback).replace(/[\u0000-\x1f\x7f/\\:<>|?*"]/gu, '_').replace(/[. ]+$/u, '')
        if (!cleaned) return fallback
        let bytes = 0
        let out = ''
        for (const ch of cleaned) {
          const code = ch.codePointAt(0)!
          const chBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
          if (bytes + chBytes > 220) break
          out += ch
          bytes += chBytes
        }
        return out.replace(/[. ]+$/u, '') || fallback
      }

      for (const file of files) {
        const asImage = ALLOWED_IMAGE_MIMES.has(file.type) && limits.supported
        if (!asImage && limits.fileSupported === false) {
          setTabUploadError(t('agentUploadFailed'))
          continue
        }
        if (usedSlots >= limits.maxFiles) {
          setTabUploadError(t('agentUploadMaxFiles', { count: limits.maxFiles }))
          break
        }
        const singleLimit = asImage ? limits.maxFileBytes : fileMaxBytes
        const totalLimit = asImage ? limits.maxMessageBytes : Math.max(limits.maxMessageBytes, fileMaxBytes)
        if (file.size <= 0 || file.size > singleLimit || usedBytes + file.size > totalLimit) {
          setTabUploadError(t('agentUploadTooLarge', { limit: formatByteLimit(singleLimit) }))
          continue
        }
        usedSlots += 1
        usedBytes += file.size
        void (async () => {
          const data = encodeBase64(await file.arrayBuffer())
          const name = sanitizeName(file.name, asImage ? 'image.png' : 'file.bin')
          const res = asImage
            ? await m.uploadImage(tab, {
              name,
              mediaType: file.type,
              bytes: file.size,
              data,
              previewUrl: typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
                ? URL.createObjectURL(file)
                : undefined,
            })
            : await m.uploadFile(tab, {
              name,
              mediaType: file.type || 'application/octet-stream',
              bytes: file.size,
              data,
            })
          if (!res.ok && res.reason) {
            if (res.reason === 'CANCELLED' || m.tabs.get(key) !== tab) return
            const msg = res.reason === 'UPLOAD_TOO_LARGE'
              ? t('agentUploadTooLarge', { limit: formatByteLimit(singleLimit) })
              : res.reason === 'UPLOAD_MAX_FILES'
                ? t('agentUploadMaxFiles', { count: limits.maxFiles })
                : res.reason === 'UNSUPPORTED_MIME'
                  ? t('agentUploadUnsupported')
                  : res.reason === 'INVALID_FILE_NAME'
                    ? t('agentUploadInvalidName')
                    : res.reason === 'UPLOAD_UNCONFIRMED'
                      ? t('agentUploadUnknown')
                      : t('agentUploadFailed')
            setTabUploadError(msg)
          }
        })().catch(() => {
          if (m.tabs.get(key) !== tab) return
          setTabUploadError(t('agentUploadFailed'))
        })
      }
    }

    const frozen = tab.busy || uncertain(receipt) || m.loading.has('native')
    const breadcrumb = `${props.hostLabel} · ${backend} · ${props.workspaceLabel}`
    const fullMeta = [breadcrumb, sessionId ? tab.title : t('agentNew'), hostId, workspaceId, sessionId].filter(Boolean).join('\n')
    const uploads = tab.uploads ?? []
    const hasUnknownUpload = uploads.some(u => u.status === 'unknown')
    const hasActiveUpload = uploads.some(u => u.status === 'ready' || u.status === 'uploading' || u.status === 'unknown')
    const compactState = tab.compaction
    const compactBusy = compactState !== undefined
      && (compactState.status === 'submitting' || compactState.status === 'accepted' || compactState.status === 'running')
    const compactUnconfirmed = compactState?.status === 'unconfirmed'
    const uploadLimits = tab.controls?.uploadLimits ?? {
      maxFileBytes: (backend === 'harness' || backend === 'codex' ? 20 : 8) * 1024 * 1024,
      maxMessageBytes: (backend === 'harness' || backend === 'codex' ? 100 : 32) * 1024 * 1024,
      maxFiles: 4,
      fileMaxBytes: 20 * 1024 * 1024,
      fileSupported: true,
      supported: true,
    }
    const canPickAnyFile = !!sessionId && uploadLimits.maxFiles > 0 && (uploadLimits.supported || uploadLimits.fileSupported !== false)

    const slashQuery = sessionId ? extractSlashQuery(tab.draft) : null
    const slashCandidates: SlashCommand[] = slashQuery !== null
      ? (tab.commands ?? (backend === 'harness' ? [{ name: 'compact', description: 'Compact conversation context' }] : []))
        .filter(cmd => cmd.name.toLowerCase().startsWith(slashQuery))
      : []
    const mentionOpen = mentionMatch !== null && acDismissed !== `m:${key}:${mentionMatch.query}`
      && fileRefs !== null && fileRefs.tabKey === key && fileRefs.query === mentionMatch.query
    const slashOpen = slashQuery !== null && acDismissed !== `s:${key}:${tab.draft}` && slashCandidates.length > 0 && !mentionOpen

    const applySlashCommand = (cmd: SlashCommand) => {
      const nextDraft = cmd.name === 'compact' && !cmd.hint ? '/compact' : `/${cmd.name} `
      tab.draft = nextDraft
      setCaret(nextDraft.length)
      setAcIndex(0)
      setAcDismissed(`s:${key}:${nextDraft}`)
      m.emit()
      textareaRef.current?.focus()
    }

    const applyMention = (item: FileReferenceItem) => {
      if (!mentionMatch) return
      const token = /\s/.test(item.path) ? `@"${item.path}" ` : `@${item.path} `
      const nextDraft = tab.draft.slice(0, mentionMatch.start) + token + tab.draft.slice(mentionMatch.end)
      const nextCaret = mentionMatch.start + token.length
      tab.draft = nextDraft
      setCaret(nextCaret)
      setAcIndex(0)
      setAcDismissed(`m:${key}:${mentionMatch.query}`)
      m.emit()
      const el = textareaRef.current
      if (el) {
        el.focus()
        requestAnimationFrame(() => {
          if (document.activeElement === el) el.setSelectionRange(nextCaret, nextCaret)
        })
      }
    }

    const triggerCompactConfirm = () => {
      if (compactBusy || compactUnconfirmed || frozen || backend !== 'harness' || !sessionId) return
      props.onRequestConfirm({
        kind: 'compact',
        title: t('agentCompactConfirmTitle'),
        meta: fullMeta,
        body: t('agentCompactConfirmBody'),
        confirmLabel: '/compact',
        tone: 'primary',
        tabKey: key,
        onConfirm: () => { void m.compact(tab) },
      })
    }

    const triggerSend = () => {
      if (backend === 'harness' && sessionId && tab.draft.trim() === '/compact' && !hasActiveUpload) {
        triggerCompactConfirm()
        return
      }
      if (!m.canSend(tab)) return
      void m.dispatch(tab)
    }

    const modelState = tab.models
    const currentModel = modelState?.current
    const modelGroups = modelState?.groups ?? []
    const allModels: Array<{ provider: string; providerName: string; option: ModelOption }> = []
    for (const group of modelGroups) {
      for (const option of group.models) allModels.push({ provider: group.id, providerName: group.name, option })
    }
    const activeModelEntry = currentModel
      ? allModels.find(item => item.provider === currentModel.provider && item.option.id === currentModel.model)
      : undefined
    const activeEfforts = activeModelEntry?.option.reasoning?.efforts ?? []
    const activeModelName = activeModelEntry?.option.name ?? currentModel?.model ?? ''
    const currentEffortId = currentModel?.reasoningEffort ?? activeModelEntry?.option.reasoning?.defaultEffort
    const activeEffortName = currentEffortId
      ? (activeEfforts.find(e => e.id === currentEffortId)?.name ?? currentEffortId)
      : ''
    const modelBusy = !!tab.selectingModel || tab.busy || uncertain(receipt) || m.loading.has('native')

    const controlState = tab.controls
    const permState = controlState?.permissions
    const permOptions = (permState?.options ?? []).filter(opt => opt.value !== 'custom')
    const permCurrent = permState?.current ?? ''
    const permCurrentOpt = permOptions.find(opt => opt.value === permCurrent)
    const permLabel = permCurrent ? permissionLabelOf(t, permCurrent, permCurrentOpt?.name) : ''

    const modeState = backend !== 'harness' ? controlState?.modes : undefined
    const modeOptions = modeState?.options ?? []
    const modeCurrent = modeState?.current ?? ''
    const modeCurrentOpt = modeOptions.find(opt => opt.id === modeCurrent)

    const presetState = backend === 'harness' ? controlState?.presets : undefined
    const presetOptions = presetState?.options ?? []
    const presetCurrent = presetState?.current ?? presetOptions.find(opt => opt.isDefault)?.id ?? ''
    const presetCurrentOpt = presetOptions.find(opt => opt.id === presetCurrent)
    const controlBusy = !!tab.selectingControl || tab.busy || uncertain(receipt) || m.loading.has('native')

    const cp = tab.usage?.contextPressure
    const tu = tab.usage?.tokenUsage
    const cpRatio = cp ? Math.min(1, Math.max(0, cp.ratio)) : undefined
    const cpPct = cpRatio !== undefined ? Math.round(cpRatio * 100) : undefined
    const cpWarn = cpRatio !== undefined && cpRatio >= 0.8
    const cpDanger = cpRatio !== undefined && cpRatio >= 0.92
    const canClickCompact = backend === 'harness' && !!sessionId && cpWarn && !frozen && !compactBusy && !compactUnconfirmed

    const renderContextRing = () => {
      if (!sessionId || (!cp && !tu)) return null
      const tipParts: string[] = []
      if (cp) tipParts.push(t('agentContextTooltip', { used: formatTokenCount(cp.used), size: formatTokenCount(cp.size) }))
      if (tu) {
        const hit = cacheHitRate(tu)
        tipParts.push(`In ${formatTokenCount(tu.inputTokens)} · Out ${formatTokenCount(tu.outputTokens)}${hit !== undefined ? ` · Cache ${Math.round(hit * 100)}%` : ''}`)
      }
      if (canClickCompact) tipParts.push(t('agentContextHighHint'))
      const strokeColor = cpDanger ? 'var(--ag-danger)' : cpWarn ? 'var(--ag-warn)' : 'var(--ag-brand)'
      const ringSvg = cpRatio !== undefined ? h('svg', {
        width: 15, height: 15, viewBox: '0 0 16 16', 'aria-hidden': 'true',
        style: { transform: 'rotate(-90deg)', flex: '0 0 auto' },
      },
      h('circle', {
        cx: 8, cy: 8, r: RING_RADIUS, fill: 'none', stroke: 'var(--ag-border)', strokeWidth: 2,
      }),
      h('circle', {
        cx: 8, cy: 8, r: RING_RADIUS, fill: 'none', stroke: strokeColor, strokeWidth: 2,
        strokeLinecap: 'round',
        strokeDasharray: RING_CIRCUMFERENCE,
        strokeDashoffset: RING_CIRCUMFERENCE * (1 - cpRatio),
      })) : null
      const labelText = cpPct !== undefined
        ? `${cpPct}%`
        : formatTokenCount((tu?.inputTokens ?? 0) + (tu?.outputTokens ?? 0))
      const cls = 'agContextRingBtn' + (cpDanger ? ' isDanger' : cpWarn ? ' isWarn' : '')
      return canClickCompact
        ? h('button', {
          type: 'button',
          className: cls,
          title: tipParts.join('\n'),
          'aria-label': t('agentContextPill', { percent: cpPct ?? 0 }),
          onClick: triggerCompactConfirm,
        }, ringSvg, h('span', null, labelText))
        : h('span', { className: cls, title: tipParts.join('\n'), style: { cursor: 'default' } }, ringSvg, h('span', null, labelText))
    }

    const isQueueSend = !!sessionId && (status === 'running' || (backend !== 'harness' && (tab.localQueue?.length ?? 0) > 0))
    const sendBox = h('div', {
      className: 'agComposer' + (dragOver ? ' isDragOver' : ''),
      onDragOver: (e: DragEvent) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
        e.preventDefault()
        if (!canPickAnyFile || frozen || hasUnknownUpload) {
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
          setDragOver(false)
          return
        }
        setDragOver(true)
      },
      onDragLeave: (e: DragEvent) => {
        const current = e.currentTarget as HTMLElement | null
        const related = e.relatedTarget as Node | null
        if (!current || !related || !current.contains(related)) setDragOver(false)
      },
      onDrop: (e: DragEvent) => {
        setDragOver(false)
        const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes('Files') || (e.dataTransfer?.files?.length ?? 0) > 0
        if (!hasFiles) return
        e.preventDefault()
        if (!canPickAnyFile || frozen || hasUnknownUpload) return
        const dropped = Array.from(e.dataTransfer?.files ?? [])
        if (dropped.length > 0) handlePickedFiles(dropped)
      },
    },
      slashOpen ? h('div', { className: 'agAutocomplete', role: 'listbox', 'aria-label': t('agentSlashCommands') },
        h('div', { className: 'agAcHead' }, t('agentSlashCommands')),
        ...slashCandidates.map((cmd, idx) => h('button', {
          key: cmd.name,
          type: 'button',
          role: 'option',
          'aria-selected': idx === (acIndex % slashCandidates.length),
          className: 'agAcItem' + (idx === (acIndex % slashCandidates.length) ? ' isSelected' : ''),
          onMouseDown: (e: MouseEvent) => { e.preventDefault(); applySlashCommand(cmd) },
        },
        h('span', { className: 'agAcMain' }, `/${cmd.name}${cmd.hint ? ` ${cmd.hint}` : ''}`),
        cmd.description ? h('span', { className: 'agAcDesc' }, cmd.description) : null))) : null,
      mentionOpen && fileRefs ? h('div', { className: 'agAutocomplete', role: 'listbox', 'aria-label': t('agentFileReferences') },
        h('div', { className: 'agAcHead' }, t('agentFileReferences')),
        fileRefs.loading ? h('div', { className: 'agSidebarEmpty', style: { padding: '6px 8px' } }, t('agentFileRefLoading'))
          : fileRefs.error ? h('div', { className: 'agSidebarError', style: { padding: '6px 8px' } }, t('agentUnavailable'))
            : fileRefs.items.length === 0 ? h('div', { className: 'agSidebarEmpty', style: { padding: '6px 8px' } }, t('agentFileRefEmpty'))
              : fileRefs.items.map((item, idx) => h('button', {
                key: item.path,
                type: 'button',
                role: 'option',
                'aria-selected': idx === (acIndex % fileRefs.items.length),
                className: 'agAcItem' + (idx === (acIndex % fileRefs.items.length) ? ' isSelected' : ''),
                onMouseDown: (e: MouseEvent) => { e.preventDefault(); applyMention(item) },
              },
              h('span', { className: 'agAcMain' }, item.path),
              h('span', { className: 'agAcDesc' }, item.kind === 'directory' ? 'dir' : 'file')))) : null,
      (!sessionId && !isHero) ? h('div', { className: 'agComposerTarget' },
        h('span', { className: 'agComposerTargetText' }, t('agentSendTarget', { target: breadcrumb }))) : null,
      uploads.length > 0 ? h('div', { className: 'agUploadStrip' },
        ...uploads.map(u => h('div', {
          key: u.id,
          className: 'agUploadChip' + (u.status === 'unknown' ? ' isUnknown' : u.status === 'rejected' ? ' isErr' : ''),
          title: u.remotePath ? t('agentFileUploadedTo', { path: u.remotePath }) : u.name,
        },
        u.previewUrl
          ? h('img', { className: 'agUploadThumb', src: u.previewUrl, alt: u.name })
          : h('span', { className: 'agUploadFileIcon' }, icons.fileText(13)),
        h('span', { className: 'agUploadName' }, u.status === 'uploading' ? t('agentUploadUploading') : u.name),
        u.kind === 'file' ? h('span', { className: 'agUploadMeta' }, formatByteLimit(u.bytes)) : null,
        u.status !== 'uploading' ? h('button', {
          type: 'button',
          className: 'agIconBtn isSm',
          'aria-label': t('agentRemoveAttachment'),
          onClick: () => { m.removeUpload(tab, u.id); setTabUploadError(undefined) },
        }, icons.close(10)) : null))) : null,
      hasUnknownUpload ? h('div', { className: 'agUploadNote isWarn' }, t('agentUploadUnknown'))
        : uploadErrors[key] ? h('div', { className: 'agUploadNote isErr' }, uploadErrors[key]) : null,
      h('textarea', {
        ref: textareaRef,
        rows: isHero ? 3 : 2,
        maxLength: 65536,
        placeholder: sessionId
          ? (status === 'running' ? t('agentQueuePlaceholder') : t('agentPromptPlaceholder'))
          : t('agentNewThreadPlaceholder', { workspace: props.workspaceLabel }),
        value: tab.draft,
        disabled: frozen,
        onChange: (e: Event) => {
          const el = e.target as HTMLTextAreaElement
          tab.draft = el.value
          setCaret(el.selectionStart ?? el.value.length)
          setAcIndex(0)
          setAcDismissed('')
          m.emit()
        },
        onSelect: (e: Event) => {
          const el = e.target as HTMLTextAreaElement
          setCaret(el.selectionStart ?? el.value.length)
        },
        onPaste: (e: ClipboardEvent) => {
          if (!canPickAnyFile || frozen || hasUnknownUpload) return
          const items = Array.from(e.clipboardData?.items ?? [])
          const files: File[] = []
          for (const item of items) {
            if (item.kind === 'file') {
              const file = item.getAsFile()
              if (file) files.push(file)
            }
          }
          if (files.length > 0) {
            const plainText = e.clipboardData?.getData('text/plain') ?? ''
            const hasHtml = Array.from(e.clipboardData?.types ?? []).includes('text/html')
            const allImages = files.every(f => ALLOWED_IMAGE_MIMES.has(f.type))
            const isRichTextWithBitmap = plainText.length > 0 && allImages && (
              hasHtml
              || (files.length === 1 && plainText.trim() !== files[0]!.name && (!files[0]!.name || /^image\.\w+$/i.test(files[0]!.name)))
            )
            if (isRichTextWithBitmap) return
            e.preventDefault()
            handlePickedFiles(files)
          }
        },
        onKeyDown: (e: KeyboardEvent) => {
          if (e.isComposing) return
          if ((slashOpen && slashCandidates.length > 0) || (mentionOpen && fileRefs)) {
            const count = slashOpen ? slashCandidates.length : fileRefs!.items.length
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              if (count > 0) setAcIndex(prev => (prev + 1) % count)
              return
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault()
              if (count > 0) setAcIndex(prev => (prev - 1 + count) % count)
              return
            }
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setAcDismissed(slashOpen ? `s:${key}:${tab.draft}` : `m:${key}:${mentionMatch!.query}`)
              return
            }
            if ((e.key === 'Enter' || e.key === 'Tab') && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
              e.preventDefault()
              if (count > 0) {
                if (slashOpen) applySlashCommand(slashCandidates[acIndex % count]!)
                else applyMention(fileRefs!.items[acIndex % count]!)
              }
              return
            }
          }
          if (
            e.key === 'ArrowUp' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey
            && sessionId && tab.draft.length === 0 && uploads.length === 0 && !frozen
          ) {
            const hasPoppable = backend === 'harness'
              ? (tab.serverQueue ?? []).some(item => !(item.attachmentCount ?? 0) && !item.truncated && !tab.queueBusy?.[item.id])
              : (tab.localQueue ?? []).some(item => !item.sending && !item.unconfirmed)
            if (hasPoppable) {
              e.preventDefault()
              void m.popLastQueueToDraft(tab).then(popped => {
                if (popped) requestAnimationFrame(() => textareaRef.current?.focus())
              })
              return
            }
          }
          if (sendKeyMode === 'enter') {
            if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault()
              triggerSend()
            }
          } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            triggerSend()
          }
        },
      }),
      h('input', {
        ref: fileInputRef,
        type: 'file',
        multiple: true,
        style: { display: 'none' },
        onChange: (e: Event) => {
          const input = e.target as HTMLInputElement
          const picked = Array.from(input.files ?? [])
          input.value = ''
          if (!frozen && !hasUnknownUpload && picked.length > 0) handlePickedFiles(picked)
        },
      }),
      h('div', { className: 'agComposerBar' },
        h('div', { className: 'agComposerLeft' },
          canPickAnyFile ? h('button', {
            type: 'button',
            className: 'agIconBtn isSm',
            style: { width: 26, height: 26 },
            title: `${t('agentAttachFile')}\n${t('agentUploadFileHint', { fileLimit: formatByteLimit(uploadLimits.fileMaxBytes ?? uploadLimits.maxFileBytes) })}`,
            'aria-label': t('agentAttachFile'),
            disabled: frozen || hasUnknownUpload,
            onClick: () => fileInputRef.current?.click(),
          }, icons.paperclip(13)) : null,
          sessionId && currentModel ? h(PopoverMenu, {
            trigger: h(React.Fragment, null,
              h('span', { className: 'agPillBtnLabel' }, activeModelName),
              activeEffortName ? h('span', { className: 'agPillBtnMeta' }, activeEffortName) : null,
              icons.chevronDown(10)),
            triggerClassName: 'agPillBtn',
            triggerTitle: activeEffortName ? `${t('agentModel')} · ${activeModelName} · ${activeEffortName}` : t('agentModel'),
            disabled: modelBusy || modelGroups.length === 0,
            placement: 'up',
            align: 'left',
            searchable: true,
            searchPlaceholder: t('agentSearchModels'),
            emptyText: t('agentCmdKNoResults'),
            minWidth: 268,
            options: allModels.map(item => ({
              id: `${item.provider}\0${item.option.id}`,
              label: item.option.name,
              group: modelGroups.length > 1 ? item.providerName : undefined,
              description: item.option.description,
              selected: item.provider === currentModel.provider && item.option.id === currentModel.model,
              onSelect: () => {
                const isSame = item.provider === currentModel.provider && item.option.id === currentModel.model
                void m.selectModel(tab, {
                  provider: item.provider,
                  model: item.option.id,
                  ...(isSame && currentEffortId ? { reasoningEffort: currentEffortId } : {}),
                })
              },
            })),
            footer: activeEfforts.length > 0 ? h('div', { className: 'agEffortBox' },
              h('div', { className: 'agEffortLabel' }, t('agentThinkingEffort')),
              h('div', { className: 'agEffortSeg', role: 'group', 'aria-label': t('agentThinkingEffort') },
                ...activeEfforts.map(eff => h('button', {
                  key: eff.id,
                  type: 'button',
                  className: 'agEffortBtn' + (currentEffortId === eff.id ? ' isSelected' : ''),
                  title: eff.description,
                  'aria-pressed': currentEffortId === eff.id,
                  disabled: modelBusy,
                  onClick: () => {
                    if (eff.id !== currentEffortId) {
                      void m.selectModel(tab, {
                        provider: currentModel.provider,
                        model: currentModel.model,
                        reasoningEffort: eff.id,
                      })
                    }
                  },
                }, eff.name)))) : null,
          }) : sessionId && tab.modelsLoading ? h('button', {
            type: 'button',
            className: 'agPillBtn',
            disabled: true,
          }, h('span', { className: 'agPillBtnLabel' }, t('agentModelsLoading')))
            : sessionId && tab.modelsError ? h('button', {
              type: 'button',
              className: 'agPillBtn',
              title: t('refreshRemoteShort'),
              onClick: () => void m.loadModels(tab),
            }, icons.refresh(11), h('span', { className: 'agPillBtnLabel' }, t('agentModel'))) : null,
          sessionId && permState && permOptions.length > 0 ? h(PopoverMenu, {
            trigger: h(React.Fragment, null,
              isDangerousPermission(permCurrent) ? icons.alert(11) : icons.shield(11),
              h('span', { className: 'agPillBtnLabel' }, permLabel || t('agentPermission')),
              icons.chevronDown(10)),
            triggerClassName: 'agPillBtn' + (isDangerousPermission(permCurrent) ? ' isDanger' : ''),
            triggerTitle: t('agentPermission'),
            disabled: controlBusy,
            placement: 'up',
            align: 'left',
            minWidth: 230,
            options: permOptions.map(opt => ({
              id: opt.value,
              label: permissionLabelOf(t, opt.value, opt.name),
              description: opt.description,
              selected: opt.value === permCurrent,
              warn: isDangerousPermission(opt.value),
              onSelect: () => {
                if (opt.value === permCurrent) return
                if (isDangerousPermission(opt.value)) {
                  props.onRequestConfirm({
                    kind: 'permission',
                    title: t('agentPermConfirmTitle'),
                    meta: fullMeta,
                    body: backend === 'codex' ? t('agentCodexPermConfirmBody') : t('agentPermConfirmBody'),
                    confirmLabel: t('agentConfirmRun'),
                    tone: 'warning',
                    tabKey: key,
                    onConfirm: () => { void m.selectPermission(tab, opt.value) },
                  })
                  return
                }
                void m.selectPermission(tab, opt.value)
              },
            })),
          }) : null,
          sessionId && modeState && modeOptions.length > 0 ? h(PopoverMenu, {
            trigger: h(React.Fragment, null,
              h('span', { className: 'agPillBtnLabel' }, modeCurrentOpt?.name ?? (modeCurrent || t('agentMode'))),
              icons.chevronDown(10)),
            triggerClassName: 'agPillBtn',
            triggerTitle: t('agentMode'),
            disabled: controlBusy,
            placement: 'up',
            align: 'left',
            minWidth: 210,
            options: modeOptions.map(opt => ({
              id: opt.id,
              label: opt.name,
              description: opt.description,
              selected: opt.id === modeCurrent,
              onSelect: () => {
                if (opt.id !== modeCurrent) void m.selectMode(tab, opt.id)
              },
            })),
          }) : null,
          sessionId && presetState && presetOptions.length > 0 ? h(PopoverMenu, {
            trigger: h(React.Fragment, null,
              h('span', { className: 'agPillBtnLabel' }, presetCurrentOpt?.name ?? (presetCurrent || t('agentPreset'))),
              icons.chevronDown(10)),
            triggerClassName: 'agPillBtn',
            triggerTitle: t('agentPreset'),
            disabled: controlBusy,
            placement: 'up',
            align: 'left',
            minWidth: 220,
            options: presetOptions.map(opt => ({
              id: opt.id,
              label: opt.name,
              description: opt.broken ?? opt.description,
              disabled: opt.broken !== undefined,
              selected: opt.id === presetCurrent,
              onSelect: () => {
                if (opt.id !== presetCurrent) void m.selectPreset(tab, opt.id)
              },
            })),
          }) : null,
          tab.modelError ? h('span', { style: { fontSize: 11, color: 'var(--ag-danger)' }, title: tab.modelError }, t('agentModelSwitchFailed')) : null,
          tab.controlError ? h('span', { style: { fontSize: 11, color: 'var(--ag-danger)' } }, controlErrorLabelOf(t, tab.controlError)) : null),
        h('div', { className: 'agComposerRight' },
          renderContextRing(),
          sessionId && (status === 'running' || status === 'needs_user_input') ? h('button', {
            type: 'button',
            className: 'agSendBtn isStop',
            title: t('agentStop'),
            'aria-label': t('agentStop'),
            disabled: frozen,
            onClick: () => props.onRequestInterrupt(fullMeta),
          }, icons.stop(11)) : null,
          h('button', {
            type: 'button',
            className: isQueueSend ? 'agSendBtn isQueue' : 'agSendBtn',
            title: !sessionId ? t('agentCreate') : isQueueSend ? t('agentQueue') : t('agentSend'),
            'aria-label': !sessionId ? t('agentCreate') : isQueueSend ? t('agentQueue') : t('agentSend'),
            disabled: !m.canSend(tab),
            onClick: triggerSend,
          }, isQueueSend ? icons.queueAdd(14) : icons.send(14)))))

    if (isHero) return sendBox

    const todos = sessionId ? (tab.todos ?? fallbackTodos) : []
    return h('div', { className: 'agDock' },
      h('div', { className: 'agDockInner' },
        props.dockCards ?? null,
        todos.length > 0 ? (() => {
          const done = todos.filter(item => item.status === 'completed').length
          const activeTodo = todos.find(item => item.status === 'in_progress')
          const pct = Math.round((done / todos.length) * 100)
          const allDone = done === todos.length
          return h('details', { className: 'agTodoBar' },
            h('summary', null,
              h('span', { className: 'agTodoTrack' },
                h('span', { className: 'agTodoFill' + (allDone ? ' isDone' : ''), style: { width: `${pct}%` } })),
              h('strong', { style: { fontSize: 11, fontVariantNumeric: 'tabular-nums' } },
                t('agentTodoProgress', { done, total: todos.length })),
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 } },
                allDone ? t('agentTodoAllDone') : activeTodo?.content ?? todos.find(item => item.status === 'pending')?.content ?? '')),
            h('div', { className: 'agTodoList' },
              ...todos.map((item, idx) =>
                h('div', {
                  key: `${idx}-${item.content.slice(0, 16)}`,
                  className: 'agTodoItem' + (item.status === 'completed' ? ' isDone' : item.status === 'in_progress' ? ' isActive' : ''),
                },
                h('span', { style: { width: 12, textAlign: 'center', flexShrink: 0 } },
                  item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : '○'),
                h('span', null, item.content)))))
        })() : null,
        sessionId ? h(QueueDock, {
          model: m,
          tab,
          onFocusComposer: () => requestAnimationFrame(() => textareaRef.current?.focus()),
        }) : null,
        sendBox))
  }
}
