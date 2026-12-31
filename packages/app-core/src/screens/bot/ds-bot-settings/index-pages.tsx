import {
  Bot,
  CalendarClock,
  ChartNoAxesColumn,
  Cpu,
  Globe,
  KeyRound,
  MessageSquareShare,
  Monitor,
  Plug,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Users,
  type LucideIcon,
} from 'lucide-react-native'
import { strings as s } from '../../../locales/i18n'
import { GroupCard, GroupRow, SectionTitle } from '../../../ui/components'
import {
  INDEX_GROUPS,
  summarizeDsBotSettingsTab,
  type DsBotSettingsGroup,
  type DsBotSettingsSummaryContext,
  type DsBotSettingsTab,
  type IndexGroupItem,
  type TabItem,
} from './model'

const GROUP_ICONS: Record<DsBotSettingsGroup, LucideIcon> = {
  basics: SlidersHorizontal,
  team: Users,
  channels: Plug,
  permissions: ShieldCheck,
  tasks: CalendarClock,
}

const TAB_ICONS: Record<DsBotSettingsTab, LucideIcon> = {
  general: SlidersHorizontal,
  models: Cpu,
  'local-agents': Terminal,
  bots: Bot,
  groups: Users,
  connectors: Plug,
  im: MessageSquareShare,
  capabilities: Sparkles,
  browser: Globe,
  computer: Monitor,
  schedules: CalendarClock,
  usage: ChartNoAxesColumn,
  secrets: KeyRound,
}

export function DsBotIndexPage({
  tabById,
  summaryCtx,
  onSelectGroup,
}: {
  tabById: Map<DsBotSettingsTab, TabItem>
  summaryCtx: DsBotSettingsSummaryContext
  onSelectGroup: (group: DsBotSettingsGroup) => void
}) {
  return (
    <>
      <SectionTitle>{s.bots.dsBotSettings}</SectionTitle>
      <GroupCard>
        {INDEX_GROUPS.map((group, idx) => {
          const childLabels = group.ids
            .map(id => tabById.get(id)?.label)
            .filter((label): label is string => label !== undefined)
            .join(' · ')
          return (
            <GroupRow
              key={group.key}
              first={idx === 0}
              icon={GROUP_ICONS[group.key]}
              label={group.title}
              detail={childLabels}
              value={summarizeDsBotSettingsTab(group.summaryTab, summaryCtx)}
              chevron
              onPress={() => onSelectGroup(group.key)}
            />
          )
        })}
      </GroupCard>
    </>
  )
}

export function DsBotCategoryGroupPage({
  activeGroupItem,
  tabById,
  summaryCtx,
  onSelectSubpage,
}: {
  activeGroupItem: IndexGroupItem
  tabById: Map<DsBotSettingsTab, TabItem>
  summaryCtx: DsBotSettingsSummaryContext
  onSelectSubpage: (tab: DsBotSettingsTab) => void
}) {
  return (
    <>
      <SectionTitle>{activeGroupItem.title}</SectionTitle>
      <GroupCard>
        {activeGroupItem.ids.map((id, idx) => {
          const item = tabById.get(id)
          if (!item) return null
          return (
            <GroupRow
              key={item.id}
              first={idx === 0}
              icon={TAB_ICONS[item.id]}
              label={item.label}
              detail={item.detail}
              value={summarizeDsBotSettingsTab(item.id, summaryCtx)}
              chevron
              onPress={() => onSelectSubpage(item.id)}
            />
          )
        })}
      </GroupCard>
    </>
  )
}
