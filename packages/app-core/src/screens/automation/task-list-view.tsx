import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native'
import { useInputFocus } from '../../ui/themed-text-input'
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  Clock,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type { ScheduleCatalogEntry } from '../../types'
import type { ThemeColors } from '../../ui/theme-context'
import { formatFrequency, formatNextRun, formatStatus, type StatusFilter } from './model'
import type { AutomationStyles } from './styles'

export interface TaskListViewProps {
  tasksCount: number
  rows: readonly ScheduleCatalogEntry[]
  loading: boolean
  error: string | null | undefined
  search: string
  onSearchChange: (value: string) => void
  statusFilter: StatusFilter
  onStatusFilterChange: (filter: StatusFilter) => void
  emptyTitle: string
  language: string
  onClose: () => void
  onRefresh: () => void
  onCreateTask: () => void
  onSelectTask: (taskId: string) => void
  styles: AutomationStyles
  colors: ThemeColors
}

export function TaskListView({
  tasksCount,
  rows,
  loading,
  error,
  search,
  onSearchChange,
  statusFilter,
  onStatusFilterChange,
  emptyTitle,
  language,
  onClose,
  onRefresh,
  onCreateTask,
  onSelectTask,
  styles,
  colors,
}: TaskListViewProps) {
  const searchFocus = useInputFocus()
  return (
    <View style={styles.flex}>
      {/* Top Header */}
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strings.common.close}
          onPress={onClose}
          hitSlop={8}
          style={styles.headerBtn}
        >
          <ArrowLeft size={20} color={colors.ink} />
        </Pressable>
        <Text style={styles.headerTitle}>{strings.automation.title}</Text>
        <View style={styles.headerRight}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.common.refresh}
            onPress={onRefresh}
            disabled={loading}
            hitSlop={8}
            style={styles.headerBtn}
          >
            <RefreshCw size={18} color={colors.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.automation.newTask}
            onPress={onCreateTask}
            hitSlop={8}
            style={[styles.headerBtn, styles.headerBtnPrimary]}
          >
            <Plus size={20} color={colors.onPrimary ?? colors.white} />
          </Pressable>
        </View>
      </View>

      {/* Error Banner if error occurred */}
      {Boolean(error) && (
        <View style={styles.errorBanner}>
          <AlertCircle size={16} color={colors.danger} />
          <Text style={styles.errorBannerText} numberOfLines={2}>
            {strings.automation.loadError}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={onRefresh}
            style={styles.errorRetryBtn}
          >
            <Text style={styles.errorRetryBtnText}>{strings.automation.retry}</Text>
          </Pressable>
        </View>
      )}

      {/* Search Input */}
      <View style={[styles.searchWrapper, searchFocus.frameStyle]}>
        <Search size={15} color={colors.muted} style={styles.searchIcon} />
        <TextInput
          {...searchFocus.inputProps}
          value={search}
          onChangeText={onSearchChange}
          placeholder={strings.automation.searchPlaceholder}
          placeholderTextColor={colors.muted}
          style={styles.searchInput}
        />
        {search.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.automation.clearSearch}
            onPress={() => onSearchChange('')}
            hitSlop={8}
          >
            <X size={15} color={colors.muted} />
          </Pressable>
        )}
      </View>

      {/* Filter Tabs */}
      <View style={styles.filterRow}>
        <View style={styles.segmented}>
          {(['all', 'active', 'inactive'] as const).map(f => (
            <Pressable
              key={f}
              accessibilityRole="button"
              accessibilityState={{ selected: statusFilter === f }}
              onPress={() => onStatusFilterChange(f)}
              style={[styles.segment, statusFilter === f && styles.segmentActive]}
            >
              <Text
                style={[
                  styles.segmentText,
                  statusFilter === f && styles.segmentTextActive,
                ]}
              >
                {f === 'all'
                  ? strings.automation.filterAll
                  : f === 'active'
                    ? strings.automation.filterActive
                    : strings.automation.filterInactive}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {/* Task List or Empty State */}
      {loading && tasksCount === 0 ? (
        <View style={styles.centerContainer}>
          <ActivityIndicator size="large" color={colors.muted} />
          <Text style={styles.loadingText}>{strings.automation.loading}</Text>
        </View>
      ) : rows.length === 0 ? (
        <ScrollView
          contentContainerStyle={styles.emptyScroll}
          refreshControl={
            <RefreshControl
              refreshing={loading}
              onRefresh={onRefresh}
              tintColor={colors.muted}
              colors={[colors.muted]}
            />
          }
        >
          <Clock size={56} color={colors.subtle} style={styles.emptyIcon} />
          <Text style={styles.emptyHeading}>{emptyTitle}</Text>
        </ScrollView>
      ) : (
        <ScrollView
          contentContainerStyle={styles.listContainer}
          refreshControl={
            <RefreshControl
              refreshing={loading}
              onRefresh={onRefresh}
              tintColor={colors.muted}
              colors={[colors.muted]}
            />
          }
        >
          <View style={styles.contentColumn}>
          <View style={styles.listCard}>
            {rows.map((task, index) => {
              const nextRun = formatNextRun(task.scheduledAt, language)
              const active = task.status === 'active'
              return (
                <Pressable
                  key={task.id}
                  accessibilityRole="button"
                  onPress={() => onSelectTask(task.id)}
                  style={({ pressed }) => [
                    styles.taskRow,
                    index > 0 && styles.taskRowDivided,
                    pressed && styles.pressedBg,
                  ]}
                >
                  <View style={styles.taskIconBox}>
                    <Clock size={17} color={colors.muted} />
                  </View>
                  <View style={styles.taskContent}>
                    <View style={styles.taskTitleRow}>
                      <Text style={styles.taskTitle} numberOfLines={1}>
                        {task.title}
                      </Text>
                      <Text
                        style={[
                          styles.taskBadge,
                          active ? styles.taskBadgeActive : styles.taskBadgeInactive,
                        ]}
                      >
                        {formatStatus(task.status)}
                      </Text>
                    </View>
                    <Text style={styles.taskMetaText} numberOfLines={1}>
                      {formatFrequency(task)}
                      {active ? ` · ${nextRun.absolute} ${nextRun.relative}` : ''}
                    </Text>
                  </View>
                  <ChevronRight size={16} color={colors.subtle} />
                </Pressable>
              )
            })}
          </View>
          </View>
        </ScrollView>
      )}
    </View>
  )
}
