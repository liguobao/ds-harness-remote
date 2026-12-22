import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import {
  buildTimeline,
  classifyToolKind,
  countDiffStats,
  groupTimeline,
  parseDiffLines,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  shortToolLabel,
  type DiffRenderLine,
  type ImageAttachmentRef,
  type TimelineEntry,
  type TimelineItem,
} from '../events.js'
import { renderMathElement } from '../math.js'
import { parseMermaidDiagram, renderMermaidSvg } from '../mermaid.js'
import { sessionCapabilities, type AgentManager, type Tab } from '../model.js'
import { renderHighlightedCode } from '../syntax.js'
import { keyOf, type State } from '../watch.js'
import type { IconSet } from './icons.js'
import { firstLine, formatElapsed } from './shared.js'

const LONG_PROMPT_LINES = 14
const LONG_PROMPT_CHARS = 900

export type TimelineProps = {
  model: AgentManager
  tab: Tab
  status?: State
  copiedKey: string
  actionError?: string
  searchOpen?: boolean
  outlineOpen?: boolean
  onCloseSearch?: () => void
  onCloseOutline?: () => void
  onQuote?: (text: string) => void
  onForkAt?: (seq: number) => void
  onCopy: (id: string, value: string) => void
  onOpenLightbox: (payload: { tabKey: string; attachmentId: string; url: string; alt: string }) => void
}

function itemSearchText(item: TimelineItem): string {
  if (item.kind === 'user') return item.text
  if (item.kind === 'assistant') return item.text
  if (item.kind === 'reasoning') return item.text
  if (item.kind === 'tool') return `${item.name}\n${item.summary ?? ''}\n${item.outputText ?? ''}`
  if (item.kind === 'context') return item.text
  return ''
}

export function createTimeline(React: ClientReact, t: Translate, icons: IconSet) {
  const h = React.createElement

  return function Timeline(props: TimelineProps) {
    const { model: m, tab, status } = props
    const tabKey = keyOf(tab.target)
    const caps = sessionCapabilities(tab.target.backend)
    const [stepToggles, setStepToggles] = React.useState<Record<string, boolean>>({})
    const [openTools, setOpenTools] = React.useState<Record<string, boolean>>({})
    const [expandedPrompts, setExpandedPrompts] = React.useState<Record<string, boolean>>({})
    const [mermaidSource, setMermaidSource] = React.useState<Record<string, boolean>>({})
    const [showScrollBottom, setShowScrollBottom] = React.useState(false)
    const [elapsed, setElapsed] = React.useState<{ key: string; sec: number }>({ key: tabKey, sec: 0 })
    const [loadingOlder, setLoadingOlder] = React.useState(false)
    const [searchQuery, setSearchQuery] = React.useState('')
    const [searchIdx, setSearchIdx] = React.useState(0)
    const [pendingJump, setPendingJump] = React.useState<{ tabKey: string; seq: number; itemKey?: string; stepKey?: string; nonce: number } | null>(null)
    const searchInputRef = React.useRef<HTMLInputElement | null>(null)
    const scrollRef = React.useRef<HTMLDivElement | null>(null)
    const stickyRef = React.useRef(true)
    const prevKeyRef = React.useRef<string | undefined>(undefined)
    const runStartRef = React.useRef<number | null>(null)
    const anchorRef = React.useRef<{ prevFirstSeq: number | undefined; prevHeight: number; prevTop: number; anchorElTop?: number } | null>(null)

    const isLive = status === 'running' || (status !== 'needs_user_input' && !!tab.liveDelta)
    const isReading = !!tab.reading
    const isStepsActive = isLive || status === 'needs_user_input'
    const historyRecords = tab.history?.records
    const firstSeq = historyRecords?.[0]?.seq
    const latestSeq = historyRecords?.at(-1)?.seq
    const latestJsonLen = historyRecords?.at(-1)?.json.length ?? 0
    const liveTick = (tab.liveDelta?.text.length ?? 0) + (tab.liveDelta?.reasoning.length ?? 0)

    // Clear loadingOlder when read finishes
    React.useEffect(() => {
      if (!tab.reading && loadingOlder) setLoadingOlder(false)
    }, [tab.reading, loadingOlder])

    // Live elapsed timer only while actively running; cleaned up on stop/unmount/tab switch
    React.useEffect(() => {
      if (!isLive) {
        runStartRef.current = null
        setElapsed({ key: tabKey, sec: 0 })
        return
      }
      const started = Date.now()
      runStartRef.current = started
      setElapsed({ key: tabKey, sec: 0 })
      const timer = setInterval(() => {
        if (runStartRef.current === started) {
          setElapsed({ key: tabKey, sec: Math.floor((Date.now() - started) / 1000) })
        }
      }, 1000)
      return () => {
        clearInterval(timer)
      }
    }, [isLive, tabKey])

    // Memoize history parsing separately so streaming deltas don't re-parse the whole history
    const historyItems = React.useMemo(
      () => (historyRecords ? buildTimeline(historyRecords) : []),
      [historyRecords],
    )

    const timeline = React.useMemo(() => {
      if (!tab.liveDelta || status === 'needs_user_input') return historyItems
      const liveSeq = (historyRecords?.at(-1)?.seq ?? 0) + 1
      const next = [...historyItems]
      if (tab.liveDelta.reasoning) {
        next.push({ kind: 'reasoning', seq: liveSeq, text: tab.liveDelta.reasoning, truncated: false })
      }
      if (tab.liveDelta.text) {
        next.push({ kind: 'assistant', seq: liveSeq + 1, text: tab.liveDelta.text, images: 0, truncated: false })
      }
      return next
    }, [historyItems, historyRecords, tab.liveDelta, status])

    const entries = React.useMemo(
      () => (timeline.length > 0 ? groupTimeline(timeline, { isRunning: isStepsActive, showRaw: false }) : []),
      [timeline, isStepsActive],
    )

    // Assign stable, index-independent keys per timeline item so prepending older
    // history pages never remounts expanded thoughts/reminders or breaks tool search.
    const itemKeyMap = React.useMemo(() => {
      const map = new WeakMap<TimelineItem, string>()
      const seen = new Map<string, number>()
      const register = (item: TimelineItem) => {
        const base = item.kind === 'tool' && item.callId
          ? `tool:${item.seq}:${item.callId}`
          : `${item.kind}:${item.seq}`
        const occ = seen.get(base) ?? 0
        seen.set(base, occ + 1)
        const key = item.kind === 'tool' && item.callId && occ === 0 ? base : `${base}:${occ}`
        map.set(item, key)
      }
      for (const entry of entries) {
        if (entry.kind === 'steps') {
          for (const item of entry.items) register(item)
        } else {
          register(entry)
        }
      }
      return map
    }, [entries])
    const getItemKey = (item: TimelineItem) => itemKeyMap.get(item) ?? `${item.kind}:${item.seq}`

    const userTurns = React.useMemo(
      () => timeline.filter((it): it is Extract<TimelineItem, { kind: 'user' }> => it.kind === 'user' && it.text.trim().length > 0),
      [timeline],
    )

    const normalizedSearch = props.searchOpen ? searchQuery.trim().toLowerCase() : ''
    const searchMatches = React.useMemo(() => {
      if (!normalizedSearch) return [] as Array<{ itemKey: string; seq: number; kind: TimelineItem['kind']; stepKey?: string }>
      const hits: Array<{ itemKey: string; seq: number; kind: TimelineItem['kind']; stepKey?: string }> = []
      for (const entry of entries) {
        if (entry.kind === 'steps') {
          const stepKey = `${tabKey}:${entry.id}:${entry.completed ? 'done' : 'live'}`
          for (const item of entry.items) {
            if (itemSearchText(item).toLowerCase().includes(normalizedSearch)) {
              hits.push({ itemKey: itemKeyMap.get(item) ?? `${item.kind}:${item.seq}`, seq: item.seq, kind: item.kind, stepKey })
            }
          }
        } else if (itemSearchText(entry).toLowerCase().includes(normalizedSearch)) {
          hits.push({ itemKey: itemKeyMap.get(entry) ?? `${entry.kind}:${entry.seq}`, seq: entry.seq, kind: entry.kind })
        }
      }
      return hits
    }, [entries, itemKeyMap, normalizedSearch, tabKey])
    const matchedKeySet = React.useMemo(() => new Set(searchMatches.map(hm => hm.itemKey)), [searchMatches])
    const clampedSearchIdx = searchMatches.length > 0 ? ((searchIdx % searchMatches.length) + searchMatches.length) % searchMatches.length : 0
    const activeMatch = searchMatches[clampedSearchIdx]

    React.useEffect(() => {
      if (props.searchOpen) {
        requestAnimationFrame(() => {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        })
      }
    }, [props.searchOpen, tabKey])

    React.useEffect(() => {
      setSearchIdx(0)
    }, [normalizedSearch, tabKey])

    const jumpToTarget = React.useCallback((seq: number, itemKey?: string, stepKey?: string) => {
      stickyRef.current = false
      if (stepKey) {
        setStepToggles(prev => prev[stepKey] === true ? prev : { ...prev, [stepKey]: true })
      }
      setPendingJump(prev => ({ tabKey, seq, itemKey, stepKey, nonce: (prev?.nonce ?? 0) + 1 }))
    }, [tabKey])

    React.useEffect(() => {
      if (!pendingJump) return
      if (pendingJump.tabKey !== tabKey) {
        setPendingJump(null)
        return
      }
      if (pendingJump.stepKey && stepToggles[pendingJump.stepKey] !== true) return
      const target = pendingJump
      const raf = requestAnimationFrame(() => {
        const root = scrollRef.current
        if (!root) return
        let el: Element | null = null
        if (target.itemKey) {
          const candidates = root.querySelectorAll('[data-timeline-key]')
          for (let ci = 0; ci < candidates.length; ci++) {
            const candidate = candidates.item(ci)
            if (candidate && candidate.getAttribute('data-timeline-key') === target.itemKey) {
              el = candidate
              break
            }
          }
        }
        if (!el) el = root.querySelector(`[data-timeline-seq="${target.seq}"]`)
        if (el && typeof (el as HTMLElement).scrollIntoView === 'function') {
          ;(el as HTMLElement).scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
        setPendingJump(cur => cur?.nonce === target.nonce ? null : cur)
      })
      return () => cancelAnimationFrame(raf)
    }, [pendingJump, stepToggles, tabKey])

    const activeMatchSeq = activeMatch?.seq
    const activeMatchKey = activeMatch?.itemKey
    const activeMatchStepKey = activeMatch?.stepKey
    React.useEffect(() => {
      if (activeMatchSeq !== undefined && activeMatchKey !== undefined) {
        jumpToTarget(activeMatchSeq, activeMatchKey, activeMatchStepKey)
      }
    }, [activeMatchSeq, activeMatchKey, activeMatchStepKey, clampedSearchIdx, jumpToTarget])

    const isRetrying = isLive && !!tab.modelRetry
    const liveActivityLabel = React.useMemo(() => {
      if (!isLive) return ''
      if (tab.modelRetry) {
        return tab.modelRetry.maxAttempts !== undefined
          ? t('agentModelRetryingOf', { attempt: tab.modelRetry.attempt, max: tab.modelRetry.maxAttempts })
          : t('agentModelRetrying', { attempt: tab.modelRetry.attempt })
      }
      for (let i = timeline.length - 1; i >= 0; i--) {
        const it = timeline[i]!
        if (it.kind === 'user' || it.kind === 'turn') break
        if (it.kind === 'tool' && it.status === 'running') {
          const label = shortToolLabel(it.name)
          return it.summary ? `${label} · ${it.summary}` : label
        }
      }
      return t('agentLiveWorking')
    }, [isLive, tab.modelRetry, timeline])

    // Combined scroll management: preserve anchor when older messages prepend; sticky-bottom otherwise
    React.useEffect(() => {
      const box = scrollRef.current
      if (!box) return
      const switched = prevKeyRef.current !== tabKey
      if (switched) {
        prevKeyRef.current = tabKey
        stickyRef.current = true
        anchorRef.current = null
        setShowScrollBottom(false)
        box.scrollTop = box.scrollHeight
        return
      }
      if (anchorRef.current) {
        const anchor = anchorRef.current
        const prepended = firstSeq !== undefined && anchor.prevFirstSeq !== undefined && firstSeq < anchor.prevFirstSeq
        if (prepended) {
          const anchorEl = box.querySelector(`[data-timeline-seq="${anchor.prevFirstSeq}"]`)
          const rect = anchorEl?.getBoundingClientRect()
          if (anchorEl && rect && rect.height > 0 && anchor.anchorElTop !== undefined) {
            box.scrollTop += (rect.top - box.getBoundingClientRect().top) - anchor.anchorElTop
          } else if (box.scrollHeight > anchor.prevHeight) {
            box.scrollTop = box.scrollHeight - anchor.prevHeight + anchor.prevTop
          }
          anchorRef.current = null
        } else if (!isReading && !loadingOlder) {
          anchorRef.current = null
        } else {
          anchor.prevHeight = box.scrollHeight
          anchor.prevTop = box.scrollTop
        }
        return
      }
      if (latestSeq === undefined && liveTick === 0) return
      if (stickyRef.current) {
        box.scrollTop = box.scrollHeight
        setShowScrollBottom(false)
      }
    }, [tabKey, firstSeq, latestSeq, latestJsonLen, liveTick, isLive, isReading, loadingOlder])

    const handleLoadEarlier = () => {
      const box = scrollRef.current
      stickyRef.current = false
      if (box) {
        const anchorEl = firstSeq !== undefined ? box.querySelector(`[data-timeline-seq="${firstSeq}"]`) : null
        const rect = anchorEl?.getBoundingClientRect()
        const anchorElTop = rect && rect.height > 0 ? rect.top - box.getBoundingClientRect().top : undefined
        anchorRef.current = {
          prevFirstSeq: firstSeq,
          prevHeight: box.scrollHeight,
          prevTop: box.scrollTop,
          ...(anchorElTop !== undefined ? { anchorElTop } : {}),
        }
      }
      setLoadingOlder(true)
      void m.read(tab, true).finally(() => setLoadingOlder(false))
    }

    const renderInline = (text: string, prefix: string): unknown[] =>
      parseInlineMarkdown(text).map((tok, idx) => {
        const key = `${prefix}-${idx}`
        if (tok.type === 'code') return h('code', { key }, tok.value)
        if (tok.type === 'math') {
          const el = renderMathElement(React, tok.tex, false, key)
          return el ?? h('code', { key, className: 'agMathFallback' }, `$${tok.tex}$`)
        }
        if (tok.type === 'bold') return h('strong', { key }, tok.value)
        if (tok.type === 'italic') return h('em', { key }, tok.value)
        if (tok.type === 'link') {
          return h('a', { key, href: tok.href, target: '_blank', rel: 'noreferrer noopener' }, tok.label)
        }
        return tok.value
      })

    const renderDiff = (lines: DiffRenderLine[], keyPrefix: string) =>
      h('div', { key: keyPrefix, className: 'agDiff' },
        h('div', { className: 'agDiffInner' },
          ...lines.map((line, idx) => {
            if (line.kind === 'meta' || line.kind === 'hunk') {
              return h('div', {
                key: `${keyPrefix}-${idx}`,
                className: 'agDiffRow isFullRow ' + (line.kind === 'hunk' ? 'isHunk' : 'isMeta'),
              }, h('span', { className: 'agDiffFull' }, line.text || ' '))
            }
            const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
            const hasUnifiedPrefix = line.kind === 'add'
              ? line.text.startsWith('+')
              : line.kind === 'del'
                ? line.text.startsWith('-')
                : line.text.startsWith(' ')
            const body = hasUnifiedPrefix ? line.text.slice(1) : line.text
            return h('div', {
              key: `${keyPrefix}-${idx}`,
              className: 'agDiffRow' + (line.kind === 'add' ? ' isAdd' : line.kind === 'del' ? ' isDel' : ''),
            },
            h('span', { className: 'agDiffGutter' }, line.oldLine ?? ''),
            h('span', { className: 'agDiffGutter' }, line.newLine ?? ''),
            h('span', { className: 'agDiffSign' }, sign),
            h('span', { className: 'agDiffCode' }, body || ' '))
          })))

    const renderImages = (refs: ImageAttachmentRef[] | undefined, totalImages: number, keyPrefix: string) => {
      const list = refs ?? []
      const unreferenced = Math.max(0, totalImages - list.length)
      if (!list.length && unreferenced === 0) return null
      return h('div', { key: `${keyPrefix}-imgs`, className: 'agImgGallery' },
        ...list.map((ref, idx) => {
          const preview = tab.imageUrls?.get(ref.attachmentId)
          if (preview?.url) {
            return h('button', {
              key: `${keyPrefix}-img-${idx}`,
              type: 'button',
              className: 'agImgCard',
              title: t('agentImageLightbox'),
              onClick: () => props.onOpenLightbox({
                tabKey,
                attachmentId: ref.attachmentId,
                url: preview.url!,
                alt: t('agentImageLightbox'),
              }),
            }, h('img', { className: 'agImgThumb', src: preview.url, alt: t('agentImageLightbox') }))
          }
          return h('button', {
            key: `${keyPrefix}-img-${idx}`,
            type: 'button',
            className: 'agBtn',
            disabled: !!preview?.loading,
            onClick: () => void m.loadImageAttachment(tab, ref),
          }, preview?.loading ? t('agentImageLoading') : preview?.error ? t('agentImageLoadFailed') : t('agentPreviewImage'))
        }),
        unreferenced > 0
          ? h('span', {
            key: `${keyPrefix}-unr`,
            style: { fontSize: 11, color: 'var(--ag-dim)', alignSelf: 'center' },
          }, `${t('agentImagePlaceholder')} ×${unreferenced}`)
          : null)
    }

    const renderMarkdown = (text: string, scopeKey: string) =>
      parseMarkdownBlocks(text).map((block, idx) => {
        const key = `${scopeKey}-md-${idx}`
        if (block.type === 'math') {
          const el = renderMathElement(React, block.tex, true, `${key}-ml`)
          return h('div', { key, className: 'agMathBlock' },
            el ?? h('pre', { className: 'agMathFallbackBlock' }, h('code', null, block.tex)))
        }
        if (block.type === 'code') {
          const copyId = `code:${key}`
          const langLower = block.lang.toLowerCase()
          if (langLower === 'mermaid') {
            const parsed = parseMermaidDiagram(block.code)
            if (parsed.ok) {
              const showSrc = !!mermaidSource[key]
              return h('div', { key, className: 'agCodeBlock agMermaidCard' },
                h('div', { className: 'agCodeHead' },
                  h('span', null, 'mermaid'),
                  h('div', { className: 'agMermaidHeadActions' },
                    h('button', {
                      type: 'button',
                      className: 'agCodeCopy',
                      onClick: () => setMermaidSource(prev => ({ ...prev, [key]: !showSrc })),
                    }, t(showSrc ? 'agentMermaidDiagram' : 'agentMermaidSource')),
                    h('button', {
                      type: 'button',
                      className: 'agCodeCopy',
                      onClick: () => props.onCopy(copyId, block.code),
                    },
                    props.copiedKey === copyId ? icons.check(11) : icons.copy(11),
                    props.copiedKey === copyId ? t('agentCopied') : t('agentCopy')))),
                showSrc
                  ? h('pre', null, h('code', null, block.code))
                  : h('div', { className: 'agMermaidBody' }, renderMermaidSvg(React, parsed.diagram, key)))
            }
          }
          const diff = langLower === 'diff' || langLower === 'patch' ? parseDiffLines(block.code, true) : undefined
          const highlighted = !diff ? renderHighlightedCode(React, block.code, block.lang, `${key}-hl`) : undefined
          return h('div', { key, className: 'agCodeBlock' },
            h('div', { className: 'agCodeHead' },
              h('span', null, block.lang || 'code'),
              h('button', {
                type: 'button',
                className: 'agCodeCopy',
                onClick: () => props.onCopy(copyId, block.code),
              },
              props.copiedKey === copyId ? icons.check(11) : icons.copy(11),
              props.copiedKey === copyId ? t('agentCopied') : t('agentCopy'))),
            diff ? renderDiff(diff, `${key}-diff`) : h('pre', null, h('code', null, ...(highlighted ?? [block.code]))))
        }
        if (block.type === 'table') {
          return h('div', { key, className: 'agTableWrap' },
            h('table', { className: 'agTable' },
              h('thead', null,
                h('tr', null, ...block.headers.map((head, cIdx) =>
                  h('th', {
                    key: `${key}-h-${cIdx}`,
                    style: block.alignments[cIdx] ? { textAlign: block.alignments[cIdx]! } : undefined,
                  }, ...renderInline(head, `${key}-h-${cIdx}`))))),
              h('tbody', null, ...block.rows.map((row, rIdx) =>
                h('tr', { key: `${key}-r-${rIdx}` }, ...row.map((cell, cIdx) =>
                  h('td', {
                    key: `${key}-r-${rIdx}-c-${cIdx}`,
                    style: block.alignments[cIdx] ? { textAlign: block.alignments[cIdx]! } : undefined,
                  }, ...renderInline(cell, `${key}-r-${rIdx}-c-${cIdx}`))))))))
        }
        if (block.type === 'heading') return h(`h${Math.min(4, Math.max(1, block.level))}`, { key }, ...renderInline(block.text, key))
        if (block.type === 'quote') return h('blockquote', { key }, ...renderInline(block.text, key))
        if (block.type === 'list') {
          return h(block.ordered ? 'ol' : 'ul', { key },
            ...block.items.map((item, itemIdx) => h('li', { key: `${key}-${itemIdx}` }, ...renderInline(item, `${key}-${itemIdx}`))))
        }
        return h('p', { key }, ...renderInline(block.text, key))
      })

    const hitCls = (itemKey: string) => activeMatch?.itemKey === itemKey
      ? ' isSearchHit isSearchActive'
      : matchedKeySet.has(itemKey) ? ' isSearchHit' : ''

    const renderMsgActions = (keyId: string, text: string, seq: number, allowFork: boolean) => {
      if (!text.trim()) return null
      const copyId = `msg:${keyId}`
      return h('div', { className: 'agMsgActions' },
        h('button', {
          type: 'button',
          className: 'agMsgActionBtn',
          title: t('agentCopyMessage'),
          'aria-label': t('agentCopyMessage'),
          onClick: () => props.onCopy(copyId, text),
        }, props.copiedKey === copyId ? icons.check(11) : icons.copy(11),
        props.copiedKey === copyId ? t('agentCopied') : t('agentCopy')),
        props.onQuote ? h('button', {
          type: 'button',
          className: 'agMsgActionBtn',
          title: t('agentQuoteMessage'),
          'aria-label': t('agentQuoteMessage'),
          onClick: () => props.onQuote?.(text),
        }, icons.quote(11), t('agentQuoteMessage')) : null,
        allowFork && props.onForkAt && tab.target.backend === 'harness' && caps.fork && seq > 0 ? h('button', {
          type: 'button',
          className: 'agMsgActionBtn',
          title: t('agentForkFromHere'),
          'aria-label': t('agentForkFromHere'),
          disabled: !!tab.busy || m.mutating.has(`fork:${tabKey}`),
          onClick: () => props.onForkAt?.(seq),
        }, icons.fork(11), t('agentForkFromHere')) : null)
    }

    const renderItem = (item: TimelineItem) => {
      const itemKey = getItemKey(item)
      if (item.kind === 'turn') {
        if (item.phase === 'start' || !item.failed) return null
        const label = `${t('agentTurnFailed')}${item.reason ? ' · ' + item.reason : ''}`
        return h('div', { key: `${itemKey}-${item.phase}`, 'data-timeline-seq': item.seq, className: 'agTurnDivider isFailed' }, label)
      }
      if (item.kind === 'context') {
        return h('details', {
          key: itemKey,
          'data-timeline-seq': item.seq,
          'data-timeline-key': itemKey,
          className: 'agContextRow' + hitCls(itemKey),
          onToggle: (event: Event) => event.stopPropagation(),
        },
        h('summary', null, `${t('agentContext')} · ${item.sourceKind}`, h('span', null, `(${item.text.length})`)),
        h('pre', { className: 'agToolPre' }, item.text, item.truncated ? '…' : ''))
      }
      if (item.kind === 'user') {
        const promptKey = `${tabKey}:p:${itemKey}`
        const lineCount = item.text ? item.text.split('\n').length : 0
        const isLong = lineCount > LONG_PROMPT_LINES || item.text.length > LONG_PROMPT_CHARS
        const isExpanded = !!expandedPrompts[promptKey]
        const hasImages = (item.imageRefs?.length ?? 0) > 0 || item.images > 0
        const mediaOnly = !item.text && hasImages
        return h('div', { key: itemKey, 'data-timeline-seq': item.seq, 'data-timeline-key': itemKey, className: 'agPromptWrap' + hitCls(itemKey) },
          ...item.reminders.map((rem, rIdx) =>
            h('details', {
              key: `rem-${rIdx}`,
              className: 'agReminderTag',
              onToggle: (event: Event) => event.stopPropagation(),
            },
            h('summary', null, t('agentReminder'), h('span', { style: { opacity: 0.7 } }, firstLine(rem, 42))),
            h('pre', { className: 'agReminderBody' }, rem))),
          (item.text || hasImages) ? h('div', { className: 'agPrompt' + (mediaOnly ? ' isMediaOnly' : '') },
            item.text ? h('pre', {
              className: 'agPromptText' + (isLong && !isExpanded ? ' isClamped' : ''),
            }, item.text, item.truncated ? '…' : '') : null,
            isLong ? h('button', {
              type: 'button',
              className: 'agPromptToggle',
              'aria-expanded': isExpanded,
              onClick: () => setExpandedPrompts(prev => ({ ...prev, [promptKey]: !isExpanded })),
            }, t(isExpanded ? 'agentCollapsePrompt' : 'agentShowFullPrompt')) : null,
            renderImages(item.imageRefs, item.images, `${tabKey}-${itemKey}`)) : null,
          item.text ? renderMsgActions(`${tabKey}:${itemKey}`, item.text, item.seq, false) : null)
      }
      if (item.kind === 'reasoning') {
        return h('details', {
          key: itemKey,
          'data-timeline-seq': item.seq,
          'data-timeline-key': itemKey,
          className: 'agThought' + hitCls(itemKey),
          onToggle: (event: Event) => event.stopPropagation(),
        },
        h('summary', null,
          h('span', { className: 'agToolChevron' }, icons.chevronRight(11)),
          h('span', null, t('agentThought')),
          h('span', { className: 'agThoughtPreview' }, firstLine(item.text, 72))),
        h('div', { className: 'agThoughtBody' }, item.text, item.truncated ? '…' : ''))
      }
      if (item.kind === 'assistant') {
        const isStreamingItem = !!tab.liveDelta && item.seq > (historyRecords?.at(-1)?.seq ?? 0)
        return h('div', {
          key: itemKey,
          'data-timeline-seq': item.seq,
          'data-timeline-key': itemKey,
          className: 'agProse' + (isStreamingItem ? ' isStreaming' : '') + hitCls(itemKey),
        },
          ...renderMarkdown(item.text, `${tabKey}-${itemKey}`),
          renderImages(item.imageRefs, item.images, `${tabKey}-${itemKey}`),
          item.truncated ? h('span', { className: 'agTruncNote' }, '…') : null,
          !isStreamingItem ? renderMsgActions(`${tabKey}:${itemKey}`, item.text, item.seq, true) : null)
      }
      if (item.kind === 'tool') {
        const dotCls = item.status === 'failed' ? 'isFailed' : item.status === 'running' ? 'isRunning' : 'isIdle'
        const toolKind = classifyToolKind(item.name)
        const label = shortToolLabel(item.name)
        const stats = item.diffLines ? countDiffStats(item.diffLines) : undefined
        const hasDiffStats = !!stats && (stats.additions > 0 || stats.deletions > 0)
        const toolKey = `${tabKey}:${itemKey}`
        const isToolOpen = !!openTools[toolKey]
        const outCopyId = `tool-out:${tabKey}:${itemKey}`
        const trimmedArgs = item.argsText ? item.argsText.trim() : ''
        const isJsonArgs = isToolOpen && (trimmedArgs.startsWith('{') || trimmedArgs.startsWith('['))
        const highlightedArgs = isJsonArgs ? renderHighlightedCode(React, item.argsText, 'json', `${toolKey}-args`) : undefined
        return h('details', {
          key: itemKey,
          'data-timeline-seq': item.seq,
          'data-timeline-key': itemKey,
          className: 'agTool' + (item.status === 'failed' ? ' isFailed' : '') + hitCls(itemKey),
          open: isToolOpen,
          onToggle: (event: Event) => {
            event.stopPropagation()
            if (event.target !== event.currentTarget) return
            const nextOpen = (event.currentTarget as HTMLDetailsElement).open
            setOpenTools(prev => prev[toolKey] === nextOpen ? prev : { ...prev, [toolKey]: nextOpen })
          },
        },
        h('summary', { title: item.name },
          h('span', { className: `agDot ${dotCls}` }),
          h('span', { style: { color: item.status === 'failed' ? 'var(--ag-danger)' : 'var(--ag-dim)', display: 'inline-flex', flexShrink: 0 } },
            icons.toolIcon(toolKind, 12)),
          h('span', { className: 'agToolLabel' }, label),
          item.summary ? h('span', { className: 'agToolSummary' }, item.summary) : null,
          hasDiffStats ? h('span', { className: 'agDiffStat' },
            stats.additions > 0 ? h('span', { className: 'agDiffAdd' }, `+${stats.additions}`) : null,
            stats.deletions > 0 ? h('span', { className: 'agDiffDel' }, `-${stats.deletions}`) : null) : null,
          h('span', { className: 'agToolChevron' }, icons.chevronRight(11))),
        isToolOpen ? h('div', { className: 'agToolDetail' },
          item.diffLines ? renderDiff(item.diffLines, `${tabKey}-td-${itemKey}`) : null,
          item.argsText ? h(React.Fragment, null,
            h('span', { className: 'agToolPreLabel' }, t('agentToolArgs')),
            h('pre', { className: 'agToolPre' }, ...(highlightedArgs ?? [item.argsText]))) : null,
          item.outputText ? h(React.Fragment, null,
            h('div', { className: 'agToolPreHead' },
              h('span', { className: 'agToolPreLabel' }, t('agentToolOutput')),
              h('button', {
                type: 'button',
                className: 'agCodeCopy',
                onClick: () => props.onCopy(outCopyId, item.outputText),
              },
              props.copiedKey === outCopyId ? icons.check(11) : icons.copy(11),
              props.copiedKey === outCopyId ? t('agentCopied') : t('agentCopy'))),
            h('pre', { className: 'agToolPre' }, item.outputText, item.truncated ? '…' : '')) : null) : null)
      }
      if (item.kind === 'approval') {
        return h('div', { key: itemKey, className: 'agApprovalInline' },
          h('span', null, t(item.phase === 'asked' ? 'agentApprovalAsked' : 'agentApprovalDecided')),
          h('span', { style: { fontFamily: 'var(--ag-mono)', fontSize: 11 } }, item.label))
      }
      return null
    }

    const renderEntry = (entry: TimelineEntry) => {
      if (entry.kind !== 'steps') return renderItem(entry)
      const toggleKey = `${tabKey}:${entry.id}:${entry.completed ? 'done' : 'live'}`
      const isOpen = stepToggles[toggleKey] ?? !entry.completed
      const parts: string[] = []
      if (entry.toolCount) parts.push(t('agentStepTools', { count: entry.toolCount }))
      if (entry.reasoningCount) parts.push(t('agentStepThoughts', { count: entry.reasoningCount }))
      if (entry.otherCount) parts.push(t('agentStepOther', { count: entry.otherCount }))
      if (entry.failedToolCount) parts.push(t('agentStepFailed', { count: entry.failedToolCount }))
      const dotCls = !entry.completed ? 'isRunning' : entry.failedToolCount ? 'isFailed' : 'isIdle'
      return h('details', {
        key: `${entry.id}-${entry.completed ? 'done' : 'live'}`,
        className: 'agSteps',
        open: isOpen,
        onToggle: (event: Event) => {
          if (event.target !== event.currentTarget) return
          const nextOpen = (event.currentTarget as HTMLDetailsElement).open
          setStepToggles(prev => prev[toggleKey] === nextOpen ? prev : { ...prev, [toggleKey]: nextOpen })
        },
      },
      h('summary', null,
        h('span', { className: `agDot ${dotCls}` }),
        h('span', null, t(entry.completed ? 'agentStepsDoneShort' : 'agentStepsLiveShort', { summary: parts.join(' · ') })),
        h('span', { className: 'agToolChevron' }, icons.chevronRight(11))),
      h('div', { className: 'agStepsBody' },
        ...entry.items.map(item => renderItem(item))))
    }

    const shownElapsed = elapsed.key === tabKey ? elapsed.sec : 0

    return h(React.Fragment, null,
      tab.error ? h('div', { role: 'alert', className: 'agInlineAlert' }, t('agentUnavailable')) : null,
      props.actionError ? h('div', { role: 'alert', className: 'agInlineAlert' }, props.actionError) : null,
      h('div', { className: 'agScrollWrap' },
        props.searchOpen ? h('div', { className: 'agSearchBarFloat', role: 'search' },
          icons.search(12),
          h('input', {
            ref: searchInputRef,
            type: 'search',
            className: 'agSearchFloatInput',
            placeholder: t('agentInThreadSearchPlaceholder'),
            value: searchQuery,
            onChange: (e: Event) => setSearchQuery((e.target as HTMLInputElement).value),
            onKeyDown: (e: KeyboardEvent) => {
              if (e.isComposing) return
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); props.onCloseSearch?.() }
              else if (e.key === 'Enter' && searchMatches.length > 0) {
                e.preventDefault()
                setSearchIdx(prev => e.shiftKey ? prev - 1 : prev + 1)
              }
            },
          }),
          normalizedSearch ? h('span', { className: 'agSearchFloatCount' },
            searchMatches.length > 0 ? `${clampedSearchIdx + 1}/${searchMatches.length}` : '0/0') : null,
          h('button', {
            type: 'button',
            className: 'agIconBtn isSm',
            disabled: searchMatches.length === 0,
            title: t('agentSearchPrev'),
            'aria-label': t('agentSearchPrev'),
            onClick: () => setSearchIdx(prev => prev - 1),
          }, icons.chevronUp(12)),
          h('button', {
            type: 'button',
            className: 'agIconBtn isSm',
            disabled: searchMatches.length === 0,
            title: t('agentSearchNext'),
            'aria-label': t('agentSearchNext'),
            onClick: () => setSearchIdx(prev => prev + 1),
          }, icons.chevronDown(12)),
          h('button', {
            type: 'button',
            className: 'agIconBtn isSm',
            title: t('close'),
            'aria-label': t('close'),
            onClick: () => props.onCloseSearch?.(),
          }, icons.close(11))) : null,
        props.outlineOpen ? h('div', { className: 'agOutlineMenu', role: 'dialog', 'aria-label': t('agentTurnOutline') },
          h('div', { className: 'agOutlineHead' },
            h('span', null, t('agentTurnOutline')),
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('close'),
              'aria-label': t('close'),
              onClick: () => props.onCloseOutline?.(),
            }, icons.close(11))),
          userTurns.length === 0
            ? h('div', { className: 'agOutlineEmpty' }, t('agentTurnOutlineEmpty'))
            : h('div', { className: 'agOutlineList' },
              ...userTurns.map((turn, tIdx) =>
                h('button', {
                  key: `out-${turn.seq}-${tIdx}`,
                  type: 'button',
                  className: 'agOutlineRow',
                  onClick: () => {
                    jumpToTarget(turn.seq, 'user')
                    props.onCloseOutline?.()
                  },
                },
                h('span', { className: 'agOutlineNum' }, `#${tIdx + 1}`),
                h('span', { className: 'agOutlineText' }, firstLine(turn.text, 64)))))) : null,
        h('div', {
          className: 'agScroll',
          key: tabKey,
          ref: scrollRef,
          onScroll: (event: Event) => {
            const box = event.currentTarget as HTMLDivElement
            const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120
            stickyRef.current = nearBottom
            setShowScrollBottom(cur => cur === !nearBottom ? cur : !nearBottom)
          },
        },
        h('div', { className: 'agColumn' },
          tab.reading && !tab.history
            ? h('div', { className: 'agSidebarEmpty', style: { textAlign: 'center', padding: 16 } }, t('agentWaiting'))
            : null,
          tab.history?.nextCursor
            ? h('div', { className: 'agEarlierWrap' },
              h('button', {
                type: 'button',
                className: 'agBtn isGhost',
                disabled: !!tab.reading,
                onClick: handleLoadEarlier,
              }, loadingOlder && tab.reading ? t('agentWaiting') : t('agentEarlier')))
            : null,
          ...entries.map(entry => renderEntry(entry)),
          isLive ? h('div', { className: 'agLiveRow' + (isRetrying ? ' isRetrying' : '') },
            h('span', { className: 'agDot ' + (isRetrying ? 'isNeeds' : 'isRunning'), 'aria-hidden': 'true' }),
            h('span', { className: 'agLiveLabel', role: 'status', 'aria-live': 'polite' }, liveActivityLabel),
            h('span', { className: 'agLiveTime', 'aria-hidden': 'true' }, formatElapsed(shownElapsed))) : null,
          tab.reading && tab.history && !loadingOlder
            ? h('div', { className: 'agSidebarEmpty', style: { textAlign: 'center' } }, t('agentWaiting'))
            : null)),
        h('div', { className: 'agScrollFade', 'aria-hidden': 'true' }),
        showScrollBottom ? h('button', {
          type: 'button',
          className: 'agJumpBottom',
          onClick: () => {
            const box = scrollRef.current
            if (box) box.scrollTop = box.scrollHeight
            stickyRef.current = true
            setShowScrollBottom(false)
          },
        }, icons.arrowDown(12), t('agentScrollBottom')) : null))
  }
}
