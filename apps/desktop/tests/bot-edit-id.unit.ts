/**
 * Unit tests for #213: read-only canonical Bot ID row + Copy action in
 * Edit bot and Edit sub-bot dialogs (Desktop and Remote Web).
 */
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotSummary } from '../src/shared/bots'
import type { RemoteWebBotSummary } from '../src/shared/remoteWeb'
import type { DialogOptions } from '@renderer/ui/dialogs'

const {
  writeClipboardTextMock,
  toastMock,
  promptMock,
  updateBotMock,
  createBotMock,
  setBotAvatarImageMock,
  removeBotAvatarImageMock,
  hydrateMcpMock,
  botsStateRef,
} = vi.hoisted(() => ({
  writeClipboardTextMock: vi.fn<(text: string) => Promise<void>>(),
  toastMock: vi.fn<(tone: 'info' | 'success' | 'error', title: string, detail?: string) => void>(),
  promptMock: vi.fn<(options: DialogOptions<unknown>) => Promise<unknown>>(),
  updateBotMock: vi.fn<(botId: string, data: Record<string, unknown>) => Promise<BotSummary>>(),
  createBotMock: vi.fn<(data: Record<string, unknown>) => Promise<BotSummary>>(),
  setBotAvatarImageMock: vi.fn(),
  removeBotAvatarImageMock: vi.fn(),
  hydrateMcpMock: vi.fn(async () => undefined),
  botsStateRef: {
    current: {
      bots: [] as BotSummary[],
      groups: [] as Array<{ id: string; name: string; position: number; collapsed: boolean; createdAt: number; updatedAt: number }>,
      models: [],
      defaultModel: null,
      cliHarnesses: [],
    },
  },
}))

vi.mock('@renderer/api/client', () => ({
  api: {},
  errorMessage: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
}))

vi.mock('@renderer/util/clipboard', () => ({
  writeClipboardText: writeClipboardTextMock,
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: toastMock,
}))

vi.mock('@renderer/ui/prompt', () => ({
  prompt: promptMock,
}))

vi.mock('@renderer/ui/confirm', () => ({
  confirm: vi.fn(async () => false),
}))

vi.mock('@renderer/state/botStore', () => ({
  useBots: {
    getState: () => ({
      ...botsStateRef.current,
      updateBot: updateBotMock,
      createBot: createBotMock,
      setBotAvatarImage: setBotAvatarImageMock,
      removeBotAvatarImage: removeBotAvatarImageMock,
    }),
  },
}))

vi.mock('@renderer/state/mcpStore', () => ({
  useMcp: {
    getState: () => ({
      servers: [],
      hydrate: hydrateMcpMock,
    }),
  },
}))

const { BotIdField, copyBotIdValue } = await import('@renderer/components/bots/BotIdField')
const { openCreateBotDialog, openEditBotDialog } = await import('@renderer/components/bots/botDialogs')
const { BotFormDialog } = await import('../src/remote-web/src/components/Dialogs')
const { BotRowActionMenu } = await import('../src/remote-web/src/components/BotRowActionMenu')

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: 'bot-17cc4f4571',
    name: 'Reviewer Bot',
    parentBotId: null,
    groupId: null,
    about: 'Reviews code carefully.',
    backend: 'pi',
    cliHarnessId: null,
    cliModel: null,
    cliReasoningEffort: null,
    model: null,
    resolvedModel: null,
    reasoningEffort: null,
    settings: { showThinkingAndTools: false },
    mcpServers: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    homeDir: '/tmp/profile/bots/bot-17cc4f4571',
    piSessionFile: null,
    greeted: false,
    busy: false,
    compacting: false,
    waitingApproval: false,
    queuedCount: 0,
    ...overrides,
  }
}

function toRemoteSummary(bot: BotSummary): RemoteWebBotSummary {
  const { homeDir: _omitted, ...rest } = bot
  return { ...rest, hasSession: false }
}

beforeEach(() => {
  vi.clearAllMocks()
  writeClipboardTextMock.mockResolvedValue(undefined)
  promptMock.mockResolvedValue(null)
  botsStateRef.current = {
    bots: [],
    groups: [],
    models: [],
    defaultModel: null,
    cliHarnesses: [],
  }
})

describe('Desktop BotIdField & copyBotIdValue (#213)', () => {
  it('renders a strictly read-only Bot ID row with an accessible Copy button for legacy and coolname IDs', () => {
    for (const id of ['bot-17cc4f4571', 'mottled-crab']) {
      const html = renderToStaticMarkup(createElement(BotIdField, { botId: id }))
      expect(html).toContain('data-testid="bot-edit-id-row"')
      expect(html).toContain('Bot ID')
      expect(html).toContain(`data-testid="bot-edit-id-value"`)
      expect(html).toContain(`>${id}</code>`)
      expect(html).toContain('data-testid="bot-edit-id-copy"')
      expect(html).toContain('aria-label="Copy bot ID"')
      expect(html).toContain('type="button"')
      expect(html).toContain('renaming the bot does not change it')
      // Must remain strictly read-only: no input, textarea, contenteditable, or inline styles.
      expect(html).not.toContain('<input')
      expect(html).not.toContain('<textarea')
      expect(html).not.toContain('contenteditable')
      expect(html).not.toContain('style=')
    }
  })

  it('copies the exact canonical ID and reports success toast, or error toast on clipboard failure', async () => {
    const ok = await copyBotIdValue('bot-17cc4f4571')
    expect(ok).toBe(true)
    expect(writeClipboardTextMock).toHaveBeenCalledTimes(1)
    expect(writeClipboardTextMock).toHaveBeenCalledWith('bot-17cc4f4571')
    expect(toastMock).toHaveBeenCalledWith('success', 'Bot ID copied')

    vi.clearAllMocks()
    writeClipboardTextMock.mockRejectedValueOnce(new Error('Clipboard blocked'))
    const failed = await copyBotIdValue('mottled-crab')
    expect(failed).toBe(false)
    expect(writeClipboardTextMock).toHaveBeenCalledWith('mottled-crab')
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not copy bot ID', 'Clipboard blocked')
  })
})

describe('Desktop openEditBotDialog / openCreateBotDialog (#213)', () => {
  it('shows the read-only Bot ID beneath Name in Edit bot and preserves save without submitting or mutating ID', async () => {
    const bot = makeBot({ id: 'bot-17cc4f4571', name: 'Original Bot', about: 'Original about.' })
    botsStateRef.current.bots = [bot]
    updateBotMock.mockResolvedValue({ ...bot, name: 'Renamed Bot', about: 'Updated about.' })

    let capturedDialog: DialogOptions<unknown> | null = null
    promptMock.mockImplementationOnce(async (options) => {
      capturedDialog = options
      if (!options.onSubmit) return null
      return await options.onSubmit({ name: 'Renamed Bot', about: 'Updated about.' })
    })

    const saved = await openEditBotDialog(bot)
    expect(saved?.id).toBe('bot-17cc4f4571')
    expect(capturedDialog).not.toBeNull()
    expect(capturedDialog!.title).toBe('Edit bot')
    expect(capturedDialog!.fields?.map((f) => f.name)).toEqual(['name', 'about', 'instructions'])

    const nameField = capturedDialog!.fields![0]
    expect(nameField.type).toBe('text')
    if (nameField.type !== 'text') throw new Error('expected text field')
    expect(nameField.after).toBeTruthy()
    const renderedAfter = renderToStaticMarkup(nameField.after as ReactElement)
    expect(renderedAfter).toContain('data-testid="bot-edit-id-row"')
    expect(renderedAfter).toContain('>bot-17cc4f4571</code>')
    expect(renderedAfter).not.toContain('Original Bot')
    expect(renderedAfter).not.toContain('/tmp/profile/bots/')
    expect(renderedAfter).not.toContain('@original-bot')

    expect(updateBotMock).toHaveBeenCalledTimes(1)
    const [targetId, payload] = updateBotMock.mock.calls[0]
    expect(targetId).toBe('bot-17cc4f4571')
    expect(payload).toMatchObject({
      name: 'Renamed Bot',
      about: 'Updated about.',
    })
    expect('id' in payload).toBe(false)
    expect('botId' in payload).toBe(false)
  })

  it('shows the sub-bot canonical ID (not parent ID) in Edit sub-bot and preserves save', async () => {
    const parent = makeBot({ id: 'channel-lead-id', name: 'Channel Lead' })
    const sub = makeBot({
      id: 'mottled-crab',
      name: 'Worker Sub',
      parentBotId: parent.id,
      homeDir: '/tmp/profile/bots/mottled-crab',
    })
    botsStateRef.current.bots = [parent, sub]
    updateBotMock.mockResolvedValue({ ...sub, name: 'Worker Sub Renamed' })

    let capturedDialog: DialogOptions<unknown> | null = null
    promptMock.mockImplementationOnce(async (options) => {
      capturedDialog = options
      if (!options.onSubmit) return null
      return await options.onSubmit({ name: 'Worker Sub Renamed', about: sub.about })
    })

    const saved = await openEditBotDialog(sub)
    expect(saved?.id).toBe('mottled-crab')
    expect(capturedDialog!.title).toBe('Edit team member')
    expect(capturedDialog!.fields?.map((f) => f.name)).toEqual(['name', 'about', 'instructions'])

    const nameField = capturedDialog!.fields![0]
    expect(nameField.type).toBe('text')
    if (nameField.type !== 'text') throw new Error('expected text field')
    const renderedAfter = renderToStaticMarkup(nameField.after as ReactElement)
    expect(renderedAfter).toContain('>mottled-crab</code>')
    expect(renderedAfter).not.toContain('channel-lead-id')

    const [targetId, payload] = updateBotMock.mock.calls[0]
    expect(targetId).toBe('mottled-crab')
    expect(payload).toMatchObject({ name: 'Worker Sub Renamed' })
    expect('id' in payload).toBe(false)
  })

  it('does not render a Bot ID row in New bot', async () => {
    let capturedDialog: DialogOptions<unknown> | null = null
    promptMock.mockImplementationOnce(async (options) => {
      capturedDialog = options
      return null
    })

    await openCreateBotDialog()
    expect(capturedDialog!.title).toBe('New bot')
    const nameField = capturedDialog!.fields![0]
    expect('after' in nameField ? nameField.after : undefined).toBeUndefined()
  })
})

describe('Remote Web BotFormDialog & menu scope (#213)', () => {
  it('shows read-only Bot ID with Copy button beneath Name in Edit bot and Edit sub-bot, and omits it in New bot', () => {
    const parent = toRemoteSummary(makeBot({ id: 'bot-17cc4f4571', name: 'Lead Bot' }))
    const sub = toRemoteSummary(makeBot({ id: 'mottled-crab', name: 'Sub Bot', parentBotId: parent.id }))

    const editTopHtml = renderToStaticMarkup(
      createElement(BotFormDialog, {
        bot: parent,
        existingBots: [parent, sub],
        models: [],
        defaultModel: null,
        mcpServers: [],
        onClose: () => {},
        onCreate: async () => parent,
        onUpdate: async () => parent,
        onUploadAvatarImage: async () => parent,
        onRemoveAvatarImage: async () => parent,
      }),
    )
    expect(editTopHtml).toContain('aria-label="Edit bot"')
    expect(editTopHtml).toContain('data-testid="bot-edit-id-row"')
    expect(editTopHtml).toContain('>bot-17cc4f4571</code>')
    expect(editTopHtml).toContain('data-testid="bot-edit-id-copy"')
    expect(editTopHtml).toContain('aria-label="Copy bot ID"')
    expect(editTopHtml).not.toContain('style=')
    // Bot ID appears beneath Name and above About.
    expect(editTopHtml.indexOf('data-testid="bot-dialog-name"')).toBeLessThan(
      editTopHtml.indexOf('data-testid="bot-edit-id-row"'),
    )
    expect(editTopHtml.indexOf('data-testid="bot-edit-id-row"')).toBeLessThan(
      editTopHtml.indexOf('data-testid="bot-dialog-about"'),
    )

    const editSubHtml = renderToStaticMarkup(
      createElement(BotFormDialog, {
        bot: sub,
        existingBots: [parent, sub],
        models: [],
        defaultModel: null,
        mcpServers: [],
        onClose: () => {},
        onCreate: async () => sub,
        onUpdate: async () => sub,
        onUploadAvatarImage: async () => sub,
        onRemoveAvatarImage: async () => sub,
      }),
    )
    expect(editSubHtml).toContain('aria-label="Edit team member"')
    expect(editSubHtml).toContain('data-testid="bot-edit-id-row"')
    expect(editSubHtml).toContain('>mottled-crab</code>')
    expect(editSubHtml).toContain('data-testid="bot-edit-id-copy"')

    const createHtml = renderToStaticMarkup(
      createElement(BotFormDialog, {
        bot: null,
        existingBots: [parent],
        models: [],
        defaultModel: null,
        mcpServers: [],
        onClose: () => {},
        onCreate: async () => parent,
        onUpdate: async () => parent,
        onUploadAvatarImage: async () => parent,
        onRemoveAvatarImage: async () => parent,
      }),
    )
    expect(createHtml).toContain('aria-label="New bot"')
    expect(createHtml).not.toContain('data-testid="bot-edit-id-row"')
    expect(createHtml).not.toContain('data-testid="bot-edit-id-copy"')
  })

  it('does not add a Copy bot ID item to the bot overflow menu', () => {
    const bot = toRemoteSummary(makeBot({ id: 'bot-17cc4f4571', name: 'Lead Bot' }))
    const menuHtml = renderToStaticMarkup(
      createElement(BotRowActionMenu, {
        bot,
        degraded: false,
        onOpenChat: () => {},
        onOpenTeam: () => {},
        onOpenMembers: () => {},
        onMarkRead: () => {},
        onTogglePin: () => {},
        onMoveToSection: () => {},
        onEdit: () => {},
        onNewConversation: () => {},
        onDelete: () => {},
        onClose: () => {},
      }),
    )
    expect(menuHtml).toContain('Edit bot…')
    expect(menuHtml).not.toMatch(/Copy bot ID/i)
  })
})
