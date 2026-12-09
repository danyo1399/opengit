import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  gitContextDetail,
  gitContextKey,
  gitContextLabel,
  isGitContextAttachment,
  type AgentAttachment,
  type AgentAttachmentInfo,
  type AgentGitContext,
  type AgentModelInfo,
  type AgentSessionInfo,
} from '@shared/agentChat'
import type { AppSettings } from '@shared/types'
import { ChatContextBar } from '@renderer/components/chat/ChatContextBar'
import {
  clearDeliveredContextIfEmpty,
  sendLaunchChatRequest,
  sendManualChatMessage,
  type ChatDeliveryApi,
} from '@renderer/components/chat/chatContextDelivery'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
vi.mock('@renderer/state/appStore', () => ({
  useApp: { getState: () => ({ workspaces: [], settings: { graph: { pageSize: 100 } } }) },
}))

const { createRepoStore } = await import('@renderer/state/repoStore')

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  providerName: 'OpenAI',
  id: 'gpt-4o',
  name: 'GPT-4o',
  images: true,
}

function makeStore() {
  return createRepoStore('/repo', () => ({ graph: { pageSize: 100 } }) as AppSettings)
}

function makeSessionInfo(id: string, itemCount = 0): AgentSessionInfo {
  const items = Array.from({ length: itemCount }, (_, idx) => ({
    kind: 'user' as const,
    text: `msg ${idx + 1}`,
  }))
  return {
    id,
    cwd: '/repo',
    title: 'Session',
    titleManual: false,
    createdAt: 1,
    updatedAt: 1,
    archived: false,
    unread: false,
    transcript: { busy: false, items },
    model: TEST_MODEL,
    models: [TEST_MODEL],
  }
}

function renderBar(store: ReturnType<typeof makeStore>): string {
  const state = store.getState()
  return renderToStaticMarkup(
    createElement(ChatContextBar, {
      items: state.chatContext,
      sentKeys: state.sentChatContextKeys,
      onRemove: state.removeChatContext,
      onClear: state.clearUnsentChatContext,
    }),
  )
}

function toAttachmentInfos(attachments: readonly AgentAttachment[]): AgentAttachmentInfo[] {
  return attachments.filter(isGitContextAttachment).map((item) => ({
    name: gitContextLabel(item),
    kind: item.kind,
    detail: gitContextDetail(item),
  }))
}

const commitItem: AgentGitContext = { kind: 'commit', sha: '1111111111111111111111111111111111111111', summary: 'First commit' }
const branchItem: AgentGitContext = { kind: 'branch', name: 'feature/one-shot', sha: '2222222222222222222222222222222222222222' }
const fileItem: AgentGitContext = { kind: 'file', path: 'src/app.ts' }
const diffItem: AgentGitContext = {
  kind: 'diff',
  path: 'src/diff.ts',
  source: { kind: 'unstaged' },
  newStartLine: 10,
  newEndLine: 12,
  selectedText: '+const ok = true',
}

describe('pinned chat context one-shot delivery', () => {
  it('REQ-1, REQ-3, REQ-4: sends unsent pins once in pin order, excludes delivered pins on later turns, and allows re-delivery only after remove and re-pin', async () => {
    const store = makeStore()
    store.getState().setActiveChatSession('s1')
    store.getState().addChatContext([commitItem, branchItem])

    const prompts: Array<{ text: string; attachments: AgentAttachment[] }> = []
    const chatApi: ChatDeliveryApi = {
      create: vi.fn(async () => makeSessionInfo('s1')),
      prompt: vi.fn(async (_cwd, text, attachments) => {
        prompts.push({ text, attachments })
      }),
    }

    // First send delivers both undelivered pins in pin order.
    const ok1 = await sendManualChatMessage({
      store,
      chatApi,
      repoPath: '/repo',
      text: 'First turn',
      fileAttachments: [],
      targetSessionId: 's1',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {},
      onSessionCreated: () => {},
      onRestore: () => {},
      onError: () => {},
    })
    expect(ok1).toBe(true)
    expect(prompts[0].attachments).toEqual([commitItem, branchItem])

    // Second send carries no git context of its own.
    const ok2 = await sendManualChatMessage({
      store,
      chatApi,
      repoPath: '/repo',
      text: 'Second turn',
      fileAttachments: [],
      targetSessionId: 's1',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {},
      onSessionCreated: () => {},
      onRestore: () => {},
      onError: () => {},
    })
    expect(ok2).toBe(true)
    expect(prompts[1].attachments).toEqual([])

    // Re-adding an already delivered item does not re-send it, while a newly pinned item is sent once.
    store.getState().addChatContext([commitItem, fileItem])
    const ok3 = await sendManualChatMessage({
      store,
      chatApi,
      repoPath: '/repo',
      text: 'Third turn',
      fileAttachments: [],
      targetSessionId: 's1',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {},
      onSessionCreated: () => {},
      onRestore: () => {},
      onError: () => {},
    })
    expect(ok3).toBe(true)
    expect(prompts[2].attachments).toEqual([fileItem])

    // Removing a delivered item and re-pinning it allows delivering it again.
    store.getState().removeChatContext(gitContextKey(commitItem))
    store.getState().addChatContext(commitItem)
    const ok4 = await sendManualChatMessage({
      store,
      chatApi,
      repoPath: '/repo',
      text: 'Fourth turn',
      fileAttachments: [],
      targetSessionId: 's1',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {},
      onSessionCreated: () => {},
      onRestore: () => {},
      onError: () => {},
    })
    expect(ok4).toBe(true)
    expect(prompts[3].attachments).toEqual([commitItem])
  })

  it('REQ-2, REQ-7: successful send hides delivered items from the bar, attaches them to the transcript, and keeps delivered marks in the store', async () => {
    const store = makeStore()
    store.getState().addChatContext([commitItem, diffItem])

    expect(renderBar(store)).toContain(gitContextLabel(commitItem))
    expect(renderBar(store)).toContain(gitContextLabel(diffItem))

    let transcript = EMPTY_TRANSCRIPT
    const chatApi: ChatDeliveryApi = {
      create: vi.fn(async () => makeSessionInfo('s-new')),
      prompt: vi.fn(async (_cwd, text, attachments) => {
        transcript = applyAgentChatEvent(transcript, {
          type: 'user',
          text,
          attachments: toAttachmentInfos(attachments),
        })
      }),
    }

    let promotedId = ''
    const ok = await sendManualChatMessage({
      store,
      chatApi,
      repoPath: '/repo',
      text: 'Inspect these',
      fileAttachments: [],
      targetSessionId: null,
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {},
      onSessionCreated: (created) => {
        promotedId = created.id
        store.getState().promoteDraftChatContext(created.id)
      },
      onRestore: () => {},
      onError: () => {},
    })

    expect(ok).toBe(true)
    expect(promotedId).toBe('s-new')
    expect(renderBar(store)).toBe('')
    expect(store.getState().sentChatContextKeys).toEqual([gitContextKey(commitItem), gitContextKey(diffItem)])
    expect(store.getState().chatContext).toEqual([commitItem, diffItem])
    expect(transcript.items[0]).toMatchObject({
      kind: 'user',
      text: 'Inspect these',
      attachments: [
        { name: gitContextLabel(commitItem), kind: 'commit' },
        { name: gitContextLabel(diffItem), kind: 'diff' },
      ],
    })
  })

  it('REQ-5: failed send restores the bar and draft text via mark rollback without losing chips or disturbing earlier delivered items', async () => {
    const store = makeStore()
    store.getState().setActiveChatSession('s1')
    store.getState().addChatContext(commitItem)
    store.getState().markChatContextSent([gitContextKey(commitItem)])
    store.getState().addChatContext([branchItem, fileItem])

    let draft = 'Explain branch and file'
    const errors: unknown[] = []

    const failPromptApi: ChatDeliveryApi = {
      create: vi.fn(async () => makeSessionInfo('s1')),
      prompt: vi.fn(async () => {
        throw new Error('rejected')
      }),
    }

    const ok1 = await sendManualChatMessage({
      store,
      chatApi: failPromptApi,
      repoPath: '/repo',
      text: draft,
      fileAttachments: [],
      targetSessionId: 's1',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {
        draft = ''
      },
      onSessionCreated: () => {},
      onRestore: (restoredText) => {
        draft = restoredText
      },
      onError: (cause) => errors.push(cause),
    })

    expect(ok1).toBe(false)
    expect(draft).toBe('Explain branch and file')
    expect(errors).toHaveLength(1)
    expect(store.getState().sentChatContextKeys).toEqual([gitContextKey(commitItem)])
    const barAfterPromptFailure = renderBar(store)
    expect(barAfterPromptFailure).not.toContain(gitContextLabel(commitItem))
    expect(barAfterPromptFailure).toContain(gitContextLabel(branchItem))
    expect(barAfterPromptFailure).toContain(gitContextLabel(fileItem))

    // Also verify rollback when creating a brand-new session fails.
    const draftStore = makeStore()
    draftStore.getState().addChatContext(diffItem)
    let newDraft = 'Explain diff'
    const failCreateApi: ChatDeliveryApi = {
      create: vi.fn(async () => {
        throw new Error('agent could not start')
      }),
      prompt: vi.fn(async () => {}),
    }

    const ok2 = await sendManualChatMessage({
      store: draftStore,
      chatApi: failCreateApi,
      repoPath: '/repo',
      text: newDraft,
      fileAttachments: [],
      targetSessionId: null,
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {
        newDraft = ''
      },
      onSessionCreated: () => {},
      onRestore: (restoredText) => {
        newDraft = restoredText
      },
      onError: () => {},
    })

    expect(ok2).toBe(false)
    expect(newDraft).toBe('Explain diff')
    expect(draftStore.getState().sentChatContextKeys).toEqual([])
    expect(renderBar(draftStore)).toContain(gitContextLabel(diffItem))
  })

  it('REQ-6: chatLaunchRequest auto-send delivers once, hides the bar on success, and rolls back on failure', async () => {
    const store = makeStore()
    store.getState().startAgentChat({
      text: 'Explain commit',
      context: [commitItem, branchItem],
      autoSend: true,
      promptFeature: 'explainChanges',
    })

    const launch = store.getState().chatLaunchRequest!
    let draft = launch.text
    let transcript = EMPTY_TRANSCRIPT
    const sentPayloads: AgentAttachment[][] = []

    const successApi: ChatDeliveryApi = {
      create: vi.fn(async () => makeSessionInfo('s-launch')),
      prompt: vi.fn(async (_cwd, text, attachments) => {
        sentPayloads.push(attachments)
        transcript = applyAgentChatEvent(transcript, {
          type: 'user',
          text,
          attachments: toAttachmentInfos(attachments),
        })
      }),
    }

    const sentOk = await sendLaunchChatRequest({
      store,
      chatApi: successApi,
      repoPath: '/repo',
      text: launch.text,
      context: launch.context,
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      promptFeature: launch.promptFeature,
      onBeforeSend: () => {
        draft = ''
      },
      onSessionCreated: (created) => {
        store.getState().promoteDraftChatContext(created.id)
      },
      onRestore: (restoredText) => {
        draft = restoredText
      },
      onError: () => {},
    })

    expect(sentOk).toBe(true)
    expect(draft).toBe('')
    expect(sentPayloads[0]).toEqual([commitItem, branchItem])
    expect(store.getState().activeChatSessionId).toBe('s-launch')
    expect(store.getState().sentChatContextKeys).toEqual([gitContextKey(commitItem), gitContextKey(branchItem)])
    expect(renderBar(store)).toBe('')
    expect(transcript.items[0]).toMatchObject({
      kind: 'user',
      attachments: [{ kind: 'commit' }, { kind: 'branch' }],
    })

    // Follow-up manual send in the launched session excludes already-delivered launch pins.
    await sendManualChatMessage({
      store,
      chatApi: successApi,
      repoPath: '/repo',
      text: 'Follow up',
      fileAttachments: [],
      targetSessionId: 's-launch',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {},
      onSessionCreated: () => {},
      onRestore: () => {},
      onError: () => {},
    })
    expect(sentPayloads[1]).toEqual([])

    // Failed auto-send (prompt rejection) restores draft text and bar chips.
    const failStore = makeStore()
    failStore.getState().startAgentChat({
      text: 'Explain file',
      context: [fileItem],
      autoSend: true,
    })
    const failLaunch = failStore.getState().chatLaunchRequest!
    let failDraft = failLaunch.text
    const failApi: ChatDeliveryApi = {
      create: vi.fn(async () => makeSessionInfo('s-fail')),
      prompt: vi.fn(async () => {
        throw new Error('prompt failed')
      }),
    }

    const failedOk = await sendLaunchChatRequest({
      store: failStore,
      chatApi: failApi,
      repoPath: '/repo',
      text: failLaunch.text,
      context: failLaunch.context,
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => {
        failDraft = ''
      },
      onSessionCreated: (created) => {
        failStore.getState().promoteDraftChatContext(created.id)
      },
      onRestore: (restoredText) => {
        failDraft = restoredText
      },
      onError: () => {},
    })

    expect(failedOk).toBe(false)
    expect(failDraft).toBe('Explain file')
    expect(failStore.getState().sentChatContextKeys).toEqual([])
    expect(renderBar(failStore)).toContain(gitContextLabel(fileItem))
  })

  it('REQ-7: bar hides when empty or all delivered, counts only undelivered items, and Clear / remove act on undelivered items only', () => {
    const store = makeStore()
    store.getState().setActiveChatSession('s1')

    // Empty -> hidden.
    expect(renderBar(store)).toBe('')

    // All delivered -> hidden.
    store.getState().addChatContext(commitItem)
    store.getState().markChatContextSent([gitContextKey(commitItem)])
    expect(renderBar(store)).toBe('')

    // 1 delivered + 1 undelivered -> count 1, Clear hidden, only undelivered chip rendered.
    store.getState().addChatContext(branchItem)
    const oneUnsentHtml = renderBar(store)
    expect(oneUnsentHtml).toContain('og-chat__context-count">1<')
    expect(oneUnsentHtml).not.toContain('data-testid="chat-context-clear"')
    expect(oneUnsentHtml).toContain(gitContextLabel(branchItem))
    expect(oneUnsentHtml).not.toContain(gitContextLabel(commitItem))

    // 1 delivered + 2 undelivered -> count 2, Clear visible.
    store.getState().addChatContext(fileItem)
    const twoUnsentHtml = renderBar(store)
    expect(twoUnsentHtml).toContain('og-chat__context-count">2<')
    expect(twoUnsentHtml).toContain('data-testid="chat-context-clear"')

    // Removing an undelivered item leaves delivered items and marks untouched.
    store.getState().removeChatContext(gitContextKey(branchItem))
    expect(store.getState().sentChatContextKeys).toEqual([gitContextKey(commitItem)])
    expect(store.getState().chatContext).toEqual([commitItem, fileItem])

    // Re-add branchItem then invoke clearUnsentChatContext -> removes only undelivered items.
    store.getState().addChatContext(branchItem)
    store.getState().clearUnsentChatContext()
    expect(renderBar(store)).toBe('')
    expect(store.getState().sentChatContextKeys).toEqual([gitContextKey(commitItem)])
    expect(store.getState().chatContext).toEqual([commitItem])
    expect(store.getState().chatContextBySession.s1).toEqual({
      items: [commitItem],
      sentKeys: [gitContextKey(commitItem)],
    })
  })

  it('REQ-10: labels the section "Attachments" and uses the paperclip icon instead of a pin', () => {
    const store = makeStore()
    store.getState().addChatContext(commitItem)

    const html = renderBar(store)
    expect(html).toContain('aria-label="Attachments"')
    expect(html).toContain('Attachments')
    expect(html).not.toContain('aria-label="Chat context"')
    expect(html).not.toContain('>Context<')
    expect(html).toContain('lucide-paperclip')
    expect(html).not.toContain('lucide-pin')
  })

  it('REQ-8: switching sessions restores that session’s undelivered pins while delivered items stay gone per session', () => {
    const store = makeStore()

    // Session 1: commitItem delivered, branchItem undelivered.
    store.getState().setActiveChatSession('session-1')
    store.getState().addChatContext([commitItem, branchItem])
    store.getState().markChatContextSent([gitContextKey(commitItem)])

    // Session 2: commitItem pinned fresh (undelivered in session-2).
    store.getState().setActiveChatSession('session-2')
    expect(renderBar(store)).toBe('')
    store.getState().addChatContext(commitItem)
    expect(renderBar(store)).toContain(gitContextLabel(commitItem))

    // Switching back to session-1 shows only branchItem; commitItem never reappears there.
    store.getState().setActiveChatSession('session-1')
    const s1Html = renderBar(store)
    expect(s1Html).toContain(gitContextLabel(branchItem))
    expect(s1Html).not.toContain(gitContextLabel(commitItem))

    // Switching back to session-2 still has commitItem undelivered.
    store.getState().setActiveChatSession('session-2')
    expect(renderBar(store)).toContain(gitContextLabel(commitItem))
  })

  it('REQ-9: adopting a session with an empty transcript clears its delivered marks so pins ride the first real message', () => {
    const store = makeStore()
    store.getState().setActiveChatSession('empty-session')
    store.getState().addChatContext(commitItem)
    store.getState().markChatContextSent([gitContextKey(commitItem)])
    expect(renderBar(store)).toBe('')

    // Non-empty transcript preserves delivered marks.
    clearDeliveredContextIfEmpty(store, 2, true)
    expect(store.getState().sentChatContextKeys).toEqual([gitContextKey(commitItem)])
    expect(renderBar(store)).toBe('')

    // Empty transcript with clearEmptySent=false preserves delivered marks (used during create-then-prompt).
    clearDeliveredContextIfEmpty(store, 0, false)
    expect(store.getState().sentChatContextKeys).toEqual([gitContextKey(commitItem)])

    // Empty transcript with clearEmptySent=true clears delivered marks so pins reappear in the bar.
    clearDeliveredContextIfEmpty(store, 0, true)
    expect(store.getState().sentChatContextKeys).toEqual([])
    expect(renderBar(store)).toContain(gitContextLabel(commitItem))
  })
})
