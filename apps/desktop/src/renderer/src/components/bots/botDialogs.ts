/**
 * Modal dialogs for creating, editing, and deleting profile-scoped Bots.
 */
import { BotMessageSquare, Minimize2 } from 'lucide-react'
import type { AgentModelInfo } from '@shared/agentChat'
import {
  botNameError,
  DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS,
  DEFAULT_BOT_COMPACTION_RESERVE_TOKENS,
  DEFAULT_BOT_RESUME_COMPACT_IDLE_MS,
  DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS,
  type BotSummary,
} from '@shared/bots'
import { modelRefKey, parseModelRefKey } from '@shared/settings'
import { useBots } from '@renderer/state/botStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'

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

/** Open the "New bot" dialog and create the bot when submitted. */
export async function openCreateBotDialog(): Promise<BotSummary | null> {
  const { models, defaultModel, createBot } = useBots.getState()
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
        name: 'instructions',
        type: 'textarea',
        label: 'Instructions',
        rows: 5,
        placeholder: 'Describe this bot’s role, expertise, and how it should respond (Markdown)…',
        hint: 'Saved in SQLite and written to the bot’s generated agents.md file.',
      },
      {
        name: 'model',
        type: 'select',
        label: 'Model',
        value: '',
        options: buildModelOptions(models, defaultModel),
      },
    ],
    submitLabel: 'Create bot',
    onSubmit: async (values) => {
      const modelValue = String(values.model ?? '')
      return createBot({
        name: String(values.name ?? '').trim(),
        instructions: String(values.instructions ?? ''),
        model: modelValue ? parseModelRefKey(modelValue) : null,
      })
    },
  })
}

function validateNonNegativeWholeNumber(unit: string): (value: string) => string | undefined {
  return (value: string) => {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (!/^\d+$/.test(trimmed)) return `Enter a non-negative whole number of ${unit}.`
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) return `Enter a non-negative whole number of ${unit}.`
    return undefined
  }
}

/** Open the "Edit bot" dialog to update name, instructions, model override, or compaction settings. */
export async function openEditBotDialog(bot: BotSummary): Promise<BotSummary | null> {
  const { models, defaultModel, updateBot } = useBots.getState()
  const defaultIdleMinutes = Math.round(DEFAULT_BOT_RESUME_COMPACT_IDLE_MS / 60_000)
  const initialIdleMinutes = String(Math.round(bot.settings.resumeCompactIdleMs / 60_000))
  return prompt<BotSummary>({
    title: 'Edit bot',
    description: 'Updates are saved to SQLite and rewrite the bot’s generated agents.md file.',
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
        name: 'instructions',
        type: 'textarea',
        label: 'Instructions',
        value: bot.instructions,
        rows: 6,
        placeholder: 'Describe this bot’s role, expertise, and how it should respond (Markdown)…',
      },
      {
        name: 'model',
        type: 'select',
        label: 'Model',
        value: bot.model ? modelRefKey(bot.model) : '',
        options: buildModelOptions(models, defaultModel, bot.model),
      },
      {
        name: 'autoCompact',
        type: 'checkbox',
        label: 'Auto-compact near full context',
        value: bot.settings.compaction.enabled,
        hint: 'Automatically summarize older turns when approaching the model context window while keeping full history searchable in SQLite.',
      },
      {
        name: 'reserveTokens',
        type: 'text',
        label: 'Reserve tokens (optional)',
        value:
          bot.settings.compaction.reserveTokens !== null && bot.settings.compaction.reserveTokens !== undefined
            ? String(bot.settings.compaction.reserveTokens)
            : '',
        placeholder: `Auto (${DEFAULT_BOT_COMPACTION_RESERVE_TOKENS})`,
        hint: `Tokens reserved before auto-compaction triggers (blank = auto, ${DEFAULT_BOT_COMPACTION_RESERVE_TOKENS} clamped to 25% of smaller context windows).`,
        validate: validateNonNegativeWholeNumber('tokens'),
      },
      {
        name: 'keepRecentTokens',
        type: 'text',
        label: 'Keep recent tokens',
        value: String(bot.settings.compaction.keepRecentTokens),
        placeholder: String(DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS),
        hint: `Approximate recent token tail kept verbatim during compaction (default ${DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS}).`,
        validate: validateNonNegativeWholeNumber('tokens'),
      },
      {
        name: 'resumeCompactIdleMinutes',
        type: 'text',
        label: 'Idle compaction threshold (minutes)',
        value: initialIdleMinutes,
        placeholder: String(defaultIdleMinutes),
        hint: `Compact before resuming after this many idle minutes to avoid uncached full-context turns (default ${defaultIdleMinutes}; 0 disables).`,
        validate: validateNonNegativeWholeNumber('minutes'),
      },
      {
        name: 'resumeCompactMinTokens',
        type: 'text',
        label: 'Idle compaction token floor',
        value: String(bot.settings.resumeCompactMinTokens),
        placeholder: String(DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS),
        hint: `Skip idle compaction when estimated active context is below this token count (default ${DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS}).`,
        validate: validateNonNegativeWholeNumber('tokens'),
      },
      {
        name: 'proactiveIdleCompact',
        type: 'checkbox',
        label: 'Compact proactively while idle',
        value: bot.settings.proactiveIdleCompact,
        hint: 'Optional (off by default): arm a background timer after each reply to compact once the idle threshold elapses.',
      },
    ],
    submitLabel: 'Save changes',
    onSubmit: async (values) => {
      const modelValue = String(values.model ?? '')
      const reserveRaw = String(values.reserveTokens ?? '').trim()
      const reserveTokens = reserveRaw ? Number(reserveRaw) : null
      const keepRaw = String(values.keepRecentTokens ?? '').trim()
      const keepRecentTokens = keepRaw ? Number(keepRaw) : DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS
      const idleRaw = String(values.resumeCompactIdleMinutes ?? '').trim()
      const resumeCompactIdleMs =
        idleRaw === initialIdleMinutes
          ? bot.settings.resumeCompactIdleMs
          : idleRaw
            ? Number(idleRaw) * 60_000
            : DEFAULT_BOT_RESUME_COMPACT_IDLE_MS
      const floorRaw = String(values.resumeCompactMinTokens ?? '').trim()
      const resumeCompactMinTokens = floorRaw ? Number(floorRaw) : DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS
      return updateBot(bot.id, {
        name: String(values.name ?? '').trim(),
        instructions: String(values.instructions ?? ''),
        model: modelValue ? parseModelRefKey(modelValue) : null,
        settings: {
          compaction: {
            enabled: Boolean(values.autoCompact),
            reserveTokens,
            keepRecentTokens,
          },
          resumeCompactIdleMs,
          resumeCompactMinTokens,
          proactiveIdleCompact: Boolean(values.proactiveIdleCompact),
        },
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
