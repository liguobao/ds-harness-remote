import {
  Activity,
  AlertCircle,
  CheckCircle2,
  HelpCircle,
  ShieldAlert,
} from 'lucide-react-native'
import type { AttentionStatus } from '@ds-harness-remote/protocol'
import { strings } from '../../locales/i18n'
import type { HostAttentionOverview } from '../../state/attention-store'
import {
  semanticTokensForScheme,
  type ColorScheme,
  type ThemeColors,
} from '../../ui/theme'

export interface AttentionToneTokens {
  fg: string
  bg: string
  border: string
  dot: string
}

export interface AttentionSurfacePalette {
  approval: AttentionToneTokens
  question: AttentionToneTokens
  running: AttentionToneTokens
  completed: AttentionToneTokens
  failed: AttentionToneTokens
}

/** Light/dark status tokens for Attention Inbox pills, banners, and drawer badges. */
export function attentionSurfacePalette(
  colors: ThemeColors,
  scheme: ColorScheme = 'light',
  highContrast = false,
): AttentionSurfacePalette {
  const semantic = semanticTokensForScheme(scheme, highContrast)
  const warning = semantic.warning
  const info = semantic.info
  const success = semantic.success
  const danger = semantic.danger
  // Running is the only live state, so it borrows the accent instead of the
  // neutral muted/surface tokens it previously shared with backend pills and
  // idle dots. Question keeps the sky-blue semantic info token; the accent
  // is user-selectable and never carries question copy.
  const runningFg = colors.primaryStrong ?? colors.primary

  return {
    approval: {
      fg: warning.warning,
      bg: warning.warningSoft,
      border: warning.warningBorder,
      dot: warning.dot,
    },
    question: {
      fg: info.fg,
      bg: info.bg,
      border: info.border,
      dot: info.dot,
    },
    running: {
      fg: runningFg,
      bg: colors.primarySoft,
      border: colors.primary,
      dot: runningFg,
    },
    completed: {
      fg: success.success,
      bg: success.successSoft,
      border: success.successBorder,
      dot: success.onlineDot,
    },
    failed: {
      fg: danger.inboxFg,
      bg: danger.inboxBg,
      border: danger.inboxBorder,
      dot: danger.inboxDot,
    },
  }
}

export function attentionStatusVisual(
  status: AttentionStatus,
  colors: ThemeColors,
  scheme: ColorScheme = 'light',
  highContrast = false,
): {
  label: string
  fg: string
  bg: string
  border: string
  dot: string
  Icon: typeof ShieldAlert
} {
  const palette = attentionSurfacePalette(colors, scheme, highContrast)
  switch (status) {
    case 'waiting_approval':
      return {
        label: strings.attention.statusApproval,
        ...palette.approval,
        Icon: ShieldAlert,
      }
    case 'waiting_question':
      return {
        label: strings.attention.statusQuestion,
        ...palette.question,
        Icon: HelpCircle,
      }
    case 'failed_unread':
      return {
        label: strings.attention.statusFailed,
        ...palette.failed,
        Icon: AlertCircle,
      }
    case 'completed_unread':
      return {
        label: strings.attention.statusCompleted,
        ...palette.completed,
        Icon: CheckCircle2,
      }
    case 'running':
      return {
        label: strings.attention.statusRunning,
        ...palette.running,
        Icon: Activity,
      }
  }
}

export interface HostTone {
  dotColor: string
  pillBg: string
  pillBorder: string
  pillText: string
}

export function hostToneFromOverview(
  overview: HostAttentionOverview,
  online: boolean,
  colors: ThemeColors,
  palette: AttentionSurfacePalette,
): HostTone {
  if (overview.pendingApprovals > 0) {
    return {
      dotColor: palette.approval.dot,
      pillBg: palette.approval.bg,
      pillBorder: palette.approval.border,
      pillText: palette.approval.fg,
    }
  }
  if (overview.pendingQuestions > 0) {
    return {
      dotColor: palette.question.dot,
      pillBg: palette.question.bg,
      pillBorder: palette.question.border,
      pillText: palette.question.fg,
    }
  }
  if (overview.hasFailedSignal || overview.failedUnread > 0) {
    return {
      dotColor: palette.failed.dot,
      pillBg: palette.failed.bg,
      pillBorder: palette.failed.border,
      pillText: palette.failed.fg,
    }
  }
  if (overview.runningSessions > 0) {
    return {
      dotColor: palette.running.dot,
      pillBg: palette.running.bg,
      pillBorder: palette.running.border,
      pillText: palette.running.fg,
    }
  }
  if (overview.completedUnread > 0) {
    return {
      dotColor: palette.completed.dot,
      pillBg: palette.completed.bg,
      pillBorder: palette.completed.border,
      pillText: palette.completed.fg,
    }
  }
  return {
    dotColor: online ? colors.onlineDot : colors.subtle,
    pillBg: colors.surfaceStrong,
    pillBorder: colors.border,
    pillText: colors.muted,
  }
}
