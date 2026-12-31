import { ArrowLeftRight, Copy, Info, Pencil, Plus, Square, Trash2 } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { canDeleteBot, type BotEntry, type BotRoom, type BotState } from '../../services/bot-catalog'
import type { BotEditorTarget } from '../../state/bot-store'
import { Alert } from '../../ui/alert'
import { copyText } from '../../ui/copy-text'
import type { BotPerform } from './editor'
import type { BotPopoverAction } from './popover-menu'

export interface BuildBotHeaderMoreActionsParams {
  bot?: BotEntry
  room?: BotRoom
  state?: BotState
  selectedId?: string
  busy: boolean
  setDetailsOpen: (open: boolean) => void
  setEditor: (editor?: BotEditorTarget) => void
  perform: BotPerform
}

export function buildBotHeaderMoreActions({
  bot,
  room,
  state,
  selectedId,
  busy,
  setDetailsOpen,
  setEditor,
  perform,
}: BuildBotHeaderMoreActionsParams): BotPopoverAction[] {
  if (!bot && !room) return []

  const actions: BotPopoverAction[] = []
  const mutationDisabled = busy || Boolean(state?.readOnly)
  const mainCount = state?.bots.filter(entry => entry.main).length ?? 0

  actions.push({
    key: 'profile',
    icon: Info,
    label: s.bots.details,
    onPress: () => setDetailsOpen(true),
  })

  if (bot && state?.parallelSessionsSupported !== false) {
    actions.push({
      key: 'new-session',
      icon: Plus,
      label: s.bots.newSession,
      disabled: mutationDisabled,
      onPress: () => void perform('bot-new-part', { botId: bot.id }),
    })
  }

  actions.push({
    key: 'edit',
    icon: Pencil,
    label: s.bots.edit,
    disabled: mutationDisabled,
    onPress: () => setEditor({ kind: bot ? 'bot' : 'room', id: selectedId }),
  })

  if (bot && (!bot.main || mainCount > 1)) {
    actions.push({
      key: 'main',
      icon: ArrowLeftRight,
      label: bot.main ? s.bots.removeMain : s.bots.replaceMain,
      disabled: mutationDisabled,
      onPress: () => void perform('set-main', { id: bot.id, main: !bot.main }),
    })
  }

  if (room) {
    actions.push({
      key: 'stop-room',
      icon: Square,
      label: s.bots.stop,
      disabled: mutationDisabled,
      onPress: () => void perform('stop-room-work', { roomId: room.id }),
    })
  }

  actions.push({
    key: 'copy-id',
    icon: Copy,
    label: s.bots.copyId,
    onPress: () => {
      const id = bot?.id ?? room?.id ?? ''
      if (id) void copyText(id)
    },
  })

  if ((bot && canDeleteBot(state, bot)) || room) {
    actions.push({
      key: 'delete',
      icon: Trash2,
      label: s.bots.delete,
      danger: true,
      disabled: mutationDisabled,
      onPress: () => {
        const targetId = bot?.id ?? room?.id
        if (!targetId) return
        Alert.alert(s.bots.delete, s.bots.deleteHint, [
          { text: s.bots.cancel, style: 'cancel' },
          {
            text: s.bots.delete,
            style: 'destructive',
            onPress: () => void perform(bot ? 'delete-bot' : 'delete-room', { id: targetId }),
          },
        ])
      },
    })
  }

  return actions
}
