import { Pressable, ScrollView, Text, View } from 'react-native'
import { MessageCircle, Users } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import {
  objects,
  text,
  type BotEntry,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'
import type { BusySendMode } from '../../services/storage'
import { Alert } from '../../ui/alert'
import { Button } from '../../ui/components'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { QueueDock } from '../chat/messages'
import { BotQuestion } from './cards'
import { delegationStatusLabel, waitStartedAt, type BotPendingState, type BotQueueItem } from './conversation-rows'
import type { BotPerform } from './editor'
import {
  BotApprovalCard,
  BotBlockedCard,
  BotBrowserHandoffCard,
  BotComputerAskCard,
  BotConnectorRequestCard,
  BotLearningCard,
  BotMailSendCard,
  BotSecretRequestCard,
  BotWorkPausedCard,
} from './interactive-cards'
import { createBotStyles } from './styles'
import { BotTaskBar } from './task-bar'

export interface BotConversationPendingDockProps {
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  sessionId: string
  pending: BotPendingState
  waitNow: number
  maxHeight: number
  disabled: boolean
  onJumpToView: () => void
  perform: BotPerform
}

export function BotConversationPendingDock({
  bot,
  room,
  state,
  sessionId,
  pending,
  waitNow,
  maxHeight,
  disabled,
  onJumpToView,
  perform,
}: BotConversationPendingDockProps) {
  const styles = useThemedStyles(createBotStyles)
  if (pending.viewId === '' && !pending.hasDockContent) return null

  return (
    <>
      {pending.viewId !== '' && (
        <View style={{ paddingHorizontal: 14, paddingBottom: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={text(pending.view.title) || s.bots.viewCardJump}
            onPress={onJumpToView}
            style={({ pressed }) => [styles.pillPrimary, pressed && styles.pillPressed]}
          >
            <Text style={styles.pillText}>
              {text(pending.view.title) || s.bots.viewCardJump}
            </Text>
          </Pressable>
        </View>
      )}
      {pending.hasDockContent && (
        <ScrollView
          style={{ maxHeight, paddingHorizontal: 14, marginBottom: 6 }}
          contentContainerStyle={styles.section}
          keyboardShouldPersistTaps="handled"
        >
      {room?.paused && (
        <View style={styles.card}>
          <Text style={styles.body}>{s.bots.roomPaused}</Text>
          <Button
            label={s.bots.roomContinue}
            disabled={disabled}
            onPress={() => void perform(room.idlePaused ? 'resume-room-pause' : 'room-continue', { roomId: room.id })}
          />
        </View>
      )}
      {pending.botAttentionBlocked && bot !== undefined && (
        <BotBlockedCard bot={bot} sessionId={sessionId} disabled={disabled} perform={perform} />
      )}
      {pending.approvals.map(approval => (
        <BotApprovalCard
          key={text(approval.id)}
          approval={approval}
          bot={state.bots.find(entry => entry.id === approval.botId)}
          disabled={disabled}
          perform={perform}
        />
      ))}
      {pending.questionId !== '' && (
        <BotQuestion
          key={pending.questionId}
          question={pending.question}
          busy={disabled}
          answer={answer => void perform('answer-question', { sessionId, questionId: pending.question.id, answer })}
          dismiss={() => void perform('dismiss-question', { sessionId })}
        />
      )}
      {pending.pendingComputerAsks.map(ask => (
        <BotComputerAskCard
          key={`cua:${text(ask.id)}`}
          ask={ask}
          botName={state.bots.find(entry => entry.id === text(ask.botId))?.name}
          disabled={disabled}
          perform={perform}
        />
      ))}
      {bot !== undefined && pending.pendingBrowserHold !== undefined && (
        <BotBrowserHandoffCard
          botId={bot.id}
          hold={pending.pendingBrowserHold}
          disabled={disabled}
          perform={perform}
        />
      )}
      {pending.pendingSecretRequests.map(req => (
        <BotSecretRequestCard
          key={`sec:${text(req.id)}`}
          request={req}
          disabled={disabled}
          perform={perform}
        />
      ))}
      {pending.pendingMailRequests.map(req => (
        <BotMailSendCard
          key={`mail:${text(req.id)}`}
          request={req}
          disabled={disabled}
          perform={perform}
        />
      ))}
      {pending.pendingConnectorRequests.map(req => (
        <BotConnectorRequestCard
          key={`conn:${text(req.id)}`}
          request={req}
          disabled={disabled}
          perform={perform}
        />
      ))}
      {pending.pendingPausedWorks.map((work, idx) => (
        <BotWorkPausedCard
          key={`paused:${text(work.id) || idx}`}
          work={work}
          state={state}
          disabled={disabled}
          perform={perform}
        />
      ))}
      {pending.pendingWaits.map((wait, idx) => {
        const name = text(wait.name)
          || state.bots.find(entry => entry.id === text(wait.to))?.name
          || state.rooms.find(entry => entry.id === text(wait.room))?.name
          || text(wait.to)
          || text(wait.room)
          || s.bots.title
        const at = waitStartedAt(wait.at)
        const minutes = at === undefined ? undefined : Math.max(0, Math.floor((waitNow - at) / 60000))
        return (
          <View key={`wait:${text(wait.id) || idx}`} style={styles.card}>
            <Text style={styles.muted}>{s.bots.waitingFor(name, minutes)}</Text>
          </View>
        )
      })}
      {pending.pendingLearning.map(proposal => (
        <BotLearningCard
          key={`learn:${text(proposal.id)}`}
          proposal={proposal}
          disabled={disabled}
          perform={perform}
        />
      ))}
      {pending.hasComputerHold && (
        <View style={styles.card}>
          <Text style={styles.muted}>{s.bots.desktopActionRequired}</Text>
        </View>
      )}
        </ScrollView>
      )}
    </>
  )
}

export interface BotConversationStatusStripsProps {
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  sessionId: string
  botRunning: boolean
  sessionRunning: boolean
  connected: boolean
  disabled: boolean
  busySendMode: BusySendMode
  setBusySendMode: (mode: BusySendMode) => Promise<void>
  queueItems: BotQueueItem[]
  onSelectTask: (taskId: string | undefined) => void
  onOpenSideChat: () => void
  onSteerQueueItem: (id: string, rpcId?: string) => Promise<void>
  perform: BotPerform
}

export function BotConversationStatusStrips({
  bot,
  room,
  state,
  sessionId,
  botRunning,
  sessionRunning,
  connected,
  disabled,
  busySendMode,
  setBusySendMode,
  queueItems,
  onSelectTask,
  onOpenSideChat,
  onSteerQueueItem,
  perform,
}: BotConversationStatusStripsProps) {
  const styles = useThemedStyles(createBotStyles)
  const { colors } = useTheme()
  const roomDelegations = room === undefined ? [] : objects(state.work.delegations?.[room.id])
  const sideChatCount = bot !== undefined ? objects(state.sideChats?.[bot.id]).length : 0

  return (
    <>
      {bot !== undefined && (
        <BotTaskBar
          botId={bot.id}
          sessionId={sessionId}
          tasks={objects(bot.tasks)}
          canBackground={Boolean(state.work.canBackground?.[bot.id])}
          disabled={disabled}
          onMoveToBackground={() => void perform('bot-move-to-background', { botId: bot.id, sessionId })}
          onSelectTask={task => onSelectTask(text(task.id) || undefined)}
        />
      )}
      {bot !== undefined && sideChatCount > 0 && (
        <View style={{ paddingHorizontal: 14, paddingBottom: 4, flexDirection: 'row' }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={s.bots.sideChat}
            onPress={onOpenSideChat}
            style={({ pressed }) => [styles.pill, pressed && styles.pillPressed]}
          >
            <MessageCircle size={13} color={colors.muted} />
            <Text style={styles.pillText}>
              {s.bots.sideChat} ({sideChatCount})
            </Text>
          </Pressable>
        </View>
      )}
      {botRunning && connected && bot !== undefined && (
        <View style={{ paddingHorizontal: 14, paddingBottom: 4, flexDirection: 'row', gap: 6 }}>
          {(['queue', 'steer'] as const).map(mode => {
            const chosen = busySendMode === mode
            return (
              <Pressable
                key={mode}
                accessibilityRole="button"
                accessibilityState={{ selected: chosen }}
                accessibilityLabel={mode === 'steer' ? s.settings.busySendSteer : s.settings.busySendQueue}
                disabled={chosen}
                onPress={() => {
                  void setBusySendMode(mode).catch(() => {
                    Alert.alert(s.settings.busySendMode, s.settings.busySendModeSaveFailed)
                  })
                }}
                style={({ pressed }) => [
                  styles.pill,
                  chosen && styles.pillSelected,
                  pressed && styles.pillPressed,
                ]}
              >
                <Text style={[styles.muted, chosen && styles.pillTextSelected]}>
                  {mode === 'steer' ? s.settings.busySendSteer : s.settings.busySendQueue}
                </Text>
              </Pressable>
            )
          })}
        </View>
      )}
      {room !== undefined && roomDelegations.length > 0 && (
        <View style={{ paddingHorizontal: 14, paddingBottom: 4, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <Users size={13} color={colors.muted} />
          <Text style={styles.muted}>{s.bots.delegations}</Text>
          {roomDelegations.map((entry, index) => {
            const botId = text(entry.botId)
            const name = state.bots.find(item => item.id === botId)?.name || botId || s.bots.title
            return (
              <View
                key={text(entry.id) || `${botId}:${index}`}
                style={styles.pillCompact}
              >
                <Text style={styles.muted}>{name} · {delegationStatusLabel(text(entry.status))}</Text>
              </View>
            )
          })}
        </View>
      )}
      {queueItems.length > 0 && (
        <View style={{ paddingHorizontal: 14, paddingBottom: 4 }}>
          <QueueDock
            items={queueItems}
            showSteer={botRunning || sessionRunning}
            disabled={disabled}
            onSteer={onSteerQueueItem}
          />
        </View>
      )}
    </>
  )
}
