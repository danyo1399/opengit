/**
 * Modal dialogs for creating, editing, and deleting profile-scoped Bots.
 */
import { createElement } from 'react'
import { BotMessageSquare, Minimize2 } from 'lucide-react'
import type { AgentModelInfo } from '@shared/agentChat'
import { botNameError, type BotAttachmentRecord, type BotGroup, type BotKnowledgeItem, type BotSummary } from '@shared/bots'
import { modelRefKey, parseModelRefKey } from '@shared/settings'
import { useBots } from '@renderer/state/botStore'
import { useMcp } from '@renderer/state/mcpStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { BotMcpServersChecklist } from './BotMcpServersSection'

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
  const { models, defaultModel, createBot } = useBots.getState()
  await useMcp.getState().hydrate().catch(() => null)
  const mcpServersList = useMcp.getState().servers
  const defaultSelected = mcpServersList
    .filter((server) => server.enabled && server.defaultForNewBots)
    .map((server) => server.name)

  return prompt<BotSummary>({
    title: 'New bot',
    description: 'Create a persistent AI assistant with its own home folder in this profile.',
    icon: BotMessageSquare,
    width: 'sm',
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
        name: 'profile',
        type: 'textarea',
        label: 'Profile',
        rows: 5,
        placeholder: 'Describe this bot’s profile — its role, expertise, and how it should respond (Markdown)…',
        hint: 'Bot profile saved in SQLite and written to the bot’s generated AGENTS.md file.',
      },
      {
        name: 'model',
        type: 'select',
        label: 'Model',
        value: '',
        options: buildModelOptions(models, defaultModel),
      },
    ],
    after: (form) => {
      const selected = parseSelectedMcpServers(form.values.mcpServers, defaultSelected)
      return createElement(BotMcpServersChecklist, {
        servers: mcpServersList,
        selected,
        onChange: (next) => form.setValue('mcpServers', JSON.stringify(next)),
      })
    },
    submitLabel: 'Create bot',
    onSubmit: async (values) => {
      const modelValue = String(values.model ?? '')
      const selectedMcp = parseSelectedMcpServers(values.mcpServers, defaultSelected)
      return createBot({
        name: String(values.name ?? '').trim(),
        profile: String(values.profile ?? ''),
        model: modelValue ? parseModelRefKey(modelValue) : null,
        mcpServers: selectedMcp,
      })
    },
  })
}

/** Open the "Edit bot" dialog to update name, bot profile, model override, or MCP servers. */
export async function openEditBotDialog(bot: BotSummary): Promise<BotSummary | null> {
  const { models, defaultModel, updateBot } = useBots.getState()
  await useMcp.getState().hydrate().catch(() => null)
  const mcpServersList = useMcp.getState().servers
  const initialSelected = [...(bot.mcpServers ?? [])]

  return prompt<BotSummary>({
    title: 'Edit bot',
    description: 'Updates are saved to SQLite and rewrite the bot’s generated AGENTS.md file.',
    icon: BotMessageSquare,
    width: 'sm',
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        value: bot.name,
        autoFocus: true,
        selectOnFocus: true,
        validate: botNameError,
      },
      {
        name: 'profile',
        type: 'textarea',
        label: 'Profile',
        value: bot.profile,
        rows: 6,
        placeholder: 'Describe this bot’s profile — its role, expertise, and how it should respond (Markdown)…',
      },
      {
        name: 'model',
        type: 'select',
        label: 'Model',
        value: bot.model ? modelRefKey(bot.model) : '',
        options: buildModelOptions(models, defaultModel, bot.model),
      },
    ],
    after: (form) => {
      const selected = parseSelectedMcpServers(form.values.mcpServers, initialSelected)
      return createElement(BotMcpServersChecklist, {
        servers: mcpServersList,
        selected,
        onChange: (next) => form.setValue('mcpServers', JSON.stringify(next)),
      })
    },
    submitLabel: 'Save changes',
    onSubmit: async (values) => {
      const modelValue = String(values.model ?? '')
      const selectedMcp = parseSelectedMcpServers(values.mcpServers, initialSelected)
      return updateBot(bot.id, {
        name: String(values.name ?? '').trim(),
        profile: String(values.profile ?? ''),
        model: modelValue ? parseModelRefKey(modelValue) : null,
        mcpServers: selectedMcp,
      })
    },
  })
}

/** Prompt for optional focus instructions and trigger manual compaction on `bot`. */
export async function openCompactBotDialog(bot: BotSummary): Promise<boolean> {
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

/** Ask for confirmation and permanently delete a saved bot knowledge entry (rule or skill). */
export async function confirmDeleteKnowledge(botId: string, item: BotKnowledgeItem): Promise<boolean> {
  const isSkill = item.kind === 'skill'
  const confirmed = await confirm({
    title: isSkill ? 'Remove skill?' : 'Remove rule?',
    description: isSkill
      ? `${item.name ?? `Skill #${item.id}`}${item.description ? ` — ${item.description}` : ''}. Any attachments linked to this skill will also be permanently removed.`
      : item.content,
    confirmLabel: isSkill ? 'Remove skill' : 'Remove rule',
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
export async function confirmDeleteBot(bot: BotSummary): Promise<boolean> {
  const confirmed = await confirm({
    title: `Delete "${bot.name}"?`,
    description: 'Any active session will be stopped, the bot’s home folder will be removed, and all conversation history will be permanently deleted.',
    confirmLabel: 'Delete bot',
    danger: true,
  })
  if (!confirmed) return false
  await useBots.getState().deleteBot(bot.id)
  return true
}
