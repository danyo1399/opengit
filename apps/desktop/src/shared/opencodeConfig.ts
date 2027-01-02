/**
 * Shared OpenCode v2 model selector (`provider/model#variant`) parsing,
 * validation, and `OPENCODE_CONFIG_CONTENT` composition helpers.
 *
 * Leaf module imported by both `shared/agentStatus.ts` and `shared/agents.ts`
 * (and template/runtime/UI modules) so there is a single source of truth with
 * zero circular imports.
 */

/** Maximum length for a model identifier (or composed OpenCode `provider/model#variant` selector). */
export const MAX_OPENCODE_MODEL_LENGTH = 200

/**
 * Non-exhaustive list of common OpenCode v2 reasoning/thinking variant tokens
 * surfaced as UI suggestions (never enforced as a strict allowlist).
 */
export const OPENCODE_REASONING_SUGGESTIONS = [
  'low',
  'medium',
  'high',
  'minimal',
  'xhigh',
  'max',
  'none',
  'thinking',
] as const

const CONTROL_CHARS_RE = /[\0-\x1f\x7f]/
/** Allowed single-line custom variant tokens: letters, digits, `-`, `_`, `.`, `:`. */
const OPENCODE_VARIANT_TOKEN_RE = /^[A-Za-z0-9._:-]+$/

export interface ResolvedOpenCodeModelSelector {
  /** Trimmed base `provider/model` selector (empty string when no model is set). */
  baseModel: string
  /** Effective reasoning variant token, or `null` when none / `default`. */
  variant: string | null
  /** Composed `provider/model#variant` selector when both base model and variant apply, else `baseModel` or `null`. */
  composedSelector: string | null
}

export type OpenCodeModelSelectorResult =
  | { ok: true; value: ResolvedOpenCodeModelSelector }
  | { ok: false; field: 'model' | 'reasoningEffort'; error: string }

/**
 * Validate a single OpenCode reasoning variant token (after trimming).
 * Rejects control characters, whitespace, `#`, and any non-token punctuation.
 * Normalizes `default` (case-insensitive) to `null` (no variant overlay).
 */
export function parseOpenCodeVariantToken(
  rawVariant: string,
): { ok: true; variant: string | null } | { ok: false; error: string } {
  const trimmed = rawVariant.trim()
  if (!trimmed) return { ok: true, variant: null }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return {
      ok: false,
      error: 'OpenCode reasoning variant must be a single line without control characters.',
    }
  }
  if (/\s/.test(trimmed)) {
    return {
      ok: false,
      error: 'OpenCode reasoning variant must not contain whitespace.',
    }
  }
  if (trimmed.includes('#')) {
    return {
      ok: false,
      error: 'OpenCode reasoning variant must not contain "#".',
    }
  }
  if (!OPENCODE_VARIANT_TOKEN_RE.test(trimmed)) {
    return {
      ok: false,
      error:
        'OpenCode reasoning variant may only contain letters, digits, ".", "-", "_", and ":".',
    }
  }
  if (trimmed.toLowerCase() === 'default') {
    return { ok: true, variant: null }
  }
  return { ok: true, variant: trimmed }
}

/**
 * Parse, validate, and resolve OpenCode `model` (with optional `#variant` suffix)
 * and separate `reasoningEffort` override according to canonical precedence:
 *
 * - Trim both inputs.
 * - Parse optional `#variant` from `model`: at most one `#`, non-empty base before `#`,
 *   non-empty valid variant after `#`.
 * - Normalize `default` (case-insensitive) as no variant overlay (`null`).
 * - Separate `reasoningEffort` replaces any embedded `#variant` (setting `default` clears it);
 *   blank `reasoningEffort` preserves any embedded `#variant`.
 * - Blank effective base model + non-default effective variant is rejected.
 * - Composed selector (`baseModel#variant` or `baseModel`) must not exceed `maxLength`.
 */
export function resolveOpenCodeModelSelector(
  rawModel?: string | null,
  rawReasoningEffort?: string | null,
  options: { maxLength?: number } = {},
): OpenCodeModelSelectorResult {
  const maxLength = options.maxLength ?? MAX_OPENCODE_MODEL_LENGTH
  const modelInput = typeof rawModel === 'string' ? rawModel.trim() : ''
  const effortInput = typeof rawReasoningEffort === 'string' ? rawReasoningEffort.trim() : ''

  if (CONTROL_CHARS_RE.test(modelInput)) {
    return {
      ok: false,
      field: 'model',
      error: 'Model must be a single line without control characters.',
    }
  }

  let baseModel = modelInput
  let embeddedVariant: string | null = null

  if (modelInput.includes('#')) {
    const parts = modelInput.split('#')
    if (parts.length > 2) {
      return {
        ok: false,
        field: 'model',
        error: 'OpenCode model selector must contain at most one "#" (expected provider/model#variant).',
      }
    }
    const [rawBase, rawEmbedded] = parts
    const trimmedBase = rawBase.trim()
    if (!trimmedBase) {
      return {
        ok: false,
        field: 'model',
        error: 'OpenCode model selector must include a base provider/model before "#".',
      }
    }
    if (rawBase !== trimmedBase) {
      return {
        ok: false,
        field: 'model',
        error: 'OpenCode model selector must not have whitespace before "#".',
      }
    }
    if (!rawEmbedded) {
      return {
        ok: false,
        field: 'model',
        error: 'OpenCode model selector must include a variant name after "#".',
      }
    }
    if (rawEmbedded.trim() !== rawEmbedded) {
      return {
        ok: false,
        field: 'model',
        error: 'OpenCode reasoning variant must not contain whitespace.',
      }
    }
    const parsedEmbedded = parseOpenCodeVariantToken(rawEmbedded)
    if (!parsedEmbedded.ok) {
      return {
        ok: false,
        field: 'model',
        error: parsedEmbedded.error,
      }
    }
    baseModel = trimmedBase
    embeddedVariant = parsedEmbedded.variant
  }

  let effectiveVariant: string | null = embeddedVariant
  const hasSeparateEffort = effortInput.length > 0
  if (hasSeparateEffort) {
    const parsedSeparate = parseOpenCodeVariantToken(effortInput)
    if (!parsedSeparate.ok) {
      return {
        ok: false,
        field: 'reasoningEffort',
        error: parsedSeparate.error,
      }
    }
    // Separate reasoningEffort replaces embedded #variant; `default` explicitly clears it.
    effectiveVariant = parsedSeparate.variant
  }

  if (!baseModel && effectiveVariant) {
    return {
      ok: false,
      field: 'reasoningEffort',
      error: 'OpenCode reasoning variants require a base provider/model selector.',
    }
  }

  const composedSelector = baseModel
    ? effectiveVariant
      ? `${baseModel}#${effectiveVariant}`
      : baseModel
    : null

  if (baseModel.length > maxLength) {
    return {
      ok: false,
      field: 'model',
      error: `Model must be ${maxLength} characters or fewer.`,
    }
  }
  if (composedSelector && composedSelector.length > maxLength) {
    return {
      ok: false,
      field: hasSeparateEffort ? 'reasoningEffort' : 'model',
      error: `Composed OpenCode model selector must be ${maxLength} characters or fewer.`,
    }
  }

  return {
    ok: true,
    value: {
      baseModel,
      variant: effectiveVariant,
      composedSelector,
    },
  }
}

export interface OpenCodeConfigObject {
  plugins?: string[]
  model?: string
  agents?: {
    build: {
      model: string
    }
  }
  instructions?: string[]
  skills?: {
    paths: string[]
  }
}

export interface BuildOpenCodeConfigOptions {
  /** Optional status plugin path(s) to merge into `plugins`. */
  plugins?: readonly string[]
  /** Optional model identifier (may include an embedded `#variant` suffix). */
  model?: string | null
  /** Optional separate reasoning variant override (replaces embedded `#variant`; `default` clears it). */
  reasoningEffort?: string | null
  /** Optional session-scoped instruction file path appended via `instructions`. */
  instructionsFile?: string | null
  /** Optional session-scoped skills directory loaded via `skills.paths`. */
  skillsDir?: string | null
}

/**
 * Single shared builder for `OPENCODE_CONFIG_CONTENT` JSON objects.
 *
 * - Preserves compact `{"model":"..."}` output (no `agents` block) when no effective variant applies.
 * - When an effective variant applies, sets root `model` to the base `provider/model` and
 *   `agents.build.model` to `provider/model#variant` so OpenCode v2 interactive mode applies the variant.
 * - Preserves `plugins`, `instructions`, and `skills.paths` alongside model/variant config.
 * - Returns `null` when no config fields apply.
 */
export function buildOpenCodeConfigObject(options: BuildOpenCodeConfigOptions): OpenCodeConfigObject | null {
  const config: OpenCodeConfigObject = {}

  const plugins = (options.plugins ?? []).map((item) => item.trim()).filter(Boolean)
  if (plugins.length > 0) {
    config.plugins = plugins
  }

  const resolved = resolveOpenCodeModelSelector(options.model, options.reasoningEffort)
  if (resolved.ok) {
    if (resolved.value.baseModel) {
      config.model = resolved.value.baseModel
      if (resolved.value.variant && resolved.value.composedSelector) {
        config.agents = {
          build: {
            model: resolved.value.composedSelector,
          },
        }
      }
    }
  } else {
    const fallbackModel = typeof options.model === 'string' ? options.model.trim() : ''
    if (fallbackModel) {
      config.model = fallbackModel
    }
  }

  const instructionsFile = typeof options.instructionsFile === 'string' ? options.instructionsFile.trim() : ''
  if (instructionsFile) {
    config.instructions = [instructionsFile]
  }

  const skillsDir = typeof options.skillsDir === 'string' ? options.skillsDir.trim() : ''
  if (skillsDir) {
    config.skills = { paths: [skillsDir] }
  }

  return Object.keys(config).length > 0 ? config : null
}

/**
 * Resolve effective display `(model, reasoningEffort)` for a CLI session record or config snapshot.
 * For OpenCode, non-destructively splits legacy persisted `provider/model#variant` strings and
 * prevents duplicate `#variant` display while leaving non-OpenCode harnesses untouched.
 */
export function resolveDisplayModelAndEffort(
  harnessId: string,
  model: string | null | undefined,
  reasoningEffort: string | null | undefined,
): { model: string | null; reasoningEffort: string | null } {
  const trimmedModel = typeof model === 'string' && model.trim() ? model.trim() : null
  const trimmedEffort = typeof reasoningEffort === 'string' && reasoningEffort.trim() ? reasoningEffort.trim() : null
  if (harnessId !== 'opencode') {
    return { model: trimmedModel, reasoningEffort: trimmedEffort }
  }
  const resolved = resolveOpenCodeModelSelector(trimmedModel, trimmedEffort)
  if (!resolved.ok) {
    return { model: trimmedModel, reasoningEffort: trimmedEffort }
  }
  return {
    model: resolved.value.baseModel || null,
    reasoningEffort: resolved.value.variant,
  }
}
