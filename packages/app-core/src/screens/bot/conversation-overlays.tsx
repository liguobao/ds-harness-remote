import { useEffect, useRef } from 'react'
import { Platform } from 'react-native'
import { strings as s } from '../../locales/i18n'
import { BUILT_IN_PROMPTS, type CustomPrompt, type QuickPromptActionMode } from '../../services/storage'
import type { BotEntry, BotObject, BotRemoteClient, BotState } from '../../services/bot-catalog'
import { Alert } from '../../ui/alert'
import { createModalActionQueue } from '../chat/modal-action-queue'
import { PromptEditor, PromptsManager, PromptsPicker } from '../chat/pickers'
import { SessionToolsPanel } from '../session-tools-panel'
import { FileViewerModal } from '../workspace-file-viewer'
import type { ReferenceChatCandidate } from './at-menu'
import type { BotPerform } from './editor'
import { BotPlusMenuModal, ReferenceChatModal } from './reference-chat-modal'
import { BotSideChatSheet } from './side-chat-panel'
import { BotTaskDetailModal } from './task-bar'
import type { SavedBotFile } from './use-bot-conversation-polling'

export interface BotConversationOverlaysProps {
  bot?: BotEntry
  state: BotState
  client?: BotRemoteClient
  sessionId: string
  active: boolean
  connected: boolean
  ready: boolean
  disabled: boolean
  downloadScope?: string
  perform: BotPerform
  plusMenuOpen: boolean
  onClosePlusMenu: () => void
  onOpenReferenceChat: () => void
  onPickImages: () => void
  onPickFiles: () => void
  sideChatOpen: boolean
  onOpenSideChat: () => void
  onCloseSideChat: () => void
  selectedTask?: BotObject
  onCloseTaskDetail: () => void
  referenceChatOpen: boolean
  onCloseReferenceChat: () => void
  onPickReferencedChat: (mentionText: string, candidate: ReferenceChatCandidate) => void
  promptsPickerOpen: boolean
  setPromptsPickerOpen: (open: boolean) => void
  promptsManagerOpen: boolean
  setPromptsManagerOpen: (open: boolean) => void
  promptEditing: CustomPrompt | 'new' | null
  setPromptEditing: (editing: CustomPrompt | 'new' | null) => void
  customPrompts?: readonly CustomPrompt[]
  promptsLoading: boolean
  quickPromptActionMode: QuickPromptActionMode
  setQuickPromptActionMode: (mode: QuickPromptActionMode) => Promise<void>
  onPickQuickPrompt: (prompt: CustomPrompt) => void
  onSavePromptEdit: (title: string, text: string) => void
  onDeletePrompt: (prompt: CustomPrompt) => void
  fileLinkPath?: string
  onCloseFileLink: () => void
  savedFile?: SavedBotFile
  onClearSavedFile: () => void
  onRefreshSavedFile: (file: BotObject, fallbackSessionId: string) => void
}

export function BotConversationOverlays({
  bot,
  state,
  client,
  sessionId,
  active,
  connected,
  ready,
  disabled,
  downloadScope,
  perform,
  plusMenuOpen,
  onClosePlusMenu,
  onOpenReferenceChat,
  onPickImages,
  onPickFiles,
  sideChatOpen,
  onOpenSideChat,
  onCloseSideChat,
  selectedTask,
  onCloseTaskDetail,
  referenceChatOpen,
  onCloseReferenceChat,
  onPickReferencedChat,
  promptsPickerOpen,
  setPromptsPickerOpen,
  promptsManagerOpen,
  setPromptsManagerOpen,
  promptEditing,
  setPromptEditing,
  customPrompts,
  promptsLoading,
  quickPromptActionMode,
  setQuickPromptActionMode,
  onPickQuickPrompt,
  onSavePromptEdit,
  onDeletePrompt,
  fileLinkPath,
  onCloseFileLink,
  savedFile,
  onClearSavedFile,
  onRefreshSavedFile,
}: BotConversationOverlaysProps) {
  const fileActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => {
    fileActions.cancel()
  }, [sessionId, downloadScope, fileActions])

  return (
    <>
      <BotPlusMenuModal
        visible={plusMenuOpen}
        onClose={onClosePlusMenu}
        onReferenceChat={onOpenReferenceChat}
        onPickImages={onPickImages}
        onPickFiles={onPickFiles}
        onOpenSideChat={bot ? onOpenSideChat : undefined}
        onOpenSchedules={() => void perform('schedules')}
      />
      {bot !== undefined && (
        <BotSideChatSheet
          visible={sideChatOpen}
          botId={bot.id}
          botName={bot.name}
          sideChats={state.sideChats?.[bot.id]}
          busy={disabled}
          onClose={onCloseSideChat}
          perform={perform}
        />
      )}
      {bot !== undefined && (
        <BotTaskDetailModal
          task={selectedTask}
          botId={bot.id}
          client={client}
          busy={disabled}
          onClose={onCloseTaskDetail}
          perform={perform}
        />
      )}
      <ReferenceChatModal
        visible={referenceChatOpen}
        currentSessionId={sessionId}
        currentBotId={bot?.id}
        botState={state}
        onClose={onCloseReferenceChat}
        onPick={onPickReferencedChat}
      />
      <PromptsPicker
        visible={promptsPickerOpen}
        prompts={customPrompts ?? BUILT_IN_PROMPTS}
        actionMode={quickPromptActionMode}
        onToggleActionMode={mode => {
          void setQuickPromptActionMode(mode).catch(() => {
            Alert.alert(s.settings.quickPromptActionMode, s.settings.quickPromptActionSaveFailed)
          })
        }}
        onClose={() => setPromptsPickerOpen(false)}
        onPick={onPickQuickPrompt}
        onManage={() => { setPromptsPickerOpen(false); setPromptsManagerOpen(true) }}
      />
      <PromptsManager
        visible={promptsManagerOpen}
        prompts={customPrompts ?? BUILT_IN_PROMPTS}
        promptsLoading={promptsLoading}
        onBack={() => { setPromptsManagerOpen(false); setPromptsPickerOpen(true) }}
        onClose={() => setPromptsManagerOpen(false)}
        onAdd={() => { setPromptsManagerOpen(false); setPromptEditing('new') }}
        onEdit={prompt => { setPromptsManagerOpen(false); setPromptEditing(prompt) }}
        onDelete={prompt => {
          Alert.alert(s.chat.toolPromptDeleteTitle(prompt.title), s.chat.toolPromptDeleteBody, [
            { text: s.common.cancel, style: 'cancel' },
            { text: s.common.delete, style: 'destructive', onPress: () => onDeletePrompt(prompt) },
          ])
        }}
      />
      <PromptEditor
        visible={promptEditing !== null}
        prompt={promptEditing === 'new' || promptEditing === null ? undefined : promptEditing}
        promptsLoading={promptsLoading}
        onBack={() => { setPromptEditing(null); setPromptsManagerOpen(true) }}
        onClose={() => setPromptEditing(null)}
        onSave={onSavePromptEdit}
      />
      <FileViewerModal
        visible={ready && active && (savedFile !== undefined || (!connected && fileLinkPath !== undefined))}
        sessionId={sessionId}
        file={savedFile?.name ?? fileLinkPath ?? ''}
        offline={!connected}
        botFile={savedFile && {
          ref: savedFile.ref,
          onRefresh: connected && client ? () => fileActions.run(
            onClearSavedFile,
            () => onRefreshSavedFile(savedFile.file, savedFile.sessionId),
          ) : undefined,
        }}
        onClose={() => {
          onClearSavedFile()
          onCloseFileLink()
        }}
        onDismiss={fileActions.onDismiss}
      />
      {fileLinkPath !== undefined && connected && ready && (
        <SessionToolsPanel
          key={`${sessionId}:${fileLinkPath}`}
          mode="files"
          sessionId={sessionId}
          initialFile={fileLinkPath}
          showTabs={false}
          onClose={onCloseFileLink}
        />
      )}
    </>
  )
}
