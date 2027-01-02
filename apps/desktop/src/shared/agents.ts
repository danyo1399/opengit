/**
 * Coding agents that can be started in the built-in terminal on a task.
 * Both processes use this: the main process to tell which are installed,
 * the interface to write the command that starts one.
 */
import { agentStatusArgs, type AgentHooks } from './agentStatus'
import type { McpTransportType } from './mcp'
import {
  buildOpenCodeConfigObject,
  MAX_OPENCODE_MODEL_LENGTH,
  OPENCODE_REASONING_SUGGESTIONS,
  resolveOpenCodeModelSelector,
} from './opencodeConfig'

/** Maximum length for a model identifier supplied to a CLI agent or template. */
export const MAX_AGENT_MODEL_LENGTH = MAX_OPENCODE_MODEL_LENGTH

export interface SessionAttachment {
  path: string
  image: boolean
}

export type SystemPromptAppendMechanism =
  | 'claude-append-file'
  | 'pi-append-file'
  | 'opencode-instructions-file'

export type SessionSkillsMechanism =
  | 'claude-plugin-dir'
  | 'pi-skill-dir'
  | 'opencode-skills-paths'

export type SessionMcpMechanism = 'claude-strict-mcp-config'

/**
 * Shared single-source capability declaration for CLI agent templates (FR-6, FR-7, FR-8, FR-9).
 * Drives Preferences template UI, validation, runtime preflight, harness adapters, and tests.
 */
export interface AgentTemplateCapabilities {
  model: {
    supported: true
    required: true
    placeholder?: string
  }
  reasoningEffort: {
    supported: boolean
    /** How reasoning effort is passed to the harness (`flag`, `config` key, or OpenCode `model-suffix`). */
    mechanism?: 'flag' | 'config' | 'model-suffix'
    /** Strict allowlist for enum-validated harnesses; omitted for free-text harnesses like OpenCode. */
    values?: readonly string[]
    /** Non-exhaustive UI suggestions for free-text harnesses (e.g. OpenCode `model-suffix`). */
    suggestions?: readonly string[]
    flag?: string
    /** Codex-style `-c <key>="<value>"` config override key when no standalone flag exists. */
    configKey?: string
    reason?: string
  }
  systemPromptAddition: {
    supported: boolean
    mechanism?: SystemPromptAppendMechanism
    reason?: string
  }
  skills: {
    supported: boolean
    mechanism?: SessionSkillsMechanism
    reason?: string
  }
  mcp: {
    supported: boolean
    /** Must be true for MCP to be enabled in v1 (Resolved Decision #3). */
    strictIsolation: boolean
    supportedTransports?: readonly McpTransportType[]
    mechanism?: SessionMcpMechanism
    reason?: string
  }
}

export interface AgentLaunchOptions {
  sessionName?: string
  attachments?: readonly SessionAttachment[]
  cwd?: string
  /** Path to a UTF-8 file holding the prompt when it is multi-line or long. */
  promptFile?: string
  platform?: string
  /** Start the agent with CLI arguments that allow all tool calls without prompting. */
  allowAllTools?: boolean
  /** Resolved workspace paths to pre-trust via CLI flags where supported (e.g. Antigravity CLI, Codex). */
  trustPaths?: readonly string[]
  /** Session-scoped Antigravity `--settings` JSON file path (used on Windows to avoid shell quote stripping). */
  antigravitySettingsFile?: string
  /** Model identifier passed when starting or resuming a session; omitted to use the agent's own default. */
  model?: string
  /** Reasoning/thinking effort passed when starting or resuming a session; omitted when blank or unsupported. */
  reasoningEffort?: string
  /** Session-scoped 0600 file containing supplemental system prompt instructions to append natively. */
  systemPromptFile?: string
  /** Session-scoped directory containing materialized managed skills (or Claude plugin dir). */
  skillsDir?: string
  /** Session-scoped 0600 MCP config file (used with strict global-MCP exclusion where supported). */
  mcpConfigFile?: string
  /** Pass strict MCP exclusion flag alongside `mcpConfigFile` (e.g. Claude `--strict-mcp-config`). */
  strictMcpConfig?: boolean
}

export interface AgentDef {
  id: string
  name: string
  /** The executable, which is also how the command starts. */
  command: string
  /** Options that come between the command and the task. */
  options?: readonly string[]
  /** Arguments that resume a previous session by its id, placed before the quoted session id. */
  resumeArgs: readonly string[]
  /** The agent can tell what it is doing as it works, by hooks of this kind; see `agentStatus`. */
  hooks?: AgentHooks
  /** How file and image attachments are passed when starting an interactive session. */
  attachMode?: 'at-args' | 'codex-image' | 'prompt-paths'
  /** CLI flag to grant access to directories containing attached files outside the working directory. */
  addDirFlag?: string
  /** CLI flag to set the session's display name on startup. */
  nameFlag?: string
  /** CLI arguments added when allow-all-tools is enabled for this agent. */
  allowAllToolsArgs?: readonly string[]
  /** Optional agent-specific name for allow-all-tools mode (e.g. Turbo mode). */
  allowAllToolsLabel?: string
  /** Explanation when the agent has no separate allow-all-tools flag. */
  allowAllToolsNote?: string
  /** CLI flag to select the model on startup (e.g. `--model`). */
  modelFlag?: string
  /** Example placeholder shown for the default model input in Preferences. */
  modelPlaceholder?: string
  /** CLI flag to select reasoning/thinking effort on startup or resume (e.g. `--effort`, `--thinking`). */
  reasoningEffortFlag?: string
  /** Supported reasoning/thinking effort values accepted by `reasoningEffortFlag` or config key. */
  reasoningEffortValues?: readonly string[]
  /** Verified per-harness template capability matrix. */
  templateCapabilities: AgentTemplateCapabilities
}

// Each line is how the agent's own command line takes a starting task, checked
// against `--help` where the agent was at hand to run it. `hooks` is where the agent's own hooks reference
// says it can be told to run a command at the moments of its session.
export const AGENTS: readonly AgentDef[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    resumeArgs: ['--resume'],
    hooks: 'claude',
    attachMode: 'prompt-paths',
    addDirFlag: '--add-dir',
    nameFlag: '--name',
    allowAllToolsArgs: ['--dangerously-skip-permissions'],
    modelFlag: '--model',
    modelPlaceholder: 'e.g. sonnet or claude-sonnet-4-5',
    reasoningEffortFlag: '--effort',
    reasoningEffortValues: ['low', 'medium', 'high', 'xhigh', 'max'],
    templateCapabilities: {
      model: { supported: true, required: true, placeholder: 'e.g. sonnet or claude-sonnet-4-5' },
      reasoningEffort: {
        supported: true,
        mechanism: 'flag',
        values: ['low', 'medium', 'high', 'xhigh', 'max'],
        flag: '--effort',
      },
      systemPromptAddition: {
        supported: true,
        mechanism: 'claude-append-file',
      },
      skills: {
        supported: true,
        mechanism: 'claude-plugin-dir',
      },
      mcp: {
        supported: true,
        strictIsolation: true,
        supportedTransports: ['stdio', 'http'],
        mechanism: 'claude-strict-mcp-config',
      },
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    command: 'cursor-agent',
    resumeArgs: ['--resume'],
    attachMode: 'prompt-paths',
    addDirFlag: '--add-dir',
    allowAllToolsArgs: ['--force'],
    modelFlag: '--model',
    modelPlaceholder: 'e.g. sonnet-4-thinking or gpt-5',
    templateCapabilities: {
      model: { supported: true, required: true, placeholder: 'e.g. sonnet-4-thinking or gpt-5' },
      reasoningEffort: {
        supported: false,
        reason: 'Cursor selects reasoning via parameterized model identifiers rather than a separate effort flag.',
      },
      systemPromptAddition: {
        supported: false,
        reason: 'Cursor CLI does not provide a verified native file-based system prompt append flag.',
      },
      skills: {
        supported: false,
        reason: 'Cursor CLI does not provide a verified per-session managed skill directory flag.',
      },
      mcp: {
        supported: false,
        strictIsolation: false,
        reason: 'Cursor CLI does not support strict per-session MCP isolation excluding global user MCP servers.',
      },
    },
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    resumeArgs: ['resume'],
    attachMode: 'codex-image',
    allowAllToolsArgs: ['--dangerously-bypass-approvals-and-sandbox'],
    modelFlag: '--model',
    modelPlaceholder: 'e.g. gpt-5.3-codex',
    reasoningEffortValues: ['low', 'medium', 'high', 'xhigh'],
    templateCapabilities: {
      model: { supported: true, required: true, placeholder: 'e.g. gpt-5.3-codex' },
      reasoningEffort: {
        supported: true,
        mechanism: 'config',
        values: ['low', 'medium', 'high', 'xhigh'],
        configKey: 'model_reasoning_effort',
      },
      systemPromptAddition: {
        supported: false,
        reason: 'Codex CLI has no verified file-based native system prompt append flag (file overrides replace base instructions and inline -c exposes prompt text in argv).',
      },
      skills: {
        supported: false,
        reason: 'Codex CLI does not provide a verified out-of-repo per-session skill directory flag.',
      },
      mcp: {
        supported: false,
        strictIsolation: false,
        reason: 'Codex CLI merges -c overrides additively with global ~/.codex/config.toml and cannot strictly exclude global user MCP servers without replacing CODEX_HOME.',
      },
    },
  },
  // Antigravity CLI takes an initial interactive prompt with --prompt-interactive (`-p`/`--prompt` is headless).
  {
    id: 'antigravity',
    name: 'Antigravity CLI',
    command: 'agy',
    options: ['--prompt-interactive'],
    resumeArgs: ['--conversation'],
    attachMode: 'prompt-paths',
    addDirFlag: '--add-dir',
    allowAllToolsArgs: ['--dangerously-skip-permissions'],
    allowAllToolsLabel: 'Turbo mode',
    modelFlag: '--model',
    modelPlaceholder: 'e.g. gemini-2.5-pro',
    reasoningEffortFlag: '--effort',
    reasoningEffortValues: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    templateCapabilities: {
      model: { supported: true, required: true, placeholder: 'e.g. gemini-2.5-pro' },
      reasoningEffort: {
        supported: true,
        mechanism: 'flag',
        values: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        flag: '--effort',
      },
      systemPromptAddition: {
        supported: false,
        reason: 'Antigravity CLI has no verified out-of-repo per-session system prompt append flag; worktree .agents/plugins/ staging is prohibited.',
      },
      skills: {
        supported: false,
        reason: 'Antigravity CLI has no verified out-of-repo per-session skill loading mechanism; worktree .agents/plugins/ staging is prohibited.',
      },
      mcp: {
        supported: false,
        strictIsolation: false,
        reason: 'Antigravity CLI has no verified out-of-repo strict per-session MCP isolation mechanism; worktree .agents/plugins/ staging is prohibited.',
      },
    },
  },
  // pi's command line: `pi [options] [messages...]`, interactive unless `--print`.
  {
    id: 'pi',
    name: 'pi',
    command: 'pi',
    resumeArgs: ['--session-id'],
    hooks: 'pi',
    attachMode: 'at-args',
    nameFlag: '--name',
    allowAllToolsNote: 'pi already executes all tool calls without prompting.',
    modelFlag: '--model',
    modelPlaceholder: 'e.g. openai/gpt-4o or sonnet:high',
    reasoningEffortFlag: '--thinking',
    reasoningEffortValues: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    templateCapabilities: {
      model: { supported: true, required: true, placeholder: 'e.g. openai/gpt-4o or sonnet:high' },
      reasoningEffort: {
        supported: true,
        mechanism: 'flag',
        values: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        flag: '--thinking',
      },
      systemPromptAddition: {
        supported: true,
        mechanism: 'pi-append-file',
      },
      skills: {
        supported: true,
        mechanism: 'pi-skill-dir',
      },
      mcp: {
        supported: false,
        strictIsolation: false,
        reason: 'pi loads global ~/.pi/agent/mcp.json and has no standalone strict per-session MCP config flag that preserves user auth while excluding global MCP servers.',
      },
    },
  },
  // The positional argument of the OpenCode CLI is a folder; the task goes in --prompt.
  {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    options: ['--prompt'],
    resumeArgs: ['--session'],
    hooks: 'opencode',
    attachMode: 'prompt-paths',
    allowAllToolsArgs: ['--auto'],
    modelPlaceholder: 'e.g. anthropic/claude-sonnet-4-5 or openai/gpt-5#high',
    templateCapabilities: {
      model: {
        supported: true,
        required: true,
        placeholder: 'e.g. anthropic/claude-sonnet-4-5 or openai/gpt-5#high',
      },
      reasoningEffort: {
        supported: true,
        mechanism: 'model-suffix',
        suggestions: OPENCODE_REASONING_SUGGESTIONS,
      },
      systemPromptAddition: {
        supported: true,
        mechanism: 'opencode-instructions-file',
      },
      skills: {
        supported: true,
        mechanism: 'opencode-skills-paths',
      },
      mcp: {
        supported: false,
        strictIsolation: false,
        reason: 'OpenCode layers OPENCODE_CONFIG_CONTENT on top of global opencode.json and cannot strictly exclude global user MCP servers.',
      },
    },
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    command: 'copilot',
    options: ['-i'],
    resumeArgs: ['--resume'],
    attachMode: 'prompt-paths',
    allowAllToolsArgs: ['--allow-all-tools'],
    modelFlag: '--model',
    modelPlaceholder: 'e.g. claude-sonnet-4.5',
    templateCapabilities: {
      model: { supported: true, required: true, placeholder: 'e.g. claude-sonnet-4.5' },
      reasoningEffort: {
        supported: false,
        reason: 'GitHub Copilot CLI does not expose a verified reasoning effort flag.',
      },
      systemPromptAddition: {
        supported: false,
        reason: 'GitHub Copilot CLI does not expose a verified native file-based system prompt append flag.',
      },
      skills: {
        supported: false,
        reason: 'GitHub Copilot CLI does not expose a verified per-session managed skill directory flag.',
      },
      mcp: {
        supported: false,
        strictIsolation: false,
        reason: 'GitHub Copilot CLI does not expose a verified strict per-session MCP isolation flag.',
      },
    },
  },
]

/** Return the template capabilities for a known agent id, or `null` when unknown / custom. */
export function getAgentTemplateCapabilities(agentId: string): AgentTemplateCapabilities | null {
  return findAgentById(agentId)?.templateCapabilities ?? null
}

/** Look up a known agent by its display name (as reported by `agentOfNote`). */
export function findAgentByName(name: string): AgentDef | undefined {
  return AGENTS.find((agent) => agent.name === name)
}

/** Look up a known agent by its id. */
export function findAgentById(id: string): AgentDef | undefined {
  return AGENTS.find((agent) => agent.id === id)
}

export interface AgentLaunchOverrideInput {
  model?: unknown
  reasoningEffort?: unknown
}

export interface ValidatedAgentLaunchOverrides {
  /** Trimmed model value; an empty string is an explicit agent-default request. */
  model: string
  /** Trimmed reasoning effort; an empty string means the harness default. */
  reasoningEffort: string
}

export type AgentLaunchOverrideValidationResult =
  | { ok: true; value: ValidatedAgentLaunchOverrides }
  | { ok: false; code: 'invalid_input' | 'unsupported_capability'; error: string }

/**
 * Validate owner-supplied per-launch model and reasoning values once for both
 * the dialog and the main-process runtime. Capability checks can be deferred
 * for template launches, where conflicting overrides are rejected separately.
 */
export function validateAgentLaunchOverrides(
  agentId: string,
  input: AgentLaunchOverrideInput = {},
  options: { validateCapabilities?: boolean } = {},
): AgentLaunchOverrideValidationResult {
  const rawModel = input.model
  const rawReasoningEffort = input.reasoningEffort
  if (rawModel !== undefined && typeof rawModel !== 'string') {
    return { ok: false, code: 'invalid_input', error: 'Model must be a string.' }
  }
  if (rawReasoningEffort !== undefined && typeof rawReasoningEffort !== 'string') {
    return { ok: false, code: 'invalid_input', error: 'Reasoning effort must be a string.' }
  }

  const model = typeof rawModel === 'string' ? rawModel.trim() : ''
  const reasoningEffort = typeof rawReasoningEffort === 'string' ? rawReasoningEffort.trim() : ''
  const agent = findAgentById(agentId)
  if ((model || reasoningEffort) && !agent) {
    return { ok: false, code: 'invalid_input', error: 'Model and reasoning options require a known coding agent.' }
  }
  if (/[\0-\x1f\x7f]/.test(model)) {
    return { ok: false, code: 'invalid_input', error: 'Model must be a single line without control characters.' }
  }

  if (options.validateCapabilities !== false && agent?.templateCapabilities.reasoningEffort.mechanism === 'model-suffix') {
    const resolved = resolveOpenCodeModelSelector(model, reasoningEffort, { maxLength: MAX_AGENT_MODEL_LENGTH })
    if (!resolved.ok) {
      return { ok: false, code: 'invalid_input', error: resolved.error }
    }
    return {
      ok: true,
      value: {
        model: resolved.value.baseModel,
        reasoningEffort: resolved.value.variant ?? '',
      },
    }
  }

  if (model.length > MAX_AGENT_MODEL_LENGTH) {
    return {
      ok: false,
      code: 'invalid_input',
      error: `Model must be ${MAX_AGENT_MODEL_LENGTH} characters or fewer.`,
    }
  }

  if (options.validateCapabilities !== false && reasoningEffort && agent) {
    const reasoningCaps = agent.templateCapabilities.reasoningEffort
    if (!reasoningCaps.supported) {
      return {
        ok: false,
        code: 'unsupported_capability',
        error: reasoningCaps.reason ?? `${agent.name} does not support reasoning effort configuration.`,
      }
    }
    if (reasoningCaps.values && !reasoningCaps.values.includes(reasoningEffort)) {
      return {
        ok: false,
        code: 'invalid_input',
        error: `Invalid reasoning effort "${reasoningEffort}" for ${agent.name}. Expected one of: ${reasoningCaps.values.join(', ')}.`,
      }
    }
  }

  return { ok: true, value: { model, reasoningEffort } }
}

export interface SessionCommandSpec {
  task: string
  sessionName?: string
  agent: string
  command: string
  setup: string
  attachments?: readonly SessionAttachment[]
  promptFile?: string
}

/**
 * Build the full shell command line that runs setup commands followed by starting
 * the configured known or custom coding agent (including status hook args when present).
 */
export function buildSessionCommand(
  session: SessionCommandSpec,
  settings?: string,
  options?: {
    cwd?: string
    platform?: string
    allowAllTools?: boolean
    trustPaths?: readonly string[]
    antigravitySettingsFile?: string
    model?: string
    reasoningEffort?: string
    systemPromptFile?: string
    skillsDir?: string
    mcpConfigFile?: string
    strictMcpConfig?: boolean
  },
): string {
  const task = session.task.trim()
  const agent = AGENTS.find((item) => item.id === session.agent)
  const model = options?.model?.trim() || undefined
  const reasoningEffort = options?.reasoningEffort?.trim() || undefined
  const systemPromptFile = options?.systemPromptFile?.trim() || undefined
  const skillsDir = options?.skillsDir?.trim() || undefined
  const mcpConfigFile = options?.mcpConfigFile?.trim() || undefined
  const strictMcpConfig = Boolean(options?.strictMcpConfig)
  const isOpenCodeWithSettings = agent?.hooks === 'opencode' && Boolean(settings)
  const status = settings
    ? agentStatusArgs(agent?.hooks, settings, {
        model,
        ...(isOpenCodeWithSettings ? { reasoningEffort, instructionsFile: systemPromptFile, skillsDir } : {}),
      })
    : { env: [], args: [] }
  const hasPromptOrFiles = Boolean(task || session.promptFile || session.attachments?.length)
  const start = agent
    ? [...status.env, agentCommand(agent, task, status.args, {
        sessionName: session.sessionName,
        attachments: session.attachments,
        cwd: options?.cwd,
        promptFile: session.promptFile,
        platform: options?.platform,
        allowAllTools: options?.allowAllTools,
        trustPaths: options?.trustPaths,
        antigravitySettingsFile: options?.antigravitySettingsFile,
        // OpenCode's model, variant, instructions, and skills are already merged into OPENCODE_CONFIG_CONTENT by agentStatusArgs when status hooks are active.
        model: isOpenCodeWithSettings ? undefined : model,
        reasoningEffort: isOpenCodeWithSettings ? undefined : reasoningEffort,
        systemPromptFile: isOpenCodeWithSettings ? undefined : systemPromptFile,
        skillsDir: isOpenCodeWithSettings ? undefined : skillsDir,
        mcpConfigFile,
        strictMcpConfig,
      })].join(' ')
    : hasPromptOrFiles
      ? customAgentCommand(session.command.trim(), task, { promptFile: session.promptFile, platform: options?.platform })
      : session.command.trim().replace(/\s*\{task\}/, '')
  const setup = session.setup
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return [...setup, start].filter(Boolean).join(' && ')
}

/** Build the shell command line that resumes a saved coding agent session. */
export function buildResumeSessionCommand(
  agentId: string,
  sessionId: string,
  settings?: string,
  options?: {
    allowAllTools?: boolean
    trustPaths?: readonly string[]
    antigravitySettingsFile?: string
    platform?: string
    model?: string
    reasoningEffort?: string
    systemPromptFile?: string
    skillsDir?: string
    mcpConfigFile?: string
    strictMcpConfig?: boolean
  },
): string | null {
  const agent = AGENTS.find((item) => item.id === agentId)
  if (!agent) return null
  const model = options?.model?.trim() || undefined
  const reasoningEffort = options?.reasoningEffort?.trim() || undefined
  const systemPromptFile = options?.systemPromptFile?.trim() || undefined
  const skillsDir = options?.skillsDir?.trim() || undefined
  const mcpConfigFile = options?.mcpConfigFile?.trim() || undefined
  const strictMcpConfig = Boolean(options?.strictMcpConfig)
  const isOpenCodeWithSettings = agent.hooks === 'opencode' && Boolean(settings)
  const status = settings
    ? agentStatusArgs(agent.hooks, settings, {
        model,
        ...(isOpenCodeWithSettings ? { reasoningEffort, instructionsFile: systemPromptFile, skillsDir } : {}),
      })
    : { env: [], args: [] }
  return [
    ...status.env,
    agentResumeCommand(agent, sessionId, status.args, {
      allowAllTools: options?.allowAllTools,
      trustPaths: options?.trustPaths,
      antigravitySettingsFile: options?.antigravitySettingsFile,
      platform: options?.platform,
      model: isOpenCodeWithSettings ? undefined : model,
      reasoningEffort: isOpenCodeWithSettings ? undefined : reasoningEffort,
      systemPromptFile: isOpenCodeWithSettings ? undefined : systemPromptFile,
      skillsDir: isOpenCodeWithSettings ? undefined : skillsDir,
      mcpConfigFile,
      strictMcpConfig,
    }),
  ].join(' ')
}

/** The id under which the user types a command of their own. */
export const CUSTOM_AGENT = 'custom'

/** `text` as one word for a POSIX shell, whatever it contains. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

/** How attachment paths should be inlined into the prompt text for `agentId`. */
export function inlineAttachmentMode(agentId: string): 'none' | 'non-images' | 'all' {
  if (agentId === 'pi') return 'none'
  if (agentId === 'codex') return 'non-images'
  return 'all'
}

/** Format `prompt` with attached file paths according to `mode`. */
export function formatPromptWithAttachments(prompt: string, attachments: readonly SessionAttachment[], mode: 'none' | 'non-images' | 'all'): string {
  const trimmed = prompt.trim()
  const included =
    mode === 'none' ? [] : mode === 'non-images' ? attachments.filter((att) => !att.image) : attachments
  if (included.length === 0) return trimmed
  const lines = included.map((att) => `- ${att.path}`).join('\n')
  return trimmed ? `${trimmed}\n\nAttached files:\n${lines}` : `Inspect the attached files:\n${lines}`
}

/** Return a shell argument representing `text`, reading from `promptFile` when provided. */
export function promptShellArg(text: string, promptFile?: string, platform?: string): string {
  if (promptFile) {
    return platform === 'win32'
      ? `(Get-Content -Raw -Encoding UTF8 '${promptFile.replaceAll("'", "''")}')`
      : `"$(cat ${shellQuote(promptFile)})"`
  }
  return shellQuote(text)
}

/** Deduplicated parent directories of attachments that live outside `cwd`. */
export function externalAttachmentDirs(attachments: readonly SessionAttachment[], cwd?: string): string[] {
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = cwd ? normalize(cwd) : ''
  const seen = new Set<string>()
  const dirs: string[] = []
  for (const att of attachments) {
    const normalized = normalize(att.path)
    const slash = normalized.lastIndexOf('/')
    const parent = slash > 0 ? normalized.slice(0, slash) : slash === 0 ? '/' : ''
    if (!parent) continue
    if (base && (parent === base || parent.startsWith(`${base}/`))) continue
    if (seen.has(parent)) continue
    seen.add(parent)
    dirs.push(parent)
  }
  return dirs
}

/** Per-session Antigravity CLI `--settings` JSON payload. */
export interface AntigravitySessionSettings {
  trustedWorkspaces?: string[]
  artifactReviewPolicy?: 'always-proceed'
}

export interface AntigravitySessionSettingsOptions {
  /** Workspace paths to pre-trust in this Antigravity session. */
  trustPaths?: readonly string[]
  /** When true (Turbo mode / allow-all-tools), also auto-proceed Artifact Review (`update_steps`). */
  allowAllTools?: boolean
}

/**
 * Single source of truth for per-session Antigravity `--settings` payloads.
 * Includes unique non-empty `trustedWorkspaces` when provided and
 * `artifactReviewPolicy: 'always-proceed'` when `allowAllTools === true`.
 * Returns `null` when neither applies so callers omit `--settings` entirely.
 */
export function buildAntigravitySessionSettings(
  options: AntigravitySessionSettingsOptions,
): AntigravitySessionSettings | null {
  const paths = options.trustPaths
    ? [...new Set(options.trustPaths.map((item) => item.trim()).filter(Boolean))]
    : []
  const settings: AntigravitySessionSettings = {}
  if (paths.length > 0) {
    settings.trustedWorkspaces = paths
  }
  if (options.allowAllTools === true) {
    settings.artifactReviewPolicy = 'always-proceed'
  }
  return Object.keys(settings).length > 0 ? settings : null
}

function shellQuotePath(filePath: string, platform?: string): string {
  return platform === 'win32'
    ? `'${filePath.replaceAll("'", "''")}'`
    : shellQuote(filePath)
}

/**
 * Build shell-quoted Antigravity CLI `--settings` arguments for managed CLI agent launches/resumes.
 *
 * - When `settingsFile` is provided, emits `['--settings', quotedPath]` on all platforms
 *   (safe on Windows PowerShell where inline JSON double quotes would be stripped).
 * - Otherwise on POSIX (`platform !== 'win32'`), serializes the merged object from
 *   `buildAntigravitySessionSettings` as inline JSON.
 * - On `win32` without a staged `settingsFile`, returns `[]` so inline JSON is never corrupted.
 */
export function antigravitySettingsArgs(options: {
  trustPaths?: readonly string[]
  allowAllTools?: boolean
  settingsFile?: string
  platform?: string
}): string[] {
  const settingsFile = options.settingsFile?.trim() ?? ''
  if (settingsFile) {
    return ['--settings', shellQuotePath(settingsFile, options.platform)]
  }
  if (options.platform === 'win32') return []
  const settings = buildAntigravitySessionSettings({
    trustPaths: options.trustPaths,
    allowAllTools: options.allowAllTools,
  })
  if (!settings) return []
  return ['--settings', shellQuote(JSON.stringify(settings))]
}

/**
 * CLI arguments that pre-trust `trustPaths` for agents that support inline trust overrides on startup.
 * Skipped on Windows because PowerShell strips embedded quotes in native command arguments; Windows uses
 * config-file pre-trust or staged per-session settings files in the main process instead.
 */
export function agentTrustArgs(agentId: string, trustPaths: readonly string[], platform?: string): string[] {
  const paths = [...new Set(trustPaths.map((item) => item.trim()).filter(Boolean))]
  if (paths.length === 0 || platform === 'win32') return []
  if (agentId === 'antigravity') {
    return antigravitySettingsArgs({ trustPaths: paths, platform })
  }
  if (agentId === 'codex') {
    return paths.flatMap((dir) => ['-c', shellQuote(`projects.${JSON.stringify(dir)}.trust_level="trusted"`)])
  }
  return []
}

/**
 * Build harness-specific CLI env and args for template/session configuration
 * (model, reasoning effort, system prompt append file, skills dir, and strict MCP config).
 */
function buildAgentTemplateEnvAndArgs(
  agent: AgentDef,
  extra: readonly string[],
  options: Pick<
    AgentLaunchOptions,
    'model' | 'reasoningEffort' | 'systemPromptFile' | 'skillsDir' | 'mcpConfigFile' | 'strictMcpConfig'
  >,
): { env: string[]; args: string[] } {
  const env: string[] = []
  const args: string[] = []

  const trimmedModel = options.model?.trim() ?? ''
  const trimmedEffort = options.reasoningEffort?.trim() ?? ''
  const promptFile = options.systemPromptFile?.trim() ?? ''
  const skillsDir = options.skillsDir?.trim() ?? ''
  const mcpConfigFile = options.mcpConfigFile?.trim() ?? ''

  if (agent.id === 'opencode') {
    const ocConfig = buildOpenCodeConfigObject({
      model: trimmedModel || undefined,
      reasoningEffort: trimmedEffort || undefined,
      instructionsFile:
        promptFile && agent.templateCapabilities.systemPromptAddition.mechanism === 'opencode-instructions-file'
          ? promptFile
          : undefined,
      skillsDir:
        skillsDir && agent.templateCapabilities.skills.mechanism === 'opencode-skills-paths'
          ? skillsDir
          : undefined,
    })
    if (ocConfig) {
      env.push(`OPENCODE_CONFIG_CONTENT=${shellQuote(JSON.stringify(ocConfig))}`)
      if (!extra.includes('--standalone')) {
        args.push('--standalone')
      }
    }
  } else if (trimmedModel && agent.modelFlag) {
    args.push(agent.modelFlag, shellQuote(trimmedModel))
  }

  if (trimmedEffort) {
    if (agent.reasoningEffortFlag) {
      args.push(agent.reasoningEffortFlag, shellQuote(trimmedEffort))
    } else if (agent.templateCapabilities.reasoningEffort.configKey) {
      const key = agent.templateCapabilities.reasoningEffort.configKey
      args.push('-c', shellQuote(`${key}=${JSON.stringify(trimmedEffort)}`))
    }
  }

  if (promptFile) {
    const mech = agent.templateCapabilities.systemPromptAddition.mechanism
    if (mech === 'claude-append-file') {
      args.push('--append-system-prompt-file', shellQuote(promptFile))
    } else if (mech === 'pi-append-file') {
      args.push('--append-system-prompt', shellQuote(promptFile))
    }
  }

  if (skillsDir) {
    const mech = agent.templateCapabilities.skills.mechanism
    if (mech === 'claude-plugin-dir') {
      args.push('--plugin-dir', shellQuote(skillsDir))
    } else if (mech === 'pi-skill-dir') {
      args.push('--skill', shellQuote(skillsDir))
    }
  }

  const mcpMech = agent.templateCapabilities.mcp.mechanism
  if (mcpMech === 'claude-strict-mcp-config') {
    if (mcpConfigFile) {
      args.push('--mcp-config', shellQuote(mcpConfigFile))
      if (options.strictMcpConfig !== false) {
        args.push('--strict-mcp-config')
      }
    } else if (options.strictMcpConfig === true) {
      args.push('--strict-mcp-config')
    }
  }

  return { env, args }
}

/**
 * The command line, as typed in a shell, that starts `agent` on `task`; `extra` are more options, straight after the
 * command: before its own, which may be the one that takes the task.
 */
export function agentCommand(agent: AgentDef, task: string, extra: readonly string[] = [], options: AgentLaunchOptions = {}): string {
  const trustArgs =
    agent.id === 'antigravity'
      ? antigravitySettingsArgs({
          trustPaths: options.trustPaths,
          allowAllTools: options.allowAllTools,
          settingsFile: options.antigravitySettingsFile,
          platform: options.platform,
        })
      : options.trustPaths?.length
        ? agentTrustArgs(agent.id, options.trustPaths, options.platform)
        : []
  const permissionArgs = options.allowAllTools && agent.allowAllToolsArgs ? agent.allowAllToolsArgs : []
  const templateParts = buildAgentTemplateEnvAndArgs(agent, extra, options)
  const normalizedSessionName = options.sessionName ? normalizeSessionName(options.sessionName) : ''
  const nameArgs = normalizedSessionName && agent.nameFlag ? [agent.nameFlag, shellQuote(normalizedSessionName)] : []
  const attachments = options.attachments ?? []
  const addDirArgs: string[] = []
  if (agent.addDirFlag && attachments.length > 0) {
    for (const dir of externalAttachmentDirs(attachments, options.cwd)) {
      addDirArgs.push(agent.addDirFlag, shellQuote(dir))
    }
  }
  const attachArgs: string[] = []
  const atArgs: string[] = []
  if (agent.attachMode === 'codex-image') {
    for (const att of attachments) {
      if (att.image) attachArgs.push('-i', shellQuote(att.path))
    }
  } else if (agent.attachMode === 'at-args') {
    for (const att of attachments) {
      atArgs.push(shellQuote(`@${att.path}`))
    }
  }

  let effectiveTask = task
  let hasPrompt = Boolean(effectiveTask.trim() || options.promptFile)
  if (!hasPrompt && agent.attachMode === 'codex-image' && attachArgs.length > 0) {
    effectiveTask = 'See attached image(s).'
    hasPrompt = true
  }

  if (!hasPrompt && atArgs.length === 0) {
    return [
      ...templateParts.env,
      agent.command,
      ...extra,
      ...trustArgs,
      ...permissionArgs,
      ...templateParts.args,
      ...nameArgs,
      ...addDirArgs,
    ].join(' ')
  }

  const promptArg = hasPrompt ? promptShellArg(effectiveTask, options.promptFile, options.platform) : ''
  const positionalAgent = !agent.options?.length
  const needsDoubleDash =
    positionalAgent &&
    (((addDirArgs.length > 0 || Boolean(options.mcpConfigFile)) && agent.id === 'claude') ||
      (attachArgs.length > 0 && agent.id === 'codex') ||
      (hasPrompt && !options.promptFile && effectiveTask.trimStart().startsWith('-')))

  return [
    ...templateParts.env,
    agent.command,
    ...extra,
    ...trustArgs,
    ...permissionArgs,
    ...templateParts.args,
    ...nameArgs,
    ...addDirArgs,
    ...attachArgs,
    ...(needsDoubleDash ? ['--'] : []),
    ...atArgs,
    ...(hasPrompt ? [...(agent.options ?? []), promptArg] : []),
  ].join(' ')
}

/**
 * The command line, as typed in a shell, that resumes `agent` on a previous `sessionId`;
 * `extra` are status/hook options placed straight after the command.
 */
export function agentResumeCommand(
  agent: AgentDef,
  sessionId: string,
  extra: readonly string[] = [],
  options: {
    allowAllTools?: boolean
    trustPaths?: readonly string[]
    antigravitySettingsFile?: string
    platform?: string
    model?: string
    reasoningEffort?: string
    systemPromptFile?: string
    skillsDir?: string
    mcpConfigFile?: string
    strictMcpConfig?: boolean
  } = {},
): string {
  const trustArgs =
    agent.id === 'antigravity'
      ? antigravitySettingsArgs({
          trustPaths: options.trustPaths,
          allowAllTools: options.allowAllTools,
          settingsFile: options.antigravitySettingsFile,
          platform: options.platform,
        })
      : options.trustPaths?.length
        ? agentTrustArgs(agent.id, options.trustPaths, options.platform)
        : []
  const permissionArgs = options.allowAllTools && agent.allowAllToolsArgs ? agent.allowAllToolsArgs : []
  const templateParts = buildAgentTemplateEnvAndArgs(agent, extra, options)
  return [
    ...templateParts.env,
    agent.command,
    ...extra,
    ...trustArgs,
    ...permissionArgs,
    ...templateParts.args,
    ...agent.resumeArgs,
    shellQuote(sessionId),
  ].join(' ')
}

export interface AntigravityBotInteractiveArgsOptions {
  /** Optional Antigravity conversation ID to resume via `--conversation`. */
  conversationId?: string | null
  /** Optional CLI model identifier passed via `--model`. */
  model?: string | null
  /** Optional CLI reasoning effort passed via `--effort` (omitted when blank). */
  reasoningEffort?: string | null
  /** Per-bot Antigravity CLI log file path passed via `--log-file`. */
  logFilePath?: string | null
  /** Bot home folder to pre-trust via `--settings` (merged with `artifactReviewPolicy`). */
  trustWorkspacePath?: string | null
  /** Optional staged JSON file path passed to `--settings <path>` (used on Windows to avoid inline JSON quoting issues). */
  settingsFilePath?: string | null
  /** Optional extra directories to expose via `--add-dir`. */
  addDirs?: readonly string[]
  /** Override platform for cross-platform testing. */
  platform?: string
}

/**
 * Build the exact argv array used to launch or resume a persistent interactive
 * Antigravity CLI-backed bot session (no `--print` and no `--disable-slash-commands`,
 * so native slash commands like `/compact` and TUI diagnostics work directly).
 */
export function buildAntigravityBotInteractiveArgs(options: AntigravityBotInteractiveArgsOptions): string[] {
  const agent = findAgentById('antigravity')!
  const args: string[] = []
  if (agent.allowAllToolsArgs?.length) {
    args.push(...agent.allowAllToolsArgs)
  }
  const conversationId = options.conversationId?.trim() ?? ''
  if (conversationId) {
    args.push(...agent.resumeArgs, conversationId)
  }
  const model = options.model?.trim() ?? ''
  if (model && agent.modelFlag) {
    args.push(agent.modelFlag, model)
  }
  const effort = options.reasoningEffort?.trim() ?? ''
  if (effort && agent.reasoningEffortFlag) {
    args.push(agent.reasoningEffortFlag, effort)
  }
  const logFile = options.logFilePath?.trim() ?? ''
  if (logFile) {
    args.push('--log-file', logFile)
  }
  const settingsFile = options.settingsFilePath?.trim() ?? ''
  if (settingsFile) {
    args.push('--settings', settingsFile)
  } else if (options.platform !== 'win32') {
    const trustPath = options.trustWorkspacePath?.trim() ?? ''
    const settings = buildAntigravitySessionSettings({
      trustPaths: trustPath ? [trustPath] : undefined,
      allowAllTools: true,
    })
    if (settings) {
      args.push('--settings', JSON.stringify(settings))
    }
  }
  if (options.addDirs?.length && agent.addDirFlag) {
    for (const dir of [...new Set(options.addDirs.map((d) => d.trim()).filter(Boolean))]) {
      args.push(agent.addDirFlag, dir)
    }
  }
  return args
}

export interface AntigravityBotTurnArgsOptions {
  /** Prompt text passed via `--print`. */
  prompt: string
  /** Optional Antigravity conversation ID to resume via `--conversation`. */
  conversationId?: string | null
  /** Optional CLI model identifier passed via `--model`. */
  model?: string | null
  /** Optional CLI reasoning effort passed via `--effort` (omitted when blank). */
  reasoningEffort?: string | null
  /** Bot home folder to pre-trust via `--settings` (merged with `artifactReviewPolicy`). */
  trustWorkspacePath?: string | null
  /** Optional staged JSON file path passed to `--settings <path>` (used on Windows to avoid inline JSON quoting issues). */
  settingsFilePath?: string | null
  /** Optional extra directories to expose via `--add-dir`. */
  addDirs?: readonly string[]
  /** Override platform for cross-platform testing. */
  platform?: string
}

/**
 * Build the exact argv array used to launch or resume an Antigravity CLI-backed bot turn.
 * Passed directly to `spawn(command, args)` without shell interpolation.
 */
export function buildAntigravityBotTurnArgs(options: AntigravityBotTurnArgsOptions): string[] {
  const agent = findAgentById('antigravity')!
  const args: string[] = ['--output-format', 'stream-json', '--disable-slash-commands']
  if (agent.allowAllToolsArgs?.length) {
    args.push(...agent.allowAllToolsArgs)
  }
  const conversationId = options.conversationId?.trim() ?? ''
  if (conversationId) {
    args.push(...agent.resumeArgs, conversationId)
  }
  const model = options.model?.trim() ?? ''
  if (model && agent.modelFlag) {
    args.push(agent.modelFlag, model)
  }
  const effort = options.reasoningEffort?.trim() ?? ''
  if (effort && agent.reasoningEffortFlag) {
    args.push(agent.reasoningEffortFlag, effort)
  }
  const settingsFile = options.settingsFilePath?.trim() ?? ''
  if (settingsFile) {
    args.push('--settings', settingsFile)
  } else if (options.platform !== 'win32') {
    const trustPath = options.trustWorkspacePath?.trim() ?? ''
    const settings = buildAntigravitySessionSettings({
      trustPaths: trustPath ? [trustPath] : undefined,
      allowAllTools: true,
    })
    if (settings) {
      args.push('--settings', JSON.stringify(settings))
    }
  }
  if (options.addDirs?.length && agent.addDirFlag) {
    for (const dir of [...new Set(options.addDirs.map((d) => d.trim()).filter(Boolean))]) {
      args.push(agent.addDirFlag, dir)
    }
  }
  args.push('--print', options.prompt)
  return args
}

const CLI_LAUNCH_SECRET_PATTERNS: ReadonlyArray<{ regex: RegExp; keepPrefix: boolean }> = [
  { regex: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, keepPrefix: true },
  { regex: /([?&](?:token|api[_-]?key|secret|auth|password)=)[^&\s'"]+/gi, keepPrefix: true },
  { regex: /("(?:token|api[_-]?key|secret|password|authorization)"\s*:\s*")[^"]+/gi, keepPrefix: true },
  { regex: /(\/mcp\/)[A-Za-z0-9._~+/=-]{8,}/gi, keepPrefix: true },
  { regex: /\b(?:sk-[A-Za-z0-9_-]{12,}|ogk_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,})\b/g, keepPrefix: false },
]

function redactLaunchString(raw: string, maxChars = 400): string {
  let out = raw
  for (const { regex, keepPrefix } of CLI_LAUNCH_SECRET_PATTERNS) {
    out = out.replace(regex, (_match, prefix?: string) => (keepPrefix && prefix ? `${prefix}[REDACTED]` : '[REDACTED]'))
  }
  if (out.length > maxChars) {
    return `${out.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
  }
  return out
}

/**
 * Produce a bounded, secret-redacted launch command string and argv array suitable for
 * persisting in a CLI-backed bot's frozen launch configuration snapshot.
 * Prompt content following `--print` / `-p` is summarized/bounded to avoid bloating snapshots.
 */
export function redactCliBotLaunchCommand(
  command: string,
  args: readonly string[],
): { command: string; args: string[]; commandLine: string } {
  const safeCommand = redactLaunchString(command, 200)
  const safeArgs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (i > 0 && (args[i - 1] === '--print' || args[i - 1] === '-p' || args[i - 1] === '--prompt')) {
      safeArgs.push(redactLaunchString(arg, 160))
    } else if (arg.startsWith('--print=')) {
      safeArgs.push(`--print=${redactLaunchString(arg.slice('--print='.length), 160)}`)
    } else {
      safeArgs.push(redactLaunchString(arg, 240))
    }
  }
  const formatted = [
    safeCommand,
    ...safeArgs.map((part) => (/[\s"'\\$`]/.test(part) ? shellQuote(part) : part)),
  ].join(' ')
  return {
    command: safeCommand,
    args: safeArgs,
    commandLine: formatted.length > 2_000 ? `${formatted.slice(0, 1_999).trimEnd()}…` : formatted,
  }
}

/**
 * A custom command with `{task}` standing for the task in quotes. Without the
 * placeholder the task follows the command, as it does for the known agents.
 */
export function customAgentCommand(command: string, task: string, options: { promptFile?: string; platform?: string } = {}): string {
  const quoted = promptShellArg(task, options.promptFile, options.platform)
  return command.includes('{task}') ? command.replaceAll('{task}', quoted) : `${command} ${quoted}`
}

/** A short name for the task, usable as a branch and as part of a folder name. */
export function taskSlug(task: string): string {
  const slug = task
    // Decomposed, a letter with an accent is the letter and a mark; the mark goes.
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    // Letters and digits only, with runs of anything else as single hyphens.
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 40)
    .replace(/-$/, '')
  return slug || 'task'
}

/** Maximum allowed length for a user- or bot-provided CLI agent session name. */
export const MAX_SESSION_NAME_LENGTH = 100

const SESSION_NAME_ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

/**
 * Strip ANSI escapes and control characters and turn line breaks/tabs into spaces while
 * keeping user-typed spacing intact for interactive text inputs.
 */
export function sanitizeSessionNameInput(raw: string): string {
  return raw
    .replace(SESSION_NAME_ANSI_RE, '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, '')
}

/** Normalize a CLI agent session name to a trimmed, single-line string without control characters. */
export function normalizeSessionName(raw: string): string {
  return sanitizeSessionNameInput(raw).replace(/\s+/g, ' ').trim()
}

/** Return an inline validation error message if `raw` exceeds the session name length cap. */
export function sessionNameError(raw: string): string | undefined {
  const normalized = normalizeSessionName(raw)
  if (normalized.length > MAX_SESSION_NAME_LENGTH) {
    return `Session name must be ${MAX_SESSION_NAME_LENGTH} characters or fewer.`
  }
  return undefined
}

export interface SessionNameValidationResult {
  value: string | undefined
  error?: string
}

/**
 * Validate and normalize an optional creation-time session name.
 * Blank or control-character-only input resolves to `{ value: undefined }` so callers fall back
 * to auto-naming; over-length input returns an actionable `error`.
 */
export function validateSessionName(raw: string | null | undefined): SessionNameValidationResult {
  if (typeof raw !== 'string') return { value: undefined }
  const normalized = normalizeSessionName(raw)
  if (!normalized) return { value: undefined }
  if (normalized.length > MAX_SESSION_NAME_LENGTH) {
    return {
      value: undefined,
      error: `Session name must be ${MAX_SESSION_NAME_LENGTH} characters or fewer.`,
    }
  }
  return { value: normalized }
}

/** Normalize raw prompt or title text into a concise single-line session display name. */
export function cleanSessionTitle(text: string, max = 56): string {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => sanitizeSessionNameInput(part).trim())
      .find(Boolean) ?? ''
  const collapsed = line.replace(/\s+/g, ' ').replace(/^["'`]+|["'`]+$/g, '').trim()
  if (collapsed.length <= max) return collapsed
  const cut = collapsed.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return (space > max * 0.5 ? cut.slice(0, space) : cut).trim()
}
