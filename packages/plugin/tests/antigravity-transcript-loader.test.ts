import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, utimes, symlink, truncate } from 'node:fs/promises'
import { MAX_AGENT_ACP_TRANSFER_BYTES } from '@ds-harness-remote/protocol'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  discoverAntigravitySessions,
  discoverAntigravityWorkspaces,
  loadTranscriptEvents,
  loadTranscriptPage,
} from '../src/acp/adapters/antigravity/transcript-loader.js'

let base: string

const prepareContract1 = async () => {
  base = await mkdtemp(join(tmpdir(), 'agy-transcript-test-'))
}
beforeEach(prepareContract1)

const cleanupContract2 = async () => {
  await rm(base, { recursive: true, force: true })
}
afterEach(cleanupContract2)

async function writeTranscript(conversationId: string, records: unknown[]): Promise<string> {
  const logs = join(base, conversationId, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  const path = join(logs, 'transcript.jsonl')
  await writeFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n')
  return path
}

function createDatabase() {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const dbPath = join(base, 'summaries.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, step_count INTEGER, last_modified_time TEXT)')
  return { db, dbPath }
}

const createdAt = '2026-10-07T00:00:00Z'

describe('TranscriptLoader', () => {
  it('retains consecutive planner replies within one DSH turn', async () => {
    await writeTranscript('conversation', [
      { type: 'USER_INPUT', step_index: 1, content: 'inspect' },
      { type: 'PLANNER_RESPONSE', step_index: 2, content: 'checking' },
      { type: 'PLANNER_RESPONSE', step_index: 3, content: 'done' },
    ])
    const events = await loadTranscriptEvents('conversation', 'acp:conversation', base)
    expect(events.filter(row => row.event.type === 'assistant/message').map(row => row.event.data)).toMatchObject([
      { turn: 1, step: 1, message: { content: [{ text: 'checking' }] } },
      { turn: 1, step: 2, message: { content: [{ text: 'done' }] } },
    ])
  })


  it('hydrates durable timestamps, messages and tool identities', async () => {
    await runScenarios(
      [
        {
          name: 'restores the durable turn end timestamp instead of the history read time',
          run: async () => {
            await writeTranscript('conversation', [
              { type: 'USER_INPUT', step_index: 1, created_at: '2026-09-29T09:10:00Z', content: 'ping' },
              { type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-09-29T09:10:04Z', content: 'pong' },
            ])
            const events = await loadTranscriptEvents('conversation', 'acp:conversation', base)
            expect(events.at(-1)?.event).toMatchObject({
              type: 'turn/end',
              time: Date.parse('2026-09-29T09:10:04Z'),
            })
            expect(await loadTranscriptEvents('conversation', 'acp:conversation', base)).toEqual(events)
          },
        },
        {
          name: 'hydrates user and assistant messages from an isolated transcript',
          run: async () => {
            await writeTranscript('fixture-conversation', [
              {
                type: 'USER_INPUT',
                step_index: 1,
                created_at: createdAt,
                content: '<USER_REQUEST>\n这个主机咋样\n</USER_REQUEST>',
              },
              { type: 'PLANNER_RESPONSE', step_index: 2, created_at: createdAt, content: '主机状态正常。' },
            ])
            const events = await loadTranscriptEvents(
              'fixture-conversation',
              'antigravity:fixture-conversation',
              base,
            )
            expect(events.find((e) => e.event.type === 'user/message')?.event.data).toMatchObject({
              content: [{ type: 'text', text: '这个主机咋样' }],
            })
            expect(events.find((e) => e.event.type === 'assistant/message')?.event.data).toMatchObject({
              message: { content: [{ type: 'text', text: '主机状态正常。' }] },
              stream: [],
            })
          },
        },
        {
          name: 'hydrates tool calls with a valid name and callId, including unnamed tools',
          run: async () => {
            await writeTranscript('tool-conversation', [
              { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'Run the tool' },
              {
                type: 'PLANNER_RESPONSE',
                step_index: 2,
                created_at: createdAt,
                tool_calls: [{ name: 'view_file', args: { path: 'fixture.txt' } }, { args: {} }],
              },
            ])
            const events = await loadTranscriptEvents(
              'tool-conversation',
              'antigravity:tool-conversation',
              base,
            )
            const toolCalls = events.filter((e) => e.event.type === 'tool/call')
            expect(toolCalls.map((e) => e.event.data)).toMatchObject([
              { name: 'view_file', callId: '2:view_file' },
              { name: 'tool', callId: '2:tool' },
            ])
            const toolResults = events.filter((e) => e.event.type === 'tool/result')
            expect(toolResults.map((e) => e.event.data)).toMatchObject([
              { message: { source: { kind: 'tool', callId: '2:view_file' }, content: [{ type: 'tool-result', toolCallId: '2:view_file' }] } },
              { message: { source: { kind: 'tool', callId: '2:tool' }, content: [{ type: 'tool-result', toolCallId: '2:tool' }] } },
            ])
          },
        },
        {
          name: 'hydrates settled tool results, error status, and disambiguates duplicate tool names per step',
          run: async () => {
            await writeTranscript('tool-results', [
              { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'Run tools' },
              {
                type: 'PLANNER_RESPONSE',
                step_index: 2,
                created_at: createdAt,
                tool_calls: [
                  { name: 'run_command', args: { cmd: 'ls' }, status: 'SUCCESS', result: 'ok.txt' },
                  { name: 'run_command', args: { cmd: 'false' }, status: 'ERROR', result: { code: 1 } },
                  { name: 'read_file', args: {}, status: 'EXECUTING' },
                ],
              },
            ])
            const events = await loadTranscriptEvents('tool-results', 'antigravity:tool-results', base)
            const calls = events.filter((e) => e.event.type === 'tool/call')
            const results = events.filter((e) => e.event.type === 'tool/result')
            expect(calls.map((e) => (e.event.data as { callId: string }).callId)).toEqual([
              '2:run_command',
              '2:run_command:1',
              '2:read_file',
            ])
            expect(results.map((e) => e.event.data)).toMatchObject([
              {
                message: {
                  source: { kind: 'tool', callId: '2:run_command' },
                  content: [{ type: 'tool-result', toolCallId: '2:run_command', content: [{ type: 'text', text: 'ok.txt' }] }],
                },
              },
              {
                message: {
                  source: { kind: 'tool', callId: '2:run_command:1' },
                  content: [{ type: 'tool-result', toolCallId: '2:run_command:1', content: [{ type: 'text', text: '{"code":1}' }], isError: true }],
                },
              },
            ])
          },
        },
        {
          name: 'rejects oversized transcripts with ACP_HISTORY_TOO_LARGE instead of returning empty',
          run: async () => {
            const path = await writeTranscript('oversized-conversation', [
              { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'big' },
            ])
            await truncate(path, MAX_AGENT_ACP_TRANSFER_BYTES + 1)
            await expect(
              loadTranscriptEvents('oversized-conversation', 'antigravity:oversized-conversation', base),
            ).rejects.toMatchObject({ code: 'ACP_HISTORY_TOO_LARGE' })
          },
        },
      ],
      async () => {
        await cleanupContract2()
        await prepareContract1()
      },
    )
  }, 15000)

  it('discovers workspace-scoped sessions from isolated durable sources', async () => {
    await runScenarios(
      [
        {
          name: 'recovers workspace-scoped durable conversations with empty AGY summaries',
          run: async () => {
            const workspace = join(base, 'project')
            const other = join(base, 'other')
            const empty = join(base, 'empty')
            for (const path of [workspace, other, empty]) await mkdir(path)
            const { db, dbPath } = createDatabase()
            try {
              const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
              for (const [id, path] of [
                ['stale-session', workspace],
                ['other-session', other],
                ['idle-session', empty],
                ['active-untitled', workspace],
              ]) {
                insert.run(id, '', JSON.stringify([pathToFileURL(path).href]), 0, createdAt)
              }
              db.prepare('UPDATE conversation_summaries SET step_count = 2 WHERE conversation_id = ?').run(
                'active-untitled',
              )
              insert.run(
                'normal-session',
                'Normal',
                JSON.stringify([pathToFileURL(workspace).href]),
                2,
                createdAt,
              )
            } finally {
              db.close()
            }
            for (const id of ['stale-session', 'other-session', 'active-untitled']) {
              await writeTranscript(id, [
                { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'Durable message' },
              ])
            }
            const sessions = await discoverAntigravitySessions(workspace, 30, base, dbPath)
            expect(sessions.map((session) => session.conversationId).sort()).toEqual([
              'active-untitled',
              'normal-session',
              'stale-session',
            ])
            expect(sessions.find((session) => session.conversationId === 'stale-session')?.title).toBe(
              'Durable message',
            )
            expect(sessions.find((session) => session.conversationId === 'active-untitled')?.title).toBe(
              'Durable message',
            )
            expect((await discoverAntigravityWorkspaces(dbPath, base)).sort()).toEqual(
              [workspace, other].sort(),
            )
          },
        },
        {
          name: 'discovers sessions from an isolated brain directory when the database is missing',
          run: async () => {
            for (const [id, title, time] of [
              ['older-session', 'Older conversation', 1_000],
              ['newer-session', 'Newer conversation', 2_000],
            ] as const) {
              const path = await writeTranscript(id, [
                { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: title },
              ])
              await utimes(path, time, time)
            }
            const dbPath = join(base, 'missing.db')
            const sessions = await discoverAntigravitySessions('', 10, base, dbPath)
            expect(sessions).toMatchObject([
              { conversationId: 'newer-session', title: 'Newer conversation', updatedAt: 2_000_000 },
              { conversationId: 'older-session', title: 'Older conversation', updatedAt: 1_000_000 },
            ])
            expect(await discoverAntigravitySessions('', 1, base, dbPath)).toEqual(sessions.slice(0, 1))
          },
        },
        {
          name: 'discovers only existing project directories from an isolated database',
          run: async () => {
            const project = join(base, 'project with spaces')
            const file = join(base, 'not-a-directory')
            await mkdir(project)
            await writeFile(file, 'fixture')
            const { db, dbPath } = createDatabase()
            try {
              const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
              insert.run(
                'project-session',
                'Project',
                JSON.stringify([
                  pathToFileURL(project).href,
                  pathToFileURL(project).href,
                  pathToFileURL(file).href,
                  pathToFileURL(join(base, 'missing-project')).href,
                  'https://example.invalid/project',
                ]),
                2,
                createdAt,
              )
              insert.run('malformed-session', 'Malformed', 'not-json', 2, createdAt)
            } finally {
              db.close()
            }
            expect(await discoverAntigravityWorkspaces(dbPath, base)).toEqual([project])
          },
        },
        {
          name: 'matches decoded workspace URIs exactly and applies the limit after scoping',
          run: async () => {
            const project = join(base, '项目 with spaces')
            const other = `${project}-other`
            const { db, dbPath } = createDatabase()
            try {
              const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
              insert.run(
                'foreign-session',
                'Foreign',
                JSON.stringify([pathToFileURL(other).href]),
                2,
                '2026-10-07T00:01:00Z',
              )
              insert.run('local-session', 'Local', JSON.stringify([pathToFileURL(project).href]), 2, createdAt)
              insert.run('malformed-session', 'Malformed', 'not-json', 2, createdAt)
            } finally {
              db.close()
            }
            expect(await discoverAntigravitySessions(project, 1, base, dbPath)).toMatchObject([
              { conversationId: 'local-session', title: 'Local' },
            ])
            expect(await discoverAntigravitySessions(join(base, 'unrelated'), 10, base, dbPath)).toEqual([])
          },
        },
        {
          name: 'does not infer a workspace from unrelated transcripts when the database is missing',
          run: async () => {
            await writeTranscript('foreign-session', [
              { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'Foreign' },
            ])
            expect(
              await discoverAntigravitySessions(join(base, 'project'), 10, base, join(base, 'missing.db')),
            ).toEqual([])
          },
        },
      ],
      async () => {
        await cleanupContract2()
        await prepareContract1()
      },
    )
  }, 25000)

  it('rejects traversal and symlinked transcripts outside the AGY brain', async () => {
    await writeTranscript('outside-session', [{ type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'Outside' }])
    const brain = join(base, 'brain')
    await mkdir(brain)
    await symlink(join(base, 'outside-session'), join(brain, 'linked-session'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await loadTranscriptEvents('../outside-session', 'remote', brain)).toEqual([])
    expect(await loadTranscriptEvents('..\\outside-session', 'remote', brain)).toEqual([])
    expect(await loadTranscriptEvents('linked-session', 'remote', brain)).toEqual([])
    expect(await discoverAntigravitySessions('', 10, brain, join(base, 'missing.db'))).toEqual([])
  })

  it('reads transcript first lines longer than 4096 bytes with multi-byte UTF-8 and bounds oversized lines (#466)', async () => {
    const longPrefix = '中文前缀🚀'.repeat(1000) // ~16 KB (> 4096B) crossing chunk boundaries
    await writeTranscript('long-first-line', [
      { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: `${longPrefix}\nrest` },
    ])
    await writeTranscript('oversized-first-line', [
      { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'x'.repeat(260 * 1024) },
    ])

    // 1) Filesystem fallback discovery (no SQLite DB)
    const fallbackSessions = await discoverAntigravitySessions('', 10, base, join(base, 'missing.db'))
    expect(fallbackSessions.map(s => s.conversationId)).toEqual(['long-first-line'])
    expect(fallbackSessions[0]?.title).toBe(longPrefix.slice(0, 40))

    // 2) SQLite empty-title fallback (readTranscriptSummary)
    const workspace = join(base, 'ws')
    await mkdir(workspace)
    const { db, dbPath } = createDatabase()
    try {
      const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
      insert.run('long-first-line', '', JSON.stringify([pathToFileURL(workspace).href]), 0, createdAt)
      insert.run('oversized-first-line', '', JSON.stringify([pathToFileURL(workspace).href]), 0, createdAt)
    } finally {
      db.close()
    }
    const dbSessions = await discoverAntigravitySessions(workspace, 10, base, dbPath)
    expect(dbSessions).toHaveLength(1)
    expect(dbSessions[0]?.conversationId).toBe('long-first-line')
    expect(dbSessions[0]?.title).toBe(longPrefix.slice(0, 40))
  })

  it('supports reverse-chunk pagination, lazy image loading, per-page byte checks, and bounded full reads', async () => {
    await runScenarios(
      [
        {
          name: 'paginates multi-turn transcripts backwards across 64 KiB UTF-8 chunk boundaries with unique turns and strictly decreasing oldestSeq',
          run: async () => {
            const longText = '中文边界🚀'.repeat(6_000) // ~78 KB per turn (> 64 KiB chunk)
            const records = [
              { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: `u1:${longText}` },
              { type: 'PLANNER_RESPONSE', step_index: 2, created_at: createdAt, content: `a1:${longText}` },
              { type: 'USER_INPUT', step_index: 3, created_at: createdAt, content: 'u2' },
              {
                type: 'PLANNER_RESPONSE',
                step_index: 4,
                created_at: createdAt,
                tool_calls: [{ name: 'read_file', args: { path: 'a.txt' }, status: 'SUCCESS', result: 'ok' }],
                content: 'a2',
              },
              { type: 'USER_INPUT', step_index: 5, created_at: createdAt, content: 'u3' },
              { type: 'PLANNER_RESPONSE', step_index: 6, created_at: createdAt, content: 'a3' },
            ]
            await writeTranscript('paged-conv', records)

            const collectedSeqs: number[] = []
            const collectedTexts: string[] = []
            const turnStarts: number[] = []
            let beforeSeq: number | undefined
            let pages = 0
            while (true) {
              pages += 1
              const page = await loadTranscriptPage('paged-conv', 'antigravity:paged-conv', {
                baseDir: base,
                maxMessages: 2,
                ...(beforeSeq === undefined ? {} : { beforeSeq }),
              })
              expect(page.events.length).toBeGreaterThan(0)
              const pageSeqs = page.events.map(e => e.event.seq)
              for (let i = 1; i < pageSeqs.length; i += 1) {
                expect(pageSeqs[i]!).toBeGreaterThan(pageSeqs[i - 1]!)
              }
              if (beforeSeq !== undefined) {
                expect(page.oldestSeq!).toBeLessThan(beforeSeq)
                expect(pageSeqs.every(s => s < beforeSeq!)).toBe(true)
              }
              collectedSeqs.unshift(...pageSeqs)
              collectedTexts.unshift(
                ...page.events.flatMap(e => {
                  if (e.event.type === 'user/message') {
                    return [(e.event.data as { content: Array<{ text?: string }> }).content[0]?.text ?? '']
                  }
                  if (e.event.type === 'assistant/message') {
                    return [(e.event.data as { message: { content: Array<{ text?: string }> } }).message.content[0]?.text ?? '']
                  }
                  return []
                }),
              )
              turnStarts.push(
                ...page.events.filter(e => e.event.type === 'turn/start').map(e => (e.event.data as { turn: number }).turn),
              )
              if (!page.hasMore) break
              beforeSeq = page.oldestSeq
              if (pages > 10) throw new Error('Pagination did not terminate')
            }

            expect(pages).toBe(4)
            expect(new Set(collectedSeqs).size).toBe(collectedSeqs.length)
            expect(new Set(turnStarts).size).toBe(turnStarts.length)
            expect(collectedTexts).toEqual([`u1:${longText}`, `a1:${longText}`, 'u2', 'a2', 'u3', 'a3'])

            // Mid-line beforeSeq aligns cleanly to the containing line and drops >= beforeSeq events.
            const firstPage = await loadTranscriptPage('paged-conv', 'antigravity:paged-conv', {
              baseDir: base,
              maxMessages: 2,
            })
            const midSeq = firstPage.oldestSeq! + 1
            const midPage = await loadTranscriptPage('paged-conv', 'antigravity:paged-conv', {
              baseDir: base,
              beforeSeq: midSeq,
              maxMessages: 2,
            })
            expect(midPage.events.every(e => e.event.seq < midSeq)).toBe(true)
            expect(midPage.events.some(e => e.event.seq === firstPage.oldestSeq!)).toBe(true)
          },
        },
        {
          name: 'lazily loads images only for USER_INPUT records included in the current page',
          run: async () => {
            const oldImg = '/tmp/dsh-remote-agy-images/old.png'
            const newImg = '/tmp/dsh-remote-agy-images/new.png'
            const wrapImg = (text: string, img: string) =>
              `${text}\n<AGY_REMOTE_IMAGES>\nUser attached images.\n${JSON.stringify([img])}\n</AGY_REMOTE_IMAGES>`
            await writeTranscript('lazy-img-conv', [
              { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: wrapImg('old prompt', oldImg) },
              { type: 'PLANNER_RESPONSE', step_index: 2, created_at: createdAt, content: 'old reply' },
              { type: 'USER_INPUT', step_index: 3, created_at: createdAt, content: wrapImg('new prompt', newImg) },
              { type: 'PLANNER_RESPONSE', step_index: 4, created_at: createdAt, content: 'new reply' },
            ])
            const readImage = vi.fn(async (_cid: string, imgPath: string) => ({
              type: 'image',
              mimeType: 'image/png',
              data: 'AQID',
              attachment: { attachmentId: `agy-image:${imgPath}`, mediaType: 'image/png', bytes: 3 },
            }))

            const page1 = await loadTranscriptPage('lazy-img-conv', 'antigravity:lazy-img-conv', {
              baseDir: base,
              maxMessages: 2,
              readImage,
            })
            expect(page1.hasMore).toBe(true)
            expect(readImage).toHaveBeenCalledTimes(1)
            expect(readImage).toHaveBeenCalledWith('lazy-img-conv', newImg)

            const page2 = await loadTranscriptPage('lazy-img-conv', 'antigravity:lazy-img-conv', {
              baseDir: base,
              beforeSeq: page1.oldestSeq,
              maxMessages: 2,
              readImage,
            })
            expect(page2.hasMore).toBe(false)
            expect(readImage).toHaveBeenCalledTimes(2)
            expect(readImage).toHaveBeenLastCalledWith('lazy-img-conv', oldImg)
          },
        },
        {
          name: 'rejects single page exceeding maxPageBytes with ACP_HISTORY_TOO_LARGE and retains trailing turns on unpaginated loadTranscriptEvents',
          run: async () => {
            await writeTranscript('budget-conv', [
              { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'old:' + 'a'.repeat(4000) },
              { type: 'PLANNER_RESPONSE', step_index: 2, created_at: createdAt, content: 'old-reply:' + 'b'.repeat(4000) },
              { type: 'USER_INPUT', step_index: 3, created_at: createdAt, content: 'new:' + 'c'.repeat(2000) },
              { type: 'PLANNER_RESPONSE', step_index: 4, created_at: createdAt, content: 'new-reply:' + 'd'.repeat(2000) },
            ])

            await expect(loadTranscriptPage('budget-conv', 'antigravity:budget-conv', {
              baseDir: base,
              maxMessages: 2,
              maxPageBytes: 512,
            })).rejects.toMatchObject({ code: 'ACP_HISTORY_TOO_LARGE' })

            const retained = await loadTranscriptEvents('budget-conv', 'antigravity:budget-conv', base, {
              maxBytes: 6000,
            })
            const userTexts = retained
              .filter(e => e.event.type === 'user/message')
              .map(e => (e.event.data as { content: Array<{ text?: string }> }).content[0]?.text)
            expect(userTexts).toEqual(['new:' + 'c'.repeat(2000)])
          },
        },
      ],
      async () => {
        await cleanupContract2()
        await prepareContract1()
      },
    )
  })

})

it('hydrates image-only legacy planner responses and structured tool results', async () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' }
  await writeTranscript('conversation', [
    { type: 'USER_INPUT', step_index: 1, created_at: createdAt, content: 'test' },
    { type: 'PLANNER_RESPONSE', step_index: 2, created_at: createdAt, content: [image] },
    { type: 'PLANNER_RESPONSE', step_index: 3, created_at: createdAt, tool_calls: [{ name: 'render', result: { content: [image] } }] },
  ])
  const events = await loadTranscriptEvents('conversation', 'acp:conversation', base)
  const message = (type: string) => events.find(row => row.event.type === type)?.event.data
  expect(message('assistant/message')).toMatchObject({ message: { content: [{ type: 'image', data: image.data }] } })
  expect(message('tool/result')).toMatchObject({ message: { content: [{ content: [{ type: 'image', data: image.data }] }] } })
})
