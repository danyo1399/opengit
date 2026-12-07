import type { AiPromptFeatureKey, AiPromptOverrideKey, AiPromptOverrides } from './types'

export const AI_PROMPT_OVERRIDE_KEYS: readonly AiPromptOverrideKey[] = [
  'global',
  'commitMessage',
  'explainChanges',
  'stashMessage',
  'pullRequest',
  'conflictResolution',
  'agentChat',
]

export interface AiPromptOverrideSection {
  key: AiPromptOverrideKey
  title: string
  description: string
  presets: readonly string[]
}

export const AI_PROMPT_OVERRIDE_SECTIONS: readonly AiPromptOverrideSection[] = [
  {
    key: 'global',
    title: 'Global Instructions',
    description: 'These instructions apply to all AI features unless overridden below.',
    presets: ['Respond in <language>', 'Keep responses concise', 'Use imperative mood', 'Technical tone', 'Casual tone'],
  },
  {
    key: 'commitMessage',
    title: 'Commit Message Generation',
    description: 'Add custom instructions so opengit AI can create better commit messages for you.',
    presets: [
      'Conventional commits format',
      '50 character limit',
      'Include issue numbers',
      'No body descriptions',
      "Focus on 'what' and 'why'",
      'Use imperative mood',
    ],
  },
  {
    key: 'explainChanges',
    title: 'Explain Changes',
    description: 'Add custom instructions so opengit AI can better explain commits, branches, and pending changes.',
    presets: ['Explain business impact', 'Use bullet points', 'Include affected components', 'Beginner-friendly language'],
  },
  {
    key: 'stashMessage',
    title: 'Stash Message Generation',
    description: 'Add custom instructions so opengit AI can create better stash messages for you.',
    presets: ['Include current task context', 'Use action verbs', 'Include branch name'],
  },
  {
    key: 'pullRequest',
    title: 'Pull Request',
    description: 'Add custom instructions so opengit AI can create better pull request descriptions.',
    presets: ['Include testing instructions', 'Add screenshots for UI changes', 'List breaking changes', 'Add reviewer guidance'],
  },
  {
    key: 'conflictResolution',
    title: 'Conflict Resolution',
    description: 'Add custom instructions so opengit AI can resolve merge conflicts better.',
    presets: ['Explain resolution strategy', 'Summarize both sides', 'Use conflict markers language'],
  },
  {
    key: 'agentChat',
    title: 'Agent Chat',
    description: 'Add custom instructions for interactive Agent chat sessions.',
    presets: ['Explain changes before editing', 'Prefer minimal diffs', 'Run tests after changes', 'Ask before refactoring'],
  },
]

const VALID_OVERRIDE_KEYS: ReadonlySet<string> = new Set(AI_PROMPT_OVERRIDE_KEYS)

/** Normalize stored custom prompt instructions, keeping only known keys with non-empty trimmed strings. */
export function normalizeAiPromptOverrides(raw: unknown): AiPromptOverrides | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const result: AiPromptOverrides = {}
  for (const key of AI_PROMPT_OVERRIDE_KEYS) {
    if (!VALID_OVERRIDE_KEYS.has(key)) continue
    const value = (raw as Record<string, unknown>)[key]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed) result[key] = trimmed
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/** Whether `value` already contains `preset` on a line of its own (case-insensitive). */
export function hasPromptPreset(value: string, preset: string): boolean {
  const needle = preset.trim().toLowerCase()
  if (!needle) return false
  return value.split(/\r?\n/).some((line) => line.trim().toLowerCase() === needle)
}

/**
 * Toggle a preset instruction line inside `value`, returning the updated text
 * and an optional `[start, end]` selection range when a `<placeholder>` was inserted.
 */
export function togglePromptPreset(
  value: string,
  preset: string,
): { value: string; added: boolean; selection?: [number, number] } {
  const needle = preset.trim().toLowerCase()
  if (hasPromptPreset(value, preset)) {
    const lines = value.split(/\r?\n/).filter((line) => line.trim().toLowerCase() !== needle)
    while (lines.length > 0 && !lines[0]!.trim()) lines.shift()
    while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop()
    return { value: lines.join('\n'), added: false }
  }

  const trimmedRight = value.replace(/\s+$/, '')
  const next = trimmedRight ? `${trimmedRight}\n${preset}` : preset
  const placeholderMatch = /<[^>\n]+>/.exec(preset)
  if (placeholderMatch) {
    const offset = next.length - preset.length
    const start = offset + placeholderMatch.index
    const end = start + placeholderMatch[0].length
    return { value: next, added: true, selection: [start, end] }
  }
  return { value: next, added: true }
}

/**
 * Format global and feature-specific custom instructions to append to a system
 * prompt, or `''` when neither is configured.
 */
export function formatAiCustomInstructions(overrides: AiPromptOverrides | undefined, feature: AiPromptFeatureKey): string {
  const globalText = overrides?.global?.trim() ?? ''
  const featureText = overrides?.[feature]?.trim() ?? ''
  if (!globalText && !featureText) return ''

  const header =
    'Custom instructions from the user (follow these preferences; they override conflicting style or formatting defaults above while preserving any required output format):'

  if (globalText && featureText) {
    return [
      header,
      '',
      'Global instructions:',
      globalText,
      '',
      'Feature-specific instructions (these take precedence over the global instructions above if they conflict):',
      featureText,
    ].join('\n')
  }

  return `${header}\n${featureText || globalText}`
}

/** Append any configured global and feature-specific user instructions to `baseSystem`. */
export function applyAiPromptOverrides(
  baseSystem: string,
  overrides: AiPromptOverrides | undefined,
  feature: AiPromptFeatureKey,
): string {
  const custom = formatAiCustomInstructions(overrides, feature)
  return custom ? `${baseSystem}\n\n${custom}` : baseSystem
}
