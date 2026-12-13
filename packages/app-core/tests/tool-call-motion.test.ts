import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { canTriggerHaptics, invokeNativeHaptic } from '../src/ui/haptics-gate'
import {
  resolveProgressRailSettleAction,
  resolveToolDisclosureMotion,
  resolveToolEntranceMotion,
  resolveToolLiveEffect,
  resolveToolPressMotion,
  shouldAnimateStatusTransition,
  shouldAnimateToolEntrance,
  toolMotionTokens,
  type ToolLifecycleState,
} from '../src/ui/motion'
import ukUA from '../src/locales/uk-UA'
import {
  computeToolGroupProgress,
  extractEditDiffStats,
  extractToolSemanticView,
  humanizeToolKey,
  splitDisplayPath,
} from '../src/screens/chat/tool-semantics'
import type { ToolActivity } from '../src/types'

function makeTool(overrides: Partial<ToolActivity>): ToolActivity {
  return {
    id: 'tool-1',
    sessionId: 'sess-1',
    createdAt: 1_700_000_000_000,
    kind: 'tool',
    toolName: 'read',
    state: 'finished',
    ...overrides,
  }
}

describe('tool-call 5-phase lifecycle motion and reduced-motion contracts', () => {
  it('resolves entrance and disclosure enter/exit motion normally and collapses to zero travel under reduced motion', () => {
    const entrance = resolveToolEntranceMotion(false)
    expect(entrance.animated).toBe(true)
    expect(entrance.duration).toBe(toolMotionTokens.entrance.duration)
    expect(entrance.translateY).toBeGreaterThan(0)
    expect(entrance.fromScale).toBeLessThan(1)

    const reducedEntrance = resolveToolEntranceMotion(true)
    expect(reducedEntrance).toEqual({
      animated: false,
      duration: 0,
      translateY: 0,
      fromScale: 1,
    })

    const disclosure = resolveToolDisclosureMotion(false)
    expect(disclosure.animated).toBe(true)
    expect(disclosure.duration).toBe(toolMotionTokens.disclosure.duration)
    expect(disclosure.exitDuration).toBe(toolMotionTokens.disclosure.exitDuration)
    expect(disclosure.exitDuration).toBeLessThan(disclosure.duration)
    expect(disclosure.translateY).toBe(toolMotionTokens.disclosure.translateY)
    expect(disclosure.exitTranslateY).toBe(toolMotionTokens.disclosure.exitTranslateY)
    expect(disclosure.spring.bounciness).toBe(0)

    const reducedDisclosure = resolveToolDisclosureMotion(true)
    expect(reducedDisclosure.animated).toBe(false)
    expect(reducedDisclosure.duration).toBe(0)
    expect(reducedDisclosure.exitDuration).toBe(0)
    expect(reducedDisclosure.translateY).toBe(0)
    expect(reducedDisclosure.exitTranslateY).toBe(0)
  })

  it('handles progress-rail settle interleaving and reduced-motion interruption without leaving stale state', async () => {
    await runScenarios([
      {
        name: 'running -> finished starts settle fill from ratio fallback 0.35 when single-step ratio is undefined',
        run: () => {
          expect(resolveProgressRailSettleAction({
            prevState: 'running',
            nextState: 'finished',
            reduceMotion: false,
            ratio: undefined,
          })).toEqual({
            kind: 'start',
            outcome: 'finished',
            fromScale: 0.35,
          })
        },
      },
      {
        name: 'running -> failed clamps multi-step starting scale up to 0.92',
        run: () => {
          expect(resolveProgressRailSettleAction({
            prevState: 'running',
            nextState: 'failed',
            reduceMotion: false,
            ratio: 0.99,
          })).toEqual({
            kind: 'start',
            outcome: 'failed',
            fromScale: 0.92,
          })
        },
      },
      {
        name: 'enabling reduceMotion mid-settle (finished -> finished) clears the progress rail instead of leaving it visible',
        run: () => {
          expect(resolveProgressRailSettleAction({
            prevState: 'finished',
            nextState: 'finished',
            reduceMotion: true,
            ratio: 1,
          })).toEqual({
            kind: 'clear',
            outcome: null,
            fromScale: 0,
          })
        },
      },
      {
        name: 're-entering running or pending clears any previous settle outcome',
        run: () => {
          for (const nextState of ['running', 'pending'] as const) {
            expect(resolveProgressRailSettleAction({
              prevState: 'finished',
              nextState,
              reduceMotion: false,
              ratio: 0.5,
            })).toEqual({
              kind: 'clear',
              outcome: null,
              fromScale: 0,
            })
          }
        },
      },
      {
        name: 'uk-UA pluralizes toolCallCount and failedCount across one/few/many grammatical forms',
        run: () => {
          expect(ukUA.chatProcess.toolCallCount(1)).toBe('1 виклик інструмента')
          expect(ukUA.chatProcess.toolCallCount(2)).toBe('2 виклики інструментів')
          expect(ukUA.chatProcess.toolCallCount(5)).toBe('5 викликів інструментів')
          expect(ukUA.chatProcess.toolCallCount(22)).toBe('22 виклики інструментів')
          expect(ukUA.chatProcess.failedCount(1)).toBe('1 помилка')
          expect(ukUA.chatProcess.failedCount(3)).toBe('3 помилки')
          expect(ukUA.chatProcess.failedCount(5)).toBe('5 помилок')
          expect(ukUA.chatProcess.failedCount(12)).toBe('12 помилок')
        },
      },
    ])
  })

  it('animates entrance only for live running/pending items when reduced motion is off', () => {
    expect(shouldAnimateToolEntrance('running', false)).toBe(true)
    expect(shouldAnimateToolEntrance('pending', false)).toBe(true)
    expect(shouldAnimateToolEntrance('finished', false)).toBe(false)
    expect(shouldAnimateToolEntrance('failed', false)).toBe(false)
    expect(shouldAnimateToolEntrance('running', true)).toBe(false)
    expect(shouldAnimateToolEntrance('pending', true)).toBe(false)
  })

  it('resolves press physics with critically damped scale normally and scale-free opacity feedback under reduced motion', () => {
    const standard = resolveToolPressMotion(false)
    expect(standard.animated).toBe(true)
    expect(standard.pressedScale).toBeLessThan(1)
    expect(standard.pressedScale).toBeGreaterThan(0.95)
    expect(standard.pressedOpacity).toBeLessThan(1)
    expect(standard.spring.bounciness).toBe(0)

    const reduced = resolveToolPressMotion(true)
    expect(reduced.animated).toBe(false)
    expect(reduced.pressedScale).toBe(1)
    expect(reduced.pressedOpacity).toBeLessThan(1)
  })

  it('gates continuous execution, pending, and settle effects across all 4 lifecycle states and reduced motion', async () => {
    await runScenarios([
      {
        name: 'running state enables tool micro-motion, progress rail, and label cadence',
        run: () => {
          expect(resolveToolLiveEffect('running', false)).toEqual({
            spinIcon: true,
            progressRail: true,
            pendingPulse: false,
            labelPulse: true,
            morphOnSettle: false,
          })
        },
      },
      {
        name: 'pending state enables only calm waiting pulse without spinner or progress sweep',
        run: () => {
          expect(resolveToolLiveEffect('pending', false)).toEqual({
            spinIcon: false,
            progressRail: false,
            pendingPulse: true,
            labelPulse: false,
            morphOnSettle: false,
          })
        },
      },
      {
        name: 'finished and failed states stop continuous motion and permit settle morph',
        run: () => {
          for (const state of ['finished', 'failed'] as const) {
            expect(resolveToolLiveEffect(state, false)).toEqual({
              spinIcon: false,
              progressRail: false,
              pendingPulse: false,
              labelPulse: false,
              morphOnSettle: true,
            })
          }
        },
      },
      {
        name: 'reduced motion disables all continuous effects and settle morphs for every state',
        run: () => {
          const states: ToolLifecycleState[] = ['pending', 'running', 'finished', 'failed']
          for (const state of states) {
            expect(resolveToolLiveEffect(state, true)).toEqual({
              spinIcon: false,
              progressRail: false,
              pendingPulse: false,
              labelPulse: false,
              morphOnSettle: false,
            })
          }
        },
      },
    ])
  })

  it('animates status transitions only on genuine live lifecycle transitions when motion is enabled', async () => {
    await runScenarios([
      {
        name: 'running -> finished / failed / pending animates when reduced motion is off',
        run: () => {
          expect(shouldAnimateStatusTransition('running', 'finished', false)).toBe(true)
          expect(shouldAnimateStatusTransition('running', 'failed', false)).toBe(true)
          expect(shouldAnimateStatusTransition('running', 'pending', false)).toBe(true)
        },
      },
      {
        name: 'pending -> running / finished / failed animates when reduced motion is off',
        run: () => {
          expect(shouldAnimateStatusTransition('pending', 'running', false)).toBe(true)
          expect(shouldAnimateStatusTransition('pending', 'finished', false)).toBe(true)
          expect(shouldAnimateStatusTransition('pending', 'failed', false)).toBe(true)
        },
      },
      {
        name: 'initial mount and same-state or settled-to-settled transitions do not animate',
        run: () => {
          expect(shouldAnimateStatusTransition(undefined, 'finished', false)).toBe(false)
          expect(shouldAnimateStatusTransition(undefined, 'running', false)).toBe(false)
          expect(shouldAnimateStatusTransition('running', 'running', false)).toBe(false)
          expect(shouldAnimateStatusTransition('finished', 'finished', false)).toBe(false)
          expect(shouldAnimateStatusTransition('finished', 'failed', false)).toBe(false)
          expect(shouldAnimateStatusTransition('failed', 'finished', false)).toBe(false)
        },
      },
      {
        name: 'reduced motion suppresses status morph on every transition',
        run: () => {
          expect(shouldAnimateStatusTransition('running', 'finished', true)).toBe(false)
          expect(shouldAnimateStatusTransition('running', 'failed', true)).toBe(false)
          expect(shouldAnimateStatusTransition('pending', 'running', true)).toBe(false)
        },
      },
    ])
  })
})

describe('semantic tool extraction and group progress', () => {
  it('extracts tool-personalized targets, metadata, and diff stats without throwing on partial JSON', async () => {
    await runScenarios([
      {
        name: 'file read splits basename, compact parent path, and line range',
        run: () => {
          const view = extractToolSemanticView(makeTool({
            toolKey: 'view_file',
            toolName: 'view_file',
            arguments: JSON.stringify({
              AbsolutePath: '/app/packages/app-core/src/screens/chat/messages.tsx',
              StartLine: 1,
              EndLine: 120,
            }),
          }))
          expect(view.archetype).toBe('fileRead')
          expect(view.primaryTarget).toBe('messages.tsx')
          expect(view.secondaryContext).toBe('…/screens/chat')
          expect(view.metaBadge).toBe('L1–120')
        },
      },
      {
        name: 'content search extracts monospace query pattern and directory scope',
        run: () => {
          const view = extractToolSemanticView(makeTool({
            toolKey: 'grep_search',
            toolName: 'grep_search',
            arguments: JSON.stringify({
              Pattern: 'ToolLeadingGlyph',
              SearchPath: '/app/packages/app-core/src',
            }),
          }))
          expect(view.archetype).toBe('contentSearch')
          expect(view.primaryTarget).toBe('ToolLeadingGlyph')
          expect(view.primaryMonospace).toBe(true)
          expect(view.secondaryContext).toContain('app-core/src')
        },
      },
      {
        name: 'terminal command extracts monospace command and optional working directory',
        run: () => {
          const view = extractToolSemanticView(makeTool({
            toolKey: 'run_command',
            toolName: 'run_command',
            arguments: JSON.stringify({
              command: 'pnpm --filter @dsh-remote/app-core test',
              cwd: '/app/ds-harness-remote',
            }),
          }))
          expect(view.archetype).toBe('terminal')
          expect(view.primaryTarget).toBe('pnpm --filter @dsh-remote/app-core test')
          expect(view.primaryMonospace).toBe(true)
          expect(view.secondaryContext).toBe('ds-harness-remote')
        },
      },
      {
        name: 'code edit extracts filename and added/removed diff line counts',
        run: () => {
          const view = extractToolSemanticView(makeTool({
            toolKey: 'edit_file',
            toolName: 'edit_file',
            arguments: JSON.stringify({
              TargetFile: '/app/packages/app-core/src/ui/motion.ts',
              TargetContent: 'line1\nline2',
              ReplacementContent: 'line1\nline2\nline3\nline4',
            }),
          }))
          expect(view.archetype).toBe('codeEdit')
          expect(view.primaryTarget).toBe('motion.ts')
          expect(view.diffStats).toEqual({ added: 4, removed: 2 })
        },
      },
      {
        name: 'subagent extracts role badge and delegated task objective',
        run: () => {
          const view = extractToolSemanticView(makeTool({
            toolKey: 'subagent',
            toolName: 'subagent',
            arguments: JSON.stringify({
              subagent_type: 'explorer',
              description: 'Inspect chat styles and tokens',
            }),
          }))
          expect(view.archetype).toBe('subagent')
          expect(view.metaBadge).toBe('explorer')
          expect(view.primaryTarget).toBe('Inspect chat styles and tokens')
        },
      },
      {
        name: 'plan tool extracts done/total progress and active step',
        run: () => {
          const view = extractToolSemanticView(makeTool({
            toolKey: 'todo_write',
            toolName: 'todo_write',
            arguments: JSON.stringify({
              todos: [
                { content: 'Audit theme', status: 'completed' },
                { content: 'Implement motion', status: 'in_progress' },
                { content: 'Run checks', status: 'pending' },
              ],
            }),
          }))
          expect(view.archetype).toBe('plan')
          expect(view.metaBadge).toBe('1/3')
          expect(view.planProgress).toEqual({ done: 1, total: 3, activeStep: 'Implement motion' })
        },
      },
      {
        name: 'partial streaming JSON arguments fall back gracefully without throwing',
        run: () => {
          const view = extractToolSemanticView(makeTool({
            toolKey: 'custom_remote_probe',
            toolName: 'custom_remote_probe',
            state: 'running',
            arguments: '{"target": "unterminated',
            summary: 'Probing host endpoint',
          }))
          expect(view.archetype).toBe('generic')
          expect(view.actionLabel).toBe('Custom remote probe')
          expect(view.primaryTarget).toBe('Probing host endpoint')
        },
      },
    ])
  })

  it('normalizes Windows/POSIX paths, unified diff stats, raw keys, and group progress ratios', () => {
    expect(splitDisplayPath('C:\\repo\\packages\\app-core\\src\\index.ts')).toEqual({
      basename: 'index.ts',
      parent: '…/app-core/src',
    })
    expect(extractEditDiffStats({
      patch: '--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,3 @@\n-old\n+new1\n+new2',
    })).toEqual({ added: 2, removed: 1 })
    expect(humanizeToolKey('mcp.github/create_pull_request')).toBe('Create pull request')

    const progress = computeToolGroupProgress([
      makeTool({ id: '1', state: 'finished' }),
      makeTool({ id: '2', state: 'failed' }),
      makeTool({ id: '3', state: 'running' }),
    ], false)
    expect(progress).toEqual({
      total: 3,
      completed: 1,
      failed: 1,
      running: 1,
      ratio: 2 / 3,
    })

    const closedProgress = computeToolGroupProgress([
      makeTool({ id: '1', state: 'finished' }),
      makeTool({ id: '2', state: 'running' }),
    ], true)
    expect(closedProgress).toEqual({
      total: 2,
      completed: 2,
      failed: 0,
      running: 0,
      ratio: 1,
    })
  })
})

describe('cross-platform haptics gating', () => {
  it('allows native haptics only on ios and android', () => {
    expect(canTriggerHaptics('ios')).toBe(true)
    expect(canTriggerHaptics('android')).toBe(true)
    expect(canTriggerHaptics('web')).toBe(false)
    expect(canTriggerHaptics('macos')).toBe(false)
    expect(canTriggerHaptics('')).toBe(false)
    expect(canTriggerHaptics(undefined)).toBe(false)
  })

  it('invokes trigger on supported platforms and safely no-ops on unsupported platforms or errors', async () => {
    await runScenarios([
      {
        name: 'invokes trigger on ios and android',
        run: () => {
          let calls = 0
          const trigger = async () => { calls += 1 }
          expect(invokeNativeHaptic('ios', trigger)).toBe(true)
          expect(invokeNativeHaptic('android', trigger)).toBe(true)
          expect(calls).toBe(2)
        },
      },
      {
        name: 'does not invoke trigger on web or undefined platform',
        run: () => {
          let calls = 0
          const trigger = async () => { calls += 1 }
          expect(invokeNativeHaptic('web', trigger)).toBe(false)
          expect(invokeNativeHaptic(undefined, trigger)).toBe(false)
          expect(calls).toBe(0)
        },
      },
      {
        name: 'swallows rejected promises and synchronous throws without propagating',
        run: async () => {
          expect(invokeNativeHaptic('ios', () => Promise.reject(new Error('unsupported')))).toBe(true)
          expect(invokeNativeHaptic('android', () => { throw new Error('sync failure') })).toBe(false)
          // Allow microtask queue to flush to ensure no unhandled rejection occurs.
          await Promise.resolve()
        },
      },
    ])
  })
})
