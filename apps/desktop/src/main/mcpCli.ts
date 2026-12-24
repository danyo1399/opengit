/**
 * Thin adapter over Pi SDK's internal MCP CLI and OAuth runtime modules.
 *
 * `@earendil-works/pi-coding-agent` does not export `runMcpCommand` or
 * `McpOAuthCredentialStore` from its package root; they live beside the resolved
 * `dist/index.js` entry under `dist/extensions/mcp/{cli,runtime}.js` and
 * `dist/core/auth-storage.js`. This adapter resolves those siblings dynamically,
 * feature-detects each symbol, and fails with a clear `MCP command API unavailable`
 * error if a future SDK changes its internal layout.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { McpServerConfig, McpServerConnectionState, McpServerStatus } from '../shared/mcp'
import { logger } from './log'

const log = logger('mcp-cli')

export const DEFAULT_MCP_SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000

/** Raised when Pi SDK internal MCP command/runtime helpers are missing or incompatible. */
export class McpCommandApiUnavailableError extends Error {
  override name = 'McpCommandApiUnavailableError'

  constructor(detail?: string) {
    super(detail ? `MCP command API unavailable: ${detail}` : 'MCP command API unavailable.')
  }
}

export interface McpCliServerReport {
  name: string
  enabled: boolean
  state: McpServerConnectionState
  tools: string[]
  hasResources?: boolean
  error?: string
}

export interface McpCliListResult {
  servers: McpCliServerReport[]
  errors: string[]
}

export interface McpCliCommandResult {
  exitCode: number
  stdout: string[]
  stderr: string[]
}

export interface McpCliSignInOutcome {
  ok: boolean
  cancelled?: boolean
  error?: string
  status: McpServerStatus
}

export interface McpCredentialStoreLike {
  forServer(name: string, serverUrl: string): unknown
  tokens(name: string, serverUrl: string): unknown
  remove(name: string, serverUrl: string): boolean
}

interface PiMcpCliModule {
  runMcpCommand: (
    args: string[],
    options: {
      cwd: string
      agentDir: string
      credentials?: unknown
      openUrl?: (url: string) => void
      log?: (line: string) => void
      error?: (line: string) => void
    },
  ) => Promise<number>
}

interface PiMcpConnectionLike {
  readonly state: string
  readonly error?: string
  readonly tools: Array<{ name: string }>
  readonly hasResources?: boolean
  readonly oauthUrl?: string
  challenge?: unknown
  oauthSettings(): unknown
  getClient(): Promise<unknown>
  reconnect(): Promise<void>
  signOut(): Promise<void>
  close(): Promise<void>
}

interface PiMcpRuntimeModule {
  McpOAuthCredentialStore: new (backend?: unknown, lockDir?: string) => McpCredentialStoreLike
  McpServerConnection: new (options: {
    entry: { name: string; config: unknown; source: string; scope?: 'global' | 'project' | 'extension' }
    cwd: string
    createTransport: unknown
    credentials: McpCredentialStoreLike
    log?: unknown
    onTools: (connection: PiMcpConnectionLike) => void
    onChange?: (connection: PiMcpConnectionLike) => void
  }) => PiMcpConnectionLike
  createDefaultTransport: unknown
  McpServerLog?: new (filePath: string) => unknown
  signInMcpServer: (options: {
    serverUrl: string
    store: unknown
    settings: unknown
    challenge?: unknown
    prompt: {
      showAuthorizationUrl(url: URL): void
      promptForRedirectUrl(signal: AbortSignal): Promise<string | undefined>
    }
    signal?: AbortSignal
  }) => Promise<void>
  McpSignInCancelledError?: new (...args: unknown[]) => Error
}

interface PiAuthStorageModule {
  FileAuthStorageBackend: new (authPath?: string) => unknown
}

export interface CreateMcpCliAdapterOptions {
  /** Override resolving `@earendil-works/pi-coding-agent` entry file path (for tests). */
  resolveSdkEntry?: () => string
  /** Override dynamic module import (for tests). */
  importModule?: (modulePath: string) => Promise<Record<string, unknown>>
}

export interface McpCliAdapter {
  /** True when the Pi SDK exposes `runMcpCommand` at its expected sibling path. */
  isAvailable(): Promise<boolean>
  /** Build a profile-scoped `McpOAuthCredentialStore` backed by `<agentDir>/mcp-auth.json`. */
  createCredentialStore(agentDir: string): Promise<McpCredentialStoreLike | null>
  /** Check whether OAuth tokens are currently stored for `(name, serverUrl)` in `<agentDir>/mcp-auth.json`. */
  hasStoredCredentials(name: string, serverUrl: string, agentDir: string): Promise<boolean>
  /** Invoke Pi's `runMcpCommand(args, options)` with captured output and profile-scoped credentials. */
  runCommand(
    args: string[],
    options: {
      agentDir: string
      cwd: string
      openUrl?: (url: string) => void
    },
  ): Promise<McpCliCommandResult>
  /** Run `list --json` via `runMcpCommand` and parse the reported server statuses. */
  listStatuses(options: { agentDir: string; cwd: string }): Promise<McpCliListResult>
  /** Probe a single already-resolved MCP server in memory without writing resolved secrets to disk. */
  probeServer(options: {
    name: string
    config: McpServerConfig
    source: string
    agentDir: string
    cwd: string
  }): Promise<McpServerStatus>
  /** Run interactive OAuth browser sign-in with optional cancellation via `AbortSignal`. */
  signIn(options: {
    name: string
    config: McpServerConfig
    source: string
    agentDir: string
    cwd: string
    openUrl: (url: string) => void
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<McpCliSignInOutcome>
  /** Delete stored OAuth credentials for `(name, serverUrl)` in `<agentDir>/mcp-auth.json`. */
  signOut(options: {
    name: string
    serverUrl?: string
    agentDir: string
    cwd: string
  }): Promise<{ removed: boolean }>
}

function defaultResolveSdkEntry(): string {
  const resolved = import.meta.resolve('@earendil-works/pi-coding-agent')
  return resolved.startsWith('file://') ? fileURLToPath(resolved) : resolved
}

function defaultImportModule(filePath: string): Promise<Record<string, unknown>> {
  return import(pathToFileURL(filePath).href) as Promise<Record<string, unknown>>
}

function normalizeConnectionState(raw: unknown): McpServerConnectionState {
  switch (raw) {
    case 'connected':
    case 'disabled':
    case 'needs-auth':
    case 'failed':
    case 'disconnected':
      return raw
    default:
      return 'unknown'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function waitUntilAborted(signal: AbortSignal): Promise<undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise<undefined>((resolve) => {
    signal.addEventListener('abort', () => resolve(undefined), { once: true })
  })
}

export function createMcpCliAdapter(options: CreateMcpCliAdapterOptions = {}): McpCliAdapter {
  const resolveSdkEntry = options.resolveSdkEntry ?? defaultResolveSdkEntry
  const importModule = options.importModule ?? defaultImportModule

  let cliModulePromise: Promise<PiMcpCliModule> | null = null
  let runtimeModulesPromise: Promise<{ runtime: PiMcpRuntimeModule; auth: PiAuthStorageModule } | null> | null = null

  function resolveDistDir(): string {
    let entry: string
    try {
      entry = resolveSdkEntry()
    } catch (error) {
      throw new McpCommandApiUnavailableError(`could not resolve Pi SDK entry (${errorMessage(error)})`)
    }
    if (!entry) {
      throw new McpCommandApiUnavailableError('Pi SDK entry path could not be resolved.')
    }
    return path.dirname(entry)
  }

  async function loadCliModule(): Promise<PiMcpCliModule> {
    if (!cliModulePromise) {
      cliModulePromise = (async () => {
        const distDir = resolveDistDir()
        const cliPath = path.join(distDir, 'extensions', 'mcp', 'cli.js')
        if (!options.importModule && !existsSync(cliPath)) {
          throw new McpCommandApiUnavailableError(`expected ${cliPath} to exist`)
        }
        let mod: Record<string, unknown>
        try {
          mod = await importModule(cliPath)
        } catch (error) {
          throw new McpCommandApiUnavailableError(`failed to load MCP CLI module (${errorMessage(error)})`)
        }
        if (typeof mod.runMcpCommand !== 'function') {
          throw new McpCommandApiUnavailableError('runMcpCommand export is missing from Pi SDK MCP CLI module.')
        }
        return mod as unknown as PiMcpCliModule
      })().catch((error) => {
        cliModulePromise = null
        throw error
      })
    }
    return cliModulePromise
  }

  async function loadRuntimeModules(): Promise<{ runtime: PiMcpRuntimeModule; auth: PiAuthStorageModule } | null> {
    if (!runtimeModulesPromise) {
      runtimeModulesPromise = (async () => {
        let distDir: string
        try {
          distDir = resolveDistDir()
        } catch {
          return null
        }
        const runtimePath = path.join(distDir, 'extensions', 'mcp', 'runtime.js')
        const authPath = path.join(distDir, 'core', 'auth-storage.js')
        if (!options.importModule && (!existsSync(runtimePath) || !existsSync(authPath))) {
          return null
        }
        try {
          const [runtimeMod, authMod] = await Promise.all([importModule(runtimePath), importModule(authPath)])
          if (
            typeof runtimeMod.McpOAuthCredentialStore !== 'function' ||
            typeof runtimeMod.McpServerConnection !== 'function' ||
            typeof runtimeMod.createDefaultTransport !== 'function' ||
            typeof runtimeMod.signInMcpServer !== 'function' ||
            typeof authMod.FileAuthStorageBackend !== 'function'
          ) {
            return null
          }
          return {
            runtime: runtimeMod as unknown as PiMcpRuntimeModule,
            auth: authMod as unknown as PiAuthStorageModule,
          }
        } catch (error) {
          log.warn('could not load Pi SDK MCP runtime module', { error })
          return null
        }
      })()
    }
    return runtimeModulesPromise
  }

  async function createCredentialStore(agentDir: string): Promise<McpCredentialStoreLike | null> {
    const loaded = await loadRuntimeModules()
    if (!loaded) return null
    const authFile = path.join(agentDir, 'mcp-auth.json')
    const backend = new loaded.auth.FileAuthStorageBackend(authFile)
    return new loaded.runtime.McpOAuthCredentialStore(backend, agentDir)
  }

  async function hasStoredCredentials(name: string, serverUrl: string, agentDir: string): Promise<boolean> {
    try {
      const store = await createCredentialStore(agentDir)
      if (!store) return false
      return Boolean(store.tokens(name, serverUrl))
    } catch {
      return false
    }
  }

  async function runCommand(
    args: string[],
    cmdOptions: { agentDir: string; cwd: string; openUrl?: (url: string) => void },
  ): Promise<McpCliCommandResult> {
    const cli = await loadCliModule()
    const credentials = await createCredentialStore(cmdOptions.agentDir)
    const stdout: string[] = []
    const stderr: string[] = []
    const exitCode = await cli.runMcpCommand(args, {
      cwd: cmdOptions.cwd,
      agentDir: cmdOptions.agentDir,
      ...(credentials ? { credentials } : {}),
      ...(cmdOptions.openUrl ? { openUrl: cmdOptions.openUrl } : {}),
      log: (line) => stdout.push(line),
      error: (line) => stderr.push(line),
    })
    return { exitCode, stdout, stderr }
  }

  async function listStatuses(listOptions: { agentDir: string; cwd: string }): Promise<McpCliListResult> {
    const result = await runCommand(['list', '--json'], listOptions)
    const raw = result.stdout.join('\n').trim()
    if (!raw) {
      const detail = result.stderr.join('\n').trim()
      throw new Error(detail || 'MCP list command returned no output.')
    }
    let parsed: { servers?: unknown; errors?: unknown }
    try {
      parsed = JSON.parse(raw) as { servers?: unknown; errors?: unknown }
    } catch (error) {
      throw new Error(`Failed to parse MCP status output: ${errorMessage(error)}`)
    }
    const rawServers = Array.isArray(parsed.servers) ? parsed.servers : []
    const servers: McpCliServerReport[] = []
    for (const item of rawServers) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const name = typeof obj.name === 'string' ? obj.name : ''
      if (!name) continue
      servers.push({
        name,
        enabled: obj.enabled !== false,
        state: normalizeConnectionState(obj.state),
        tools: Array.isArray(obj.tools) ? obj.tools.filter((t): t is string => typeof t === 'string') : [],
        ...(obj.resources === true ? { hasResources: true } : {}),
        ...(typeof obj.error === 'string' && obj.error.trim() ? { error: obj.error.trim() } : {}),
      })
    }
    const errors = Array.isArray(parsed.errors)
      ? parsed.errors.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
      : []
    return { servers, errors }
  }

  async function probeServer(probeOptions: {
    name: string
    config: McpServerConfig
    source: string
    agentDir: string
    cwd: string
  }): Promise<McpServerStatus> {
    const loaded = await loadRuntimeModules()
    if (!loaded) {
      // Fallback to CLI list --json when runtime internals aren't directly importable.
      const listed = await listStatuses({ agentDir: probeOptions.agentDir, cwd: probeOptions.cwd })
      const found = listed.servers.find((s) => s.name === probeOptions.name)
      if (!found) {
        return {
          state: 'failed',
          tools: [],
          error: listed.errors.join('\n') || `MCP server "${probeOptions.name}" was not found.`,
          checkedAt: Date.now(),
        }
      }
      return {
        state: found.state,
        tools: found.tools,
        ...(found.hasResources ? { hasResources: true } : {}),
        ...(found.error ? { error: found.error } : {}),
        checkedAt: Date.now(),
      }
    }

    if (probeOptions.config.enabled === false) {
      return { state: 'disabled', tools: [], checkedAt: Date.now() }
    }

    const credentials = await createCredentialStore(probeOptions.agentDir)
    const serverLog = loaded.runtime.McpServerLog
      ? new loaded.runtime.McpServerLog(path.join(probeOptions.agentDir, 'mcp.log'))
      : undefined

    const connection = new loaded.runtime.McpServerConnection({
      entry: {
        name: probeOptions.name,
        config: probeOptions.config,
        source: probeOptions.source,
        scope: 'global',
      },
      cwd: probeOptions.cwd,
      createTransport: loaded.runtime.createDefaultTransport,
      credentials: credentials!,
      ...(serverLog ? { log: serverLog } : {}),
      onTools: () => undefined,
    })

    try {
      await connection.getClient()
    } catch {
      // Connection records state and error (including stderr tail for stdio servers).
    }

    const status: McpServerStatus = {
      state: normalizeConnectionState(connection.state),
      tools: connection.tools.map((tool) => tool.name),
      ...(connection.hasResources ? { hasResources: true } : {}),
      ...(connection.state !== 'connected' && connection.error ? { error: connection.error } : {}),
      checkedAt: Date.now(),
    }
    await connection.close().catch(() => undefined)
    return status
  }

  async function signIn(signInOptions: {
    name: string
    config: McpServerConfig
    source: string
    agentDir: string
    cwd: string
    openUrl: (url: string) => void
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<McpCliSignInOutcome> {
    const timeoutMs =
      typeof signInOptions.timeoutMs === 'number' && Number.isFinite(signInOptions.timeoutMs) && signInOptions.timeoutMs > 0
        ? signInOptions.timeoutMs
        : DEFAULT_MCP_SIGN_IN_TIMEOUT_MS

    const loaded = await loadRuntimeModules()
    if (!loaded) {
      // Fall back to `pi mcp login <name> --timeout <seconds>`.
      const timeoutSeconds = Math.max(1, Math.round(timeoutMs / 1000))
      const result = await runCommand(['login', signInOptions.name, '--timeout', String(timeoutSeconds)], {
        agentDir: signInOptions.agentDir,
        cwd: signInOptions.cwd,
        openUrl: signInOptions.openUrl,
      })
      if (result.exitCode === 0) {
        const listed = await listStatuses({ agentDir: signInOptions.agentDir, cwd: signInOptions.cwd }).catch(() => null)
        const found = listed?.servers.find((s) => s.name === signInOptions.name)
        return {
          ok: true,
          status: {
            state: found?.state ?? 'connected',
            tools: found?.tools ?? [],
            ...(found?.hasResources ? { hasResources: true } : {}),
            checkedAt: Date.now(),
          },
        }
      }
      const errText = result.stderr.join('\n').trim() || result.stdout.join('\n').trim() || 'Sign-in failed.'
      return {
        ok: false,
        error: errText,
        status: {
          state: 'needs-auth',
          tools: [],
          error: errText,
          checkedAt: Date.now(),
        },
      }
    }

    const credentials = (await createCredentialStore(signInOptions.agentDir))!
    const serverLog = loaded.runtime.McpServerLog
      ? new loaded.runtime.McpServerLog(path.join(signInOptions.agentDir, 'mcp.log'))
      : undefined

    const connection = new loaded.runtime.McpServerConnection({
      entry: {
        name: signInOptions.name,
        config: signInOptions.config,
        source: signInOptions.source,
        scope: 'global',
      },
      cwd: signInOptions.cwd,
      createTransport: loaded.runtime.createDefaultTransport,
      credentials,
      ...(serverLog ? { log: serverLog } : {}),
      onTools: () => undefined,
    })

    const url = connection.oauthUrl
    if (!url) {
      await connection.close().catch(() => undefined)
      const msg = `MCP server "${signInOptions.name}" does not use OAuth. Only HTTP servers without an Authorization header support OAuth sign-in.`
      return {
        ok: false,
        error: msg,
        status: { state: 'failed', tools: [], error: msg, checkedAt: Date.now() },
      }
    }

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs)
    const combinedSignal = signInOptions.signal
      ? AbortSignal.any([timeoutController.signal, signInOptions.signal])
      : timeoutController.signal

    try {
      // Probe first to discover whether sign-in is needed and capture any WWW-Authenticate challenge.
      try {
        await connection.getClient()
        return {
          ok: true,
          status: {
            state: 'connected',
            tools: connection.tools.map((t) => t.name),
            ...(connection.hasResources ? { hasResources: true } : {}),
            checkedAt: Date.now(),
          },
        }
      } catch {
        if (connection.state !== 'needs-auth') {
          const msg = connection.error || `MCP server "${signInOptions.name}" failed to connect.`
          return {
            ok: false,
            error: msg,
            status: {
              state: normalizeConnectionState(connection.state),
              tools: [],
              error: msg,
              checkedAt: Date.now(),
            },
          }
        }
      }

      if (combinedSignal.aborted) {
        const cancelledByUser = Boolean(signInOptions.signal?.aborted)
        const msg = cancelledByUser
          ? 'Sign-in cancelled.'
          : `Sign-in timed out after ${Math.round(timeoutMs / 1000)} seconds.`
        return {
          ok: false,
          cancelled: cancelledByUser,
          error: msg,
          status: { state: 'needs-auth', tools: [], error: msg, checkedAt: Date.now() },
        }
      }

      try {
        await loaded.runtime.signInMcpServer({
          serverUrl: url,
          store: credentials.forServer(signInOptions.name, url),
          settings: connection.oauthSettings(),
          challenge: connection.challenge,
          prompt: {
            showAuthorizationUrl: (authUrl) => {
              signInOptions.openUrl(authUrl.href)
            },
            promptForRedirectUrl: (sig) => waitUntilAborted(sig),
          },
          signal: combinedSignal,
        })
      } catch (error) {
        const isCancelled =
          Boolean(signInOptions.signal?.aborted) ||
          (loaded.runtime.McpSignInCancelledError ? error instanceof loaded.runtime.McpSignInCancelledError : false)
        const timedOut = timeoutController.signal.aborted && !signInOptions.signal?.aborted
        const msg = timedOut
          ? `Sign-in to MCP server "${signInOptions.name}" timed out after ${Math.round(timeoutMs / 1000)} seconds.`
          : isCancelled
            ? 'Sign-in cancelled.'
            : `Sign-in failed: ${errorMessage(error)}`
        return {
          ok: false,
          cancelled: isCancelled && !timedOut,
          error: msg,
          status: { state: 'needs-auth', tools: [], error: msg, checkedAt: Date.now() },
        }
      }

      connection.challenge = undefined
      try {
        await connection.reconnect()
      } catch (error) {
        const msg = `Signed in, but failed to connect: ${errorMessage(error)}`
        return {
          ok: false,
          error: msg,
          status: {
            state: normalizeConnectionState(connection.state),
            tools: connection.tools.map((t) => t.name),
            error: msg,
            checkedAt: Date.now(),
          },
        }
      }

      const finalState = normalizeConnectionState(connection.state)
      return {
        ok: true,
        status: {
          state: finalState,
          tools: connection.tools.map((t) => t.name),
          ...(connection.hasResources ? { hasResources: true } : {}),
          ...(finalState !== 'connected' && connection.error ? { error: connection.error } : {}),
          checkedAt: Date.now(),
        },
      }
    } finally {
      clearTimeout(timer)
      await connection.close().catch(() => undefined)
    }
  }

  async function signOut(signOutOptions: {
    name: string
    serverUrl?: string
    agentDir: string
    cwd: string
  }): Promise<{ removed: boolean }> {
    const store = await createCredentialStore(signOutOptions.agentDir)
    if (store && signOutOptions.serverUrl) {
      const removed = store.remove(signOutOptions.name, signOutOptions.serverUrl)
      return { removed }
    }
    const result = await runCommand(['logout', signOutOptions.name], {
      agentDir: signOutOptions.agentDir,
      cwd: signOutOptions.cwd,
    })
    if (result.exitCode !== 0) {
      const detail = result.stderr.join('\n').trim() || `Could not sign out of MCP server "${signOutOptions.name}".`
      throw new Error(detail)
    }
    const output = result.stdout.join('\n')
    return { removed: !/No stored credentials/i.test(output) }
  }

  return {
    async isAvailable() {
      try {
        await loadCliModule()
        return true
      } catch {
        return false
      }
    },
    createCredentialStore,
    hasStoredCredentials,
    runCommand,
    listStatuses,
    probeServer,
    signIn,
    signOut,
  }
}
