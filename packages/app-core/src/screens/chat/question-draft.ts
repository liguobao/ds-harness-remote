import type { AskUserQuestionItem } from '../../types'

export interface QuestionDraft {
  page: number
  selected: Record<string, string[]>
  custom: Record<string, string>
}

export function editAnswer(draft: QuestionDraft, questions: AskUserQuestionItem[], edit: { label: string } | { text: string }): QuestionDraft {
  const question = questions[draft.page]
  if (!question) return draft
  const { id, multiSelect } = question
  if ('text' in edit) {
    return {
      ...draft,
      selected: !multiSelect && edit.text.trim() ? { ...draft.selected, [id]: [] } : draft.selected,
      custom: { ...draft.custom, [id]: edit.text },
    }
  }
  const { label } = edit
  const values = draft.selected[id] ?? []
  const next = multiSelect
    ? (values.includes(label) ? values.filter(value => value !== label) : [...values, label])
    : [label]
  return {
    page: multiSelect ? draft.page : Math.min(draft.page + 1, questions.length - 1),
    selected: { ...draft.selected, [id]: next },
    custom: multiSelect ? draft.custom : { ...draft.custom, [id]: '' },
  }
}
