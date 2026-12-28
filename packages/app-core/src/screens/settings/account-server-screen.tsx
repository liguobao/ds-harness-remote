import { type ReactNode, useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Check, Clock, Copy, ExternalLink, KeyRound, LogOut, RotateCcw, Server, ShieldCheck, UserRound } from 'lucide-react-native'
import { strings as zhCN } from '../../locales/i18n'
import type { AccountMembership } from '../../services/api'
import { openMembershipPlan, openSettingsUrl } from '../../services/membership'
import { useAppStore } from '../../state/store'
import type { DeviceIdentity, LoginMethod } from '../../types'
import { Alert } from '../../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionFooter, SectionTitle, TopBar } from '../../ui/components'
import { copyText } from '../../ui/copy-text'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import { spacing } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { useTransientValue } from '../../ui/use-transient-value'
import type { ServerAccountProfile } from './types'

function loginMethodLabel(method?: LoginMethod): string {
  if (method === 'oauth') return zhCN.setup.oauth
  if (method === 'github-oauth') return zhCN.setup.githubOAuth
  if (method === 'google-oauth') return 'Google'
  if (method === 'qq-oauth') return 'QQ'
  if (method === 'password') return zhCN.setup.passwordMethod
  return zhCN.common.unknown
}

function AccountMembershipRows({ active, baseUrl, identity }: { active: boolean; baseUrl: string; identity: DeviceIdentity }) {
  const language = useAppStore(state => state.language)
  const { colors } = useTheme()
  const [membership, setMembership] = useState<AccountMembership | null>()
  useEffect(() => {
    if (!active) return
    let current = true
    setMembership(undefined)
    void useAppStore.getState().refreshAccountMembership()
      .then(result => { if (current && result !== undefined) setMembership(result) })
      .catch(() => { if (current) setMembership(null) })
    return () => { current = false }
  }, [active, baseUrl, identity])

  const labels = zhCN.settings.membership
  const value = membership === undefined ? labels.loading : membership === null ? zhCN.common.unavailable : labels[membership.status]
  return (
    <>
      <SectionTitle>{labels.plan}</SectionTitle>
      <GroupCard>
        <GroupRow
          first
          icon={ShieldCheck}
          label={labels.title}
          value={value}
          accessibilityLabel={`${labels.title} · ${value}`}
          chevron={false}
          accessory={<ExternalLink size={17} color={colors.subtle} />}
          onPress={() => void openMembershipPlan()}
        />
        {membership?.expiresAt !== undefined && (
          <GroupRow icon={Clock} label={labels.expiresAt} value={new Date(membership.expiresAt).toLocaleDateString(language)} />
        )}
      </GroupCard>
    </>
  )
}

/**
 * Reusable single-server profile section so future multi-server support can
 * render a server list whose items drill into this exact detail layout.
 */
export function ServerProfileDetailSection({
  profile,
  active,
  signingOut,
  onSignOut,
}: {
  profile: ServerAccountProfile
  active: boolean
  signingOut: boolean
  onSignOut: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [copiedAccount, setCopiedAccount] = useTransientValue<boolean>(1800)

  const handleCopyAccount = () => {
    if (!profile.account) return
    void copyText(profile.account).then(
      () => setCopiedAccount(true),
      () => Alert.alert(zhCN.settings.identityCopyFailed),
    )
  }

  return (
    <>
      <SectionTitle>{zhCN.settings.sectionServerAccount}</SectionTitle>
      <GroupCard>
        <GroupRow
          first
          icon={Server}
          label={zhCN.settings.server}
          value={profile.hostLabel}
          chevron={false}
          accessory={profile.baseUrl ? <ExternalLink size={17} color={colors.subtle} /> : undefined}
          onPress={profile.baseUrl ? () => void openSettingsUrl(profile.baseUrl) : undefined}
        />
        <GroupRow
          icon={UserRound}
          label={zhCN.settings.account}
          value={profile.account ?? zhCN.settings.notSignedIn}
          accessibilityLabel={profile.account === undefined ? undefined : `${zhCN.settings.account} · ${zhCN.settings.copyIdentity}`}
          chevron={false}
          accessory={profile.account === undefined
            ? undefined
            : copiedAccount
              ? <Check size={17} color={colors.success} strokeWidth={2.2} />
              : <Copy size={17} color={colors.muted} />}
          onPress={profile.account === undefined ? undefined : handleCopyAccount}
        />
        <GroupRow
          icon={KeyRound}
          label={zhCN.settings.loginMethod}
          value={loginMethodLabel(profile.loginMethod)}
        />
      </GroupCard>
      <SectionFooter>{zhCN.settings.serverOriginIsolationNote}</SectionFooter>

      {profile.account !== undefined && profile.baseUrl.length > 0 && profile.identity !== undefined && (
        <AccountMembershipRows
          key={JSON.stringify([profile.baseUrl, profile.account, profile.identity.deviceId])}
          active={active}
          baseUrl={profile.baseUrl}
          identity={profile.identity}
        />
      )}

      <GroupCard style={styles.actionGroup}>
        <GroupRow
          first
          icon={LogOut}
          label={zhCN.settings.signOut}
          danger
          chevron={false}
          disabled={signingOut}
          onPress={onSignOut}
        />
      </GroupCard>
      <SectionFooter>{zhCN.settings.signOutServerNote}</SectionFooter>
    </>
  )
}

export function AccountServerScreen({
  active = true,
  embedded = false,
  signingOut,
  serverSectionSlot,
  onBack,
  onSignOut,
  onReset,
}: {
  active?: boolean
  embedded?: boolean
  signingOut: boolean
  /** Slot allowing multi-server UI (e.g. PR #1174) to replace the default single-server section without touching SettingsScreen. */
  serverSectionSlot?: ReactNode
  onBack?: () => void
  onSignOut: () => void
  onReset: () => void
}) {
  const config = useAppStore(state => state.config)
  const identity = useAppStore(state => state.identity)
  const account = useAppStore(state => state.account)
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()

  const profile: ServerAccountProfile = {
    baseUrl: config?.baseUrl ?? '',
    hostLabel: config?.baseUrl.replace(/^https?:\/\//, '') ?? zhCN.settings.notConfigured,
    account,
    loginMethod: config?.loginMethod,
    identity,
    isCurrent: true,
  }

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={zhCN.settings.accountAndServer} onBack={signingOut ? undefined : onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            {serverSectionSlot ?? (
              <ServerProfileDetailSection
                profile={profile}
                active={active}
                signingOut={signingOut}
                onSignOut={onSignOut}
              />
            )}

            <GroupCard style={styles.actionGroup}>
              <GroupRow
                first
                icon={RotateCcw}
                label={zhCN.settings.resetLocal}
                danger
                chevron={false}
                disabled={signingOut}
                onPress={onReset}
              />
            </GroupCard>
            <SectionFooter>{zhCN.settings.resetLocalNote}</SectionFooter>
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    column: { width: '100%', alignSelf: 'center' },
    detailColumn: { width: '100%', maxWidth: SETTINGS_DETAIL_MAX_WIDTH, alignSelf: 'center' },
    actionGroup: { marginTop: spacing.xl },
  })
}
