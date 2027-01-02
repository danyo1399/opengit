/**
 * Session-scoped runtime artifact materialization, preflight resolution, and
 * lifecycle cleanup for CLI Agent Templates (FR-5, FR-6, FR-7, FR-8, FR-9, FR-10, TR-4, TR-5, TR-6).
 *
 * Security & isolation invariants:
 * - All session artifacts live strictly under `<profileDataDir>/cli-agent-runtime/sessions/<cliAgentId>/`
 *   (mode `0o700` dirs, `0o600` config/prompt files on POSIX) — NEVER `os.tmpdir()`, NEVER inside
 *   the repository worktree (zero `.agents/plugins/` or repo mutations), and NEVER touching global user config.
 * - Preflight resolves and validates ALL template resources (DB health, harness capabilities, skills + attachments,
 *   MCP servers + literal in-memory secrets) BEFORE creating worktrees, spawning PTYs, or recording sessions.
 * - Cleanup removes the session directory on exit, disposal, or startup failure, recreates from frozen revision
 *   on resume, and sweeps orphaned ended/crashed session dirs on app startup.
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { findAgentById, MAX_AGENT_MODEL_LENGTH, type AntigravitySessionSettings } from '../shared/agents'
import {
  MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES,
  utf8ByteLength,
  type CliAgentTemplateProvenance,
  type CliAgentTemplateProvenanceSkill,
  type CliAgentTemplateRevisionRecord,
} from '../shared/cliAgentTemplates'
import { resolveOpenCodeModelSelector } from '../shared/opencodeConfig'
import type { ResolvedTemplateMcpServer } from './mcp'
import { logger } from './log'

const log = logger('cli-agent-template-artifacts')

export const CLI_AGENT_RUNTIME_DIRNAME = 'cli-agent-runtime'
export const CLI_AGENT_SESSIONS_DIRNAME = 'sessions'
export const ANTIGRAVITY_SESSION_SETTINGS_FILENAME = 'antigravity-settings.json'

export interface ManagedSkillAttachmentSource {
  id: string
  originalName: string
  storedPath: string
  sizeBytes: number
  contentHash?: string | null
  isScript?: boolean
}

export interface ResolvedManagedTemplateSkill {
  id: number
  name: string
  description: string
  content: string
  attachments: ManagedSkillAttachmentSource[]
  fingerprint: string
}

export interface TemplateResourceResolvers {
  /** Whether `bots.sqlite` is currently degraded (fail-closed for templates with skills). */
  isBotsDbDegraded?: () => boolean
  /** Load a managed Skill Library skill and its profile-owned attachments by ID, or `null` if missing. */
  loadManagedSkill?: (skillId: number) => {
    id: number
    name: string
    description: string
    content: string
    attachments: ManagedSkillAttachmentSource[]
  } | null
  /** Resolve profile MCP servers with literal secrets in memory (rejects missing/disabled/OAuth/`!command`/unsupported). */
  resolveTemplateMcpServers?: (
    serverNames: readonly string[],
    harnessId: string,
  ) => Promise<ResolvedTemplateMcpServer[]>
}

export interface PreflightedTemplatePlan {
  revision: CliAgentTemplateRevisionRecord
  harnessId: string
  model: string
  reasoningEffort: string | null
  systemPromptAddition: string | null
  skills: ResolvedManagedTemplateSkill[]
  mcpServers: ResolvedTemplateMcpServer[]
  provenance: CliAgentTemplateProvenance
}

export interface MaterializedTemplateArtifacts {
  sessionDir: string
  systemPromptFile?: string
  skillsDir?: string
  mcpConfigFile?: string
  strictMcpConfig?: boolean
}

export class TemplatePreflightError extends Error {
  override readonly name = 'TemplatePreflightError'
  readonly code:
    | 'degraded'
    | 'unsupported_capability'
    | 'invalid_template'
    | 'skill_unavailable'
    | 'mcp_unavailable'

  constructor(
    code:
      | 'degraded'
      | 'unsupported_capability'
      | 'invalid_template'
      | 'skill_unavailable'
      | 'mcp_unavailable',
    message: string,
  ) {
    super(message)
    this.code = code
  }
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

function safeChmod(target: string, mode: number): void {
  if (process.platform === 'win32') return
  try {
    chmodSync(target, mode)
  } catch {
    // Best-effort on filesystems without POSIX mode bits.
  }
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  safeChmod(dir, 0o700)
}

function writePrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(path.dirname(filePath))
  writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 })
  safeChmod(filePath, 0o600)
}

function sanitizeSessionIdSegment(cliAgentId: string): string {
  const cleaned = cliAgentId.trim()
  if (!cleaned || /[/\\]|\.\./.test(cleaned)) {
    throw new Error(`Invalid CLI agent session ID for runtime directory: "${cliAgentId}"`)
  }
  return cleaned
}

/** Root directory storing per-session template runtime artifacts inside the active profile. */
export function cliAgentRuntimeSessionsRoot(profileDataDir: string): string {
  return path.join(profileDataDir, CLI_AGENT_RUNTIME_DIRNAME, CLI_AGENT_SESSIONS_DIRNAME)
}

/** Session-scoped runtime directory `<profileDataDir>/cli-agent-runtime/sessions/<cliAgentId>`. */
export function cliAgentSessionRuntimeDir(profileDataDir: string, cliAgentId: string): string {
  return path.join(cliAgentRuntimeSessionsRoot(profileDataDir), sanitizeSessionIdSegment(cliAgentId))
}

/**
 * Write a session-scoped Antigravity `--settings` JSON file (`0o600` on POSIX) under
 * `<profileDataDir>/cli-agent-runtime/sessions/<cliAgentId>/antigravity-settings.json`.
 * Used on Windows so `--settings <path>` avoids PowerShell stripping embedded double quotes.
 */
export function writeAntigravitySessionSettingsFile(
  profileDataDir: string,
  cliAgentId: string,
  settings: AntigravitySessionSettings,
): string {
  const sessionDir = cliAgentSessionRuntimeDir(profileDataDir, cliAgentId)
  ensurePrivateDir(sessionDir)
  const filePath = path.join(sessionDir, ANTIGRAVITY_SESSION_SETTINGS_FILENAME)
  writePrivateFile(filePath, `${JSON.stringify(settings, null, 2)}\n`)
  return filePath
}

/** Remove all session-scoped runtime artifacts for `cliAgentId` (idempotent). */
export function cleanupSessionRuntimeDir(profileDataDir: string, cliAgentId: string): boolean {
  try {
    const dir = cliAgentSessionRuntimeDir(profileDataDir, cliAgentId)
    if (!existsSync(dir)) return false
    rmSync(dir, { recursive: true, force: true })
    return true
  } catch (error) {
    log.warn('failed to clean up CLI agent session runtime directory', { cliAgentId, error })
    return false
  }
}

/**
 * Startup orphan sweep (FR-10, TR-4): delete any persisted session runtime directories
 * under `<profileDataDir>/cli-agent-runtime/sessions/` that do not belong to a currently live session.
 */
export function sweepOrphanedSessionRuntimeDirs(
  profileDataDir: string,
  liveCliAgentIds: ReadonlySet<string> = new Set(),
): { removed: string[]; failed: string[] } {
  const root = cliAgentRuntimeSessionsRoot(profileDataDir)
  const removed: string[] = []
  const failed: string[] = []
  if (!existsSync(root)) return { removed, failed }
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return { removed, failed }
  }
  for (const name of entries) {
    if (liveCliAgentIds.has(name)) continue
    const target = path.join(root, name)
    try {
      rmSync(target, { recursive: true, force: true })
      removed.push(name)
    } catch {
      failed.push(name)
    }
  }
  return { removed, failed }
}

/** Sanitize an attachment filename into a safe single path segment inside the materialized skill directory. */
function sanitizeSkillAttachmentFilename(originalName: string, fallbackId: string, used: Set<string>): string {
  const base = path.basename(originalName.replace(/\\/g, '/')).replace(/[\u0000-\u001F\u007F]/g, '').trim()
  let candidate = base && base !== '.' && base !== '..' && base.toLowerCase() !== 'skill.md'
    ? base
    : `attachment-${fallbackId}`
  if (!used.has(candidate.toLowerCase())) {
    used.add(candidate.toLowerCase())
    return candidate
  }
  const ext = path.extname(candidate)
  const stem = ext ? candidate.slice(0, -ext.length) : candidate
  for (let i = 2; ; i++) {
    const next = `${stem}-${i}${ext}`
    if (!used.has(next.toLowerCase())) {
      used.add(next.toLowerCase())
      return next
    }
  }
}

function formatSkillMarkdownDocument(skill: ResolvedManagedTemplateSkill, attachmentNames: readonly string[]): string {
  const safeName = skill.name.replace(/[\r\n]/g, ' ').trim()
  const safeDesc = skill.description.replace(/[\r\n]/g, ' ').trim()
  const frontmatter = [
    '---',
    `name: ${JSON.stringify(safeName)}`,
    `description: ${JSON.stringify(safeDesc)}`,
    '---',
    '',
  ].join('\n')
  const body = skill.content.trimEnd()
  if (attachmentNames.length === 0) {
    return `${frontmatter}${body}\n`
  }
  const fileList = attachmentNames.map((f) => `- \`./${f}\``).join('\n')
  return `${frontmatter}${body}\n\n## Bundled Files & Scripts\n\n${fileList}\n`
}

function computeManagedSkillFingerprint(skill: {
  id: number
  name: string
  description: string
  content: string
  attachments: readonly ManagedSkillAttachmentSource[]
}): string {
  const manifest = [...skill.attachments]
    .map((att) => ({
      originalName: att.originalName,
      sizeBytes: att.sizeBytes,
      contentHash: att.contentHash ?? (existsSync(att.storedPath) ? sha256Hex(readFileSync(att.storedPath)) : ''),
      isScript: Boolean(att.isScript),
    }))
    .sort((a, b) => a.originalName.localeCompare(b.originalName))
  return sha256Hex(
    JSON.stringify({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      content: skill.content,
      attachments: manifest,
    }),
  )
}

/**
 * Atomically preflight all template revision requirements and external profile resources
 * BEFORE creating any worktree, PTY, DB session row, or temporary files (FR-5, TR-6).
 */
export async function preflightTemplateRevision(
  revision: CliAgentTemplateRevisionRecord,
  resolvers: TemplateResourceResolvers,
): Promise<PreflightedTemplatePlan> {
  const agent = findAgentById(revision.harnessId)
  if (!agent) {
    throw new TemplatePreflightError(
      'invalid_template',
      `Template "${revision.name}" references unknown CLI harness "${revision.harnessId}".`,
    )
  }
  const caps = agent.templateCapabilities

  let model = revision.model.trim()
  if (!model || /[\0-\x1f\x7f]/.test(model)) {
    throw new TemplatePreflightError('invalid_template', `Template "${revision.name}" has an invalid or empty model.`)
  }

  let reasoningEffort = revision.reasoningEffort?.trim() || null
  if (caps.reasoningEffort.mechanism === 'model-suffix') {
    const resolved = resolveOpenCodeModelSelector(model, reasoningEffort, {
      maxLength: MAX_AGENT_MODEL_LENGTH,
    })
    if (!resolved.ok || !resolved.value.baseModel) {
      throw new TemplatePreflightError(
        'invalid_template',
        `Template "${revision.name}" has an invalid OpenCode model selector: ${!resolved.ok ? resolved.error : 'model is empty.'}`,
      )
    }
    model = resolved.value.baseModel
    reasoningEffort = resolved.value.variant
  } else if (reasoningEffort) {
    if (!caps.reasoningEffort.supported) {
      throw new TemplatePreflightError(
        'unsupported_capability',
        caps.reasoningEffort.reason ?? `${agent.name} does not support reasoning effort configuration.`,
      )
    }
    if (caps.reasoningEffort.values && !caps.reasoningEffort.values.includes(reasoningEffort)) {
      throw new TemplatePreflightError(
        'invalid_template',
        `Template "${revision.name}" specifies unsupported reasoning effort "${reasoningEffort}" for ${agent.name}.`,
      )
    }
  }

  let systemPromptAddition: string | null = null
  let systemPromptHash: string | null = null
  let systemPromptBytes = 0
  if (revision.systemPromptAddition && revision.systemPromptAddition.trim().length > 0) {
    if (revision.systemPromptAddition.includes('\0')) {
      throw new TemplatePreflightError(
        'invalid_template',
        `Template "${revision.name}" system prompt addition contains NUL bytes.`,
      )
    }
    systemPromptBytes = utf8ByteLength(revision.systemPromptAddition)
    if (systemPromptBytes > MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES) {
      throw new TemplatePreflightError(
        'invalid_template',
        `Template "${revision.name}" system prompt addition exceeds 32 KiB (${systemPromptBytes} bytes).`,
      )
    }
    if (!caps.systemPromptAddition.supported) {
      throw new TemplatePreflightError(
        'unsupported_capability',
        caps.systemPromptAddition.reason ?? `${agent.name} does not support native system prompt additions.`,
      )
    }
    systemPromptAddition = revision.systemPromptAddition
    systemPromptHash = sha256Hex(systemPromptAddition)
  }

  // Resolve managed Skill Library skills (fail-closed if degraded, missing, invalid, or duplicate slug).
  const resolvedSkills: ResolvedManagedTemplateSkill[] = []
  if (revision.skillIds.length > 0) {
    if (!caps.skills.supported) {
      throw new TemplatePreflightError(
        'unsupported_capability',
        caps.skills.reason ?? `${agent.name} does not support native per-session managed skills.`,
      )
    }
    if (resolvers.isBotsDbDegraded?.()) {
      throw new TemplatePreflightError(
        'degraded',
        `Cannot launch template "${revision.name}" because it references managed Skill Library skills while bots.sqlite is degraded.`,
      )
    }
    if (!resolvers.loadManagedSkill) {
      throw new TemplatePreflightError(
        'skill_unavailable',
        `Cannot launch template "${revision.name}": Skill Library service is unavailable.`,
      )
    }

    const seenSlugs = new Set<string>()
    for (const skillId of revision.skillIds) {
      const loaded = resolvers.loadManagedSkill(skillId)
      if (!loaded) {
        throw new TemplatePreflightError(
          'skill_unavailable',
          `Template "${revision.name}" references managed Skill Library skill #${skillId}, which was deleted or is unavailable.`,
        )
      }
      const slugKey = loaded.name.trim().toLowerCase()
      if (!slugKey || /[/\\]|\.\./.test(slugKey)) {
        throw new TemplatePreflightError(
          'skill_unavailable',
          `Managed Skill Library skill #${skillId} ("${loaded.name}") has an invalid skill name.`,
        )
      }
      if (seenSlugs.has(slugKey)) {
        throw new TemplatePreflightError(
          'skill_unavailable',
          `Template "${revision.name}" has a conflicting duplicate skill name "${loaded.name}".`,
        )
      }
      seenSlugs.add(slugKey)

      for (const att of loaded.attachments) {
        if (!att.storedPath || !existsSync(att.storedPath) || !statSync(att.storedPath, { throwIfNoEntry: false })?.isFile()) {
          throw new TemplatePreflightError(
            'skill_unavailable',
            `Managed Skill Library skill "${loaded.name}" is missing attachment "${att.originalName}" on disk.`,
          )
        }
      }

      const fingerprint = computeManagedSkillFingerprint(loaded)
      resolvedSkills.push({
        id: loaded.id,
        name: loaded.name.trim(),
        description: loaded.description,
        content: loaded.content,
        attachments: loaded.attachments,
        fingerprint,
      })
    }
  }

  // Resolve profile MCP servers strictly in memory (OAuth, !command, disabled, missing, secret errors fail preflight).
  let resolvedMcpServers: ResolvedTemplateMcpServer[] = []
  if (revision.mcpServerNames.length > 0) {
    if (!caps.mcp.supported || !caps.mcp.strictIsolation) {
      throw new TemplatePreflightError(
        'unsupported_capability',
        caps.mcp.reason ?? `${agent.name} does not support strict per-session MCP configuration.`,
      )
    }
    if (!resolvers.resolveTemplateMcpServers) {
      throw new TemplatePreflightError(
        'mcp_unavailable',
        `Cannot launch template "${revision.name}": profile MCP service is unavailable.`,
      )
    }
    try {
      resolvedMcpServers = await resolvers.resolveTemplateMcpServers(revision.mcpServerNames, revision.harnessId)
    } catch (error) {
      throw new TemplatePreflightError(
        'mcp_unavailable',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  const provenanceSkills: CliAgentTemplateProvenanceSkill[] = resolvedSkills.map((s) => ({
    id: s.id,
    name: s.name,
    fingerprint: s.fingerprint,
  }))

  const provenance: CliAgentTemplateProvenance = {
    templateId: revision.templateId,
    templateName: revision.name,
    revisionId: revision.id,
    revision: revision.revision,
    effectiveConfigHash: revision.effectiveConfigHash,
    harnessId: revision.harnessId,
    model,
    reasoningEffort,
    systemPromptHash,
    systemPromptBytes,
    skills: provenanceSkills,
    mcpServerNames: [...revision.mcpServerNames],
  }

  return {
    revision,
    harnessId: revision.harnessId,
    model,
    reasoningEffort,
    systemPromptAddition,
    skills: resolvedSkills,
    mcpServers: resolvedMcpServers,
    provenance,
  }
}

/**
 * Return true when a preflighted template requires a session-scoped runtime
 * artifact directory (for prompt files, materialized skills, or strict isolated
 * MCP config — including the empty-selection strict-isolation case).
 */
export function templateNeedsSessionArtifacts(plan: PreflightedTemplatePlan): boolean {
  const agent = findAgentById(plan.harnessId)
  const caps = agent?.templateCapabilities
  const strictMcpEnabled = Boolean(
    caps?.mcp.supported && caps.mcp.strictIsolation && caps.mcp.mechanism === 'claude-strict-mcp-config',
  )
  return Boolean(plan.systemPromptAddition || plan.skills.length > 0 || plan.mcpServers.length > 0 || strictMcpEnabled)
}

/**
 * Materialize session-scoped runtime artifacts under
 * `<profileDataDir>/cli-agent-runtime/sessions/<cliAgentId>/` with `0700`/`0600` permissions.
 * Cleans up the directory completely if any write fails.
 */
export function materializeTemplateSessionArtifacts(
  profileDataDir: string,
  cliAgentId: string,
  plan: PreflightedTemplatePlan,
): MaterializedTemplateArtifacts {
  const agent = findAgentById(plan.harnessId)
  if (!agent) {
    throw new TemplatePreflightError('invalid_template', `Unknown harness "${plan.harnessId}".`)
  }
  const caps = agent.templateCapabilities
  const sessionDir = cliAgentSessionRuntimeDir(profileDataDir, cliAgentId)

  // Recreate fresh session directory on launch or resume so stale files never linger.
  rmSync(sessionDir, { recursive: true, force: true })

  try {
    const strictMcpEnabled = Boolean(
      caps.mcp.supported && caps.mcp.strictIsolation && caps.mcp.mechanism === 'claude-strict-mcp-config',
    )
    const needsDir = Boolean(
      plan.systemPromptAddition || plan.skills.length > 0 || plan.mcpServers.length > 0 || strictMcpEnabled,
    )
    if (!needsDir) {
      return { sessionDir }
    }

    ensurePrivateDir(sessionDir)
    const result: MaterializedTemplateArtifacts = { sessionDir }

    // 1. System prompt addition file (0600).
    if (plan.systemPromptAddition) {
      const promptPath = path.join(sessionDir, 'system-prompt.md')
      writePrivateFile(promptPath, plan.systemPromptAddition)
      result.systemPromptFile = promptPath
    }

    // 2. Managed Skill Library skills + attachments/scripts.
    if (plan.skills.length > 0) {
      const mech = caps.skills.mechanism
      let skillsParentDir: string
      let harnessSkillsFlagDir: string

      if (mech === 'claude-plugin-dir') {
        const pluginDir = path.join(sessionDir, 'skills-plugin')
        const metaDir = path.join(pluginDir, '.claude-plugin')
        ensurePrivateDir(metaDir)
        writePrivateFile(
          path.join(metaDir, 'plugin.json'),
          JSON.stringify(
            {
              name: 'opengit-template-skills',
              description: 'Session-scoped managed skills materialized by OpenGit',
              version: '1.0.0',
            },
            null,
            2,
          ),
        )
        skillsParentDir = path.join(pluginDir, 'skills')
        harnessSkillsFlagDir = pluginDir
      } else {
        skillsParentDir = path.join(sessionDir, 'skills')
        harnessSkillsFlagDir = skillsParentDir
      }

      ensurePrivateDir(skillsParentDir)
      for (const skill of plan.skills) {
        const skillDir = path.join(skillsParentDir, skill.name)
        ensurePrivateDir(skillDir)
        const usedNames = new Set<string>(['skill.md'])
        const attachmentNames: string[] = []
        for (const att of skill.attachments) {
          const fileName = sanitizeSkillAttachmentFilename(att.originalName, att.id, usedNames)
          const destPath = path.join(skillDir, fileName)
          copyFileSync(att.storedPath, destPath)
          safeChmod(destPath, att.isScript ? 0o700 : 0o600)
          attachmentNames.push(fileName)
        }
        writePrivateFile(path.join(skillDir, 'SKILL.md'), formatSkillMarkdownDocument(skill, attachmentNames))
      }
      result.skillsDir = harnessSkillsFlagDir
    }

    // 3. Strict isolated per-session MCP configuration file (0600).
    // Always write an empty `{ "mcpServers": {} }` config with `--strict-mcp-config`
    // for harnesses supporting strict MCP isolation — even when the template selects
    // zero MCP servers — so global user MCP servers are excluded on launch and resume.
    if (strictMcpEnabled) {
      const mcpServersDoc: Record<string, Record<string, unknown>> = {}
      for (const srv of plan.mcpServers) {
        if (srv.transport === 'stdio') {
          mcpServersDoc[srv.name] = {
            type: 'stdio',
            command: srv.command!,
            ...(srv.args?.length ? { args: srv.args } : {}),
            ...(srv.env && Object.keys(srv.env).length > 0 ? { env: srv.env } : {}),
            ...(srv.cwd ? { cwd: srv.cwd } : {}),
          }
        } else {
          mcpServersDoc[srv.name] = {
            type: 'http',
            url: srv.url!,
            ...(srv.headers && Object.keys(srv.headers).length > 0 ? { headers: srv.headers } : {}),
          }
        }
      }
      const mcpPath = path.join(sessionDir, 'mcp-config.json')
      writePrivateFile(mcpPath, JSON.stringify({ mcpServers: mcpServersDoc }, null, 2))
      result.mcpConfigFile = mcpPath
      result.strictMcpConfig = true
    }

    return result
  } catch (error) {
    rmSync(sessionDir, { recursive: true, force: true })
    throw error
  }
}
