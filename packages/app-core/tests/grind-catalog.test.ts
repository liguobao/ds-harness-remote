import { describe, expect, it, vi } from 'vitest'
import type { GrindRouteCallResult } from '@ds-harness-remote/protocol'
import {
  buildGrindStudyModelPayload,
  classifyLectureNodeTier,
  countGrindPendingItems,
  GRIND_UPLOAD_CHUNK_BYTES,
  GRIND_UPLOAD_MAX_BYTES,
  parseGrindActivity,
  parseGrindCourseNotes,
  parseGrindCourseStage,
  parseGrindCourseState,
  parseGrindLabArt,
  parseGrindLectureEfforts,
  parseGrindLectureJots,
  parseGrindLectureState,
  parseGrindModelSettings,
  parseGrindPictureDataUri,
  parseGrindPictureSettings,
  parseGrindReadonlyMediaState,
  parseGrindRecall,
  parseGrindTopics,
  parseGrindVoiceState,
  submitGrindMutationOnce,
  summarizeGrindActivity,
  uploadGrindMaterialChunked,
  verifyGrindCourseSessionJump,
  type GrindTransportLike,
} from '../src/services/grind-catalog'

describe('Grind course stage and payload parsing', () => {
  it('maps canonical stage names and aliases to GrindCourseStage', () => {
    expect(parseGrindCourseStage('asking')).toBe('asking')
    expect(parseGrindCourseStage('intake')).toBe('asking')
    expect(parseGrindCourseStage('picking')).toBe('picking')
    expect(parseGrindCourseStage('textbooks')).toBe('picking')
    expect(parseGrindCourseStage('gauging')).toBe('gauging')
    expect(parseGrindCourseStage('gauge')).toBe('gauging')
    expect(parseGrindCourseStage('draft')).toBe('draft')
    expect(parseGrindCourseStage('blueprint')).toBe('draft')
    expect(parseGrindCourseStage('learning')).toBe('learning')
    expect(parseGrindCourseStage('active')).toBe('learning')
    expect(parseGrindCourseStage('finished')).toBe('finished')
    expect(parseGrindCourseStage('completed')).toBe('finished')
    expect(parseGrindCourseStage('something-else')).toBe('unknown')
    expect(parseGrindCourseStage(undefined)).toBe('unknown')
  })

  it('parses topics, recall cards, activity, course state, and notes safely', () => {
    const poisoned = JSON.parse(
      '{"__proto__":{"polluted":true},"topics":[{"id":"t1","title":"Linear Algebra","stage":"learning","progress":45,"dueCount":2,"pendingQuizCount":1},{"id":"t2","title":"Old Topic","stage":"finished","archived":true,"pendingQuizCount":3}]}',
    ) as unknown
    const parsedTopics = parseGrindTopics(poisoned)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(parsedTopics.active).toHaveLength(1)
    expect(parsedTopics.archived).toHaveLength(1)
    expect(parsedTopics.active[0]).toMatchObject({
      id: 't1',
      title: 'Linear Algebra',
      stage: 'learning',
      progressPercent: 45,
      dueCount: 2,
      pendingQuizCount: 1,
      archived: false,
    })
    expect(parsedTopics.archived[0]?.archived).toBe(true)

    const recall = parseGrindRecall({
      dueCount: 3,
      reviewedToday: 5,
      cards: [
        { id: 'c1', topicId: 't1', prompt: 'What is an eigenvalue?', choices: ['Scalar', 'Matrix'] },
      ],
    })
    expect(recall.dueCount).toBe(3)
    expect(recall.reviewedToday).toBe(5)
    expect(recall.cards[0]).toMatchObject({
      id: 'c1',
      topicId: 't1',
      prompt: 'What is an eigenvalue?',
      choices: ['Scalar', 'Matrix'],
    })

    const activity = parseGrindActivity({
      items: [{ id: 'a1', title: 'Completed Quiz', kind: 'quiz', timestamp: '2026-01-01T00:00:00Z' }],
    })
    expect(activity).toHaveLength(1)
    expect(activity[0]?.title).toBe('Completed Quiz')

    const course = parseGrindCourseState(
      {
        title: 'Linear Algebra',
        stage: 'gauging',
        prompt: 'Rate your familiarity',
        pendingGaugeCount: 2,
        options: [{ id: 'opt1', label: 'Beginner' }, 'Intermediate'],
        plan: { steps: ['Vectors', 'Eigenvalues'] },
        canStartLecture: true,
      },
      't1',
    )
    expect(course.stage).toBe('gauging')
    expect(course.pendingGaugeCount).toBe(2)
    expect(course.options).toHaveLength(2)
    expect(course.planItems).toEqual(['Vectors', 'Eigenvalues'])
    expect(course.canStartLecture).toBe(true)

    const notes = parseGrindCourseNotes({
      notes: [{ id: 'n1', title: 'Unit 1', body: 'Vector spaces' }],
    })
    expect(notes).toEqual([{ id: 'n1', title: 'Unit 1', body: 'Vector spaces', updatedAt: undefined }])
  })
})

describe('Grind whiteboard Tier 1 vs Tier 2 classification', () => {
  it('classifies native nodes as tier1 and interactive/lab/webview nodes as tier2', () => {
    expect(classifyLectureNodeTier({ kind: 'text', content: 'Hello' })).toBe('tier1')
    expect(classifyLectureNodeTier({ kind: 'formula', formula: 'E = mc^2' })).toBe('tier1')
    expect(classifyLectureNodeTier({ kind: 'lab', title: 'Pendulum' })).toBe('tier2')
    expect(classifyLectureNodeTier({ kind: 'simulation', goal: 'Observe wave' })).toBe('tier2')
    expect(classifyLectureNodeTier({ kind: 'iframe', url: 'https://example.com' })).toBe('tier2')
    expect(classifyLectureNodeTier({ kind: 'text', html: '<div>custom</div>' })).toBe('tier2')
    expect(classifyLectureNodeTier({ kind: 'text', isLab: true })).toBe('tier2')
  })

  it('parses mixed Tier 1 and Tier 2 lecture nodes, anchors, jots, efforts, and lab art', () => {
    const lecture = parseGrindLectureState({
      active: true,
      topicId: 't1',
      title: 'Matrices',
      cursor: 1,
      totalSteps: 2,
      nodes: [
        {
          id: 'n1',
          kind: 'formula',
          title: 'Determinant',
          content: '2x2 determinant formula',
          formula: 'ad - bc',
          keypoints: ['Zero means singular'],
          picturePick: 'pick-det-1',
          interactivePrompt: 'guess',
        },
        {
          id: 'n2',
          kind: 'simulation',
          title: 'Matrix Transform Lab',
          labGoal: 'Explore 2D shear',
          labParams: ['shearX', 'shearY'],
          labFindings: 'Area is preserved when det = 1',
        },
      ],
      anchors: [{ id: 'a1', label: 'Intro', active: true }],
    })

    expect(lecture.active).toBe(true)
    expect(lecture.cursor).toBe(1)
    expect(lecture.nodes[0]).toMatchObject({
      id: 'n1',
      tier: 'tier1',
      formula: 'ad - bc',
      keypoints: ['Zero means singular'],
      picturePick: 'pick-det-1',
      interactivePrompt: 'guess',
    })
    expect(lecture.nodes[1]).toMatchObject({
      id: 'n2',
      tier: 'tier2',
      labGoal: 'Explore 2D shear',
      labParams: ['shearX', 'shearY'],
      labFindings: 'Area is preserved when det = 1',
    })
    expect(lecture.anchors).toEqual([{ id: 'a1', label: 'Intro', active: true }])

    expect(parseGrindLectureJots(['Remember det=0'])).toEqual([{ id: 'jot-0', text: 'Remember det=0' }])
    expect(parseGrindLectureEfforts([{ prompt: 'Q1', answer: '42', feedback: 'Correct', correct: true }])).toEqual([
      { id: 'effort-0', prompt: 'Q1', response: '42', feedback: 'Correct', correct: true },
    ])
    expect(parseGrindLabArt({ title: 'Lab', goal: 'Test', params: ['p1'], findings: 'Done' })).toEqual({
      title: 'Lab',
      goal: 'Test',
      params: ['p1'],
      findings: 'Done',
    })
  })
})

describe('Grind settings and picture data URI validation', () => {
  it('parses model settings, picture settings, and readonly voice/hear state', () => {
    const model = parseGrindModelSettings(
      { model: 'deepseek-reasoner', reasoningEffort: 'high' },
      { choices: [{ id: 'deepseek-reasoner', label: 'DeepSeek R1', reasoningEfforts: ['low', 'high'] }] },
    )
    expect(model.model).toBe('deepseek-reasoner')
    expect(model.reasoningEffort).toBe('high')
    expect(model.choices[0]?.reasoningEfforts).toEqual(['low', 'high'])

    expect(parseGrindPictureSettings({ mode: 'wiki' })).toEqual({ mode: 'wiki' })
    expect(parseGrindPictureSettings({ mode: 'web' })).toEqual({ mode: 'web' })
    expect(parseGrindPictureSettings({ enabled: false })).toEqual({ mode: 'off' })

    expect(parseGrindReadonlyMediaState({ enabled: true, provider: 'local', status: 'ready' })).toEqual({
      enabled: true,
      provider: 'local',
      statusLabel: 'ready',
    })
  })

  it('accepts safe raster image data URIs and rejects SVG, HTML, or error responses', () => {
    const okPng: GrindRouteCallResult = {
      status: 200,
      contentType: 'image/png; charset=binary',
      data: 'iVBORw0KGgo=',
    }
    expect(parseGrindPictureDataUri(okPng)).toBe('data:image/png;base64,iVBORw0KGgo=')

    const svgResult: GrindRouteCallResult = {
      status: 200,
      contentType: 'image/svg+xml',
      data: 'PHN2Zz48L3N2Zz4=',
    }
    expect(parseGrindPictureDataUri(svgResult)).toBeUndefined()

    const htmlResult: GrindRouteCallResult = {
      status: 200,
      contentType: 'text/html',
      data: 'PGh0bWw+PC9odG1sPg==',
    }
    expect(parseGrindPictureDataUri(htmlResult)).toBeUndefined()

    const errorResult: GrindRouteCallResult = {
      status: 404,
      contentType: 'image/png',
      data: 'iVBORw0KGgo=',
    }
    expect(parseGrindPictureDataUri(errorResult)).toBeUndefined()
  })
})

describe('Grind pending badge aggregation and single-shot mutation policy', () => {
  it('aggregates due recall and active topic pending counts without double-counting or including archived topics', () => {
    const parsed = parseGrindTopics([
      { id: 't1', title: 'Active 1', stage: 'learning', pendingQuizCount: 1 },
      { id: 't2', title: 'Active 2', stage: 'learning', pendingQuizCount: 2 },
      { id: 't3', title: 'Archived', stage: 'finished', archived: true, pendingQuizCount: 5 },
    ])
    const topics = [...parsed.active, ...parsed.archived]
    const recall = parseGrindRecall({ dueCount: 4, cards: [] })
    const courseState = parseGrindCourseState(
      {
        title: 'Active 1',
        stage: 'gauging',
        pendingGaugeCount: 2,
        pendingQuizCount: 1,
      },
      't1',
    )

    // 4 (recall) + max(1, 2+1) for t1 + 2 for t2 = 9 (t3 archived ignored)
    expect(countGrindPendingItems({ recall, topics, courseState })).toBe(9)
    expect(summarizeGrindActivity({ topics, recall })).toEqual({ activeTopics: 2, dueRecall: 4 })
  })

  it('invokes POST mutations strictly once and never replays on failure or aborted signal', async () => {
    const post = vi.fn<GrindTransportLike['post']>()
    const client: GrindTransportLike = {
      get: vi.fn(),
      post,
    }

    post.mockResolvedValueOnce({ status: 200, json: { ok: true } })
    const ok = await submitGrindMutationOnce(client, '/diagnostic-tutor/study/room', { topic: 'Math' })
    expect(ok).toEqual({ ok: true })
    expect(post).toHaveBeenCalledTimes(1)

    post.mockRejectedValueOnce(new Error('network dropped'))
    await expect(
      submitGrindMutationOnce(client, '/diagnostic-tutor/course/answer', { text: '42' }),
    ).rejects.toThrow('network dropped')
    expect(post).toHaveBeenCalledTimes(2)

    const controller = new AbortController()
    controller.abort()
    await expect(
      submitGrindMutationOnce(client, '/diagnostic-tutor/course/quiz', { answer: 'A' }, undefined, controller.signal),
    ).rejects.toThrow('Request cancelled')
    expect(post).toHaveBeenCalledTimes(2)
  })
})

describe('Grind upstream #1293 alignment helpers', () => {
  it('builds { own } study/model payloads cleanly and parses nested own model settings', () => {
    expect(buildGrindStudyModelPayload({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
      answerEffort: 'medium',
    })).toEqual({
      own: {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        reasoningEffort: 'high',
        answerEffort: 'medium',
      },
    })
    expect(buildGrindStudyModelPayload(null)).toEqual({ own: null })

    const parsed = parseGrindModelSettings(
      { own: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high', answerEffort: 'low' } },
      { choices: [{ id: 'deepseek-reasoner', provider: 'deepseek', label: 'DeepSeek R1' }] },
    )
    expect(parsed.provider).toBe('deepseek')
    expect(parsed.model).toBe('deepseek-reasoner')
    expect(parsed.reasoningEffort).toBe('high')
    expect(parsed.answerEffort).toBe('low')
  })

  it('parses sanitized voice/state allowlist without retaining unknown fields', () => {
    const state = parseGrindVoiceState({
      ok: true,
      ready: true,
      deepseek: { ready: true, apiKey: 'should-not-appear' },
      openai: [
        {
          id: 'openai-1',
          name: 'OpenAI TTS',
          baseUrl: 'https://internal.local',
          voices: [{ id: 'alloy', name: 'Alloy', secret: 'x' }],
        },
      ],
      gptsovits: {
        version: 'v2',
        installDir: '/Users/alice/gptsovits',
        voices: [{ id: 'v1', name: 'Narrator', refAudio: '/tmp/a.wav' }],
      },
    })
    expect(state).toEqual({
      ok: true,
      ready: true,
      deepseek: { ready: true },
      openai: [{ id: 'openai-1', name: 'OpenAI TTS', voices: [{ id: 'alloy', name: 'Alloy' }] }],
      gptsovits: { version: 'v2', voices: [{ id: 'v1', name: 'Narrator' }] },
    })
    expect(JSON.stringify(state)).not.toContain('should-not-appear')
    expect(JSON.stringify(state)).not.toContain('internal.local')
    expect(JSON.stringify(state)).not.toContain('/Users/alice')
  })

  it('double-verifies classroom course session jump across study/topic and Harness sessionList', async () => {
    const get = vi.fn<GrindTransportLike['get']>()
    const client: GrindTransportLike = { get, post: vi.fn() }
    const session = { sessionId: 'sess-42', archived: false }

    // Happy path
    get.mockResolvedValueOnce({ status: 200, json: { sessionId: 'sess-42', title: 'Calculus' } })
    const okRes = await verifyGrindCourseSessionJump({
      sessionId: 'sess-42',
      expectedHostId: 'host-1',
      getCurrentHostId: () => 'host-1',
      client,
      listSessions: async () => [session],
    })
    expect(okRes).toEqual({ ok: true, session })
    expect(get).toHaveBeenCalledWith('/diagnostic-tutor/study/topic', { sessionId: 'sess-42' }, undefined)

    // Soft-deleted topic rejected
    get.mockResolvedValueOnce({ status: 200, json: { sessionId: 'sess-42', deletedAt: '2026-01-01T00:00:00Z' } })
    const deletedRes = await verifyGrindCourseSessionJump({
      sessionId: 'sess-42',
      expectedHostId: 'host-1',
      getCurrentHostId: () => 'host-1',
      client,
      listSessions: async () => [session],
    })
    expect(deletedRes).toEqual({ ok: false, reason: 'topic-deleted' })

    // Archived or missing in sessionList rejected
    get.mockResolvedValueOnce({ status: 200, json: { sessionId: 'sess-42' } })
    const archivedRes = await verifyGrindCourseSessionJump({
      sessionId: 'sess-42',
      expectedHostId: 'host-1',
      getCurrentHostId: () => 'host-1',
      client,
      listSessions: async () => [session],
      archivedSessionIds: ['sess-42'],
    })
    expect(archivedRes).toEqual({ ok: false, reason: 'session-missing-or-archived' })

    // Host switch mid-flight rejected
    let currentHost = 'host-1'
    get.mockImplementationOnce(async () => {
      currentHost = 'host-2'
      return { status: 200, json: { sessionId: 'sess-42' } }
    })
    const hostChangedRes = await verifyGrindCourseSessionJump({
      sessionId: 'sess-42',
      expectedHostId: 'host-1',
      getCurrentHostId: () => currentHost,
      client,
      listSessions: async () => [session],
    })
    expect(hostChangedRes).toEqual({ ok: false, reason: 'host-changed' })
  })

  it('uploads materials via book/check pre-check followed by 768 KiB book/chunk slices', async () => {
    const post = vi.fn<GrindTransportLike['post']>()
    const client: GrindTransportLike = { get: vi.fn(), post }
    const totalBytes = GRIND_UPLOAD_CHUNK_BYTES + 128
    const bytes = new Uint8Array(totalBytes)
    bytes.fill(65) // 'A'

    post
      .mockResolvedValueOnce({ status: 200, json: { ok: true } }) // book/check
      .mockResolvedValueOnce({ status: 200, json: { ok: true, received: 1 } }) // chunk 0
      .mockResolvedValueOnce({ status: 200, json: { ok: true, bookId: 'b-1' } }) // chunk 1

    const progressUpdates: number[] = []
    const res = await uploadGrindMaterialChunked({
      client,
      name: 'chapter1.pdf',
      bytes,
      mime: 'application/pdf',
      target: 'book/add',
      sessionId: 'sess-1',
      uploadId: 'up-1',
      onProgress: p => progressUpdates.push(p.sentChunks),
    })

    expect(res).toEqual({ ok: true, bookId: 'b-1' })
    expect(progressUpdates).toEqual([1, 2])
    expect(post).toHaveBeenCalledTimes(3)
    expect(post.mock.calls[0]?.[0]).toBe('/diagnostic-tutor/book/check')
    expect(post.mock.calls[0]?.[1]).toEqual({ name: 'chapter1.pdf', size: totalBytes })
    expect(post.mock.calls[1]?.[0]).toBe('/diagnostic-tutor/book/chunk')
    expect(post.mock.calls[1]?.[1]).toMatchObject({
      uploadId: 'up-1',
      target: 'book/add',
      name: 'chapter1.pdf',
      mime: 'application/pdf',
      totalBytes,
      totalChunks: 2,
      index: 0,
      sessionId: 'sess-1',
    })
    expect(post.mock.calls[2]?.[1]).toMatchObject({ index: 1, totalChunks: 2 })

    // Rejects > 32 MiB without touching network
    await expect(
      uploadGrindMaterialChunked({
        client,
        name: 'huge.pdf',
        bytes: new Uint8Array(GRIND_UPLOAD_MAX_BYTES + 1),
      }),
    ).rejects.toThrow('32 MiB')
    expect(post).toHaveBeenCalledTimes(3)
  })
})
