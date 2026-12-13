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
import { COLOR_PALETTES, SEMANTIC_DANGER_TOKENS, hexToRgba, type ColorScheme, type ThemeColors } from '../../ui/theme'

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
): AttentionSurfacePalette {
  const amber = COLOR_PALETTES.amber.scale
  const sky = COLOR_PALETTES.sky.scale
  const sage = COLOR_PALETTES.sage.scale
  const danger = SEMANTIC_DANGER_TOKENS[scheme]

  if (scheme === 'dark') {
    return {
      approval: {
        fg: amber[300],
        bg: amber[800],
        border: amber[600],
        dot: amber[400],
      },
      question: {
        fg: sky[300],
        bg: sky[800],
        border: sky[600],
        dot: sky[400],
      },
      running: {
        fg: colors.muted,
        bg: colors.surfaceStrong,
        border: hexToRgba(colors.muted, 0.36),
        dot: colors.muted,
      },
      completed: {
        fg: sage[300],
        bg: sage[800],
        border: sage[600],
        dot: sage[400],
      },
      failed: {
        fg: danger.inboxFg,
        bg: danger.inboxBg,
        border: danger.inboxBorder,
        dot: danger.inboxDot,
      },
    }
  }
  return {
    approval: {
      fg: amber[700],
      bg: amber[100],
      border: amber[300],
      dot: amber[600],
    },
    question: {
      fg: sky[700],
      bg: sky[100],
      border: sky[300],
      dot: sky[600],
    },
    running: {
      fg: colors.muted,
      bg: colors.surfaceStrong,
      border: colors.border,
      dot: colors.muted,
    },
    completed: {
      fg: sage[700],
      bg: sage[100],
      border: sage[300],
      dot: sage[600],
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
): {
  label: string
  fg: string
  bg: string
  border: string
  dot: string
  Icon: typeof ShieldAlert
} {
  const palette = attentionSurfacePalette(colors, scheme)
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
