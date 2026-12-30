/**
 * Profile-scoped MCP server configuration store and IPC service.
 *
 * - Persists Pi-compatible `mcpServers` entries at `<profileDataDir>/agent-runtime/mcp.json`
 *   with opengit-only metadata stripped before writing or handing entries to Pi SDK.
 * - Persists opengit-only per-server metadata (`defaultForNewBots`) separately at
 *   `<profileDataDir>/mcp-meta.json`.
 * - Resolves `${secret:NAME}` placeholders strictly in memory from the profile's
 *   managed secrets store (#97), preserving Pi-native `${VAR}` / `!cmd` syntax and
 *   never leaking secret values into disk files, errors, or logs.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { McpApi } from '../shared/api'
import {
  checkMcpServerTemplateCompatibility,
} from '../shared/cliAgentTemplates'
import {
  collectMcpServerSecretReferences,
  isHttpMcpServerConfig,
  isStdioMcpServerConfig,
  mcpServerNamespace,
  prepareServerConfigForBotSession,
  sanitizeMcpServerConfigForPi,
  serverUsesOAuth,
  validateMcpServerName,
  type McpListResult,
  type McpSaveServerInput,
  type McpServerConfig,
  type McpServerRecord,
  type McpServerStatus,
  type McpSignInResult,
  type McpSignOutResult,
  type McpTestConnectionResult,
} from '../shared/mcp'
import { findInvalidSecretPlaceholders, SECRET_PLACEHOLDER_PATTERN } from '../shared/secrets'
import { logger } from './log'
import {
  createMcpCliAdapter,
  DEFAULT_MCP_SIGN_IN_TIMEOUT_MS,
  McpCommandApiUnavailableError,
  type McpCliAdapter,
} from './mcpCli'
import { SecretResolutionError, type SecretsStore } from './secrets'

const log = logger('mcp')

export const MCP_CONFIG_FILENAME = 'mcp.json'
export const MCP_META_FILENAME = 'mcp-meta.json'
const META_VERSION = 1

export interface ResolvedBotMcpServerEntry {
  name: string
  config: McpServerConfig
  source: string
  scope: 'global'
}

export interface ResolvedBotMcpConfig {
  servers: ResolvedBotMcpServerEntry[]
  errors: string[]
  /** Names of enabled servers that were assigned to this bot (even if secret resolution failed). */
  assignedEnabledNames: string[]
}

interface StoredMcpMeta {
  version: number
  /** Per-server `defaultForNewBots` preference (defaults to `true` when absent). */
  defaultForNewBots: Record<string, boolean>
}

export interface CreateMcpServiceOptions {
  /** Active profile data directory (`<profileDataDir>`). */
  dataDir: () => string
  /** Active profile Pi agent directory (`<profileDataDir>/agent-runtime`). */
  agentDir: () => string
  /** Profile-scoped managed secrets store (#97) for in-memory `${secret:NAME}` resolution. */
  secrets: SecretsStore
  /** Opens OAuth authorization URLs in the user's browser (or test link capture). */
  openExternal: (url: string) => Promise<void> | void
  /** Optional CLI/OAuth adapter override (for unit tests). */
  cli?: McpCliAdapter
  /** Optional broadcast hook notified whenever MCP config or cached status changes. */
  onChanged?: (state: McpListResult) => void
  /** Optional callback invoked when MCP config, credentials, or referenced secrets change (to reload live bots). */
  onConfigChanged?: (reason: { serverNames?: string[] }) => void
}

export interface ResolvedTemplateMcpServer {
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
}

export interface McpService {
  api: McpApi
  /** Adapter exposed so `piBackend` shares the exact same profile-scoped credential store helper. */
  cli: McpCliAdapter
  list(options?: { probe?: boolean }): Promise<McpListResult>
  /** Names of enabled servers currently flagged `defaultForNewBots`. */
  defaultServerNamesForNewBots(): Promise<string[]>
  /** Names of all currently enabled profile servers. */
  enabledServerNames(): Promise<Set<string>>
  /** Build a sanitized, direct-exposure, secret-resolved MCP config for one bot's assigned servers. */
  resolveBotMcpConfig(assignedServerNames: readonly string[]): Promise<ResolvedBotMcpConfig>
  /**
   * Resolve explicit profile MCP servers for a CLI Agent Template session in memory.
   * Rejects missing, disabled, OAuth, Pi `!command`, unsupported-transport, or missing-secret servers.
   * Resolves `${secret:NAME}` placeholders to exact literal values without Pi `$$` escaping.
   */
  resolveTemplateMcpServers(
    serverNames: readonly string[],
    harnessId: string,
  ): Promise<ResolvedTemplateMcpServer[]>
  /** Record a connection notice/error emitted by a live bot session's MCP extension. */
  recordSessionNotice(message: string, level?: 'info' | 'warning' | 'error'): void
  /** Re-broadcast status and notify bots when managed secrets change. */
  notifySecretsChanged(): Promise<void>
  /** Abort any in-flight OAuth sign-ins on app shutdown. */
  shutdown(): void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    await fs.rename(tmp, filePath)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Resolve `${secret:NAME}` placeholders in a single Pi config value in memory while:
 * - Leaving Pi-native `${ENV_VAR}`, `$ENV_VAR`, and `!command` untouched.
 * - Escaping `$` -> `$$` inside resolved secret values so Pi never expands `$` inside secrets.
 * - Escaping a leading `!` -> `$!` when a non-command value begins with `!` after secret expansion.
 */
export async function resolvePiConfigValueWithSecrets(value: string, secrets: SecretsStore): Promise<string> {
  if (!value || !value.includes('${secret:')) return value
  const invalid = findInvalidSecretPlaceholders(value)
  if (invalid.length > 0) {
    // Delegate to secrets store so error format and SecretResolutionError code stay consistent.
    await secrets.resolveSecretPlaceholders(value)
  }

  const matches: Array<{ full: string; start: number; end: number }> = []
  SECRET_PLACEHOLDER_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SECRET_PLACEHOLDER_PATTERN.exec(value)) !== null) {
    matches.push({ full: match[0], start: match.index, end: match.index + match[0].length })
  }
  if (matches.length === 0) return value

  // Validate/resolve all placeholders up front so a multi-secret error reports all missing names.
  await secrets.resolveSecretPlaceholders(matches.map((m) => m.full).join(' '))

  const resolvedParts: string[] = []
  let cursor = 0
  for (const item of matches) {
    resolvedParts.push(value.slice(cursor, item.start))
    const rawSecret = await secrets.resolveSecretPlaceholders(item.full)
    // Escape `$` so Pi's `resolveConfigValue` treats the secret value as literal characters.
    const escapedSecret = value.startsWith('!') ? rawSecret : rawSecret.split('$').join('$$')
    resolvedParts.push(escapedSecret)
    cursor = item.end
  }
  resolvedParts.push(value.slice(cursor))
  const combined = resolvedParts.join('')

  if (!value.startsWith('!') && combined.startsWith('!')) {
    return `$${combined}`
  }
  return combined
}

/** Resolve `${secret:NAME}` placeholders in a server config's `env`, `headers`, and `oauth.clientSecret` in memory. */
export async function resolveServerConfigSecretsForPi(
  config: McpServerConfig,
  secrets: SecretsStore,
): Promise<McpServerConfig> {
  const copy: McpServerConfig = structuredClone(config)
  if (isStdioMcpServerConfig(copy) && copy.env) {
    const resolvedEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(copy.env)) {
      resolvedEnv[k] = await resolvePiConfigValueWithSecrets(v, secrets)
    }
    copy.env = resolvedEnv
  }
  if (isHttpMcpServerConfig(copy)) {
    if (copy.headers) {
      const resolvedHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(copy.headers)) {
        resolvedHeaders[k] = await resolvePiConfigValueWithSecrets(v, secrets)
      }
      copy.headers = resolvedHeaders
    }
    if (copy.oauth?.clientSecret) {
      copy.oauth = {
        ...copy.oauth,
        clientSecret: await resolvePiConfigValueWithSecrets(copy.oauth.clientSecret, secrets),
      }
    }
  }
  return copy
}

export function createMcpService(options: CreateMcpServiceOptions): McpService {
  const cli = options.cli ?? createMcpCliAdapter()
  const statusCache = new Map<string, McpServerStatus>()
  const activeSignIns = new Map<string, AbortController>()
  let writeChain: Promise<void> = Promise.resolve()

  const configPath = () => path.join(options.agentDir(), MCP_CONFIG_FILENAME)
  const metaPath = () => path.join(options.dataDir(), MCP_META_FILENAME)

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(fn, fn)
    writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async function readRawConfigDoc(): Promise<{
    rawDoc: Record<string, unknown>
    servers: Map<string, McpServerConfig>
    errors: string[]
  }> {
    const file = configPath()
    let parsed: unknown
    try {
      const content = await fs.readFile(file, 'utf8')
      parsed = JSON.parse(content) as unknown
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { rawDoc: { mcpServers: {} }, servers: new Map(), errors: [] }
      }
      return {
        rawDoc: { mcpServers: {} },
        servers: new Map(),
        errors: [`Could not read ${MCP_CONFIG_FILENAME}: ${error instanceof Error ? error.message : String(error)}`],
      }
    }

    if (!isPlainRecord(parsed)) {
      return {
        rawDoc: { mcpServers: {} },
        servers: new Map(),
        errors: [`${MCP_CONFIG_FILENAME} must contain a JSON object.`],
      }
    }

    const rawServers = parsed.mcpServers
    if (rawServers !== undefined && !isPlainRecord(rawServers)) {
      return {
        rawDoc: { ...parsed, mcpServers: {} },
        servers: new Map(),
        errors: [`"mcpServers" in ${MCP_CONFIG_FILENAME} must be an object.`],
      }
    }

    const servers = new Map<string, McpServerConfig>()
    const errors: string[] = []
    for (const [name, rawEntry] of Object.entries(rawServers ?? {})) {
      const nameErr = validateMcpServerName(name)
      if (nameErr) {
        errors.push(`Server "${name}": ${nameErr}`)
        continue
      }
      try {
        servers.set(name, sanitizeMcpServerConfigForPi(rawEntry))
      } catch (error) {
        errors.push(`Server "${name}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { rawDoc: parsed, servers, errors }
  }

  async function writeConfigDoc(rawDoc: Record<string, unknown>, servers: ReadonlyMap<string, McpServerConfig>): Promise<void> {
    const mcpServers: Record<string, McpServerConfig> = {}
    for (const [name, cfg] of servers.entries()) {
      mcpServers[name] = sanitizeMcpServerConfigForPi(cfg)
    }
    const nextDoc: Record<string, unknown> = {
      ...rawDoc,
      mcpServers,
    }
    await writeJsonAtomic(configPath(), nextDoc)
  }

  async function readMeta(): Promise<StoredMcpMeta> {
    try {
      const parsed = JSON.parse(await fs.readFile(metaPath(), 'utf8')) as unknown
      if (!isPlainRecord(parsed)) return { version: META_VERSION, defaultForNewBots: {} }
      const rawDefaults = isPlainRecord(parsed.defaultForNewBots) ? parsed.defaultForNewBots : {}
      const defaults: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(rawDefaults)) {
        if (typeof v === 'boolean') defaults[k] = v
      }
      return { version: META_VERSION, defaultForNewBots: defaults }
    } catch {
      return { version: META_VERSION, defaultForNewBots: {} }
    }
  }

  async function writeMeta(meta: StoredMcpMeta): Promise<void> {
    await writeJsonAtomic(metaPath(), {
      version: META_VERSION,
      defaultForNewBots: meta.defaultForNewBots,
    })
  }

  async function redactText(text: string | undefined): Promise<string | undefined> {
    if (!text) return undefined
    try {
      return await options.secrets.redactSecrets(text)
    } catch {
      return text
    }
  }

  async function buildListResult(opts?: { probe?: boolean }): Promise<McpListResult> {
    await writeChain
    const [{ servers, errors }, meta, secretsList, cliAvailable] = await Promise.all([
      readRawConfigDoc(),
      readMeta(),
      options.secrets.list().catch(() => ({ secrets: [], encryptionAvailable: true, hasPlaintextFallback: false })),
      cli.isAvailable().catch(() => false),
    ])

    const knownSecretNames = new Set(secretsList.secrets.map((s) => s.name))
    const agentDir = options.agentDir()
    const cwd = options.dataDir()

    if (opts?.probe) {
      await Promise.all(
        [...servers.entries()].map(async ([name, config]) => {
          if (config.enabled === false) {
            statusCache.set(name, { state: 'disabled', tools: [], checkedAt: Date.now() })
            return
          }
          try {
            const resolved = await resolveServerConfigSecretsForPi(
              prepareServerConfigForBotSession(config),
              options.secrets,
            )
            const status = await cli.probeServer({
              name,
              config: resolved,
              source: configPath(),
              agentDir,
              cwd,
            })
            const redactedError = await redactText(status.error)
            statusCache.set(name, {
              ...status,
              ...(redactedError ? { error: redactedError } : { error: undefined }),
            })
          } catch (error) {
            const msg =
              error instanceof SecretResolutionError || error instanceof McpCommandApiUnavailableError
                ? error.message
                : ((await redactText(error instanceof Error ? error.message : String(error))) ?? 'Connection failed.')
            statusCache.set(name, {
              state: 'failed',
              tools: [],
              error: msg,
              checkedAt: Date.now(),
            })
          }
        }),
      )
    }

    const records: McpServerRecord[] = []
    for (const [name, config] of [...servers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const enabled = config.enabled !== false
      const transport = isHttpMcpServerConfig(config) ? 'http' : 'stdio'
      const usesOAuth = serverUsesOAuth(config)
      const hasOAuthCredentials =
        usesOAuth && isHttpMcpServerConfig(config)
          ? await cli.hasStoredCredentials(name, config.url, agentDir)
          : undefined
      const secretRefs = collectMcpServerSecretReferences(config)
      const missingSecrets = secretRefs.names.filter((s) => !knownSecretNames.has(s))
      const invalidSecretReferences = secretRefs.invalid

      let status: McpServerStatus
      if (!enabled) {
        status = { state: 'disabled', tools: [] }
      } else {
        const cached = statusCache.get(name)
        if (cached && cached.state !== 'disabled') {
          status = cached
        } else if (missingSecrets.length > 0 || invalidSecretReferences.length > 0) {
          status = {
            state: 'failed',
            tools: [],
            error:
              invalidSecretReferences.length > 0
                ? `Invalid secret placeholder: ${invalidSecretReferences.join(', ')}`
                : `Missing secret${missingSecrets.length === 1 ? '' : 's'}: ${missingSecrets.join(', ')}`,
          }
        } else {
          status = { state: 'unknown', tools: [] }
        }
      }

      records.push({
        name,
        transport,
        config,
        enabled,
        defaultForNewBots: meta.defaultForNewBots[name] ?? true,
        usesOAuth,
        ...(hasOAuthCredentials !== undefined ? { hasOAuthCredentials } : {}),
        status,
        ...(missingSecrets.length > 0 ? { missingSecrets } : {}),
        ...(invalidSecretReferences.length > 0 ? { invalidSecretReferences } : {}),
      })
    }

    return {
      servers: records,
      errors,
      cliAvailable,
    }
  }

  async function broadcastState(): Promise<McpListResult> {
    const state = await buildListResult()
    options.onChanged?.(state)
    return state
  }

  const list = (opts?: { probe?: boolean }): Promise<McpListResult> => buildListResult(opts)

  const saveServer = async (input: McpSaveServerInput): Promise<McpServerRecord> => {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    const nameErr = validateMcpServerName(name)
    if (nameErr) throw new Error(nameErr)
    const previousName = typeof input.previousName === 'string' && input.previousName.trim() ? input.previousName.trim() : undefined
    const sanitized = sanitizeMcpServerConfigForPi(input.config)

    const saved = await runSerialized(async () => {
      const { rawDoc, servers } = await readRawConfigDoc()
      const meta = await readMeta()

      // Prevent colliding namespaces (`my-server` vs `my_server`).
      const targetNs = mcpServerNamespace(name)
      for (const existingName of servers.keys()) {
        if (existingName === name || existingName === previousName) continue
        if (mcpServerNamespace(existingName) === targetNs) {
          throw new Error(`Server name "${name}" conflicts with existing server "${existingName}" (same tool namespace).`)
        }
      }

      const existed = servers.has(name) || (previousName !== undefined && servers.has(previousName))
      if (previousName && previousName !== name) {
        if (servers.has(name)) {
          throw new Error(`An MCP server named "${name}" already exists.`)
        }
        servers.delete(previousName)
        statusCache.delete(previousName)
        const priorDefault = meta.defaultForNewBots[previousName]
        delete meta.defaultForNewBots[previousName]
        if (input.defaultForNewBots !== undefined) {
          meta.defaultForNewBots[name] = Boolean(input.defaultForNewBots)
        } else if (priorDefault !== undefined) {
          meta.defaultForNewBots[name] = priorDefault
        } else {
          meta.defaultForNewBots[name] = true
        }
      } else {
        if (input.defaultForNewBots !== undefined) {
          meta.defaultForNewBots[name] = Boolean(input.defaultForNewBots)
        } else if (!existed) {
          meta.defaultForNewBots[name] = true
        }
      }

      servers.set(name, sanitized)
      statusCache.delete(name)
      await writeConfigDoc(rawDoc, servers)
      await writeMeta(meta)
      return { affected: previousName && previousName !== name ? [previousName, name] : [name] }
    })

    const state = await broadcastState()
    options.onConfigChanged?.({ serverNames: saved.affected })
    const record = state.servers.find((s) => s.name === name)
    if (!record) throw new Error(`MCP server "${name}" could not be loaded after saving.`)
    return record
  }

  const deleteServer = async (name: string): Promise<McpListResult> => {
    const target = name.trim()
    activeSignIns.get(target)?.abort()
    activeSignIns.delete(target)

    const removed = await runSerialized(async () => {
      const { rawDoc, servers } = await readRawConfigDoc()
      const meta = await readMeta()
      const existed = servers.delete(target)
      delete meta.defaultForNewBots[target]
      statusCache.delete(target)
      if (existed) {
        await writeConfigDoc(rawDoc, servers)
      }
      await writeMeta(meta)
      return existed
    })

    const state = await broadcastState()
    if (removed) {
      options.onConfigChanged?.({ serverNames: [target] })
    }
    return state
  }

  const setDefaultForNewBots = async (name: string, defaultForNewBots: boolean): Promise<McpServerRecord> => {
    const target = name.trim()
    await runSerialized(async () => {
      const { servers } = await readRawConfigDoc()
      if (!servers.has(target)) {
        throw new Error(`No MCP server named "${target}".`)
      }
      const meta = await readMeta()
      meta.defaultForNewBots[target] = Boolean(defaultForNewBots)
      await writeMeta(meta)
    })

    const state = await broadcastState()
    const record = state.servers.find((s) => s.name === target)
    if (!record) throw new Error(`No MCP server named "${target}".`)
    return record
  }

  const testConnection = async (name: string): Promise<McpTestConnectionResult> => {
    const target = name.trim()
    await writeChain
    const { servers } = await readRawConfigDoc()
    const config = servers.get(target)
    if (!config) {
      throw new Error(`No MCP server named "${target}".`)
    }
    if (config.enabled === false) {
      const status: McpServerStatus = { state: 'disabled', tools: [], checkedAt: Date.now() }
      statusCache.set(target, status)
      await broadcastState()
      return { name: target, ok: false, status }
    }

    let status: McpServerStatus
    try {
      const resolved = await resolveServerConfigSecretsForPi(
        prepareServerConfigForBotSession(config),
        options.secrets,
      )
      const probed = await cli.probeServer({
        name: target,
        config: resolved,
        source: configPath(),
        agentDir: options.agentDir(),
        cwd: options.dataDir(),
      })
      const redactedError = await redactText(probed.error)
      status = {
        ...probed,
        ...(redactedError ? { error: redactedError } : { error: undefined }),
      }
    } catch (error) {
      const msg =
        error instanceof SecretResolutionError || error instanceof McpCommandApiUnavailableError
          ? error.message
          : ((await redactText(error instanceof Error ? error.message : String(error))) ?? 'Connection test failed.')
      status = {
        state: 'failed',
        tools: [],
        error: msg,
        checkedAt: Date.now(),
      }
    }

    statusCache.set(target, status)
    await broadcastState()
    return {
      name: target,
      ok: status.state === 'connected',
      status,
    }
  }

  const signIn = async (name: string, opts?: { timeoutSeconds?: number }): Promise<McpSignInResult> => {
    const target = name.trim()
    await writeChain
    const { servers } = await readRawConfigDoc()
    const config = servers.get(target)
    if (!config) {
      throw new Error(`No MCP server named "${target}".`)
    }
    if (config.enabled === false) {
      throw new Error(`Enable MCP server "${target}" before signing in.`)
    }
    if (!serverUsesOAuth(config)) {
      throw new Error(`MCP server "${target}" does not use OAuth.`)
    }

    // Cancel any previous in-flight sign-in for this server.
    activeSignIns.get(target)?.abort()
    const controller = new AbortController()
    activeSignIns.set(target, controller)

    try {
      const resolved = await resolveServerConfigSecretsForPi(
        prepareServerConfigForBotSession(config),
        options.secrets,
      )
      const timeoutMs =
        typeof opts?.timeoutSeconds === 'number' && Number.isFinite(opts.timeoutSeconds) && opts.timeoutSeconds > 0
          ? opts.timeoutSeconds * 1000
          : DEFAULT_MCP_SIGN_IN_TIMEOUT_MS

      const outcome = await cli.signIn({
        name: target,
        config: resolved,
        source: configPath(),
        agentDir: options.agentDir(),
        cwd: options.dataDir(),
        openUrl: (url) => {
          void Promise.resolve(options.openExternal(url)).catch((error) => {
            log.warn('failed to open OAuth authorization URL', { server: target, error })
          })
        },
        timeoutMs,
        signal: controller.signal,
      })

      const redactedError = await redactText(outcome.error)
      const redactedStatusError = await redactText(outcome.status.error)
      const status: McpServerStatus = {
        ...outcome.status,
        ...(redactedStatusError ? { error: redactedStatusError } : { error: undefined }),
      }
      statusCache.set(target, status)
      await broadcastState()
      if (outcome.ok) {
        options.onConfigChanged?.({ serverNames: [target] })
      }
      return {
        name: target,
        ok: outcome.ok,
        status,
        ...(redactedError ? { error: redactedError } : {}),
        ...(outcome.cancelled ? { cancelled: true } : {}),
      }
    } catch (error) {
      const msg =
        error instanceof SecretResolutionError || error instanceof McpCommandApiUnavailableError
          ? error.message
          : ((await redactText(error instanceof Error ? error.message : String(error))) ?? 'Sign-in failed.')
      const status: McpServerStatus = {
        state: 'failed',
        tools: [],
        error: msg,
        checkedAt: Date.now(),
      }
      statusCache.set(target, status)
      await broadcastState()
      return { name: target, ok: false, status, error: msg }
    } finally {
      if (activeSignIns.get(target) === controller) {
        activeSignIns.delete(target)
      }
    }
  }

  const cancelSignIn = async (name: string): Promise<boolean> => {
    const target = name.trim()
    const controller = activeSignIns.get(target)
    if (!controller) return false
    controller.abort()
    activeSignIns.delete(target)
    return true
  }

  const signOut = async (name: string): Promise<McpSignOutResult> => {
    const target = name.trim()
    activeSignIns.get(target)?.abort()
    activeSignIns.delete(target)

    await writeChain
    const { servers } = await readRawConfigDoc()
    const config = servers.get(target)
    if (!config) {
      throw new Error(`No MCP server named "${target}".`)
    }
    if (!serverUsesOAuth(config) || !isHttpMcpServerConfig(config)) {
      throw new Error(`MCP server "${target}" does not use OAuth.`)
    }

    const { removed } = await cli.signOut({
      name: target,
      serverUrl: config.url,
      agentDir: options.agentDir(),
      cwd: options.dataDir(),
    })

    const status: McpServerStatus =
      config.enabled === false
        ? { state: 'disabled', tools: [], checkedAt: Date.now() }
        : { state: 'needs-auth', tools: [], checkedAt: Date.now() }
    statusCache.set(target, status)
    await broadcastState()
    options.onConfigChanged?.({ serverNames: [target] })
    return { name: target, removed, status }
  }

  const defaultServerNamesForNewBots = async (): Promise<string[]> => {
    await writeChain
    const [{ servers }, meta] = await Promise.all([readRawConfigDoc(), readMeta()])
    const names: string[] = []
    for (const [name, config] of [...servers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (config.enabled === false) continue
      if (meta.defaultForNewBots[name] ?? true) {
        names.push(name)
      }
    }
    return names
  }

  const enabledServerNames = async (): Promise<Set<string>> => {
    await writeChain
    const { servers } = await readRawConfigDoc()
    const enabled = new Set<string>()
    for (const [name, config] of servers.entries()) {
      if (config.enabled !== false) enabled.add(name)
    }
    return enabled
  }

  const resolveBotMcpConfig = async (assignedServerNames: readonly string[]): Promise<ResolvedBotMcpConfig> => {
    await writeChain
    const { servers, errors: parseErrors } = await readRawConfigDoc()
    const assignedSet = new Set(assignedServerNames.map((n) => n.trim()).filter(Boolean))
    const resolvedServers: ResolvedBotMcpServerEntry[] = []
    const errors: string[] = [...parseErrors]
    const assignedEnabledNames: string[] = []
    const source = configPath()

    for (const [name, config] of servers.entries()) {
      if (config.enabled === false || !assignedSet.has(name)) continue
      assignedEnabledNames.push(name)
      try {
        const directConfig = prepareServerConfigForBotSession(config)
        const resolvedConfig = await resolveServerConfigSecretsForPi(directConfig, options.secrets)
        resolvedServers.push({
          name,
          config: resolvedConfig,
          source,
          scope: 'global',
        })
      } catch (error) {
        const msg =
          error instanceof SecretResolutionError
            ? `MCP server "${name}": ${error.message}`
            : `MCP server "${name}": ${(await redactText(error instanceof Error ? error.message : String(error))) ?? 'Invalid configuration.'}`
        errors.push(msg)
        statusCache.set(name, {
          state: 'failed',
          tools: [],
          error: error instanceof SecretResolutionError ? error.message : msg,
          checkedAt: Date.now(),
        })
      }
    }

    return {
      servers: resolvedServers,
      errors,
      assignedEnabledNames,
    }
  }

  const recordSessionNotice = (message: string, level: 'info' | 'warning' | 'error' = 'warning'): void => {
    void redactText(message).then((safe) => {
      if (!safe) return
      if (level === 'error') log.error('MCP extension notice', { message: safe })
      else if (level === 'warning') log.warn('MCP extension notice', { message: safe })
      else log.info('MCP extension notice', { message: safe })

      // Parse Pi MCP startup report lines (`  <name>: needs sign-in` / `  <name>: failed: ...`) to keep Preferences status fresh.
      let updated = false
      for (const line of safe.split('\n')) {
        const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]{0,63}):\s+(needs sign-in|failed:\s*(.+))$/.exec(line)
        if (!match) continue
        const serverName = match[1]
        if (match[2] === 'needs sign-in') {
          statusCache.set(serverName, { state: 'needs-auth', tools: [], checkedAt: Date.now() })
          updated = true
        } else if (match[3]) {
          statusCache.set(serverName, { state: 'failed', tools: [], error: match[3].trim(), checkedAt: Date.now() })
          updated = true
        }
      }
      if (updated) {
        void broadcastState().catch(() => undefined)
      }
    })
  }

  const notifySecretsChanged = async (): Promise<void> => {
    const { servers } = await readRawConfigDoc()
    const affected: string[] = []
    for (const [name, config] of servers.entries()) {
      const refs = collectMcpServerSecretReferences(config)
      if (refs.names.length > 0 || refs.invalid.length > 0) {
        statusCache.delete(name)
        affected.push(name)
      }
    }
    await broadcastState()
    if (affected.length > 0) {
      options.onConfigChanged?.({ serverNames: affected })
    }
  }

  const shutdown = (): void => {
    for (const controller of activeSignIns.values()) {
      controller.abort()
    }
    activeSignIns.clear()
  }

  const api: McpApi = {
    list,
    saveServer,
    deleteServer,
    setDefaultForNewBots,
    testConnection,
    signIn,
    cancelSignIn,
    signOut,
  }

  const resolveTemplateMcpServers = async (
    serverNames: readonly string[],
    harnessId: string,
  ): Promise<ResolvedTemplateMcpServer[]> => {
    await writeChain
    const uniqueNames = [...new Set(serverNames.map((n) => n.trim()).filter(Boolean))]
    if (uniqueNames.length === 0) return []
    const { servers, errors } = await readRawConfigDoc()
    const resolved: ResolvedTemplateMcpServer[] = []

    const resolveLiteralValue = async (raw: string): Promise<string> => {
      if (!raw || !raw.includes('${secret:')) return raw
      return options.secrets.resolveSecretPlaceholders(raw)
    }

    for (const name of uniqueNames) {
      const config = servers.get(name)
      if (!config) {
        const parseErr = errors.find((e) => e.startsWith(`Server "${name}":`))
        throw new Error(parseErr ?? `Profile MCP server "${name}" was not found in Preferences › MCP.`)
      }
      const compat = checkMcpServerTemplateCompatibility(name, config, harnessId)
      if (!compat.ok) {
        throw new Error(compat.reason)
      }

      if (isStdioMcpServerConfig(config)) {
        let resolvedEnv: Record<string, string> | undefined
        if (config.env) {
          resolvedEnv = {}
          for (const [k, v] of Object.entries(config.env)) {
            try {
              resolvedEnv[k] = await resolveLiteralValue(v)
            } catch (error) {
              const msg =
                error instanceof SecretResolutionError
                  ? error.message
                  : ((await redactText(error instanceof Error ? error.message : String(error))) ?? 'Invalid secret reference.')
              throw new Error(`MCP server "${name}" (env.${k}): ${msg}`)
            }
          }
        }
        resolved.push({
          name,
          transport: 'stdio',
          command: config.command,
          ...(config.args?.length ? { args: [...config.args] } : {}),
          ...(resolvedEnv && Object.keys(resolvedEnv).length > 0 ? { env: resolvedEnv } : {}),
          ...(config.cwd ? { cwd: config.cwd } : {}),
        })
      } else if (isHttpMcpServerConfig(config)) {
        let resolvedHeaders: Record<string, string> | undefined
        if (config.headers) {
          resolvedHeaders = {}
          for (const [k, v] of Object.entries(config.headers)) {
            try {
              resolvedHeaders[k] = await resolveLiteralValue(v)
            } catch (error) {
              const msg =
                error instanceof SecretResolutionError
                  ? error.message
                  : ((await redactText(error instanceof Error ? error.message : String(error))) ?? 'Invalid secret reference.')
              throw new Error(`MCP server "${name}" (headers.${k}): ${msg}`)
            }
          }
        }
        resolved.push({
          name,
          transport: 'http',
          url: config.url,
          ...(resolvedHeaders && Object.keys(resolvedHeaders).length > 0 ? { headers: resolvedHeaders } : {}),
        })
      }
    }

    return resolved
  }

  return {
    api,
    cli,
    list,
    defaultServerNamesForNewBots,
    enabledServerNames,
    resolveBotMcpConfig,
    resolveTemplateMcpServers,
    recordSessionNotice,
    notifySecretsChanged,
    shutdown,
  }
}
