/**
 * Profile-scoped MCP (Model Context Protocol) server configuration types,
 * validation/sanitization helpers for the Pi SDK, and tool-naming utilities.
 */
import { extractSecretPlaceholders, findInvalidSecretPlaceholders } from './secrets'

export type McpTransportType = 'stdio' | 'http'

export type McpOAuthClientRegistration = 'auto' | 'dcr' | 'cimd'

export interface McpOAuthConfig {
  clientId?: string
  clientSecret?: string
  callbackPort?: number
  callbackUrl?: string
  clientName?: string
  clientRegistration?: McpOAuthClientRegistration
  scopes?: string[]
  [key: string]: unknown
}

export interface McpServerConfigBase {
  enabled?: boolean
  description?: string
  timeout?: number
  /** Preserved in mcp.json if edited manually, but forced to `'direct'` for bot sessions in v1. */
  exposure?: string
  toolExposure?: Record<string, string>
  [key: string]: unknown
}

export interface McpStdioServerConfig extends McpServerConfigBase {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface McpHttpServerConfig extends McpServerConfigBase {
  url: string
  headers?: Record<string, string>
  oauth?: McpOAuthConfig
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig

export type McpServerConnectionState =
  | 'unknown'
  | 'connected'
  | 'disabled'
  | 'needs-auth'
  | 'failed'
  | 'disconnected'

export interface McpServerStatus {
  state: McpServerConnectionState
  tools: string[]
  hasResources?: boolean
  error?: string
  checkedAt?: number
}

export interface McpServerRecord {
  name: string
  transport: McpTransportType
  config: McpServerConfig
  enabled: boolean
  defaultForNewBots: boolean
  usesOAuth: boolean
  hasOAuthCredentials?: boolean
  status: McpServerStatus
  missingSecrets?: string[]
  invalidSecretReferences?: string[]
}

export interface McpListResult {
  servers: McpServerRecord[]
  errors: string[]
  cliAvailable: boolean
}

export interface McpSaveServerInput {
  name: string
  /** When renaming an existing server, the prior server name. */
  previousName?: string
  /** Raw Pi-compatible server config object (opengit metadata stripped automatically). */
  config: Record<string, unknown>
  /** Whether newly created bots include this server by default. */
  defaultForNewBots?: boolean
}

export interface McpTestConnectionResult {
  name: string
  ok: boolean
  status: McpServerStatus
}

export interface McpSignInResult {
  name: string
  ok: boolean
  status: McpServerStatus
  error?: string
  cancelled?: boolean
}

export interface McpSignOutResult {
  name: string
  removed: boolean
  status: McpServerStatus
}

export const MCP_LIST_RESOURCES_TOOL = 'list_mcp_resources'
export const MCP_LIST_RESOURCE_TEMPLATES_TOOL = 'list_mcp_resource_templates'
export const MCP_READ_RESOURCE_TOOL = 'read_mcp_resource'

export const MCP_RESOURCE_TOOL_NAMES = [
  MCP_LIST_RESOURCES_TOOL,
  MCP_LIST_RESOURCE_TEMPLATES_TOOL,
  MCP_READ_RESOURCE_TOOL,
] as const

const MCP_RESOURCE_TOOL_SET: ReadonlySet<string> = new Set(MCP_RESOURCE_TOOL_NAMES)

/** Valid MCP server names: non-empty, no whitespace or path separators, max 64 chars. */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function validateMcpServerName(name: string): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return 'Enter a server name.'
  if (trimmed.length > 64) return 'Server name must be 64 characters or fewer.'
  if (!MCP_SERVER_NAME_PATTERN.test(trimmed)) {
    return 'Server name must start with a letter or digit and contain only letters, digits, dots, underscores, and hyphens.'
  }
  return undefined
}

export function isMcpResourceToolName(toolName: string): boolean {
  return MCP_RESOURCE_TOOL_SET.has(toolName)
}

export function isMcpServerToolName(toolName: string): boolean {
  return toolName.startsWith('mcp__')
}

export function isMcpToolName(toolName: string): boolean {
  return isMcpServerToolName(toolName) || isMcpResourceToolName(toolName)
}

/** Pi SDK namespace prefix for a server name (e.g. `my-server` -> `mcp__my_server`). */
export function mcpServerNamespace(serverName: string): string {
  return `mcp__${serverName.replace(/[^A-Za-z0-9_]/g, '_')}`
}

/** True when an `mcp__<server>__<tool>` tool name belongs to `serverName`. */
export function mcpToolBelongsToServer(toolName: string, serverName: string): boolean {
  if (!isMcpServerToolName(toolName)) return false
  const prefix = `${mcpServerNamespace(serverName)}__`
  return toolName.startsWith(prefix) && toolName.length > prefix.length
}

/** Parse `mcp__<server>__<tool>` into `{ serverNamespace, toolName }`, or null if malformed. */
export function parseMcpToolName(toolName: string): { serverNamespace: string; toolName: string } | null {
  const match = /^mcp__([^_](?:.*?))__(.+)$/.exec(toolName)
  if (!match) return null
  return { serverNamespace: `mcp__${match[1]}`, toolName: match[2] }
}

/** Format a readable transcript/activity label for an MCP tool call. */
export function formatMcpToolLabel(
  toolName: string,
  metadata?: { label?: string; description?: string },
): string {
  if (isMcpResourceToolName(toolName)) {
    switch (toolName) {
      case MCP_LIST_RESOURCES_TOOL:
        return 'MCP list resources'
      case MCP_LIST_RESOURCE_TEMPLATES_TOOL:
        return 'MCP list resource templates'
      case MCP_READ_RESOURCE_TOOL:
        return 'MCP read resource'
    }
  }
  const explicit = metadata?.label?.trim()
  if (explicit && explicit !== toolName) return explicit
  const parsed = parseMcpToolName(toolName)
  if (parsed) {
    const server = parsed.serverNamespace.replace(/^mcp__/, '')
    return `${server}/${parsed.toolName}`
  }
  return toolName
}

export function isHttpMcpServerConfig(config: McpServerConfig): config is McpHttpServerConfig {
  return 'url' in config && typeof config.url === 'string'
}

export function isStdioMcpServerConfig(config: McpServerConfig): config is McpStdioServerConfig {
  return 'command' in config && typeof config.command === 'string'
}

/** True when an HTTP server does not send an explicit `Authorization` header and therefore uses OAuth. */
export function serverUsesOAuth(config: McpServerConfig): boolean {
  if (!isHttpMcpServerConfig(config)) return false
  const headers = config.headers ?? {}
  return !Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')
}

export function describeMcpServerTransport(config: McpServerConfig): string {
  if (isHttpMcpServerConfig(config)) return config.url
  return [config.command, ...(config.args ?? [])].join(' ')
}

/** Collect all `${secret:NAME}` placeholders referenced in an MCP server's `env`, `headers`, and `oauth.clientSecret`. */
export function collectMcpServerSecretReferences(config: McpServerConfig): {
  names: string[]
  invalid: string[]
} {
  const names = new Set<string>()
  const invalid = new Set<string>()
  const scan = (value: unknown) => {
    if (typeof value !== 'string') return
    for (const name of extractSecretPlaceholders(value)) names.add(name)
    for (const bad of findInvalidSecretPlaceholders(value)) invalid.add(bad)
  }
  if (isStdioMcpServerConfig(config) && config.env) {
    for (const value of Object.values(config.env)) scan(value)
  }
  if (isHttpMcpServerConfig(config)) {
    if (config.headers) {
      for (const value of Object.values(config.headers)) scan(value)
    }
    if (config.oauth?.clientSecret) scan(config.oauth.clientSecret)
  }
  return { names: [...names], invalid: [...invalid] }
}

/** Normalize an array of server names stored on a bot (trimmed, deduplicated, preserving order). */
export function normalizeBotMcpServerNames(names: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(names)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of names) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

const OPENGIT_ONLY_KEYS: ReadonlySet<string> = new Set(['defaultForNewBots'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeStringRecord(raw: unknown, fieldName: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  if (!isPlainRecord(raw)) throw new Error(`"${fieldName}" must be an object mapping strings to strings.`)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim()
    if (!key) continue
    if (typeof v !== 'string') throw new Error(`"${fieldName}.${key}" must be a string.`)
    out[key] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeOAuthConfig(raw: unknown): McpOAuthConfig | undefined {
  if (raw === undefined) return undefined
  if (!isPlainRecord(raw)) throw new Error('"oauth" must be an object.')
  const out: McpOAuthConfig = { ...raw }
  if (out.clientId !== undefined) {
    if (typeof out.clientId !== 'string') throw new Error('"oauth.clientId" must be a string.')
    out.clientId = out.clientId.trim()
    if (!out.clientId) delete out.clientId
  }
  if (out.clientSecret !== undefined) {
    if (typeof out.clientSecret !== 'string') throw new Error('"oauth.clientSecret" must be a string.')
    if (!out.clientSecret) delete out.clientSecret
  }
  if (out.callbackPort !== undefined) {
    const port = Number(out.callbackPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('"oauth.callbackPort" must be an integer between 1 and 65535.')
    }
    out.callbackPort = port
  }
  if (out.callbackUrl !== undefined) {
    if (typeof out.callbackUrl !== 'string') throw new Error('"oauth.callbackUrl" must be a string.')
    const trimmed = out.callbackUrl.trim()
    if (!trimmed) {
      delete out.callbackUrl
    } else {
      try {
        new URL(trimmed)
      } catch {
        throw new Error('"oauth.callbackUrl" must be a valid URL.')
      }
      out.callbackUrl = trimmed
    }
  }
  if (out.clientName !== undefined) {
    if (typeof out.clientName !== 'string') throw new Error('"oauth.clientName" must be a string.')
    const trimmed = out.clientName.trim()
    if (!trimmed) delete out.clientName
    else out.clientName = trimmed
  }
  if (out.clientRegistration !== undefined) {
    if (out.clientRegistration !== 'auto' && out.clientRegistration !== 'dcr' && out.clientRegistration !== 'cimd') {
      throw new Error('"oauth.clientRegistration" must be "auto", "dcr", or "cimd".')
    }
  }
  if (out.scopes !== undefined) {
    if (!Array.isArray(out.scopes) || !out.scopes.every((s) => typeof s === 'string')) {
      throw new Error('"oauth.scopes" must be an array of strings.')
    }
    const scopes = out.scopes.map((s) => s.trim()).filter(Boolean)
    if (scopes.length > 0) out.scopes = scopes
    else delete out.scopes
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Validate and sanitize a single MCP server configuration entry for Pi's `mcp.json`.
 *
 * Strips opengit-only metadata (`defaultForNewBots`), rejects out-of-scope `auth.provider`,
 * enforces either stdio (`command`) or HTTP (`url`), and preserves Pi-compatible advanced fields.
 */
export function sanitizeMcpServerConfigForPi(raw: unknown): McpServerConfig {
  if (!isPlainRecord(raw)) {
    throw new Error('Server configuration must be a JSON object.')
  }

  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (OPENGIT_ONLY_KEYS.has(key) || value === undefined) continue
    copy[key] = value
  }

  if ('auth' in copy && copy.auth !== undefined) {
    throw new Error('"auth.provider" servers are not supported in opengit v1. Use OAuth sign-in or an Authorization header instead.')
  }

  const hasCommand = typeof copy.command === 'string' && copy.command.trim().length > 0
  const hasUrl = typeof copy.url === 'string' && copy.url.trim().length > 0

  if (hasCommand && hasUrl) {
    throw new Error('Server configuration cannot specify both "command" (stdio) and "url" (HTTP).')
  }
  if (!hasCommand && !hasUrl) {
    throw new Error('Server configuration must specify either a stdio "command" or an HTTP "url".')
  }

  if (copy.enabled !== undefined && typeof copy.enabled !== 'boolean') {
    throw new Error('"enabled" must be a boolean.')
  }
  if (copy.description !== undefined) {
    if (typeof copy.description !== 'string') throw new Error('"description" must be a string.')
    const trimmed = copy.description.trim()
    if (trimmed) copy.description = trimmed
    else delete copy.description
  }
  if (copy.timeout !== undefined) {
    const timeout = Number(copy.timeout)
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new Error('"timeout" must be a positive number of seconds.')
    }
    copy.timeout = timeout
  }

  if (hasCommand) {
    if ('headers' in copy && copy.headers !== undefined) {
      throw new Error('"headers" only applies to HTTP MCP servers.')
    }
    if ('oauth' in copy && copy.oauth !== undefined) {
      throw new Error('"oauth" only applies to HTTP MCP servers.')
    }
    delete copy.url
    delete copy.headers
    delete copy.oauth

    copy.command = String(copy.command).trim()
    if (copy.args !== undefined) {
      if (!Array.isArray(copy.args) || !copy.args.every((item) => typeof item === 'string')) {
        throw new Error('"args" must be an array of strings.')
      }
      if (copy.args.length === 0) delete copy.args
    }
    const env = sanitizeStringRecord(copy.env, 'env')
    if (env) copy.env = env
    else delete copy.env

    if (copy.cwd !== undefined) {
      if (typeof copy.cwd !== 'string') throw new Error('"cwd" must be a string.')
      const trimmed = copy.cwd.trim()
      if (trimmed) copy.cwd = trimmed
      else delete copy.cwd
    }
    return copy as McpStdioServerConfig
  }

  if ('args' in copy && copy.args !== undefined) {
    throw new Error('"args" only applies to stdio MCP servers.')
  }
  if ('env' in copy && copy.env !== undefined) {
    throw new Error('"env" only applies to stdio MCP servers.')
  }
  if ('cwd' in copy && copy.cwd !== undefined) {
    throw new Error('"cwd" only applies to stdio MCP servers.')
  }
  delete copy.command
  delete copy.args
  delete copy.env
  delete copy.cwd

  const trimmedUrl = String(copy.url).trim()
  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmedUrl)
  } catch {
    throw new Error('"url" must be a valid HTTP or HTTPS URL.')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('"url" must use the http:// or https:// protocol.')
  }
  copy.url = trimmedUrl

  const headers = sanitizeStringRecord(copy.headers, 'headers')
  if (headers) copy.headers = headers
  else delete copy.headers

  const oauth = sanitizeOAuthConfig(copy.oauth)
  if (oauth) copy.oauth = oauth
  else delete copy.oauth

  return copy as McpHttpServerConfig
}

/**
 * Prepare a sanitized Pi server config for a v1 bot session:
 * forces `exposure: 'direct'` and strips `toolExposure` and any opengit metadata.
 */
export function prepareServerConfigForBotSession(config: McpServerConfig): McpServerConfig {
  const sanitized = sanitizeMcpServerConfigForPi(config)
  const { toolExposure: _ignoredToolExposure, ...rest } = sanitized
  return {
    ...rest,
    enabled: true,
    exposure: 'direct',
  } as McpServerConfig
}
