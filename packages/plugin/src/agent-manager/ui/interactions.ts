import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { uncertain, type AgentManager, type Tab } from '../model.js'
import { keyOf } from '../watch.js'
import type { IconSet } from './icons.js'
import type { ConfirmDialog } from './shared.js'

export type InteractionsProps = {
  model: AgentManager
  tab: Tab
  fullMeta: string
  onRequestNative: (meta: string, isNeeds: boolean) => void
  onRequestConfirm: (dialog: ConfirmDialog) => void
}

export function createInteractions(React: ClientReact, t: Translate, icons: IconSet) {
  const h = React.createElement

  return function Interactions(props: InteractionsProps) {
    const { model: m, tab, fullMeta } = props
    const key = keyOf(tab.target)
    const { receipt } = tab
    const compactState = tab.compaction
    const compactBusy = compactState !== undefined
      && (compactState.status === 'submitting' || compactState.status === 'accepted' || compactState.status === 'running')
    const compactUnconfirmed = compactState?.status === 'unconfirmed'
    const [questionDrafts, setQuestionDrafts] = React.useState<Record<string, { selected: Record<string, string[]>; custom: Record<string, string> }>>({})
    const [now, setNow] = React.useState(() => Date.now())

    const hasTimedQuestion = (tab.interactions ?? []).some(
      item => item.kind === 'question' && !item.requiresNative && item.deadline !== undefined,
    )
    React.useEffect(() => {
      if (!hasTimedQuestion) return
      setNow(Date.now())
      const timer = setInterval(() => setNow(Date.now()), 250)
      return () => clearInterval(timer)
    }, [hasTimedQuestion])

    const showReceipt = !!receipt && receipt.status !== 'accepted' && receipt.status !== 'pending'

    const hasAnything = (tab.interactions?.length ?? 0) > 0
      || !!tab.interactionNotice
      || showReceipt
      || !!compactState

    if (!hasAnything) return null

    return h('div', { className: 'agDockCards' },
      tab.interactionNotice === 'expired' ? h('div', { className: 'agNoticeStrip', role: 'status' },
        h('span', { className: 'agNoticeText' }, t('agentInteractionExpired')),
        h('button', {
          type: 'button',
          className: 'agIconBtn isSm',
          'aria-label': t('close'),
          onClick: () => { tab.interactionNotice = undefined; m.emit() },
        }, icons.close(11))) : null,
      ...(tab.interactions ?? []).map(item => {
        const st = tab.interactionStates?.[item.id]
        const locked = st?.phase === 'submitting' || st?.phase === 'unknown' || m.loading.has('native')
        if (item.requiresNative) {
          return h('div', { key: item.id, className: 'agInteractionCard isApproval', role: 'alert' },
            h('div', { className: 'agInteractionHead' },
              h('span', { className: 'agInteractionTitle' },
                icons.alert(13),
                t(item.kind === 'question' ? 'agentQuestionAsked' : 'agentApprovalAsked')),
              item.toolName ? h('span', { className: 'agToolLabel' }, item.toolName) : null),
            h('div', { className: 'agInteractionWarn' }, t('agentInteractionNativeOnly')),
            h('div', { className: 'agInteractionActions' },
              h('button', {
                type: 'button',
                className: 'agBtn isPrimary',
                disabled: m.writing || m.loading.has('native'),
                onClick: () => props.onRequestNative(fullMeta, true),
              }, icons.external(12), t('agentHandle'))))
        }
        if (item.kind === 'question') {
          const draftKey = `${key}:${item.id}`
          const draft = questionDrafts[draftKey] ?? { selected: {}, custom: {} }
          const questions = item.questions ?? []
          const hasAnswer = questions.length > 0 && questions.every(q => (draft.selected[q.id]?.length ?? 0) > 0 || !!(draft.custom[q.id]?.trim()))
          const remaining = item.deadline !== undefined ? Math.max(0, Math.ceil((item.deadline - now) / 1000)) : undefined
          const expired = item.state === 'open' && remaining === 0
          const attend = () => {
            if (item.canHoldTimeout && item.deadline !== undefined && item.state !== 'continued') {
              void m.holdQuestionTimeout(tab, item.id)
            }
          }
          return h('div', { key: item.id, className: 'agInteractionCard isQuestion', role: 'region', 'aria-label': t('agentQuestionAsked') },
            h('div', { className: 'agInteractionHead' },
              h('span', { className: 'agInteractionTitle' }, t('agentQuestionAsked')),
              remaining !== undefined ? h('span', {
                className: 'agQuestionCountdown' + (remaining <= 10 ? ' isUrgent' : ''),
              }, remaining > 0 ? t('agentQuestionRemaining', { seconds: remaining }) : t('agentQuestionExpired')) : null),
            ...questions.map(q => {
              const chosen = draft.selected[q.id] ?? []
              return h('div', { key: q.id, className: 'agQuestionField' },
                h('div', { className: 'agQuestionLabel' }, q.header ? `${q.header} · ${q.question}` : q.question),
                q.options?.length ? h('div', { className: 'agQuestionOpts' },
                  ...q.options.map((opt, idx) => {
                    const isSel = chosen.includes(opt.label)
                    return h('button', {
                      key: opt.label,
                      type: 'button',
                      disabled: locked || expired,
                      'aria-pressed': isSel,
                      className: 'agQuestionOpt' + (isSel ? ' isSelected' : ''),
                      onClick: () => {
                        attend()
                        setQuestionDrafts(prev => {
                          const cur = prev[draftKey] ?? { selected: {}, custom: {} }
                          const prevList = cur.selected[q.id] ?? []
                          const nextList = q.multiSelect
                            ? (prevList.includes(opt.label) ? prevList.filter(v => v !== opt.label) : [...prevList, opt.label])
                            : [opt.label]
                          return {
                            ...prev,
                            [draftKey]: {
                              ...cur,
                              selected: { ...cur.selected, [q.id]: nextList },
                              custom: q.multiSelect ? cur.custom : { ...cur.custom, [q.id]: '' },
                            },
                          }
                        })
                      },
                    },
                    h('span', { className: 'agQuestionNum' }, String(idx + 1)),
                    h('span', null,
                      h('span', null, opt.label),
                      opt.description ? h('span', { className: 'agQuestionDesc' }, opt.description) : null))
                  })) : null,
                h('input', {
                  type: 'text',
                  className: 'agModalInput',
                  disabled: locked || expired,
                  placeholder: t('agentQuestionPlaceholder'),
                  value: draft.custom[q.id] ?? '',
                  onFocus: attend,
                  onChange: (e: Event) => {
                    const val = (e.target as HTMLInputElement).value
                    setQuestionDrafts(prev => {
                      const cur = prev[draftKey] ?? { selected: {}, custom: {} }
                      return {
                        ...prev,
                        [draftKey]: {
                          ...cur,
                          selected: (!q.multiSelect && val.length > 0) ? { ...cur.selected, [q.id]: [] } : cur.selected,
                          custom: { ...cur.custom, [q.id]: val },
                        },
                      }
                    })
                  },
                }))
            }),
            st?.phase === 'unknown' ? h('div', { className: 'agInteractionWarn' }, t('agentInteractionUnknown')) : null,
            st?.phase === 'rejected' ? h('div', { className: 'agInteractionErr' }, t('agentInteractionRejected')) : null,
            h('div', { className: 'agInteractionActions' },
              h('button', {
                type: 'button',
                className: 'agBtn isPrimary',
                disabled: locked || expired || !hasAnswer,
                onClick: () => {
                  const answers = questions.map(q => {
                    const freeText = draft.custom[q.id]?.trim()
                    return { id: q.id, selected: draft.selected[q.id] ?? [], ...(freeText ? { custom: freeText } : {}) }
                  })
                  void m.answerQuestion(tab, item.id, answers)
                },
              }, t('agentAnswerSubmit')),
              st?.phase === 'unknown' ? h('button', {
                type: 'button',
                className: 'agBtn',
                onClick: () => void m.reconcileInteraction(tab, item.id),
              }, t('agentRefreshCheck')) : null))
        }
        return h('div', { key: item.id, className: 'agInteractionCard isApproval', role: 'region', 'aria-label': t('agentApprovalAsked') },
          h('div', { className: 'agInteractionHead' },
            h('span', { className: 'agInteractionTitle' }, icons.alert(13), t('agentApprovalAsked')),
            item.toolName ? h('span', { className: 'agToolLabel' }, item.toolName) : null),
          item.summary ? h('div', { className: 'agInteractionSummary' }, item.summary) : null,
          item.reason ? h('div', { className: 'agInteractionSummary', style: { color: 'var(--ag-muted)' } }, item.reason) : null,
          item.argsText ? h('details', { className: 'agTool' },
            h('summary', null, h('span', { className: 'agToolChevron' }, icons.chevronRight(11)), h('span', null, t('agentToolArgs'))),
            h('pre', { className: 'agToolPre', style: { marginTop: 4 } }, item.argsText)) : null,
          st?.phase === 'unknown' ? h('div', { className: 'agInteractionWarn' }, t('agentInteractionUnknown')) : null,
          st?.phase === 'rejected' ? h('div', { className: 'agInteractionErr' }, t('agentInteractionRejected')) : null,
          h('div', { className: 'agInteractionActions' },
            h('button', {
              type: 'button', className: 'agBtn isPrimary', disabled: locked,
              onClick: () => void m.respondApproval(tab, item.requestHandle, 'allow-once'),
            }, t('agentAllowOnce')),
            h('button', {
              type: 'button', className: 'agBtn isDangerSoft', disabled: locked,
              onClick: () => void m.respondApproval(tab, item.requestHandle, 'reject-once'),
            }, t('agentRejectOnce')),
            h('button', {
              type: 'button', className: 'agBtn isGhost', disabled: locked,
              onClick: () => void m.respondApproval(tab, item.requestHandle, 'cancel'),
            }, t('agentCancelAction')),
            st?.phase === 'unknown' ? h('button', {
              type: 'button', className: 'agBtn',
              onClick: () => void m.reconcileInteraction(tab, item.id),
            }, t('agentRefreshCheck')) : null))
      }),
      showReceipt && receipt ? h('div', {
        role: 'status',
        className: 'agNoticeStrip' + (receipt.status === 'rejected' ? ' isErr' : ' isWarn'),
      },
      h('strong', null, t(tab.action === 'create' ? 'agentNew' : tab.action === 'interrupt' ? 'agentInterrupt' : 'agentSend')),
      h('span', { className: 'agNoticeText' },
        t(receipt.status === 'rejected' ? 'agentRejected' : 'agentUnknown'),
        receipt.reason ? ' · ' + ((receipt.reason === 'ACP_SESSION_BUSY' || receipt.reason === 'CODEX_SESSION_BUSY') ? t('agentBusy')
          : receipt.reason === 'REMOTE_PREFLIGHT_FAILED' ? t('agentPreflight') : receipt.reason) : ''),
      uncertain(receipt) ? h('button', {
        type: 'button',
        className: 'agBtn',
        disabled: tab.busy,
        onClick: () => void m.reconcile(tab),
      }, t('agentReview')) : null,
      uncertain(receipt) && !tab.busy ? h('button', {
        type: 'button',
        className: 'agBtn isDangerSoft',
        onClick: () => props.onRequestConfirm({
          kind: 'reset',
          title: t('agentReset'),
          meta: fullMeta,
          body: t('agentChecked'),
          confirmLabel: t('agentConfirmRun'),
          tone: 'danger',
          tabKey: key,
          onConfirm: () => m.resetReceipt(tab),
        }),
      }, t('agentReset')) : null) : null,
      compactState ? h('div', {
        className: 'agNoticeStrip'
          + (compactState.status === 'succeeded' ? ' isOk'
            : compactState.status === 'failed' ? ' isErr'
              : compactState.status === 'unconfirmed' ? ' isWarn'
                : compactBusy ? ' isRunning' : ''),
      },
      h('span', { className: 'agNoticeText' },
        compactState.status === 'succeeded' ? (compactState.message || t('agentCompactSucceeded'))
          : compactState.status === 'failed' ? (compactState.message || t('agentCompactFailed'))
            : compactState.status === 'cancelled' ? (compactState.message || t('agentCompactCancelled'))
              : compactState.status === 'unconfirmed' ? t('agentCompactUnconfirmed')
                : compactState.status === 'rejected' ? (compactState.message || t('agentCompactFailed'))
                  : t('agentCompactRunning')),
      (compactBusy || compactUnconfirmed) ? h('button', {
        type: 'button',
        className: 'agBtn',
        disabled: !!compactState.checking,
        onClick: () => void m.checkCompaction(tab),
      }, t('agentCompactCheckStatus')) : null,
      !compactBusy ? h('button', {
        type: 'button',
        className: 'agBtn isGhost',
        onClick: () => m.dismissCompaction(tab),
      }, t('agentCompactDismiss')) : null) : null)
  }
}
