import { expect, it } from 'vitest'
import { editAnswer, type QuestionDraft } from '../src/screens/chat/question-draft'

const questions = [
  { id: 'first', question: 'One?' },
  { id: 'second', question: 'Several?', multiSelect: true },
  { id: 'last', question: 'Last?' },
]
const empty: QuestionDraft = { page: 0, selected: {}, custom: {} }

it('advances a single choice, retaining other answers when revisiting a page', () => {
  const first = editAnswer(empty, questions, { label: 'A' })
  expect(first.page).toBe(1)
  const second = editAnswer(first, questions, { label: 'B' })
  const revised = editAnswer({ ...second, page: 0 }, questions, { text: 'other' })
  expect(revised.selected).toEqual({ first: [], second: ['B'] })
  expect(editAnswer(revised, questions, { label: 'C' }).custom.first).toBe('')
  expect(editAnswer({ ...second, page: 2 }, questions, { label: 'D' }).page).toBe(2)
})

it('keeps multiple selections and free text together until explicit advancement', () => {
  let draft = editAnswer({ ...empty, page: 1 }, questions, { text: 'extra' })
  for (const label of ['A', 'B', 'C', 'B']) draft = editAnswer(draft, questions, { label })
  expect(draft).toEqual({ page: 1, selected: { second: ['A', 'C'] }, custom: { second: 'extra' } })
})
