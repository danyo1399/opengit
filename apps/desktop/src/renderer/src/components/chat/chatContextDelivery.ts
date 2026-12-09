/** Pure one-shot delivery, rollback, and filtering helpers for pinned chat context. */
import type { StoreApi } from 'zustand'
import {
  gitContextKey,
  type AgentAttachment,
  type AgentGitContext,
  type AgentSessionInfo,
} from '@shared/agentChat'
import type { AiPromptFeatureKey, AiReasoningEffort } from '@shared/types'
import type { RepoState } from '@renderer/state/repoStore'

/** Minimal chat API surface needed to create sessions and deliver prompts. */
export interface ChatDeliveryApi {
  create: (
    repoPath: string,
    model: { provider: string; id: string } | null,
    options?: { promptFeature?: AiPromptFeatureKey; reasoningEffort?: AiReasoningEffort | null },
  ) => Promise<AgentSessionInfo>
  prompt: (repoPath: string, text: string, attachments: AgentAttachment[], sessionId: string) => Promise<unknown>
}

/** Return pinned items that have not yet been marked delivered, preserving pin order. */
export function unsentChatContext(items: readonly AgentGitContext[], sentKeys: readonly string[]): AgentGitContext[] {
  if (items.length === 0) return []
  const sent = new Set(sentKeys)
  return items.filter((item) => !sent.has(gitContextKey(item)))
}

/** Clear delivered marks when adopting a session whose transcript is empty so its pins can ride the first real message. */
export function clearDeliveredContextIfEmpty(
  store: StoreApi<RepoState>,
  transcriptItemCount: number,
  clearEmptySent = true,
): void {
  if (clearEmptySent && transcriptItemCount === 0 && store.getState().sentChatContextKeys.length > 0) {
    store.getState().setSentChatContextKeys([])
  }
}

/** Roll back delivered marks for keys from a failed send without disturbing previously delivered items. */
export function rollbackSentChatContext(store: StoreApi<RepoState>, sendingKeys: readonly string[]): void {
  if (sendingKeys.length === 0) return
  const rollback = new Set(sendingKeys)
  store.getState().setSentChatContextKeys(store.getState().sentChatContextKeys.filter((key) => !rollback.has(key)))
}

export interface SendManualChatMessageParams {
  store: StoreApi<RepoState>
  chatApi: ChatDeliveryApi
  repoPath: string
  text: string
  fileAttachments: readonly AgentAttachment[]
  targetSessionId: string | null
  model: { provider: string; id: string } | null
  reasoningEffort?: AiReasoningEffort | null
  onBeforeSend: () => void
  onSessionCreated: (created: AgentSessionInfo) => void
  onSuccess?: () => void
  onRestore: (text: string) => void
  onError: (cause: unknown) => void
}

/** Send a composer message with unsent pinned context attached once, rolling back sent marks if delivery fails. */
export async function sendManualChatMessage({
  store,
  chatApi,
  repoPath,
  text,
  fileAttachments,
  targetSessionId,
  model,
  reasoningEffort,
  onBeforeSend,
  onSessionCreated,
  onSuccess,
  onRestore,
  onError,
}: SendManualChatMessageParams): Promise<boolean> {
  const state = store.getState()
  const sendingContext = unsentChatContext(state.chatContext, state.sentChatContextKeys)
  const sendingKeys = sendingContext.map(gitContextKey)

  onBeforeSend()
  if (sendingKeys.length > 0) store.getState().markChatContextSent(sendingKeys)

  try {
    let targetId = targetSessionId
    if (!targetId) {
      const created = reasoningEffort ? await chatApi.create(repoPath, model, { reasoningEffort }) : await chatApi.create(repoPath, model)
      onSessionCreated(created)
      targetId = created.id
    }
    const payload: AgentAttachment[] = [...sendingContext, ...fileAttachments]
    await chatApi.prompt(repoPath, text, payload, targetId)
    onSuccess?.()
    return true
  } catch (cause) {
    onRestore(text)
    rollbackSentChatContext(store, sendingKeys)
    onError(cause)
    return false
  }
}

export interface SendLaunchChatRequestParams {
  store: StoreApi<RepoState>
  chatApi: ChatDeliveryApi
  repoPath: string
  text: string
  context: readonly AgentGitContext[]
  model: { provider: string; id: string }
  promptFeature?: AiPromptFeatureKey
  reasoningEffort?: AiReasoningEffort | null
  isStale?: () => boolean
  onBeforeSend: () => void
  onSessionCreated: (created: AgentSessionInfo) => void
  onRestore: (text: string) => void
  onError: (cause: unknown) => void
}

/** Auto-send a launch request with one-shot context delivery and failure rollback matching manual sends. */
export async function sendLaunchChatRequest({
  store,
  chatApi,
  repoPath,
  text,
  context,
  model,
  promptFeature,
  reasoningEffort,
  isStale,
  onBeforeSend,
  onSessionCreated,
  onRestore,
  onError,
}: SendLaunchChatRequestParams): Promise<boolean> {
  const sendingContext = unsentChatContext(context, store.getState().sentChatContextKeys)
  const sendingKeys = sendingContext.map(gitContextKey)
  if (!text && sendingContext.length === 0) return false

  onBeforeSend()
  if (sendingKeys.length > 0) store.getState().markChatContextSent(sendingKeys)

  try {
    const createOptions: { promptFeature?: AiPromptFeatureKey; reasoningEffort?: AiReasoningEffort } = {}
    if (promptFeature) createOptions.promptFeature = promptFeature
    if (reasoningEffort) createOptions.reasoningEffort = reasoningEffort
    const created = await chatApi.create(
      repoPath,
      model,
      Object.keys(createOptions).length > 0 ? createOptions : undefined,
    )
    if (isStale?.()) return false
    onSessionCreated(created)
    await chatApi.prompt(repoPath, text, [...sendingContext], created.id)
    return true
  } catch (cause) {
    if (isStale?.()) return false
    onRestore(text)
    rollbackSentChatContext(store, sendingKeys)
    onError(cause)
    return false
  }
}
