import { useEffect, useRef, useState } from 'react'
import { useTransientValue } from '../../ui/use-transient-value'
import { Alert } from '../../ui/alert'
import { strings } from '../../locales/i18n'
import { BUILT_IN_PROMPTS, loadCustomPrompts, saveCustomPrompts, type CustomPrompt } from '../../services/storage'

export function useChatPrompts(connectionPhase: string) {
  const [promptsPickerOpen, setPromptsPickerOpen] = useState(false)
  const [customPrompts, setCustomPrompts] = useState<readonly CustomPrompt[]>()
  const [promptEditing, setPromptEditing] = useState<CustomPrompt | 'new' | null>(null)
  const [promptsManagerOpen, setPromptsManagerOpen] = useState(false)
  const [persisting, setPersisting] = useState(false)
  const promptsLoading = customPrompts === undefined || persisting
  const saving = useRef(false)
  const [deleted, setDeleted] = useTransientValue<{ prompt: CustomPrompt; index: number }>()
  useEffect(() => {
    if (!promptsManagerOpen) setDeleted(undefined)
  }, [promptsManagerOpen, setDeleted])
  // Never overwrite stored prompts with the built-in fallback while loading.
  useEffect(() => {
    if (customPrompts !== undefined || (connectionPhase !== 'connected' && !promptsManagerOpen)) return
    let cancelled = false
    void loadCustomPrompts().then(items => {
      if (!cancelled) setCustomPrompts(items)
    }, () => {
      if (!cancelled && promptsManagerOpen) Alert.alert(strings.chat.promptLoadFailed)
    })
    return () => { cancelled = true }
  }, [connectionPhase, customPrompts, promptsManagerOpen])
  const persistPrompts = async (next: readonly CustomPrompt[]): Promise<boolean> => {
    if (promptsLoading || saving.current) return false
    saving.current = true
    setPersisting(true)
    const previous = customPrompts ?? BUILT_IN_PROMPTS
    setCustomPrompts(next)
    // Built-ins are re-seeded on every load, so a deleted one only stays gone
    // when its id is recorded; edited built-ins keep their id and are saved as
    // overrides inside `next`.
    const removed = BUILT_IN_PROMPTS
      .filter(item => !next.some(prompt => prompt.id === item.id))
      .map(item => item.id)
    try {
      await saveCustomPrompts(next, removed)
      return true
    } catch {
      setCustomPrompts(previous)
      Alert.alert(strings.chat.toolPromptSaveFailedTitle, strings.chat.toolPromptSaveFailedBody)
      return false
    } finally {
      saving.current = false
      setPersisting(false)
    }
  }

  const savePromptEdit = async (title: string, text: string) => {
    if (promptsLoading) return
    const editing = promptEditing
    const trimmedTitle = title.trim()
    const trimmedText = text.trim()
    if (trimmedTitle === '' || trimmedText === '') return
    const current = customPrompts ?? BUILT_IN_PROMPTS
    let ok = false
    if (editing === 'new') {
      ok = await persistPrompts([...current, { id: `prompt-${Date.now()}`, title: trimmedTitle, text: trimmedText }])
    } else if (editing !== null) {
      ok = await persistPrompts(current.map(item => item.id === editing.id ? { ...item, title: trimmedTitle, text: trimmedText } : item))
    }
    if (ok) {
      setPromptEditing(null)
      setPromptsManagerOpen(true)
    }
  }

  const deletePrompt = async (prompt: CustomPrompt) => {
    if (promptsLoading) return
    const current = customPrompts ?? BUILT_IN_PROMPTS
    const index = current.findIndex(item => item.id === prompt.id)
    if (index >= 0 && await persistPrompts(current.filter(item => item.id !== prompt.id))) {
      setDeleted({ prompt, index })
    }
  }

  const undoPrompt = deleted && {
    title: deleted.prompt.title,
    restore: async () => {
      const current = [...(customPrompts ?? BUILT_IN_PROMPTS)]
      if (current.some(item => item.id === deleted.prompt.id)) return
      current.splice(deleted.index, 0, deleted.prompt)
      if (await persistPrompts(current)) setDeleted(undefined)
    },
  }

  return {
    undoPrompt, promptsPickerOpen, setPromptsPickerOpen, customPrompts, promptEditing,
    setPromptEditing, promptsManagerOpen, setPromptsManagerOpen, promptsLoading, savePromptEdit, deletePrompt
  }
}
