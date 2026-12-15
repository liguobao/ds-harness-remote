import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native'
import {
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
} from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type { BotState } from '../../services/bot-catalog'
import type { RemoteSession } from '../../types'
import type { ThemeColors } from '../../ui/theme-context'
import { CRON_PLACEHOLDER } from '../automation-schedule-logic'
import { resolveSessionDisplayTitle } from '../session-title'
import { sessionLabel, type LocalizedWeekday } from './model'
import type { AutomationStyles } from './styles'
import type { AutomationFormController } from './use-automation-form'

export interface TaskFormViewProps {
  form: AutomationFormController
  availableSessions: readonly RemoteSession[]
  localizedWeekdays: readonly LocalizedWeekday[]
  botTeamState: BotState | undefined
  styles: AutomationStyles
  colors: ThemeColors
}

export function TaskFormView({
  form,
  availableSessions,
  localizedWeekdays,
  botTeamState,
  styles,
  colors,
}: TaskFormViewProps) {
  return (
    <View style={styles.flex}>
      <View style={styles.formHeader}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strings.common.cancel}
          onPress={form.closeForm}
          hitSlop={8}
          style={[styles.headerBtn, styles.formBackBtn]}
        >
          <ArrowLeft size={20} color={colors.ink} />
        </Pressable>
        <View style={styles.formHeaderText}>
          <Text style={styles.formEyebrow}>{strings.automation.title}</Text>
          <Text style={styles.formTitleLeft} numberOfLines={1}>
            {form.formMode === 'create' ? strings.automation.newTask : strings.automation.editTask}
          </Text>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={styles.formContainer}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {/* 1. 任务 */}
        <View style={styles.formCard}>
          <View style={styles.cardBody}>
            <TextInput
              value={form.formTitle}
              onChangeText={form.setFormTitle}
              placeholder={strings.automation.name}
              placeholderTextColor={colors.muted}
              maxLength={120}
              style={styles.titleInput}
              selectionColor={colors.selectionBg}
            />
          </View>
          <View style={styles.cardDivider} />
          <View style={styles.cardBody}>
            <TextInput
              value={form.formPrompt}
              onChangeText={form.setFormPrompt}
              placeholder={strings.automation.instruction}
              placeholderTextColor={colors.muted}
              multiline
              style={styles.promptInput}
              selectionColor={colors.selectionBg}
            />
          </View>
          <View style={styles.cardDivider} />
          <Pressable
            ref={form.modelRowRef}
            accessibilityRole="button"
            onPress={() => form.openPickerAt('model', form.modelRowRef)}
            style={styles.paramRow}
          >
            <View style={styles.modelLabel}>
              <Bot size={14} color={colors.muted} />
              <Text style={styles.modelName} numberOfLines={1}>{form.currentModelLabel}</Text>
            </View>
            <ChevronDown size={16} color={colors.subtle} />
          </Pressable>
        </View>

        {/* 2. 设置 */}
        <View style={styles.formCard}>
          <Pressable
            ref={form.projectRowRef}
            accessibilityRole="button"
            onPress={() => form.openPickerAt('project', form.projectRowRef)}
            style={styles.paramRow}
          >
            <Text style={styles.rowLabel}>{strings.automation.project}</Text>
            <View style={styles.dropdown}>
              <Text style={styles.dropdownText} numberOfLines={1}>
                {form.pickedWorkspace?.title ?? strings.automation.selectProject}
              </Text>
              <ChevronDown size={14} color={colors.muted} />
            </View>
          </Pressable>
          <View style={styles.cardDivider} />
          <Pressable
            ref={form.sendToRowRef}
            accessibilityRole="button"
            onPress={() => form.openPickerAt('sendTo', form.sendToRowRef)}
            style={styles.paramRow}
          >
            <Text style={styles.rowLabel}>{strings.automation.sendTo}</Text>
            <View style={styles.dropdown}>
              <Text style={styles.dropdownText} numberOfLines={1}>{form.sendToLabel}</Text>
              <ChevronDown size={14} color={colors.muted} />
            </View>
          </Pressable>
          {form.formTargetMode === 'existing' && (
            <View style={styles.optionWrap}>
              {availableSessions.map(session => {
                const active = form.formTargetSessionId === session.sessionId
                return (
                  <Pressable
                    key={session.sessionId}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => form.setFormTargetSessionId(session.sessionId)}
                    style={[styles.optionChip, active && styles.optionChipActive]}
                  >
                    <Text
                      style={[styles.optionChipText, active && styles.optionChipTextActive]}
                      numberOfLines={1}
                    >
                      {sessionLabel(
                        session.sessionId,
                        resolveSessionDisplayTitle(session) ?? session.title,
                        botTeamState,
                      )}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          )}

          {form.formMode === 'create' && <View style={styles.cardDivider} />}
          {form.formMode === 'create' && (
            <View style={styles.paramRow}>
              <Text style={styles.rowLabel}>{strings.automation.trigger}</Text>
              <View style={styles.triggerSegment}>
                {([
                  { key: 'scheduled', label: strings.automation.triggerScheduled },
                  { key: 'now', label: strings.automation.triggerNow },
                ] as const).map(option => {
                  const active = form.formTriggerMode === option.key
                  return (
                    <Pressable
                      key={option.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => form.setFormTriggerMode(option.key)}
                      style={[styles.triggerSegmentItem, active && styles.triggerSegmentItemActive]}
                    >
                      <Text style={[styles.triggerSegmentText, active && styles.triggerSegmentTextActive]}>
                        {option.label}
                      </Text>
                    </Pressable>
                  )
                })}
              </View>
            </View>
          )}

          {form.formTriggerMode === 'scheduled' && (
            <>
              <View style={styles.cardDivider} />
              <Pressable
                ref={form.repeatRowRef}
                accessibilityRole="button"
                onPress={() => form.openPickerAt('repeat', form.repeatRowRef)}
                style={styles.paramRow}
              >
                <Text style={styles.rowLabel}>{strings.automation.formFrequency}</Text>
                <View style={styles.dropdown}>
                  <Text style={styles.dropdownText}>{form.currentKindLabel}</Text>
                  <ChevronDown size={14} color={colors.muted} />
                </View>
              </Pressable>

              <View style={styles.cardDivider} />
              {form.effectiveKind !== 'every' && form.formPreset !== 'cron' && (
                <Pressable
                  ref={form.timeRowRef}
                  accessibilityRole="button"
                  onPress={() => form.openPickerAt('time', form.timeRowRef)}
                  style={styles.paramRow}
                >
                  <Text style={styles.rowLabel}>
                    {form.effectiveKind === 'at' ? strings.automation.timingOnce : strings.automation.formTime}
                  </Text>
                  <Text style={styles.rowValue}>
                    {form.effectiveKind === 'at'
                      ? `+${form.formDelayMinutes} ${strings.automation.minuteUnit}`
                      : form.formTime}
                  </Text>
                </Pressable>
              )}
              {form.formKind === 'weekly' && (
                <>
                  <View style={styles.cardDivider} />
                  <View style={styles.cardBody}>
                    <Text style={styles.rowLabel}>{strings.automation.formWeekdays}</Text>
                    <View style={styles.weekdayRow}>
                      {localizedWeekdays.map(day => {
                        const selected = form.formWeekdays.includes(day.day)
                        return (
                          <Pressable
                            key={day.day}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            onPress={() => form.handleToggleWeekday(day.day)}
                            style={[styles.weekdayChip, selected && styles.optionChipActive]}
                          >
                            <Text style={[styles.optionChipText, selected && styles.optionChipTextActive]}>
                              {day.label}
                            </Text>
                          </Pressable>
                        )
                      })}
                    </View>
                  </View>
                </>
              )}
              {form.formPreset === 'cron' && (
                <>
                  <View style={styles.cardDivider} />
                  <View style={styles.paramRow}>
                    <Text style={styles.rowLabel}>Cron</Text>
                    <TextInput
                      value={form.formCronExpression}
                      onChangeText={form.handleCronChange}
                      placeholder={CRON_PLACEHOLDER}
                      placeholderTextColor={colors.muted}
                      style={styles.rowValueInput}
                      selectionColor={colors.selectionBg}
                    />
                  </View>
                </>
              )}

              {form.showNextRuns && (
                <>
                  <View style={styles.cardDivider} />
                  <View style={styles.nextBlock}>
                    <View style={styles.nextHead}>
                      <Text style={styles.rowLabel}>{strings.automation.formNextRuns}</Text>
                      <Text style={styles.nextValue} numberOfLines={2}>{form.nextRunsText}</Text>
                    </View>
                    <Text style={styles.nextHint}>{strings.automation.formLocalTime}</Text>
                  </View>
                </>
              )}
            </>
          )}
        </View>
        <Text style={styles.formHint}>{strings.automation.projectHint}</Text>
      </ScrollView>

      <View style={styles.formFooter}>
        <Pressable
          accessibilityRole="button"
          onPress={form.closeForm}
          style={({ pressed }) => [styles.footerCancelBtn, pressed && styles.pressedBg]}
        >
          <Text style={styles.footerCancelText}>{strings.common.cancel}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => void form.handleSaveForm()}
          disabled={form.submitting}
          style={({ pressed }) => [styles.footerSaveBtn, pressed && styles.pressedBg]}
        >
          {form.submitting ? (
            <ActivityIndicator size="small" color={colors.onPrimary ?? colors.white} />
          ) : (
            <Text style={styles.footerSaveText}>{strings.automation.saveTask}</Text>
          )}
        </Pressable>

        <Modal
          visible={form.picker !== null}
          transparent
          animationType="none"
          onRequestClose={form.closePicker}
        >
          <Pressable style={styles.pickerBackdrop} onPress={form.closePicker}>
            <View
              style={[
                styles.pickerCard,
                form.pickerAnchor === null
                  ? styles.pickerCardFallback
                  : {
                      position: 'absolute',
                      top: form.pickerAnchor.top,
                      left: form.pickerAnchor.left,
                      width: form.pickerAnchor.width,
                    },
              ]}
            >
              <ScrollView style={styles.pickerScroll} contentContainerStyle={styles.pickerScrollContent} nestedScrollEnabled>
                {form.picker?.options.map((option, index) => (
                  <Pressable
                    key={option.key}
                    accessibilityRole="button"
                    accessibilityState={{ selected: option.active }}
                    onPress={() => form.selectPickerOption(option.key)}
                    style={[styles.dropdownItem, index > 0 && styles.dropdownItemDivider]}
                  >
                    <Text
                      style={[styles.dropdownItemText, option.active && styles.dropdownItemTextActive]}
                      numberOfLines={1}
                    >
                      {option.label}
                    </Text>
                    {option.active && <Check size={16} color={colors.primary} />}
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          </Pressable>
        </Modal>
      </View>
    </View>
  )
}
