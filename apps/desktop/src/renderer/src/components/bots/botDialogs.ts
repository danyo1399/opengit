/**
 * Modal dialogs for creating, editing, and deleting profile-scoped Bots.
 */
import { createElement } from 'react'
import { BotMessageSquare, Minimize2 } from 'lucide-react'
import type { AgentModelInfo } from '@shared/agentChat'
import {
  botNameError,
  buildNewConversationConfirmationCopy,
  listTeamMembers,
  pickNextBotAvatarDefaults,
  validateCliBotModel,
  validateCliBotReasoningEffort,
  validateTeamMemberNameUniqueness,
  type BotAttachmentRecord,
  type BotBackendKind,
  type BotGroup,
  type BotKnowledgeItem,
  type BotSummary,
} from '@shared/bots'
import {
  type BotCliAgentTemplateAssignmentItem,
  type CliAgentTemplateBotAssignmentState,
} from '@shared/cliAgentTemplates'
import {
  validateBotInstructions,
  type BotTemplateAssignmentItem,
  type BotTemplateBotAssignmentState,
  type BotTemplateSummary,
} from '@shared/botTemplates'
import { modelRefKey, parseModelRefKey } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { useMcp } from '@renderer/state/mcpStore'
import { toast } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { BotAppearancePicker, type BotAppearanceDraft } from './BotAppearancePicker'
import { BotAdminAccessSection } from './BotAdminAccessSection'
import { BotBackendSection } from './BotBackendSection'
import { BotCliAgentTemplatesSection } from './BotCliAgentTemplatesSection'
import {
  BotTemplatePrefillPicker,
  BotTemplateProvenanceCard,
  BotTemplatesAssignmentSection,
} from './BotTemplatesSection'
import { BotIdField } from './BotIdField'

function buildModelOptions(
  models: readonly AgentModelInfo[],
  defaultModel: AgentModelInfo | null,
  currentOverride?: { provider: string; id: string } | null,
): { value: string; label: string }[] {
  const options: { value: string; label: string }[] = [
    {
      value: '',
      label: defaultModel ? `App default (${defaultModel.name})` : 'App default',
    },
  ]
  const seen = new Set<string>()
  for (const model of models) {
    const key = modelRefKey(model)
    if (seen.has(key)) continue
    seen.add(key)
    const providerLabel = model.providerName || model.provider
    options.push({ value: key, label: `${providerLabel} — ${model.name}` })
  }
  if (currentOverride) {
    const key = modelRefKey(currentOverride)
    if (!seen.has(key)) {
      options.push({ value: key, label: `${currentOverride.provider}/${currentOverride.id} (unavailable)` })
    }
  }
  return options
}

function parseSelectedMcpServers(raw: unknown, fallback: readonly string[]): string[] {
  if (typeof raw !== 'string') return [...fallback]
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [...fallback]
  } catch {
    return [...fallback]
  }
}

/** Open the "New bot" dialog and create the bot when submitted. */
export async function openCreateBotDialog(): Promise<BotSummary | null> {
  const { bots, models, defaultModel, cliHarnesses, createBot, setBotAvatarImage } = useBots.getState()
  await useMcp.getState().hydrate().catch(() => null)
  const mcpServersList = useMcp.getState().servers
  const defaultSelected = mcpServersList
    .filter((server) => server.enabled && server.defaultForNewBots)
    .map((server) => server.name)
  const [templateItems, botTemplatesList, botTemplateItems] = await Promise.all([
    api.cliAgentTemplates?.listBotAssignments?.(null).catch(() => [] as BotCliAgentTemplateAssignmentItem[]) ??
      Promise.resolve([] as BotCliAgentTemplateAssignmentItem[]),
    api.botTemplates?.list?.().catch(() => [] as BotTemplateSummary[]) ?? Promise.resolve([] as BotTemplateSummary[]),
    api.botTemplates?.listBotAssignments?.(null).catch(() => [] as BotTemplateAssignmentItem[]) ??
      Promise.resolve([] as BotTemplateAssignmentItem[]),
  ])
  const templateOverrides: Record<string, CliAgentTemplateBotAssignmentState> = {}
  for (const item of templateItems) {
    templateOverrides[item.templateId] = 'inherit'
  }
  const botTemplateOverrides: Record<string, BotTemplateBotAssignmentState> = {}
  for (const item of botTemplateItems) {
    botTemplateOverrides[item.templateId] = 'inherit'
  }
  let templateRev = 0
  let selectedPrefillTemplateId = ''

  const suggested = pickNextBotAvatarDefaults(bots)
  let appearanceDraft: BotAppearanceDraft = {
    mode: 'emoji',
    avatarColor: suggested.avatarColor,
    avatarEmoji: suggested.avatarEmoji,
    existingImageVersion: null,
    removeExistingImage: false,
    pendingImageFile: null,
    emojiError: null,
    imageError: null,
  }
  let appearanceRev = 0
  const piModelOptions = buildModelOptions(models, defaultModel)

  return prompt<BotSummary>({
    title: 'New bot',
    description: 'Create a persistent AI assistant with its own home folder in this profile.',
    icon: BotMessageSquare,
    width: 'md',
    body: (form) => {
      // Read revision values so DialogForm re-renders when appearance or prefill state updates.
      void form.values._appearanceRev
      void form.values._templateRev
      return createElement(
        'div',
        { className: 'og-bot-dialog-sections' },
        createElement(BotTemplatePrefillPicker, {
          templates: botTemplatesList,
          selectedTemplateId: selectedPrefillTemplateId,
          onSelect: (tplId) => {
            selectedPrefillTemplateId = tplId
            const tpl = botTemplatesList.find((t) => t.id === tplId) ?? null
            if (tpl) {
              form.setValue('backend', tpl.backend)
              if (tpl.backend === 'cli-agent') {
                form.setValue('cliModel', tpl.cliModel ?? '')
                form.setValue('cliReasoningEffort', tpl.cliReasoningEffort ?? '')
                form.setValue('model', '')
                form.setValue('mcpServers', JSON.stringify([]))
              } else {
                form.setValue('model', tpl.model ? modelRefKey(tpl.model) : '')
                form.setValue('cliModel', '')
                form.setValue('cliReasoningEffort', '')
                form.setValue('mcpServers', JSON.stringify(tpl.mcpServers))
              }
              form.setValue('instructions', tpl.instructions ?? '')
            }
            templateRev++
            form.setValue('_templateRev', String(templateRev))
          },
        }),
        createElement(BotAppearancePicker, {
          botId: 'new-bot-preview',
          botName: String(form.values.name ?? ''),
          draft: appearanceDraft,
          onChange: (next) => {
            appearanceDraft = next
            appearanceRev++
            form.setValue('_appearanceRev', String(appearanceRev))
          },
        }),
      )
    },
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        placeholder: 'e.g. Reviewer, Docs Helper',
        autoFocus: true,
        validate: botNameError,
      },
      {
        name: 'about',
        type: 'textarea',
        label: 'About',
        rows: 4,
        placeholder: 'Describe this bot — role, expertise, how it should respond (Markdown)…',
        hint: 'About is saved in SQLite and written to the bot’s generated AGENTS.md file.',
      },
      {
        name: 'instructions',
        type: 'textarea',
        label: 'Instructions (optional)',
        rows: 4,
        placeholder: 'Behavior instructions rendered under ## Instructions in AGENTS.md…',
        hint: 'Editable behavior instructions kept separate from About (UTF-8, max 32 KiB).',
        validate: (val) => {
          const check = validateBotInstructions(val)
          return check.ok ? undefined : check.error
        },
      },
    ],
    after: (form) => {
      void form.values._templateRev
      const backend: BotBackendKind = form.values.backend === 'cli-agent' ? 'cli-agent' : 'pi'
      const selected = parseSelectedMcpServers(form.values.mcpServers, defaultSelected)
      return createElement(
        'div',
        { className: 'og-bot-dialog-sections' },
        createElement(BotBackendSection, {
          mode: 'create',
          backend,
          harnessId: backend === 'cli-agent' ? 'antigravity' : null,
          cliModel: String(form.values.cliModel ?? ''),
          cliReasoningEffort: String(form.values.cliReasoningEffort ?? ''),
          piModelValue: String(form.values.model ?? ''),
          piModelOptions,
          cliHarnesses,
          mcpServers: mcpServersList,
          selectedMcpServers: selected,
          onBackendChange: (next) => form.setValue('backend', next),
          onCliModelChange: (next) => form.setValue('cliModel', next),
          onCliReasoningEffortChange: (next) => form.setValue('cliReasoningEffort', next),
          onPiModelChange: (next) => form.setValue('model', next),
          onMcpServersChange: (next) => form.setValue('mcpServers', JSON.stringify(next)),
        }),
        createElement(BotTemplatesAssignmentSection, {
          items: botTemplateItems,
          overrides: botTemplateOverrides,
          onChange: (templateId, mode) => {
            botTemplateOverrides[templateId] = mode
            templateRev++
            form.setValue('_templateRev', String(templateRev))
          },
        }),
        createElement(BotCliAgentTemplatesSection, {
          items: templateItems,
          overrides: templateOverrides,
          onChange: (templateId, mode) => {
            templateOverrides[templateId] = mode
            templateRev++
            form.setValue('_templateRev', String(templateRev))
          },
        }),
      )
    },
    validate: (values) => {
      if (appearanceDraft.emojiError) return appearanceDraft.emojiError
      if (appearanceDraft.imageError) return appearanceDraft.imageError
      const instrCheck = validateBotInstructions(String(values.instructions ?? ''))
      if (!instrCheck.ok) return instrCheck.error
      if (values.backend === 'cli-agent') {
        const modelCheck = validateCliBotModel(String(values.cliModel ?? ''))
        if (!modelCheck.ok) return modelCheck.error
        const effortCheck = validateCliBotReasoningEffort(String(values.cliReasoningEffort ?? ''), 'antigravity')
        if (!effortCheck.ok) return effortCheck.error
      }
      return undefined
    },
    submitLabel: 'Create bot',
    onSubmit: async (values) => {
      const backend: BotBackendKind = values.backend === 'cli-agent' ? 'cli-agent' : 'pi'
      const modelValue = String(values.model ?? '')
      const selectedMcp = parseSelectedMcpServers(values.mcpServers, defaultSelected)
      const prefillTpl = selectedPrefillTemplateId
        ? (botTemplatesList.find((t) => t.id === selectedPrefillTemplateId) ?? null)
        : null
      const instrCheck = validateBotInstructions(String(values.instructions ?? ''))
      const instructions = instrCheck.ok ? instrCheck.value : null

      const created = await createBot({
        name: String(values.name ?? '').trim(),
        about: String(values.about ?? ''),
        ...(instructions !== null ? { instructions } : {}),
        backend,
        ...(backend === 'cli-agent'
          ? {
              harnessId: 'antigravity',
              cliModel: String(values.cliModel ?? '').trim() || null,
              cliReasoningEffort: String(values.cliReasoningEffort ?? '').trim() || null,
            }
          : {
              model: modelValue ? parseModelRefKey(modelValue) : null,
              ...(prefillTpl && prefillTpl.backend === 'pi' && prefillTpl.reasoningEffort
                ? { reasoningEffort: prefillTpl.reasoningEffort }
                : {}),
              mcpServers: selectedMcp,
            }),
        ...(prefillTpl
          ? {
              librarySkillIds: [...prefillTpl.librarySkillIds],
              localSkills: prefillTpl.localSkills.map((s) => ({ ...s })),
              rules: [...prefillTpl.rules],
              routines: prefillTpl.routines.map((r) => ({
                name: r.name,
                instructions: r.instructions,
                schedule: { kind: 'cron' as const, expression: r.schedule.expression },
                enabled: r.enabled,
              })),
              templateProvenance: {
                templateId: prefillTpl.id,
                templateRevision: prefillTpl.currentRevision,
              },
            }
          : {}),
        avatarColor: appearanceDraft.avatarColor,
        avatarEmoji: appearanceDraft.avatarEmoji,
      })

      const nonInheritOverrides = Object.entries(templateOverrides)
        .filter(([, mode]) => mode !== 'inherit')
        .map(([templateId, mode]) => ({ templateId, mode }))
      if (nonInheritOverrides.length > 0 && api.cliAgentTemplates?.setBotOverrides) {
        try {
          await api.cliAgentTemplates.setBotOverrides(created.id, nonInheritOverrides)
        } catch (cause) {
          toast('error', 'CLI template assignments could not be saved', errorMessage(cause))
        }
      }

      const nonInheritBotOverrides = Object.entries(botTemplateOverrides)
        .filter(([, mode]) => mode !== 'inherit')
        .map(([templateId, mode]) => ({ templateId, mode }))
      if (nonInheritBotOverrides.length > 0 && api.botTemplates?.setBotOverrides) {
        try {
          await api.botTemplates.setBotOverrides(created.id, nonInheritBotOverrides)
        } catch (cause) {
          toast('error', 'Bot template assignments could not be saved', errorMessage(cause))
        }
      }

      if (appearanceDraft.mode === 'image' && appearanceDraft.pendingImageFile) {
        try {
          const bytes = new Uint8Array(await appearanceDraft.pendingImageFile.arrayBuffer())
          return await setBotAvatarImage(created.id, {
            bytes,
            mimeType: appearanceDraft.pendingImageFile.type || undefined,
            fileName: appearanceDraft.pendingImageFile.name || undefined,
          })
        } catch (cause) {
          toast(
            'error',
            'Avatar image could not be uploaded',
            `${errorMessage(cause)} "${created.name}" was created with its emoji avatar instead.`,
          )
          return created
        }
      }
      return created
    },
  })
}

/** Open the "Edit bot" dialog to update name, about, appearance, model/CLI config, or MCP servers. */
export async function openEditBotDialog(bot: BotSummary): Promise<BotSummary | null> {
  const {
    bots,
    groups,
    models,
    defaultModel,
    cliHarnesses,
    updateBot,
    setBotAdminAccess,
    setBotAvatarImage,
    removeBotAvatarImage,
  } = useBots.getState()
  const isSubBot = bot.parentBotId !== null
  const parentBot = isSubBot ? (bots.find((candidate) => candidate.id === bot.parentBotId) ?? null) : null
  const parentBotName = isSubBot ? (parentBot?.name ?? bot.parentBotId) : null
  const inheritedSectionName =
    isSubBot && parentBot?.groupId
      ? (groups.find((group) => group.id === parentBot.groupId)?.name ?? null)
      : null
  await useMcp.getState().hydrate().catch(() => null)
  const mcpServersList = useMcp.getState().servers
  const initialSelected = [...(bot.mcpServers ?? [])]
  const [templateItems, botTemplateItems] = await Promise.all([
    api.cliAgentTemplates?.listBotAssignments?.(bot.id).catch(() => [] as BotCliAgentTemplateAssignmentItem[]) ??
      Promise.resolve([] as BotCliAgentTemplateAssignmentItem[]),
    api.botTemplates?.listBotAssignments?.(bot.id).catch(() => [] as BotTemplateAssignmentItem[]) ??
      Promise.resolve([] as BotTemplateAssignmentItem[]),
  ])
  const initialTemplateOverrides: Record<string, CliAgentTemplateBotAssignmentState> = {}
  const templateOverrides: Record<string, CliAgentTemplateBotAssignmentState> = {}
  for (const item of templateItems) {
    initialTemplateOverrides[item.templateId] = item.mode
    templateOverrides[item.templateId] = item.mode
  }
  const initialBotTemplateOverrides: Record<string, BotTemplateBotAssignmentState> = {}
  const botTemplateOverrides: Record<string, BotTemplateBotAssignmentState> = {}
  for (const item of botTemplateItems) {
    initialBotTemplateOverrides[item.templateId] = item.mode
    botTemplateOverrides[item.templateId] = item.mode
  }
  let templateRev = 0
  const isCli = bot.backend === 'cli-agent'
  const piModelOptions = buildModelOptions(models, defaultModel, bot.model)
  const initialPiModel = bot.model ? modelRefKey(bot.model) : ''
  const initialCliModel = bot.cliModel ?? ''
  const initialCliEffort = bot.cliReasoningEffort ?? ''

  const hadExistingImage = bot.avatarKind === 'image' && Boolean(bot.avatarImageVersion)
  let appearanceDraft: BotAppearanceDraft = {
    mode: hadExistingImage ? 'image' : 'emoji',
    avatarColor: bot.avatarColor,
    avatarEmoji: bot.avatarEmoji,
    existingImageVersion: hadExistingImage ? bot.avatarImageVersion : null,
    removeExistingImage: false,
    pendingImageFile: null,
    emojiError: null,
    imageError: null,
  }
  let appearanceRev = 0
  const initialAdminAccess = Boolean(bot.adminAccess)
  let adminAccessDraft = initialAdminAccess
  let adminRev = 0

  return prompt<BotSummary>({
    title: isSubBot ? 'Edit team member' : 'Edit bot',
    description: 'Updates are saved to SQLite and rewrite the bot’s generated AGENTS.md file.',
    icon: BotMessageSquare,
    width: 'md',
    body: (form) => {
      void form.values._appearanceRev
      return createElement(
        'div',
        { className: 'og-bot-dialog-sections' },
        bot.templateProvenance
          ? createElement(BotTemplateProvenanceCard, { provenance: bot.templateProvenance })
          : null,
        createElement(BotAppearancePicker, {
          botId: bot.id,
          botName: String(form.values.name ?? bot.name),
          busy: bot.busy,
          waitingApproval: bot.waitingApproval,
          draft: appearanceDraft,
          onChange: (next) => {
            appearanceDraft = next
            appearanceRev++
            form.setValue('_appearanceRev', String(appearanceRev))
          },
        }),
      )
    },
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        value: bot.name,
        autoFocus: true,
        selectOnFocus: true,
        validate: (val) => {
          const trimmed = val.trim()
          if (trimmed === bot.name.trim()) return undefined
          const basicErr = botNameError(trimmed)
          if (basicErr) return basicErr
          const teamId = bot.parentBotId ?? bot.id
          const uniqueness = validateTeamMemberNameUniqueness({
            name: trimmed,
            teamMembers: listTeamMembers(teamId, bots),
            excludeBotId: bot.id,
          })
          return uniqueness.ok ? undefined : uniqueness.reason
        },
        after: createElement(BotIdField, { botId: bot.id }),
      },
      {
        name: 'about',
        type: 'textarea',
        label: 'About',
        value: bot.about,
        rows: 5,
        placeholder: 'Describe this bot — role, expertise, how it should respond (Markdown)…',
      },
      {
        name: 'instructions',
        type: 'textarea',
        label: 'Instructions',
        value: bot.instructions ?? '',
        rows: 4,
        placeholder: 'Optional behavior instructions rendered under ## Instructions in AGENTS.md…',
        hint: 'Editable behavior instructions (UTF-8, max 32 KiB). Changes refresh AGENTS.md without affecting any template.',
        validate: (val) => {
          const check = validateBotInstructions(val)
          return check.ok ? undefined : check.error
        },
      },
    ],
    after: (form) => {
      void form.values._templateRev
      void form.values._adminRev
      const selected = parseSelectedMcpServers(form.values.mcpServers, initialSelected)
      const piModelVal = form.values.model !== undefined ? String(form.values.model) : initialPiModel
      const cliModelVal = form.values.cliModel !== undefined ? String(form.values.cliModel) : initialCliModel
      const cliEffortVal =
        form.values.cliReasoningEffort !== undefined ? String(form.values.cliReasoningEffort) : initialCliEffort
      return createElement(
        'div',
        { className: 'og-bot-dialog-sections' },
        createElement(BotBackendSection, {
          mode: 'edit',
          backend: bot.backend ?? 'pi',
          harnessId: bot.cliHarnessId ?? null,
          cliModel: cliModelVal,
          cliReasoningEffort: cliEffortVal,
          piModelValue: piModelVal,
          piModelOptions,
          cliHarnesses,
          mcpServers: mcpServersList,
          selectedMcpServers: selected,
          parentBotName,
          inheritedSectionName,
          onCliModelChange: (next) => form.setValue('cliModel', next),
          onCliReasoningEffortChange: (next) => form.setValue('cliReasoningEffort', next),
          onPiModelChange: (next) => form.setValue('model', next),
          onMcpServersChange: (next) => form.setValue('mcpServers', JSON.stringify(next)),
        }),
        createElement(BotTemplatesAssignmentSection, {
          items: botTemplateItems,
          overrides: botTemplateOverrides,
          onChange: (templateId, mode) => {
            botTemplateOverrides[templateId] = mode
            templateRev++
            form.setValue('_templateRev', String(templateRev))
          },
        }),
        createElement(BotCliAgentTemplatesSection, {
          items: templateItems,
          overrides: templateOverrides,
          onChange: (templateId, mode) => {
            templateOverrides[templateId] = mode
            templateRev++
            form.setValue('_templateRev', String(templateRev))
          },
        }),
        createElement(BotAdminAccessSection, {
          checked: adminAccessDraft,
          isSubBot,
          onChange: (next) => {
            adminAccessDraft = next
            adminRev++
            form.setValue('_adminRev', String(adminRev))
          },
        }),
      )
    },
    validate: (values) => {
      if (appearanceDraft.emojiError) return appearanceDraft.emojiError
      if (appearanceDraft.imageError) return appearanceDraft.imageError
      const instrCheck = validateBotInstructions(String(values.instructions ?? ''))
      if (!instrCheck.ok) return instrCheck.error
      if (isCli) {
        const cliModelVal = values.cliModel !== undefined ? String(values.cliModel) : initialCliModel
        const cliEffortVal =
          values.cliReasoningEffort !== undefined ? String(values.cliReasoningEffort) : initialCliEffort
        const modelCheck = validateCliBotModel(cliModelVal)
        if (!modelCheck.ok) return modelCheck.error
        const effortCheck = validateCliBotReasoningEffort(cliEffortVal, bot.cliHarnessId ?? 'antigravity')
        if (!effortCheck.ok) return effortCheck.error
      }
      return undefined
    },
    submitLabel: 'Save changes',
    onSubmit: async (values) => {
      const piModelVal = values.model !== undefined ? String(values.model) : initialPiModel
      const cliModelVal = values.cliModel !== undefined ? String(values.cliModel) : initialCliModel
      const cliEffortVal =
        values.cliReasoningEffort !== undefined ? String(values.cliReasoningEffort) : initialCliEffort
      const selectedMcp = parseSelectedMcpServers(values.mcpServers, initialSelected)
      const instrCheck = validateBotInstructions(String(values.instructions ?? ''))
      const nextInstructions = instrCheck.ok ? instrCheck.value : null
      let saved = await updateBot(bot.id, {
        name: String(values.name ?? '').trim(),
        about: String(values.about ?? ''),
        instructions: nextInstructions,
        ...(isCli
          ? {
              cliModel: cliModelVal.trim() || null,
              cliReasoningEffort: cliEffortVal.trim() || null,
            }
          : {
              model: piModelVal ? parseModelRefKey(piModelVal) : null,
              mcpServers: selectedMcp,
            }),
        avatarColor: appearanceDraft.avatarColor,
        avatarEmoji: appearanceDraft.avatarEmoji,
      })

      const changedOverrides = Object.entries(templateOverrides)
        .filter(([templateId, mode]) => initialTemplateOverrides[templateId] !== mode)
        .map(([templateId, mode]) => ({ templateId, mode }))
      if (changedOverrides.length > 0 && api.cliAgentTemplates?.setBotOverrides) {
        await api.cliAgentTemplates.setBotOverrides(bot.id, changedOverrides)
      }

      const changedBotOverrides = Object.entries(botTemplateOverrides)
        .filter(([templateId, mode]) => initialBotTemplateOverrides[templateId] !== mode)
        .map(([templateId, mode]) => ({ templateId, mode }))
      if (changedBotOverrides.length > 0 && api.botTemplates?.setBotOverrides) {
        await api.botTemplates.setBotOverrides(bot.id, changedBotOverrides)
      }

      const shouldUploadImage = appearanceDraft.mode === 'image' && Boolean(appearanceDraft.pendingImageFile)
      const shouldRemoveImage =
        hadExistingImage && (appearanceDraft.removeExistingImage || appearanceDraft.mode === 'emoji')

      if (shouldUploadImage && appearanceDraft.pendingImageFile) {
        const bytes = new Uint8Array(await appearanceDraft.pendingImageFile.arrayBuffer())
        saved = await setBotAvatarImage(bot.id, {
          bytes,
          mimeType: appearanceDraft.pendingImageFile.type || undefined,
          fileName: appearanceDraft.pendingImageFile.name || undefined,
        })
      } else if (shouldRemoveImage) {
        saved = await removeBotAvatarImage(bot.id)
      }

      if (adminAccessDraft !== initialAdminAccess) {
        const updatedAdmin = await setBotAdminAccess(bot.id, adminAccessDraft)
        if (updatedAdmin) saved = updatedAdmin
      }
      return saved
    },
  })
}

/** Prompt for optional focus instructions (Pi bots) or run native `/compact` (CLI-backed bots). */
export async function openCompactBotDialog(bot: BotSummary): Promise<boolean> {
  if (bot.backend === 'cli-agent') {
    return useBots.getState().compactBot(bot.id)
  }
  const submitted = await prompt<{ instructions: string }>({
    title: 'Compact conversation',
    description: `Summarize older turns in "${bot.name}" into a compact rolling summary. The full transcript in SQLite stays intact and searchable.`,
    icon: Minimize2,
    width: 'sm',
    fields: [
      {
        name: 'instructions',
        type: 'textarea',
        label: 'Focus instructions (optional)',
        rows: 3,
        autoFocus: true,
        placeholder: 'e.g. Preserve key architectural decisions, file paths, and open questions…',
      },
    ],
    submitLabel: 'Compact now',
    onSubmit: async (values) => ({ instructions: String(values.instructions ?? '').trim() }),
  })
  if (!submitted) return false
  void useBots.getState().compactBot(bot.id, submitted.instructions || undefined)
  return true
}

/** Ask for explicit confirmation and permanently clear a bot's chat history, pins, message-owned attachments, queued prompts, and model context. */
export async function confirmNewConversation(
  bot: Pick<BotSummary, 'id' | 'name'> &
    Partial<Pick<BotSummary, 'backend' | 'cliHarnessId' | 'queuedCount'>>,
): Promise<boolean> {
  const copy = buildNewConversationConfirmationCopy(bot)
  const confirmed = await confirm({
    title: copy.title,
    description: copy.lead,
    body: createElement(
      'div',
      { className: 'og-bots__new-conv-dialog', 'data-testid': 'new-conversation-confirm-body' },
      copy.queuedWarning
        ? createElement(
            'div',
            {
              className: 'og-bots__new-conv-warning',
              role: 'alert',
              'data-testid': 'new-conversation-queued-warning',
            },
            copy.queuedWarning,
          )
        : null,
      createElement('div', { className: 'og-bots__new-conv-heading' }, 'Permanently deleted:'),
      createElement(
        'ul',
        { className: 'og-bots__new-conv-list' },
        ...copy.deletedItems.map((item, idx) => createElement('li', { key: idx }, item)),
      ),
      createElement('p', { className: 'og-bots__new-conv-preserved' }, copy.preservedSummary),
    ),
    confirmLabel: copy.confirmLabel,
    danger: true,
  })
  if (!confirmed) return false
  return useBots.getState().newConversation(bot.id)
}

/** Ask for confirmation and permanently delete a stored bot attachment. */
export async function confirmDeleteAttachment(botId: string, attachment: BotAttachmentRecord): Promise<boolean> {
  const confirmed = await confirm({
    title: `Delete "${attachment.originalName}"?`,
    description:
      'This permanently removes the stored file and search index entry. Originating messages remain in history with a deleted chip.',
    confirmLabel: 'Delete attachment',
    danger: true,
  })
  if (!confirmed) return false
  return useBots.getState().deleteBotAttachment(botId, attachment.id)
}

/** Ask for confirmation and permanently delete a saved bot knowledge entry (rule, skill, or memory). */
export async function confirmDeleteKnowledge(botId: string, item: BotKnowledgeItem): Promise<boolean> {
  const kind = item.kind
  const title = kind === 'skill' ? 'Remove skill?' : kind === 'memory' ? 'Remove memory?' : 'Remove rule?'
  const confirmLabel = kind === 'skill' ? 'Remove skill' : kind === 'memory' ? 'Remove memory' : 'Remove rule'
  const description =
    kind === 'skill'
      ? `${item.name ?? `Skill #${item.id}`}${item.description ? ` — ${item.description}` : ''}. Any attachments linked to this skill will also be permanently removed.`
      : kind === 'memory'
        ? `${item.name ?? `Memory #${item.id}`}${item.description ? ` — ${item.description}` : ''}. Tag links and any attachments linked to this memory will also be permanently removed.`
        : item.content
  const confirmed = await confirm({
    title,
    description,
    confirmLabel,
    danger: true,
  })
  if (!confirmed) return false
  return useBots.getState().deleteBotKnowledge(botId, item.id)
}

/** Ask for confirmation before deleting a non-empty bot section (bots move to Ungrouped and are never deleted). */
export async function confirmDeleteBotGroup(group: BotGroup, botCount: number): Promise<boolean> {
  if (botCount <= 0) {
    return useBots.getState().deleteGroup(group.id)
  }
  const confirmed = await confirm({
    title: `Delete section "${group.name}"?`,
    description: `${botCount === 1 ? '1 bot' : `${botCount} bots`} in this section will move to Ungrouped. No bots or conversation history will be deleted.`,
    confirmLabel: 'Delete section',
    danger: true,
  })
  if (!confirmed) return false
  return useBots.getState().deleteGroup(group.id)
}

/** Ask for confirmation and delete `bot`, its live session, its home folder, and its messages. */
export async function confirmDeleteBot(
  bot: Pick<BotSummary, 'id' | 'name' | 'parentBotId' | 'team'>,
): Promise<boolean> {
  const isMember = bot.parentBotId !== null
  if (isMember) {
    const confirmed = await confirm({
      title: `Delete team member "${bot.name}"?`,
      description:
        'Any active session will be stopped and the team member’s home folder, transcript, and team cursor will be permanently deleted. Team activity history will be retained.',
      confirmLabel: 'Delete team member',
      danger: true,
    })
    if (!confirmed) return false
    await useBots.getState().deleteBot(bot.id)
    return true
  }

  const memberCount =
    bot.team?.memberCount ??
    useBots.getState().bots.filter((candidate) => candidate.parentBotId === bot.id).length
  const description =
    memberCount > 0
      ? `Any active session will be stopped, the bot’s home folder and conversation history will be permanently deleted, and ${memberCount} ${memberCount === 1 ? 'team member' : 'team members'} plus the team activity history (homes, transcripts, team events, and cursors) will also be permanently deleted.`
      : 'Any active session will be stopped, the bot’s home folder will be removed, and all conversation history and team activity history will be permanently deleted.'
  const confirmed = await confirm({
    title: `Delete "${bot.name}"?`,
    description,
    confirmLabel: 'Delete bot',
    danger: true,
  })
  if (!confirmed) return false
  await useBots.getState().deleteBot(bot.id)
  return true
}
