/**
 * Browser-only HTTP JSON + SSE client adapter for the Remote Web Bots interface.
 * Never imports Electron or desktop preload APIs.
 */
import type { AgentApproval, MessageQuote } from '@shared/agentChat'
import type {
  AddTeamCardCommentInput,
  BotTeamBoardColumnView,
  BotTeamBoardDetail,
  BotTeamBoardLabelView,
  BotTeamBoardSummary,
  BotTeamBoardsListResult,
  BotTeamCardCommentView,
  BotTeamCardDetail,
  BotTeamCardHistoryPage,
  BotTeamCardsListPage,
  BotTeamDetail,
  BotTeamQueryOptions,
  CreateTeamBoardInput,
  CreateTeamCardInput,
  CreateTeamColumnInput,
  CreateTeamLabelInput,
  DeleteTeamLabelInput,
  DeleteTeamLabelResult,
  GetTeamBoardOptions,
  GetTeamCardHistoryOptions,
  ListTeamBoardsOptions,
  ListTeamCardsOptions,
  MoveTeamCardInput,
  MoveTeamColumnInput,
  SetTeamBoardArchivedInput,
  SetTeamCardArchivedInput,
  SetTeamColumnArchivedInput,
  UpdateTeamBoardInput,
  UpdateTeamCardInput,
  UpdateTeamColumnInput,
  UpdateTeamLabelInput,
  BotCompactionResult,
  BotGroup,
  BotKnowledgeItem,
  BotKnowledgeListOptions,
  BotMemoryTagItem,
  BotMessagePin,
  BotMessageSearchHit,
  BotNewConversationResult,
  BotSettingsPatch,
  BotSkillInclusionItem,
  BotSkillInclusionMode,
  BotTaskCancelResult,
  BotTasksListOptions,
  BotTasksListResult,
  BotTaskSummary,
  BotToolOutputDetail,
  BotTranscriptAroundOptions,
  BotTranscriptPageOptions,
  BotTranscriptPageResult,
  CopyBotSkillToLibraryResult,
  CreateBotInput,
  DeleteLibrarySkillResult,
  DuplicateLibrarySkillToBotResult,
  ExternalSkillSourceRescanResult,
  LibrarySkillDeleteImpact,
  RemoveBotSkillAmendmentResult,
  SaveBotMemoryInput,
  SaveBotMemoryResult,
  SaveLibrarySkillResult,
  SetSkillIncludeAllResult,
  SharedSkillSourceKind,
  SkillLibraryListOptions,
  UpdateBotInput,
} from '@shared/bots'
import type { BotRoutine, BotRoutineRun } from '@shared/routines'
import {
  REMOTE_WEB_CSRF_HEADER,
  type RemoteWebAttachmentRecord,
  type RemoteWebBotDetailResponse,
  type RemoteWebBotListResponse,
  type RemoteWebBotSummary,
  type RemoteWebExternalSkillSourceRecord,
  type RemoteWebNotificationsListResponse,
  type RemoteWebPushDeviceStateResponse,
  type RemoteWebPushDeviceSummary,
  type RemoteWebPushPreferencesResponse,
  type RemoteWebPushSubscriptionInput,
  type RemoteWebSessionResponse,
  type RemoteWebSkillLibraryDetailResponse,
  type RemoteWebSkillLibraryListResponse,
  type RemoteWebSseEventMap,
  type RemoteWebUploadedAttachment,
  type RemoteWebWorkflowDetailResponse,
  type RemoteWebWorkflowRunDetailResponse,
  type RemoteWebWorkflowSummary,
} from '@shared/remoteWeb'
import type { AiModelRef, AiReasoningEffort } from '@shared/types'

export class RemoteApiError extends Error {
  override readonly name = 'RemoteApiError'
  readonly status: number
  readonly retryAfterSeconds?: number

  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super(message)
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export class RemoteNetworkError extends Error {
  override readonly name = 'RemoteNetworkError'
  readonly status?: number

  constructor(message = "Can't reach OpenGit desktop.", options?: { cause?: unknown; status?: number }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.status = options?.status
  }
}

export function isRemoteNetworkError(error: unknown): boolean {
  if (error instanceof RemoteNetworkError) return true
  if (error instanceof TypeError) return true
  if (error instanceof RemoteApiError && (error.status === 502 || error.status === 504)) {
    return true
  }
  return false
}

export function remoteErrorMessage(error: unknown): string {
  if (error instanceof RemoteNetworkError) return error.message
  if (error instanceof RemoteApiError) return error.message
  if (error instanceof TypeError) return "Can't reach OpenGit desktop."
  if (error instanceof Error) return error.message
  return String(error)
}

type UnauthorizedHandler = () => void

let unauthorizedHandler: UnauthorizedHandler | null = null

export function setUnauthorizedHandler(fn: UnauthorizedHandler | null): void {
  unauthorizedHandler = fn
}

async function parseErrorResponse(res: Response): Promise<RemoteApiError> {
  let message = `Request failed (${res.status})`
  let retryAfterSeconds: number | undefined
  const retryHeader = res.headers.get('retry-after')
  if (retryHeader) {
    const parsed = Number(retryHeader)
    if (Number.isFinite(parsed) && parsed > 0) retryAfterSeconds = Math.ceil(parsed)
  }
  try {
    const data = (await res.json()) as { error?: unknown; retryAfterSeconds?: unknown }
    if (typeof data?.error === 'string' && data.error.trim()) {
      message = data.error.trim()
    }
    if (typeof data?.retryAfterSeconds === 'number' && Number.isFinite(data.retryAfterSeconds)) {
      retryAfterSeconds = Math.ceil(data.retryAfterSeconds)
    }
  } catch {
    // Fallback to HTTP status message.
  }
  return new RemoteApiError(res.status, message, retryAfterSeconds)
}

async function requestJson<T>(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    body?: unknown
    notifyUnauthorized?: boolean
  } = {},
): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {
    Accept: 'application/json',
    [REMOTE_WEB_CSRF_HEADER]: '1',
  }
  let body: string | undefined
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch (cause) {
    throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
  }
  if (!res.ok) {
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (res.status === 502 || res.status === 504 || (res.status === 503 && !contentType.includes('application/json'))) {
      throw new RemoteNetworkError("Can't reach OpenGit desktop.", { status: res.status })
    }
    const err = await parseErrorResponse(res)
    if (res.status === 401 && options.notifyUnauthorized !== false) {
      unauthorizedHandler?.()
    }
    throw err
  }
  try {
    return (await res.json()) as T
  } catch (cause) {
    throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
  }
}

export const remoteApi = {
  getSession(): Promise<RemoteWebSessionResponse> {
    return requestJson<RemoteWebSessionResponse>('/api/session', { notifyUnauthorized: false })
  },

  login(apiKey: string): Promise<RemoteWebSessionResponse> {
    return requestJson<RemoteWebSessionResponse>('/api/auth/login', {
      method: 'POST',
      body: { apiKey },
      notifyUnauthorized: false,
    })
  },

  logout(): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      notifyUnauthorized: false,
    })
  },

  getPushDeviceState(): Promise<RemoteWebPushDeviceStateResponse> {
    return requestJson<RemoteWebPushDeviceStateResponse>('/api/push/device')
  },

  enrollPushDevice(input: {
    subscription: RemoteWebPushSubscriptionInput
    name?: string
    standalone?: boolean
    platform?: string
  }): Promise<{ device: RemoteWebPushDeviceSummary }> {
    return requestJson<{ device: RemoteWebPushDeviceSummary }>('/api/push/device', {
      method: 'POST',
      body: input,
    })
  },

  renamePushDevice(name: string): Promise<{ device: RemoteWebPushDeviceSummary }> {
    return requestJson<{ device: RemoteWebPushDeviceSummary }>('/api/push/device', {
      method: 'PATCH',
      body: { name },
    })
  },

  removePushDevice(): Promise<{ ok: boolean; removed: boolean }> {
    return requestJson<{ ok: boolean; removed: boolean }>('/api/push/device', {
      method: 'DELETE',
    })
  },

  getPushPreferences(): Promise<RemoteWebPushPreferencesResponse> {
    return requestJson<RemoteWebPushPreferencesResponse>('/api/push/preferences')
  },

  updatePushPreferences(patch: { cardReminders: boolean }): Promise<RemoteWebPushPreferencesResponse> {
    return requestJson<RemoteWebPushPreferencesResponse>('/api/push/preferences', {
      method: 'PATCH',
      body: patch,
    })
  },

  listBots(): Promise<RemoteWebBotListResponse> {
    return requestJson<RemoteWebBotListResponse>('/api/bots')
  },

  createBot(input: CreateBotInput): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>('/api/bots', { method: 'POST', body: input })
  },

  openBot(botId: string): Promise<RemoteWebBotDetailResponse> {
    return requestJson<RemoteWebBotDetailResponse>(`/api/bots/${encodeURIComponent(botId)}`)
  },

  updateBot(botId: string, patch: UpdateBotInput): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>(`/api/bots/${encodeURIComponent(botId)}`, {
      method: 'PATCH',
      body: patch,
    })
  },

  async setBotAvatarImage(botId: string, file: File): Promise<RemoteWebBotSummary> {
    let res: Response
    try {
      res = await fetch(`/api/bots/${encodeURIComponent(botId)}/avatar`, {
        method: 'POST',
        headers: {
          [REMOTE_WEB_CSRF_HEADER]: '1',
          'X-Filename': encodeURIComponent(file.name || 'avatar'),
          'Content-Type': file.type || 'application/octet-stream',
        },
        body: file,
        credentials: 'same-origin',
        cache: 'no-store',
      })
    } catch (cause) {
      throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
    }
    if (!res.ok) {
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (res.status === 502 || res.status === 504 || (res.status === 503 && !contentType.includes('application/json'))) {
        throw new RemoteNetworkError("Can't reach OpenGit desktop.", { status: res.status })
      }
      const err = await parseErrorResponse(res)
      if (res.status === 401) unauthorizedHandler?.()
      throw err
    }
    try {
      return (await res.json()) as RemoteWebBotSummary
    } catch (cause) {
      throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
    }
  },

  removeBotAvatarImage(botId: string): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>(`/api/bots/${encodeURIComponent(botId)}/avatar`, {
      method: 'DELETE',
    })
  },

  deleteBot(botId: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' })
  },

  setBotPinned(botId: string, pinned: boolean): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>(`/api/bots/${encodeURIComponent(botId)}/pin`, {
      method: 'POST',
      body: { pinned },
    })
  },

  setBotAdminAccess(botId: string, adminAccess: boolean): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>(`/api/bots/${encodeURIComponent(botId)}/admin-access`, {
      method: 'POST',
      body: { adminAccess },
    })
  },

  setBotDisabled(botId: string, disabled: boolean): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>(`/api/bots/${encodeURIComponent(botId)}/disabled`, {
      method: 'POST',
      body: { disabled },
    })
  },

  createGroup(name?: string): Promise<BotGroup> {
    return requestJson<BotGroup>('/api/bot-groups', {
      method: 'POST',
      body: name !== undefined ? { name } : {},
    })
  },

  async renameGroup(groupId: string, name: string): Promise<BotGroup> {
    const res = await requestJson<{ ok: boolean; group: BotGroup }>(
      `/api/bot-groups/${encodeURIComponent(groupId)}`,
      {
        method: 'PATCH',
        body: { name },
      },
    )
    return res.group
  },

  deleteGroup(groupId: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/bot-groups/${encodeURIComponent(groupId)}`, {
      method: 'DELETE',
    })
  },

  async reorderGroups(orderedIds: string[]): Promise<BotGroup[]> {
    const res = await requestJson<{ groups: BotGroup[] }>('/api/bot-groups/reorder', {
      method: 'POST',
      body: { orderedIds },
    })
    return res.groups
  },

  setGroupCollapsed(groupId: string, collapsed: boolean): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/bot-groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      body: { collapsed },
    })
  },

  setBotGroup(
    botId: string,
    groupId: string | null,
    options?: { unpin?: boolean },
  ): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>(`/api/bots/${encodeURIComponent(botId)}/group`, {
      method: 'POST',
      body: { groupId, ...(options?.unpin !== undefined ? { unpin: options.unpin } : {}) },
    })
  },

  markRead(botId: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/bots/${encodeURIComponent(botId)}/read`, { method: 'POST' })
  },

  prompt(
    botId: string,
    payload: { text: string; quote?: MessageQuote; uploadIds?: string[] },
  ): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/bots/${encodeURIComponent(botId)}/prompt`, {
      method: 'POST',
      body: payload,
    })
  },

  abort(botId: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/bots/${encodeURIComponent(botId)}/abort`, { method: 'POST' })
  },

  compact(botId: string, customInstructions?: string): Promise<BotCompactionResult> {
    return requestJson<BotCompactionResult>(`/api/bots/${encodeURIComponent(botId)}/compact`, {
      method: 'POST',
      body: customInstructions ? { customInstructions } : {},
    })
  },

  newConversation(botId: string): Promise<BotNewConversationResult> {
    return requestJson<BotNewConversationResult>(
      `/api/bots/${encodeURIComponent(botId)}/new-conversation`,
      { method: 'POST', body: {} },
    )
  },

  setModel(botId: string, model: AiModelRef | null): Promise<RemoteWebBotDetailResponse> {
    return requestJson<RemoteWebBotDetailResponse>(`/api/bots/${encodeURIComponent(botId)}/model`, {
      method: 'POST',
      body: { model },
    })
  },

  setReasoning(botId: string, effort: AiReasoningEffort | null): Promise<RemoteWebBotDetailResponse> {
    return requestJson<RemoteWebBotDetailResponse>(`/api/bots/${encodeURIComponent(botId)}/reasoning`, {
      method: 'POST',
      body: { effort },
    })
  },

  updateSettings(botId: string, settings: BotSettingsPatch): Promise<RemoteWebBotSummary> {
    return requestJson<RemoteWebBotSummary>(`/api/bots/${encodeURIComponent(botId)}/settings`, {
      method: 'PATCH',
      body: settings,
    })
  },

  answerApproval(botId: string, requestId: string, answer: AgentApproval): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/bots/${encodeURIComponent(botId)}/answer`, {
      method: 'POST',
      body: { requestId, answer },
    })
  },

  steerQueued(botId: string, queueId: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/queued/${encodeURIComponent(queueId)}/steer`,
      { method: 'POST' },
    )
  },

  removeQueued(botId: string, queueId: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/queued/${encodeURIComponent(queueId)}`,
      { method: 'DELETE' },
    )
  },

  listAttachments(botId: string): Promise<{ attachments: RemoteWebAttachmentRecord[]; totalSizeBytes: number }> {
    return requestJson(`/api/bots/${encodeURIComponent(botId)}/attachments`)
  },

  getAttachment(botId: string, attachmentId: string): Promise<RemoteWebAttachmentRecord> {
    return requestJson(`/api/bots/${encodeURIComponent(botId)}/attachments/${encodeURIComponent(attachmentId)}`)
  },

  deleteAttachment(botId: string, attachmentId: string): Promise<{ deleted: boolean }> {
    return requestJson(`/api/bots/${encodeURIComponent(botId)}/attachments/${encodeURIComponent(attachmentId)}`, {
      method: 'DELETE',
    })
  },

  async uploadAttachment(botId: string, file: File): Promise<RemoteWebUploadedAttachment> {
    let res: Response
    try {
      res = await fetch(`/api/bots/${encodeURIComponent(botId)}/attachments/upload`, {
        method: 'POST',
        headers: {
          [REMOTE_WEB_CSRF_HEADER]: '1',
          'X-Filename': encodeURIComponent(file.name || 'file'),
          'Content-Type': file.type || 'application/octet-stream',
        },
        body: file,
        credentials: 'same-origin',
        cache: 'no-store',
      })
    } catch (cause) {
      throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
    }
    if (!res.ok) {
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (res.status === 502 || res.status === 504 || (res.status === 503 && !contentType.includes('application/json'))) {
        throw new RemoteNetworkError("Can't reach OpenGit desktop.", { status: res.status })
      }
      const err = await parseErrorResponse(res)
      if (res.status === 401) unauthorizedHandler?.()
      throw err
    }
    try {
      return (await res.json()) as RemoteWebUploadedAttachment
    } catch (cause) {
      throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
    }
  },

  deleteUploadedAttachment(botId: string, uploadId: string): Promise<{ ok: boolean }> {
    return requestJson(
      `/api/bots/${encodeURIComponent(botId)}/attachments/upload/${encodeURIComponent(uploadId)}`,
      { method: 'DELETE' },
    )
  },

  async listKnowledge(botId: string, options?: BotKnowledgeListOptions): Promise<BotKnowledgeItem[]> {
    const params = new URLSearchParams()
    if (options?.kind) params.set('kind', options.kind)
    if (options?.query?.trim()) params.set('query', options.query.trim())
    if (options?.tags?.length) {
      for (const tag of options.tags) {
        if (tag.trim()) params.append('tag', tag.trim())
      }
    }
    const qs = params.toString()
    const res = await requestJson<{ items: BotKnowledgeItem[]; memoryTags?: BotMemoryTagItem[] }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge${qs ? `?${qs}` : ''}`,
    )
    return res.items
  },

  async listKnowledgeSnapshot(
    botId: string,
  ): Promise<{ items: BotKnowledgeItem[]; memoryTags: BotMemoryTagItem[] }> {
    const res = await requestJson<{ items: BotKnowledgeItem[]; memoryTags?: BotMemoryTagItem[] }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge`,
    )
    return { items: res.items, memoryTags: res.memoryTags ?? [] }
  },

  saveMemory(botId: string, input: SaveBotMemoryInput): Promise<SaveBotMemoryResult> {
    return requestJson<SaveBotMemoryResult>(`/api/bots/${encodeURIComponent(botId)}/knowledge/memories`, {
      method: 'POST',
      body: input,
    })
  },

  async listMemoryTags(botId: string): Promise<BotMemoryTagItem[]> {
    const res = await requestJson<{ tags: BotMemoryTagItem[] }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/tags`,
    )
    return res.tags
  },

  createMemoryTag(botId: string, name: string): Promise<{ tag: BotMemoryTagItem; created: boolean }> {
    return requestJson<{ tag: BotMemoryTagItem; created: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/tags`,
      { method: 'POST', body: { name } },
    )
  },

  renameMemoryTag(
    botId: string,
    tagId: number,
    name: string,
  ): Promise<{ tag: BotMemoryTagItem; previousName: string; updated: boolean }> {
    return requestJson<{ tag: BotMemoryTagItem; previousName: string; updated: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/tags/${encodeURIComponent(String(tagId))}`,
      { method: 'PATCH', body: { name } },
    )
  },

  deleteMemoryTag(botId: string, tagId: number): Promise<{ deleted: boolean }> {
    return requestJson<{ deleted: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/tags/${encodeURIComponent(String(tagId))}`,
      { method: 'DELETE' },
    )
  },

  assignMemoryTag(
    botId: string,
    memoryId: number,
    tagId: number,
  ): Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; added: boolean }> {
    return requestJson<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; added: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/memories/${encodeURIComponent(String(memoryId))}/tags`,
      { method: 'POST', body: { tagId } },
    )
  },

  removeMemoryTag(
    botId: string,
    memoryId: number,
    tagId: number,
  ): Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; removed: boolean }> {
    return requestJson<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; removed: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/memories/${encodeURIComponent(String(memoryId))}/tags/${encodeURIComponent(String(tagId))}`,
      { method: 'DELETE' },
    )
  },

  saveSkill(
    botId: string,
    input: {
      id?: number
      name: string
      description: string
      content: string
      addUploadIds?: string[]
      removeAttachmentIds?: string[]
    },
  ): Promise<BotKnowledgeItem> {
    return requestJson<BotKnowledgeItem>(`/api/bots/${encodeURIComponent(botId)}/knowledge/skills`, {
      method: 'POST',
      body: input,
    })
  },

  deleteKnowledge(botId: string, knowledgeId: number): Promise<{ deleted: boolean }> {
    return requestJson<{ deleted: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/${encodeURIComponent(String(knowledgeId))}`,
      { method: 'DELETE' },
    )
  },

  copyBotSkillToLibrary(
    botId: string,
    knowledgeId: number,
    options?: { name?: string },
  ): Promise<CopyBotSkillToLibraryResult> {
    return requestJson<CopyBotSkillToLibraryResult>(
      `/api/bots/${encodeURIComponent(botId)}/knowledge/${encodeURIComponent(String(knowledgeId))}/copy-to-library`,
      { method: 'POST', body: options ?? {} },
    )
  },

  async listBotSkillInclusions(botId: string): Promise<BotSkillInclusionItem[]> {
    const res = await requestJson<{ items: BotSkillInclusionItem[] }>(
      `/api/bots/${encodeURIComponent(botId)}/skill-inclusions`,
    )
    return res.items
  },

  async setBotSkillInclusion(
    botId: string,
    ref: { source: SharedSkillSourceKind; id: string },
    mode: BotSkillInclusionMode,
  ): Promise<BotSkillInclusionItem[]> {
    const res = await requestJson<{ items: BotSkillInclusionItem[] }>(
      `/api/bots/${encodeURIComponent(botId)}/skill-inclusions/${encodeURIComponent(ref.source)}/${encodeURIComponent(ref.id)}`,
      { method: 'PUT', body: { mode } },
    )
    return res.items
  },

  duplicateLibrarySkillToBot(
    botId: string,
    librarySkillId: number,
    options?: { name?: string; unlinkLibrary?: boolean },
  ): Promise<DuplicateLibrarySkillToBotResult> {
    return requestJson<DuplicateLibrarySkillToBotResult>(
      `/api/bots/${encodeURIComponent(botId)}/skill-library/${encodeURIComponent(String(librarySkillId))}/duplicate`,
      { method: 'POST', body: options ?? {} },
    )
  },

  removeBotSkillAmendment(botId: string, librarySkillId: number): Promise<RemoveBotSkillAmendmentResult> {
    return requestJson<RemoveBotSkillAmendmentResult>(
      `/api/bots/${encodeURIComponent(botId)}/skill-library/${encodeURIComponent(String(librarySkillId))}/amendment`,
      { method: 'DELETE' },
    )
  },

  listSkillLibrary(options?: SkillLibraryListOptions): Promise<RemoteWebSkillLibraryListResponse> {
    const params = new URLSearchParams()
    if (options?.query?.trim()) params.set('query', options.query.trim())
    if (options?.kind && options.kind !== 'all') params.set('kind', options.kind)
    if (options?.sourceId) params.set('sourceId', options.sourceId)
    const qs = params.toString()
    return requestJson<RemoteWebSkillLibraryListResponse>(`/api/skill-library${qs ? `?${qs}` : ''}`)
  },

  getLibrarySkillDetail(ref: {
    source: SharedSkillSourceKind
    id: string
  }): Promise<RemoteWebSkillLibraryDetailResponse> {
    return requestJson<RemoteWebSkillLibraryDetailResponse>(
      `/api/skill-library/skills/${encodeURIComponent(ref.source)}/${encodeURIComponent(ref.id)}`,
    )
  },

  async uploadLibrarySkillAttachment(file: File): Promise<RemoteWebUploadedAttachment> {
    let res: Response
    try {
      res = await fetch('/api/skill-library/uploads', {
        method: 'POST',
        headers: {
          [REMOTE_WEB_CSRF_HEADER]: '1',
          'X-Filename': encodeURIComponent(file.name || 'file'),
          'Content-Type': file.type || 'application/octet-stream',
        },
        body: file,
        credentials: 'same-origin',
        cache: 'no-store',
      })
    } catch (cause) {
      throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
    }
    if (!res.ok) {
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (res.status === 502 || res.status === 504 || (res.status === 503 && !contentType.includes('application/json'))) {
        throw new RemoteNetworkError("Can't reach OpenGit desktop.", { status: res.status })
      }
      const err = await parseErrorResponse(res)
      if (res.status === 401) unauthorizedHandler?.()
      throw err
    }
    try {
      return (await res.json()) as RemoteWebUploadedAttachment
    } catch (cause) {
      throw new RemoteNetworkError("Can't reach OpenGit desktop.", { cause })
    }
  },

  deleteUploadedLibrarySkillAttachment(uploadId: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/skill-library/uploads/${encodeURIComponent(uploadId)}`, {
      method: 'DELETE',
    })
  },

  saveLibrarySkill(input: {
    id?: number
    name: string
    description: string
    content: string
    includeInAllBots?: boolean
    addUploadIds?: string[]
    removeAttachmentIds?: string[]
  }): Promise<SaveLibrarySkillResult> {
    return requestJson<SaveLibrarySkillResult>('/api/skill-library/skills', {
      method: 'POST',
      body: input,
    })
  },

  getLibrarySkillDeleteImpact(skillId: number): Promise<LibrarySkillDeleteImpact> {
    return requestJson<LibrarySkillDeleteImpact>(
      `/api/skill-library/skills/${encodeURIComponent(String(skillId))}/delete-impact`,
    )
  },

  deleteLibrarySkill(skillId: number): Promise<DeleteLibrarySkillResult> {
    return requestJson<DeleteLibrarySkillResult>(
      `/api/skill-library/skills/${encodeURIComponent(String(skillId))}`,
      { method: 'DELETE' },
    )
  },

  setLibrarySkillIncludeInAllBots(
    ref: { source: SharedSkillSourceKind; id: string },
    includeInAllBots: boolean,
  ): Promise<SetSkillIncludeAllResult> {
    return requestJson<SetSkillIncludeAllResult>(
      `/api/skill-library/skills/${encodeURIComponent(ref.source)}/${encodeURIComponent(ref.id)}/include-all`,
      { method: 'POST', body: { includeInAllBots } },
    )
  },

  async listExternalSkillSources(): Promise<RemoteWebExternalSkillSourceRecord[]> {
    const res = await requestJson<{ sources: RemoteWebExternalSkillSourceRecord[] }>('/api/skill-library/sources')
    return res.sources
  },

  async setExternalSkillSourceEnabled(
    sourceId: string,
    enabled: boolean,
  ): Promise<RemoteWebExternalSkillSourceRecord> {
    const res = await requestJson<{ source: RemoteWebExternalSkillSourceRecord }>(
      `/api/skill-library/sources/${encodeURIComponent(sourceId)}/enabled`,
      { method: 'POST', body: { enabled } },
    )
    return res.source
  },

  async removeExternalSkillSource(sourceId: string): Promise<boolean> {
    const res = await requestJson<{ removed: boolean }>(
      `/api/skill-library/sources/${encodeURIComponent(sourceId)}`,
      { method: 'DELETE' },
    )
    return Boolean(res.removed)
  },

  rescanExternalSkillSources(sourceId?: string): Promise<ExternalSkillSourceRescanResult> {
    return requestJson<ExternalSkillSourceRescanResult>('/api/skill-library/sources/rescan', {
      method: 'POST',
      body: sourceId ? { sourceId } : {},
    })
  },

  async listPinnedMessages(botId: string): Promise<BotMessagePin[]> {
    const res = await requestJson<{ pins: BotMessagePin[] }>(`/api/bots/${encodeURIComponent(botId)}/pins`)
    return res.pins
  },

  async setMessagePinned(botId: string, messageId: number, pinned: boolean): Promise<BotMessagePin[]> {
    const res = await requestJson<{ pins: BotMessagePin[] }>(`/api/bots/${encodeURIComponent(botId)}/pins`, {
      method: 'POST',
      body: { messageId, pinned },
    })
    return res.pins
  },

  async searchMessages(botId: string, query: string, limit = 50): Promise<BotMessageSearchHit[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) })
    const res = await requestJson<{ hits: BotMessageSearchHit[] }>(
      `/api/bots/${encodeURIComponent(botId)}/messages/search?${params.toString()}`,
    )
    return res.hits
  },

  listMessagesPage(botId: string, options?: BotTranscriptPageOptions): Promise<BotTranscriptPageResult> {
    const params = new URLSearchParams()
    if (options?.beforeMessageId !== undefined) {
      params.set('beforeMessageId', String(options.beforeMessageId))
    }
    if (options?.limit !== undefined) {
      params.set('limit', String(options.limit))
    }
    const qs = params.toString()
    return requestJson<BotTranscriptPageResult>(
      `/api/bots/${encodeURIComponent(botId)}/messages${qs ? `?${qs}` : ''}`,
    )
  },

  async getMessagesAround(
    botId: string,
    messageId: number,
    options?: BotTranscriptAroundOptions,
  ): Promise<BotTranscriptPageResult | null> {
    const params = new URLSearchParams()
    if (options?.limit !== undefined) {
      params.set('limit', String(options.limit))
    }
    const qs = params.toString()
    try {
      return await requestJson<BotTranscriptPageResult>(
        `/api/bots/${encodeURIComponent(botId)}/messages/around/${encodeURIComponent(String(messageId))}${qs ? `?${qs}` : ''}`,
      )
    } catch (cause) {
      if (cause instanceof RemoteApiError && cause.status === 404) {
        return null
      }
      throw cause
    }
  },

  async getToolOutput(botId: string, messageId: number): Promise<BotToolOutputDetail | null> {
    try {
      return await requestJson<BotToolOutputDetail>(
        `/api/bots/${encodeURIComponent(botId)}/messages/${encodeURIComponent(String(messageId))}/output`,
      )
    } catch (cause) {
      if (cause instanceof RemoteApiError && cause.status === 404) {
        return null
      }
      throw cause
    }
  },

  async listRoutines(botId: string): Promise<{ routines: BotRoutine[]; timezone: string }> {
    return requestJson<{ routines: BotRoutine[]; timezone: string }>(
      `/api/bots/${encodeURIComponent(botId)}/routines`,
    )
  },

  async setRoutineEnabled(botId: string, routineId: string, enabled: boolean): Promise<BotRoutine> {
    const res = await requestJson<{ routine: BotRoutine }>(
      `/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}/enabled`,
      {
        method: 'PATCH',
        body: { enabled },
      },
    )
    return res.routine
  },

  async deleteRoutine(botId: string, routineId: string): Promise<boolean> {
    const res = await requestJson<{ ok: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}`,
      { method: 'DELETE' },
    )
    return Boolean(res.ok)
  },

  async runRoutineNow(botId: string, routineId: string): Promise<{ routine: BotRoutine; run: BotRoutineRun }> {
    return requestJson<{ routine: BotRoutine; run: BotRoutineRun }>(
      `/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}/run`,
      { method: 'POST' },
    )
  },

  async listTasks(botId: string, options?: BotTasksListOptions): Promise<BotTasksListResult> {
    const params = new URLSearchParams()
    if (options?.activeOnly) params.set('activeOnly', '1')
    if (options?.includeTerminal === false) params.set('includeTerminal', '0')
    if (options?.kinds?.length) params.set('kinds', options.kinds.join(','))
    if (options?.statuses?.length) params.set('statuses', options.statuses.join(','))
    if (options?.limit !== undefined) params.set('limit', String(options.limit))
    if (options?.offset !== undefined) params.set('offset', String(options.offset))
    const qs = params.toString()
    return requestJson<BotTasksListResult>(
      `/api/bots/${encodeURIComponent(botId)}/tasks${qs ? `?${qs}` : ''}`,
    )
  },

  async getTask(botId: string, taskId: string): Promise<BotTaskSummary | null> {
    const res = await requestJson<{ task: BotTaskSummary }>(
      `/api/bots/${encodeURIComponent(botId)}/tasks/${encodeURIComponent(taskId)}`,
    )
    return res.task ?? null
  },

  async cancelTask(botId: string, taskId: string): Promise<BotTaskCancelResult> {
    return requestJson<BotTaskCancelResult>(
      `/api/bots/${encodeURIComponent(botId)}/tasks/${encodeURIComponent(taskId)}/cancel`,
      { method: 'POST' },
    )
  },

  async listWorkflows(botId: string): Promise<{ workflows: RemoteWebWorkflowSummary[] }> {
    return requestJson<{ workflows: RemoteWebWorkflowSummary[] }>(
      `/api/bots/${encodeURIComponent(botId)}/workflows`,
    )
  },

  async getWorkflow(botId: string, workflowId: string): Promise<RemoteWebWorkflowDetailResponse> {
    return requestJson<RemoteWebWorkflowDetailResponse>(
      `/api/bots/${encodeURIComponent(botId)}/workflows/${encodeURIComponent(workflowId)}`,
    )
  },

  async getWorkflowRun(
    botId: string,
    workflowId: string,
    runId: string,
  ): Promise<RemoteWebWorkflowRunDetailResponse> {
    return requestJson<RemoteWebWorkflowRunDetailResponse>(
      `/api/bots/${encodeURIComponent(botId)}/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}`,
    )
  },

  async getTeam(botId: string, options?: BotTeamQueryOptions): Promise<BotTeamDetail> {
    const params = new URLSearchParams()
    if (options?.beforeSeq !== undefined) params.set('beforeSeq', String(options.beforeSeq))
    if (options?.filter) params.set('filter', options.filter)
    if (options?.query) params.set('query', options.query)
    if (options?.limit !== undefined) params.set('limit', String(options.limit))
    const qs = params.toString()
    return requestJson<BotTeamDetail>(
      `/api/bots/${encodeURIComponent(botId)}/team${qs ? `?${qs}` : ''}`,
    )
  },

  async listTeamBoards(
    botId: string,
    options?: ListTeamBoardsOptions,
  ): Promise<BotTeamBoardsListResult> {
    const qs = options?.includeArchived ? '?includeArchived=1' : ''
    return requestJson<BotTeamBoardsListResult>(
      `/api/bots/${encodeURIComponent(botId)}/boards${qs}`,
    )
  },

  async getTeamBoard(
    botId: string,
    boardId: string,
    options?: GetTeamBoardOptions,
  ): Promise<BotTeamBoardDetail> {
    const qs = options?.includeArchived ? '?includeArchived=1' : ''
    return requestJson<BotTeamBoardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/boards/${encodeURIComponent(boardId)}${qs}`,
    )
  },

  async listTeamCards(
    botId: string,
    options?: ListTeamCardsOptions,
  ): Promise<BotTeamCardsListPage> {
    const params = new URLSearchParams()
    if (options?.boardId) params.set('boardId', options.boardId)
    if (options?.columnId) params.set('columnId', options.columnId)
    if (options?.assigneeBotId) params.set('assigneeBotId', options.assigneeBotId)
    if (options?.labelId) params.set('labelId', options.labelId)
    if (options?.label) params.set('label', options.label)
    if (options?.archived) params.set('archived', options.archived)
    if (options?.query) params.set('query', options.query)
    if (options?.limit !== undefined) params.set('limit', String(options.limit))
    if (options?.offset !== undefined) params.set('offset', String(options.offset))
    const qs = params.toString()
    return requestJson<BotTeamCardsListPage>(
      `/api/bots/${encodeURIComponent(botId)}/cards${qs ? `?${qs}` : ''}`,
    )
  },

  async getTeamCard(botId: string, cardId: string): Promise<BotTeamCardDetail> {
    return requestJson<BotTeamCardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/cards/${encodeURIComponent(cardId)}`,
    )
  },

  async getTeamCardHistory(
    botId: string,
    cardId: string,
    options?: GetTeamCardHistoryOptions,
  ): Promise<BotTeamCardHistoryPage> {
    const params = new URLSearchParams()
    if (options?.beforeSeq !== undefined) params.set('beforeSeq', String(options.beforeSeq))
    if (options?.limit !== undefined) params.set('limit', String(options.limit))
    const qs = params.toString()
    return requestJson<BotTeamCardHistoryPage>(
      `/api/bots/${encodeURIComponent(botId)}/cards/${encodeURIComponent(cardId)}/history${qs ? `?${qs}` : ''}`,
    )
  },

  async createTeamBoard(
    botId: string,
    input: CreateTeamBoardInput,
  ): Promise<BotTeamBoardDetail> {
    return requestJson<BotTeamBoardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/boards`,
      { method: 'POST', body: input },
    )
  },

  async updateTeamBoard(
    botId: string,
    boardId: string,
    input: UpdateTeamBoardInput,
  ): Promise<BotTeamBoardSummary> {
    return requestJson<BotTeamBoardSummary>(
      `/api/bots/${encodeURIComponent(botId)}/boards/${encodeURIComponent(boardId)}`,
      { method: 'PATCH', body: input },
    )
  },

  async setTeamBoardArchived(
    botId: string,
    boardId: string,
    input: SetTeamBoardArchivedInput,
  ): Promise<BotTeamBoardSummary> {
    return requestJson<BotTeamBoardSummary>(
      `/api/bots/${encodeURIComponent(botId)}/boards/${encodeURIComponent(boardId)}/archive`,
      { method: 'POST', body: input },
    )
  },

  async createTeamColumn(
    botId: string,
    boardId: string,
    input: CreateTeamColumnInput,
  ): Promise<BotTeamBoardColumnView> {
    return requestJson<BotTeamBoardColumnView>(
      `/api/bots/${encodeURIComponent(botId)}/boards/${encodeURIComponent(boardId)}/columns`,
      { method: 'POST', body: input },
    )
  },

  async updateTeamColumn(
    botId: string,
    columnId: string,
    input: UpdateTeamColumnInput,
  ): Promise<BotTeamBoardColumnView> {
    return requestJson<BotTeamBoardColumnView>(
      `/api/bots/${encodeURIComponent(botId)}/columns/${encodeURIComponent(columnId)}`,
      { method: 'PATCH', body: input },
    )
  },

  async moveTeamColumn(
    botId: string,
    columnId: string,
    input: MoveTeamColumnInput,
  ): Promise<BotTeamBoardDetail> {
    return requestJson<BotTeamBoardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/columns/${encodeURIComponent(columnId)}/move`,
      { method: 'POST', body: input },
    )
  },

  async setTeamColumnArchived(
    botId: string,
    columnId: string,
    input: SetTeamColumnArchivedInput,
  ): Promise<BotTeamBoardColumnView> {
    return requestJson<BotTeamBoardColumnView>(
      `/api/bots/${encodeURIComponent(botId)}/columns/${encodeURIComponent(columnId)}/archive`,
      { method: 'POST', body: input },
    )
  },

  async createTeamLabel(
    botId: string,
    boardId: string,
    input: CreateTeamLabelInput,
  ): Promise<BotTeamBoardLabelView> {
    return requestJson<BotTeamBoardLabelView>(
      `/api/bots/${encodeURIComponent(botId)}/boards/${encodeURIComponent(boardId)}/labels`,
      { method: 'POST', body: input },
    )
  },

  async updateTeamLabel(
    botId: string,
    labelId: string,
    input: UpdateTeamLabelInput,
  ): Promise<BotTeamBoardLabelView> {
    return requestJson<BotTeamBoardLabelView>(
      `/api/bots/${encodeURIComponent(botId)}/labels/${encodeURIComponent(labelId)}`,
      { method: 'PATCH', body: input },
    )
  },

  async deleteTeamLabel(
    botId: string,
    labelId: string,
    input?: DeleteTeamLabelInput,
  ): Promise<DeleteTeamLabelResult> {
    return requestJson<DeleteTeamLabelResult>(
      `/api/bots/${encodeURIComponent(botId)}/labels/${encodeURIComponent(labelId)}`,
      {
        method: 'DELETE',
        ...(input?.expectedVersion !== undefined
          ? { body: { expectedVersion: input.expectedVersion } }
          : {}),
      },
    )
  },

  async createTeamCard(
    botId: string,
    input: CreateTeamCardInput,
  ): Promise<BotTeamCardDetail> {
    return requestJson<BotTeamCardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/cards`,
      { method: 'POST', body: input },
    )
  },

  async updateTeamCard(
    botId: string,
    cardId: string,
    input: UpdateTeamCardInput,
  ): Promise<BotTeamCardDetail> {
    return requestJson<BotTeamCardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/cards/${encodeURIComponent(cardId)}`,
      { method: 'PATCH', body: input },
    )
  },

  async moveTeamCard(
    botId: string,
    cardId: string,
    input: MoveTeamCardInput,
  ): Promise<BotTeamCardDetail> {
    return requestJson<BotTeamCardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/cards/${encodeURIComponent(cardId)}/move`,
      { method: 'POST', body: input },
    )
  },

  async setTeamCardArchived(
    botId: string,
    cardId: string,
    input: SetTeamCardArchivedInput,
  ): Promise<BotTeamCardDetail> {
    return requestJson<BotTeamCardDetail>(
      `/api/bots/${encodeURIComponent(botId)}/cards/${encodeURIComponent(cardId)}/archive`,
      { method: 'POST', body: input },
    )
  },

  async addTeamCardComment(
    botId: string,
    cardId: string,
    input: AddTeamCardCommentInput,
  ): Promise<{ comment: BotTeamCardCommentView; card: BotTeamCardDetail }> {
    return requestJson<{ comment: BotTeamCardCommentView; card: BotTeamCardDetail }>(
      `/api/bots/${encodeURIComponent(botId)}/cards/${encodeURIComponent(cardId)}/comments`,
      { method: 'POST', body: input },
    )
  },

  async listNotifications(): Promise<RemoteWebNotificationsListResponse> {
    return requestJson<RemoteWebNotificationsListResponse>('/api/notifications')
  },

  async markNotificationRead(id: string): Promise<{ ok: boolean; id: string; changed: boolean }> {
    return requestJson<{ ok: boolean; id: string; changed: boolean }>(
      `/api/notifications/${encodeURIComponent(id)}/read`,
      { method: 'POST' },
    )
  },

  async markAllNotificationsRead(): Promise<{ ok: boolean; count: number }> {
    return requestJson<{ ok: boolean; count: number }>('/api/notifications/read-all', {
      method: 'POST',
    })
  },

  async removeNotification(id: string): Promise<{ ok: boolean; id: string; removed: boolean }> {
    return requestJson<{ ok: boolean; id: string; removed: boolean }>(
      `/api/notifications/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    )
  },

  async clearNotifications(): Promise<{ ok: boolean; count: number }> {
    return requestJson<{ ok: boolean; count: number }>('/api/notifications', {
      method: 'DELETE',
    })
  },
}

export interface EventStreamHandlers {
  onOpen: (isReconnect: boolean) => void
  onError: () => void
  onEvent: <K extends keyof RemoteWebSseEventMap>(name: K, payload: RemoteWebSseEventMap[K]) => void
}

const SSE_EVENTS: ReadonlyArray<keyof RemoteWebSseEventMap> = [
  'bots:list',
  'bots:event',
  'bots:conversation-cleared',
  'bots:team',
  'bots:team-cards',
  'bots:attachments',
  'bots:knowledge',
  'bots:skill-library',
  'bots:pins',
  'bots:routines',
  'bots:tasks',
  'bots:workflows',
  'bots:settings',
  'mcp:changed',
  'notifications:changed',
]

/** Connect to `/api/events` with cookie auth and automatic reconnect detection. */
export function openRemoteEventStream(handlers: EventStreamHandlers): () => void {
  const source = new EventSource('/api/events', { withCredentials: true })
  let openedOnce = false

  source.onopen = () => {
    const isReconnect = openedOnce
    openedOnce = true
    handlers.onOpen(isReconnect)
  }

  source.onerror = () => {
    handlers.onError()
  }

  for (const name of SSE_EVENTS) {
    source.addEventListener(name, (event) => {
      try {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as RemoteWebSseEventMap[typeof name]
        handlers.onEvent(name, parsed)
      } catch {
        // Ignore malformed event frame.
      }
    })
  }

  return () => {
    source.close()
  }
}
