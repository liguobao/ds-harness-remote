import { ActivityIndicator, Animated, ScrollView, Text, View } from 'react-native'
import { Bot } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import type { BotEntry, BotRemoteClient, BotRoom, BotState } from '../../services/bot-catalog'
import type { BotEditorTarget } from '../../state/bot-store'
import type { RemoteSession } from '../../types'
import { Button, EmptyState } from '../../ui/components'
import type { ThemeColors } from '../../ui/theme-context'
import { DsBotInstallCard } from '../bot-sidebar-section'
import type { ExpandedComposerProps } from '../chat/expanded-composer'
import { BotConversation } from './conversation'
import type { BotPerform } from './editor'
import type { createBotStyles } from './styles'

export interface BotConversationContentProps {
  selectedId: string
  bot?: BotEntry
  room?: BotRoom
  state?: BotState
  session?: RemoteSession
  targetSessionId?: string
  client?: BotRemoteClient
  connectionPhase: string
  openError?: string
  visibleError?: string
  loading: boolean
  busy: boolean
  active: boolean
  fadeOpacity: Animated.AnimatedInterpolation<number>
  slideX: Animated.AnimatedInterpolation<number>
  styles: ReturnType<typeof createBotStyles>
  colors: ThemeColors
  perform: BotPerform
  onRetry: () => void
  onSelectBot: (id?: string) => void
  onOpenNewBot: (editor: BotEditorTarget) => void
  onExpandedComposerChange: (props: ExpandedComposerProps | null) => void
}

function renderConversationBody(props: BotConversationContentProps) {
  const {
    selectedId,
    bot,
    room,
    state,
    session,
    targetSessionId,
    client,
    connectionPhase,
    openError,
    visibleError,
    loading,
    busy,
    active,
    colors,
    perform,
    onRetry,
    onSelectBot,
    onOpenNewBot,
    onExpandedComposerChange,
  } = props

  if (
    session !== undefined
    && state !== undefined
    && targetSessionId !== undefined
    && session.sessionId === targetSessionId
  ) {
    return (
      <BotConversation
        key={`${selectedId}:${session.sessionId}`}
        bot={bot}
        room={room}
        state={state}
        session={session}
        client={client}
        busy={busy}
        active={active}
        perform={perform}
        onSelectBot={id => onSelectBot(id)}
        onExpandedComposerChange={onExpandedComposerChange}
      />
    )
  }

  const awaitingOpen = (loading && visibleError === undefined)
    || (connectionPhase === 'connected' && Boolean(targetSessionId) && !openError && state !== undefined)
  if (awaitingOpen) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color={colors.muted} />
      </View>
    )
  }

  if (connectionPhase !== 'connected' && targetSessionId && state !== undefined) {
    return (
      <EmptyState
        icon={Bot}
        title={s.status.offline}
        body={visibleError ?? s.workspaces.offlineBody}
        action={<Button label={s.bots.back} onPress={() => onSelectBot(undefined)} />}
      />
    )
  }

  if (state === undefined) {
    return (
      <ScrollView contentContainerStyle={{ padding: 16 }}>
        <DsBotInstallCard error={visibleError} loading={loading} onRetry={onRetry} />
      </ScrollView>
    )
  }

  if (state.bots.length === 0) {
    return (
      <EmptyState
        icon={Bot}
        title={s.bots.empty}
        body={s.bots.emptyHint}
        action={
          <Button
            label={s.bots.newBot}
            disabled={busy || Boolean(state.readOnly)}
            onPress={() => onOpenNewBot({ kind: 'bot' })}
          />
        }
      />
    )
  }

  return (
    <EmptyState
      icon={Bot}
      title={s.bots.sessionUnavailable}
      body={visibleError ?? s.bots.sessionUnavailable}
      action={<Button label={s.bots.back} onPress={() => onSelectBot(undefined)} />}
    />
  )
}

export function BotConversationContent(props: BotConversationContentProps) {
  const { visibleError, styles, fadeOpacity, slideX, onRetry } = props
  return (
    <Animated.View style={[styles.flex, { opacity: fadeOpacity, transform: [{ translateX: slideX }] }]}>
      {visibleError !== undefined && (
        <View style={{ paddingHorizontal: 16, paddingTop: 8, gap: 6 }}>
          <Text accessibilityRole="alert" style={styles.error}>{visibleError}</Text>
          <Button label={s.bots.retry} onPress={onRetry} />
        </View>
      )}
      {renderConversationBody(props)}
    </Animated.View>
  )
}
