import type { LucideIcon } from 'lucide-react-native'
import { View } from 'react-native'
import type { SettingsSectionId } from '../../lib/navigation'
import { strings as zhCN } from '../../locales/i18n'
import { GroupCard, GroupRow, SectionTitle } from '../../ui/components'

const SETTINGS_GROUPS: ReadonlyArray<{ key: string; title: () => string; ids: readonly SettingsSectionId[] }> = [
  { key: 'remote', title: () => zhCN.settings.sectionRemoteAndConnection, ids: ['account', 'connection', 'bots'] },
  { key: 'prefs', title: () => zhCN.settings.sectionPreferences, ids: ['appearance', 'picker:language', 'chat', 'notifications'] },
  { key: 'data', title: () => zhCN.settings.sectionDataAndAbout, ids: ['storage', 'about'] },
]

export type SettingsIndexItems = Record<SettingsSectionId, { label: string; icon: LucideIcon; value?: string }>

export function SettingsIndex({ items, selectedSection, short, onSelect }: {
  items: SettingsIndexItems
  selectedSection?: SettingsSectionId
  short?: boolean
  onSelect: (id: SettingsSectionId) => void
}) {
  const sidebar = selectedSection !== undefined
  const density = sidebar ? (short ? 'short' : 'compact') : undefined
  return (
    <>
      {SETTINGS_GROUPS.map(group => (
        <View key={group.key}>
          <SectionTitle density={density}>{group.title()}</SectionTitle>
          <GroupCard>
            {group.ids.map((id, index) => (
              <GroupRow
                key={id}
                first={index === 0}
                fullWidthDivider
                icon={items[id].icon}
                label={items[id].label}
                value={items[id].value}
                sidebar={sidebar}
                selected={id === selectedSection}
                chevron={!sidebar}
                onPress={() => onSelect(id)}
              />
            ))}
          </GroupCard>
        </View>
      ))}
    </>
  )
}
