import { Pressable, ScrollView, Text, View } from 'react-native'
import {
  ArrowLeft,
  Edit2,
  MessageSquare,
  Pause,
  Play,
  Trash2,
} from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type { BotState } from '../../services/bot-catalog'
import type { RemoteSession, ScheduleCatalogEntry } from '../../types'
import type { ThemeColors } from '../../ui/theme-context'
import { resolveSessionDisplayTitle } from '../session-title'
import { formatFrequency, formatNextRun, formatStatus, sessionLabel } from './model'
import type { AutomationStyles } from './styles'

export interface TaskDetailViewProps {
  task: ScheduleCatalogEntry
  linkedSession: RemoteSession | undefined
  activeTab: 'rule' | 'records'
  onSelectTab: (tab: 'rule' | 'records') => void
  onBack: () => void
  onEdit: (task: ScheduleCatalogEntry) => void
  onToggleActive: () => void
  toggling: boolean
  onOpenLinkedSession: () => void
  onDelete: () => void
  deleting: boolean
  language: string
  botTeamState: BotState | undefined
  styles: AutomationStyles
  colors: ThemeColors
}

export function TaskDetailView({
  task,
  linkedSession,
  activeTab,
  onSelectTab,
  onBack,
  onEdit,
  onToggleActive,
  toggling,
  onOpenLinkedSession,
  onDelete,
  deleting,
  language,
  botTeamState,
  styles,
  colors,
}: TaskDetailViewProps) {
  const linkedSessionName = sessionLabel(
    task.sessionId,
    linkedSession ? (resolveSessionDisplayTitle(linkedSession) ?? linkedSession.title) : undefined,
    botTeamState,
  )
  const nextRun = formatNextRun(task.scheduledAt, language)
  const lastDelivery = task.lastDelivery !== undefined
    ? formatNextRun(task.lastDelivery.deliveredAt, language)
    : undefined

  return (
    <View style={styles.flex}>
      {/* Detail Header */}
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strings.common.back}
          onPress={onBack}
          hitSlop={8}
          style={styles.headerBtn}
        >
          <ArrowLeft size={20} color={colors.ink} />
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {task.title || strings.automation.detailTitle}
        </Text>
        <View style={styles.headerRightSpacer} />
      </View>

      {/* Detail Tabs */}
      <View style={styles.tabBar} accessibilityRole="tablist">
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: activeTab === 'rule' }}
          onPress={() => onSelectTab('rule')}
          style={[styles.tabItem, activeTab === 'rule' && styles.tabItemActive]}
        >
          <Text style={[styles.tabText, activeTab === 'rule' && styles.tabTextActive]}>
            {strings.automation.detailRule}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: activeTab === 'records' }}
          onPress={() => onSelectTab('records')}
          style={[styles.tabItem, activeTab === 'records' && styles.tabItemActive]}
        >
          <Text style={[styles.tabText, activeTab === 'records' && styles.tabTextActive]}>
            {strings.automation.detailRecords}
          </Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.detailContent}>
        <View style={styles.contentColumn}>
        {activeTab === 'rule' ? (
          <>
            <View style={styles.card}>
              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{strings.automation.name}</Text>
                <Text style={styles.fieldValue}>{task.title}</Text>
              </View>

              <View style={styles.divider} />

              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{strings.automation.instruction}</Text>
                <Text style={styles.fieldValue}>{task.prompt}</Text>
              </View>

              <View style={styles.divider} />

              <View style={styles.fieldRow}>
                <Text style={styles.fieldLabel}>{strings.automation.status}</Text>
                <View
                  style={[
                    styles.statusBadge,
                    task.status === 'active' ? styles.statusBadgeActive : styles.statusBadgeInactive,
                  ]}
                >
                  <Text
                    style={[
                      styles.statusBadgeText,
                      task.status === 'active' ? styles.statusTextActive : styles.statusTextInactive,
                    ]}
                  >
                    {formatStatus(task.status)}
                  </Text>
                </View>
              </View>

              <View style={styles.divider} />

              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{strings.automation.frequency}</Text>
                <Text style={styles.fieldValue}>{formatFrequency(task)}</Text>
              </View>

              {task.status === 'active' && (
                <>
                  <View style={styles.divider} />
                  <View style={styles.fieldGroup}>
                    <Text style={styles.fieldLabel}>{strings.automation.nextRun}</Text>
                    <Text style={styles.fieldValue}>
                      {nextRun.absolute}{' '}
                      <Text style={styles.fieldValueMuted}>
                        {nextRun.relative}
                      </Text>
                    </Text>
                  </View>
                </>
              )}
            </View>

            {/* Pause / Resume & Edit Action Buttons */}
            <View style={styles.actionRowContainer}>
              {(task.status === 'active' || task.status === 'paused') && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={task.status === 'active' ? strings.automation.pauseTask : strings.automation.resumeTask}
                  onPress={onToggleActive}
                  disabled={toggling}
                  style={({ pressed }) => [
                    styles.toggleActiveBtn,
                    task.status === 'active' ? styles.togglePauseBtn : styles.toggleResumeBtn,
                    pressed && styles.pressedBg,
                  ]}
                >
                  {task.status === 'active' ? (
                    <Pause size={16} color={colors.warning} />
                  ) : (
                    <Play size={16} color={colors.success} />
                  )}
                  <Text
                    style={[
                      styles.toggleActiveBtnText,
                      { color: task.status === 'active' ? colors.warning : colors.success },
                    ]}
                  >
                    {task.status === 'active' ? strings.automation.pauseTask : strings.automation.resumeTask}
                  </Text>
                </Pressable>
              )}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.automation.editRule}
                onPress={() => onEdit(task)}
                style={({ pressed }) => [styles.editRuleBtn, pressed && styles.pressedBg]}
              >
                <Edit2 size={16} color={colors.onPrimary ?? colors.white} />
                <Text style={styles.editRuleBtnText}>{strings.automation.editRule}</Text>
              </Pressable>
            </View>

            {/* Linked Session Section */}
            <View style={styles.card}>
              <Text style={styles.cardHeaderTitle}>{strings.automation.linkedSession}</Text>
              <View style={styles.linkedSessionRow}>
                <MessageSquare size={16} color={colors.muted} />
                <Text style={styles.linkedSessionTitle} numberOfLines={1}>
                  {linkedSessionName}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={onOpenLinkedSession}
                style={({ pressed }) => [styles.actionButton, pressed && styles.pressedBg]}
              >
                <Text style={styles.actionButtonText}>
                  {strings.automation.openLinkedSession}
                </Text>
              </Pressable>
            </View>

            {/* Delete Button */}
            <Pressable
              accessibilityRole="button"
              onPress={onDelete}
              disabled={deleting}
              style={({ pressed }) => [styles.deleteBtn, pressed && styles.pressedBg]}
            >
              <Trash2 size={16} color={colors.danger} />
              <Text style={styles.deleteBtnText}>
                {deleting ? strings.automation.deletePending : strings.automation.deleteTask}
              </Text>
            </Pressable>
          </>
        ) : (
          <View style={styles.card}>
            {lastDelivery !== undefined ? (
              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>
                  {strings.automation.detailRecords}
                </Text>
                <Text style={styles.fieldValue}>
                  {lastDelivery.absolute}{' '}
                  <Text style={styles.fieldValueMuted}>
                    {lastDelivery.relative}
                  </Text>
                </Text>
                <Text style={styles.fieldValueMuted}>
                  {linkedSessionName}
                </Text>
              </View>
            ) : (
              <Text style={styles.emptyText}>{strings.automation.noRecords}</Text>
            )}
          </View>
        )}
        </View>
      </ScrollView>
    </View>
  )
}
