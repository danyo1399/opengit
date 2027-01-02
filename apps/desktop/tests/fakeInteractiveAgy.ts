/**
 * Deterministic fake interactive Antigravity CLI (`agy`) stand-in for unit and
 * Electron/Remote Web E2E tests.
 *
 * Runs inside a real PTY (`node-pty`), writes real Antigravity `transcript_full.jsonl`
 * steps, invokes the isolated per-bot workspace hook spool (`OPENGIT_CLI_BOT_SPOOL`),
 * calls the real local MCP bridge from `.agents/plugins/opengit-bot/mcp_config.json`,
 * writes per-bot `--log-file` diagnostics, and supports `/compact`, custom slash
 * commands, bracketed paste, and `Esc` cancellation.
 */
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

export interface FakeAgyProcessRecord {
  pid: number
  argv: string[]
  cwd: string
  conversationArg: string | null
  modelArg: string | null
  effortArg: string | null
  logFileArg: string | null
  hasPlugin: boolean
  hasHooks: boolean
  mcpUrl: string | null
  envHookPresent: boolean
  botSpoolPresent: boolean
  agentsMdExists: boolean
  disableAutoUpdateEnv: string | null
}

export interface FakeAgyTurnRecord {
  pid: number
  turnIndex: number
  kind: 'prompt' | 'compact' | 'slash'
  prompt: string
  conversationId: string | null
  modelArg: string | null
  effortArg: string | null
  cwd: string
  receivedAt?: number
  mcpToolsReadyAtPrompt?: boolean
  mcpReadyAt?: number | null
}

export interface FakeInteractiveAgyStartupChunk {
  delayMs?: number
  data: string
}

export interface FakeInteractiveAgyLaunchScript {
  omitSessionStart?: boolean
  omitReadyPrompt?: boolean
  /** Emit zero stdout and zero startup hooks (simulates silent/stuck CLI startup). */
  silentStartup?: boolean
  /** Delay (ms) before emitting startup banner / hooks. */
  startupDelayMs?: number
  /** Delay (ms) from process start before sending startup MCP `initialize` + `tools/list`. */
  mcpStartupDelayMs?: number
  /** Skip startup MCP `initialize` + `tools/list` handshake (simulates deferred/broken MCP init). */
  omitMcpStartup?: boolean
  /** Send startup `initialize` + `tools/list` as a single batched JSON-RPC POST. */
  batchMcpStartup?: boolean
  /** Scripted startup stdout chunks emitted sequentially with optional per-chunk delays. */
  startupChunks?: FakeInteractiveAgyStartupChunk[]
  /** Continuously emit a startup chunk on an interval (simulates ongoing spinner/init output). */
  startupRepeatChunk?: { intervalMs: number; count?: number; data: string }
  emitServerRestartBanner?: boolean
  startupExitCode?: number
}

/**
 * Realistic Antigravity 1.6.6 interactive ready-screen chunks using CSI cursor
 * positioning, box borders, `>` prompt, `Auto mode`, and `? for shortcuts`, split
 * across chunk boundaries (including a split CSI escape sequence).
 */
export function buildFakeAntigravity166ReadyChunks(): FakeInteractiveAgyStartupChunk[] {
  return [
    { delayMs: 10, data: '\x1b[?2004h\x1b[?1049h\x1b[?25l\x1b[2J\x1b[1;1H' },
    { delayMs: 15, data: '╭──────────────────────────────────────────╮\x1b[2' },
    { delayMs: 15, data: ';1H│ > Ask anything...                        │\x1b[3;1H╰──────────────────────────────────────────╯' },
    { delayMs: 15, data: '\x1b[4;1H\x1b[2CAuto mode · gemini-2.5-pro\x1b[5;1H\x1b[2C? for shortcuts\x1b[?25h' },
  ]
}

export interface FakeInteractiveAgyScript extends FakeInteractiveAgyLaunchScript {
  /** Version printed when invoked with `--version` (defaults to `'1.6.7'`). */
  version?: string
  /** Optional non-zero exit code when invoked with `--version`. */
  versionExitCode?: number
  /** Optional stderr output when `--version` fails. */
  versionStderr?: string
  conversationId?: string
  omitConversationId?: boolean
  /** Omit transcriptPath on hooks and skip writing transcript lines (exercises hook-only fallback). */
  omitTranscript?: boolean
  /** Execute the generated `.agents/plugins/opengit-bot/hook-relay.sh` (or `.cmd`) for every hook and assert valid JSON output. */
  useHookRelay?: boolean
  /** Optional per-launch overrides indexed by process spawn order (0, 1, ...). */
  launches?: FakeInteractiveAgyLaunchScript[]
  defaultTurn?: FakeInteractiveAgyTurnScript
  turns?: FakeInteractiveAgyTurnScript[]
  compactions?: FakeInteractiveAgyCompactScript[]
  defaultCompaction?: FakeInteractiveAgyCompactScript
}

export interface FakeInteractiveAgyNativeCall {
  name: string
  args?: Record<string, unknown>
  /** Optional provider call ID emitted in PreToolUse/PostToolUse hooks (defaults to `call_<turn>_<step>_<i>`). */
  hookCallId?: string
  output?: string
  isError?: boolean
  exitCode?: number
  delayMs?: number
  /** Omit GENERIC result and PostToolUse to simulate a genuinely unresolved call. */
  leaveUnresolved?: boolean
}

export interface FakeInteractiveAgyToolStep {
  thinking?: string
  content?: string
  nativeCalls?: FakeInteractiveAgyNativeCall[]
  mcpCalls?: Array<{ name: string; args?: Record<string, unknown>; hookCallId?: string }>
  parallelCalls?: boolean
  hookBeforeTranscript?: boolean
  /** Optional indices of calls whose PreToolUse fires before PLANNER_RESPONSE while remaining calls fire after. */
  preHookIndices?: number[]
  reverseHookOrder?: boolean
  deferToolResults?: boolean
  omitTranscriptToolIds?: boolean
}

export interface FakeInteractiveAgyTurnScript {
  conversationId?: string
  omitConversationId?: boolean
  omitTranscript?: boolean
  useHookRelay?: boolean
  /** Simulate dropped input: echo locally if requested and emit no hooks or transcript entries. */
  dropPrompt?: boolean
  /** Echo submitted prompt text locally to PTY stdout (even when `dropPrompt` is true). */
  echoPrompt?: boolean
  /** Skip emitting the `PreInvocation` hook for this turn. */
  omitPreInvocation?: boolean
  delayMs?: number
  ignoreEsc?: boolean
  thinking?: string
  response?: string
  error?: string
  exitCode?: number
  nativeCalls?: FakeInteractiveAgyNativeCall[]
  mcpCalls?: Array<{ name: string; args?: Record<string, unknown>; hookCallId?: string }>
  /** Multi-step tool execution sequence within one turn (e.g. parallel step followed by sequential step). */
  toolSteps?: FakeInteractiveAgyToolStep[]
  /** Emit all PreToolUse hooks upfront before invoking calls (exercises parallel tool call tracking). */
  parallelMcpCalls?: boolean
  /** Emit PreToolUse hooks before writing PLANNER_RESPONSE to transcript_full.jsonl. */
  hookBeforeTranscript?: boolean
  /** Emit PreToolUse hooks in reverse order relative to PLANNER_RESPONSE.tool_calls. */
  reverseHookOrder?: boolean
  /** Defer writing GENERIC tool_result rows until after all PostToolUse hooks fire. */
  deferToolResults?: boolean
  /** Omit `id` in PLANNER_RESPONSE.tool_calls and `tool_call_id`/`tool_name` in GENERIC (realistic Antigravity format). */
  omitTranscriptToolIds?: boolean
}

export interface FakeInteractiveAgyCompactScript {
  /** Simulate dropped input: echo locally if requested and emit no hooks or transcript entries. */
  dropPrompt?: boolean
  /** Echo submitted prompt text locally to PTY stdout (even when `dropPrompt` is true). */
  echoPrompt?: boolean
  /** Emit `PreInvocation` without `SessionStart` and without `lastUserInput` if requested. */
  omitPreInvocation?: boolean
  delayMs?: number
  ignoreEsc?: boolean
  fail?: string
  cancel?: boolean
  summary?: string
  exitCode?: number
  viaHook?: boolean
}

export interface FakeInteractiveAgyHandle {
  binPath: string
  processLogPath: string
  turnLogPath: string
  scriptPath: string
  setScript: (script: FakeInteractiveAgyScript) => Promise<void>
  readProcesses: () => Promise<FakeAgyProcessRecord[]>
  readTurns: () => Promise<FakeAgyTurnRecord[]>
}

export async function createFakeInteractiveAntigravityBin(
  dir: string,
  name = 'fake-interactive-agy.mjs',
): Promise<FakeInteractiveAgyHandle> {
  const binPath = path.join(dir, name)
  const processLogPath = path.join(dir, `${name}.processes.jsonl`)
  const turnLogPath = path.join(dir, `${name}.turns.jsonl`)
  const scriptPath = path.join(dir, `${name}.script.json`)
  const stateCounterPath = path.join(dir, `${name}.counters.json`)

  const code = `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const processLogPath = ${JSON.stringify(processLogPath)}
const turnLogPath = ${JSON.stringify(turnLogPath)}
const scriptPath = ${JSON.stringify(scriptPath)}
const stateCounterPath = ${JSON.stringify(stateCounterPath)}

const argv = process.argv.slice(2)
const cwd = process.cwd()

function readScriptEarly() {
  if (!fs.existsSync(scriptPath)) return {}
  try {
    return JSON.parse(fs.readFileSync(scriptPath, 'utf8'))
  } catch {
    return {}
  }
}

if (argv.includes('--version')) {
  const versionScript = readScriptEarly()
  if (typeof versionScript.versionExitCode === 'number' && versionScript.versionExitCode !== 0) {
    process.stderr.write((versionScript.versionStderr || 'version error') + '\\n')
    process.exit(versionScript.versionExitCode)
  }
  const ver = typeof versionScript.version === 'string' ? versionScript.version : '1.6.7'
  process.stdout.write(ver + '\\n')
  process.exit(0)
}

function flagValue(flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null
}

const conversationArg = flagValue('--conversation')
const modelArg = flagValue('--model')
const effortArg = flagValue('--effort')
const logFileArg = flagValue('--log-file')

const pluginDir = path.join(cwd, '.agents', 'plugins', 'opengit-bot')
const pluginMcpPath = path.join(pluginDir, 'mcp_config.json')
const pluginHooksPath = path.join(pluginDir, 'hooks.json')
const spoolPath = process.env.OPENGIT_CLI_BOT_SPOOL || null

let mcpUrl = null
let mcpToken = null
const hasPlugin = fs.existsSync(pluginMcpPath)
const hasHooks = fs.existsSync(pluginHooksPath)
if (hasPlugin) {
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginMcpPath, 'utf8'))
    const server = parsed?.mcpServers?.tools
    mcpUrl = server?.url ?? server?.serverUrl ?? null
    const auth = server?.headers?.Authorization ?? ''
    mcpToken = auth.startsWith('Bearer ') ? auth.slice(7) : null
  } catch {}
}

function readScript() {
  if (!fs.existsSync(scriptPath)) return {}
  try {
    return JSON.parse(fs.readFileSync(scriptPath, 'utf8'))
  } catch {
    return {}
  }
}

function nextCounter(key) {
  let counters = {}
  if (fs.existsSync(stateCounterPath)) {
    try {
      counters = JSON.parse(fs.readFileSync(stateCounterPath, 'utf8'))
    } catch {}
  }
  const val = Number(counters[key] || 0)
  counters[key] = val + 1
  fs.writeFileSync(stateCounterPath, JSON.stringify(counters), 'utf8')
  return val
}

function writeLogFile(line) {
  if (!logFileArg) return
  try {
    fs.mkdirSync(path.dirname(logFileArg), { recursive: true })
    fs.appendFileSync(logFileArg, line + '\\n', 'utf8')
  } catch {}
}

function emitHook(obj, useRelay = false) {
  if (useRelay && hasHooks && process.platform !== 'win32') {
    try {
      const hooksCfg = JSON.parse(fs.readFileSync(pluginHooksPath, 'utf8'))
      const group = hooksCfg?.['opengit-bot'] ?? {}
      const eventName = obj.hookEventName
      let cmd = null
      if (eventName === 'PreToolUse' || eventName === 'PostToolUse') {
        cmd = group?.[eventName]?.[0]?.hooks?.[0]?.command ?? null
      } else {
        cmd = group?.[eventName]?.[0]?.command ?? null
      }
      if (cmd) {
        const res = spawnSync('/bin/sh', ['-c', cmd], {
          cwd: pluginDir,
          input: JSON.stringify(obj),
          env: process.env,
          encoding: 'utf8',
        })
        if (res.status !== 0) {
          throw new Error('Hook relay exited with status ' + res.status + ': ' + res.stderr)
        }
        const parsedReply = JSON.parse(res.stdout.trim())
        if (eventName === 'PreToolUse' && parsedReply?.decision !== 'allow') {
          throw new Error('PreToolUse hook relay did not return allow decision: ' + res.stdout)
        }
        writeLogFile('[fake-agy] hook-relay ' + eventName + ' reply=' + res.stdout.trim())
        return
      }
    } catch (err) {
      writeLogFile('[fake-agy] hook-relay error: ' + String(err))
      throw err
    }
  }
  if (!spoolPath) return
  try {
    fs.appendFileSync(spoolPath, JSON.stringify(obj) + '\\n', 'utf8')
  } catch {}
}

const initialScript = readScript()
const launchIdx = nextCounter('proc')
const launchOverrides = Array.isArray(initialScript.launches) ? (initialScript.launches[launchIdx] ?? {}) : {}
const launchCfg = { ...initialScript, ...launchOverrides }
const omitConvGlobal =
  initialScript.omitConversationId === true ||
  (Array.isArray(initialScript.turns) && initialScript.turns[0]?.omitConversationId === true)
const omitTranscriptGlobal = initialScript.omitTranscript === true
const useHookRelayGlobal = initialScript.useHookRelay === true

let activeConvId = omitConvGlobal
  ? null
  : (conversationArg ?? initialScript.conversationId ?? ('agy-conv-' + process.pid + '-' + Date.now()))

const transcriptDir = path.join(cwd, '.fake-agy-transcripts', activeConvId || ('ephemeral-' + process.pid))
const transcriptPath = path.join(transcriptDir, 'transcript_full.jsonl')
if (!omitTranscriptGlobal) {
  fs.mkdirSync(transcriptDir, { recursive: true })
  if (!fs.existsSync(transcriptPath)) {
    fs.writeFileSync(transcriptPath, '', 'utf8')
  }
}

let stepSeq = 0
try {
  if (!omitTranscriptGlobal && fs.existsSync(transcriptPath)) {
    const existingLines = fs.readFileSync(transcriptPath, 'utf8').split('\\n').filter(Boolean)
    stepSeq = existingLines.length
  }
} catch {}

function appendTranscript(entry) {
  fs.mkdirSync(transcriptDir, { recursive: true })
  const line = JSON.stringify({ step_index: stepSeq++, created_at: new Date().toISOString(), ...entry })
  fs.appendFileSync(transcriptPath, line + '\\n', 'utf8')
}

fs.appendFileSync(
  processLogPath,
  JSON.stringify({
    pid: process.pid,
    argv,
    cwd,
    conversationArg,
    modelArg,
    effortArg,
    logFileArg,
    hasPlugin,
    hasHooks,
    mcpUrl,
    envHookPresent:
      'OPENGIT_AGENT_HOOK' in process.env ||
      'OPENGIT_AGENT_NOTE' in process.env ||
      'OPENGIT_AGENT_SPOOL' in process.env ||
      'OPENGIT_AGENT_HARNESS' in process.env,
    botSpoolPresent: Boolean(spoolPath),
    agentsMdExists: fs.existsSync(path.join(cwd, 'AGENTS.md')),
    disableAutoUpdateEnv: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  }) + '\\n',
)

writeLogFile('[fake-agy] started pid=' + process.pid + ' conv=' + String(activeConvId) + ' model=' + String(modelArg) + ' effort=' + String(effortArg))

if (typeof launchCfg.startupExitCode === 'number') {
  process.stdout.write('Fatal startup error\\r\\n')
  process.exit(launchCfg.startupExitCode)
}

if (launchCfg.emitServerRestartBanner && conversationArg) {
  process.stdout.write('Previous turn stopped due to server restart.\\r\\n')
}

// Announce interactive TUI readiness and SessionStart hook.
async function emitStartupReadiness() {
  if (launchCfg.silentStartup) {
    return
  }
  if (typeof launchCfg.startupDelayMs === 'number' && launchCfg.startupDelayMs > 0) {
    await new Promise((r) => setTimeout(r, launchCfg.startupDelayMs))
  }
  if (Array.isArray(launchCfg.startupChunks) && launchCfg.startupChunks.length > 0) {
    for (const chunkSpec of launchCfg.startupChunks) {
      if (typeof chunkSpec.delayMs === 'number' && chunkSpec.delayMs > 0) {
        await new Promise((r) => setTimeout(r, chunkSpec.delayMs))
      }
      if (typeof chunkSpec.data === 'string' && chunkSpec.data.length > 0) {
        process.stdout.write(chunkSpec.data)
      }
    }
  }
  if (launchCfg.startupRepeatChunk && typeof launchCfg.startupRepeatChunk.intervalMs === 'number') {
    let emitted = 0
    const maxCount = typeof launchCfg.startupRepeatChunk.count === 'number' ? launchCfg.startupRepeatChunk.count : Infinity
    const repeatTimer = setInterval(() => {
      if (emitted >= maxCount) {
        clearInterval(repeatTimer)
        return
      }
      emitted += 1
      process.stdout.write(launchCfg.startupRepeatChunk.data)
    }, Math.max(10, launchCfg.startupRepeatChunk.intervalMs))
    repeatTimer.unref?.()
  }
  if (!launchCfg.omitSessionStart) {
    emitHook(
      {
        hookEventName: 'SessionStart',
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        ...(!omitTranscriptGlobal ? { transcriptPath } : {}),
        cwd,
      },
      useHookRelayGlobal,
    )
  }
  if (!launchCfg.omitReadyPrompt) {
    process.stdout.write('Antigravity CLI ready (pid ' + process.pid + ')\\r\\n❯ ')
  }
}
void emitStartupReadiness()

let mcpStartupReady = false
let mcpStartupReadyAt = null

async function emitStartupMcp() {
  if (launchCfg.silentStartup || launchCfg.omitMcpStartup) {
    return
  }
  if (!mcpUrl || !mcpToken) {
    return
  }
  if (typeof launchCfg.mcpStartupDelayMs === 'number' && launchCfg.mcpStartupDelayMs > 0) {
    await new Promise((r) => setTimeout(r, launchCfg.mcpStartupDelayMs))
  }
  try {
    if (launchCfg.batchMcpStartup) {
      const batchRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mcpToken },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 'startup-init', method: 'initialize', params: {} },
          { jsonrpc: '2.0', id: 'startup-list', method: 'tools/list', params: {} },
        ]),
      })
      if (!batchRes.ok) {
        writeLogFile('[fake-agy] startup MCP batch failed: HTTP ' + batchRes.status)
        return
      }
      await batchRes.text()
    } else {
      const initRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mcpToken },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'startup-init', method: 'initialize', params: {} }),
      })
      if (!initRes.ok) {
        writeLogFile('[fake-agy] startup MCP initialize failed: HTTP ' + initRes.status)
        return
      }
      await initRes.text()
      const listRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mcpToken },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'startup-list', method: 'tools/list', params: {} }),
      })
      if (!listRes.ok) {
        writeLogFile('[fake-agy] startup MCP tools/list failed: HTTP ' + listRes.status)
        return
      }
      await listRes.text()
    }
    mcpStartupReady = true
    mcpStartupReadyAt = Date.now()
    writeLogFile('[fake-agy] startup MCP tools/list ready')
  } catch (err) {
    writeLogFile('[fake-agy] startup MCP error: ' + String(err))
  }
}
void emitStartupMcp()

async function callMcp(toolName, args) {
  if (!mcpUrl || !mcpToken) throw new Error('Missing MCP config in bot home')
  await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mcpToken },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mcpToken },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } }),
  })
  return res.json()
}

let busy = false
let currentCancel = null
let currentIgnoreEsc = false
let inputBuf = ''
let inBracketedPaste = false
let pasteBuf = ''

function sleepCancellable(ms) {
  return new Promise((resolve) => {
    let done = false
    const finish = (cancelled) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (currentCancel === onCancel) currentCancel = null
      resolve(cancelled)
    }
    const onCancel = () => finish(true)
    currentCancel = onCancel
    const timer = setTimeout(() => finish(false), ms)
  })
}

async function handleCompaction(rawLine) {
  const script = readScript()
  const idx = nextCounter('compact')
  const compList = Array.isArray(script.compactions) ? script.compactions : []
  const cfg = compList[idx] ?? script.defaultCompaction ?? {}

  fs.appendFileSync(
    turnLogPath,
    JSON.stringify({
      pid: process.pid,
      turnIndex: idx,
      kind: 'compact',
      prompt: rawLine,
      conversationId: activeConvId,
      modelArg,
      effortArg,
      cwd,
    }) + '\\n',
  )
  writeLogFile('[fake-agy] compact #' + idx)

  busy = true
  currentIgnoreEsc = Boolean(cfg.ignoreEsc)
  process.stdout.write('\\r\\nCompacting conversation…\\r\\n')
  if (cfg.viaHook) {
    emitHook({
      hookEventName: 'CompactionStart',
      ...(activeConvId ? { conversationId: activeConvId } : {}),
      transcriptPath,
      compacting: true,
    })
  }

  let cancelled = Boolean(cfg.cancel)
  if (typeof cfg.delayMs === 'number' && cfg.delayMs > 0) {
    const escCancelled = await sleepCancellable(cfg.delayMs)
    if (escCancelled) cancelled = true
  }

  if (typeof cfg.exitCode === 'number') {
    process.exit(cfg.exitCode)
  }

  if (cancelled) {
    process.stdout.write('Compaction cancelled\\r\\n❯ ')
    if (cfg.viaHook) {
      emitHook({
        hookEventName: 'CompactionEnd',
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        transcriptPath,
        compactionStatus: 'cancelled',
      })
    }
  } else if (cfg.fail) {
    process.stdout.write('Compaction failed: ' + cfg.fail + '\\r\\n❯ ')
    if (cfg.viaHook) {
      emitHook({
        hookEventName: 'CompactionEnd',
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        transcriptPath,
        compactionStatus: 'failed',
        error: cfg.fail,
      })
    }
  } else {
    appendTranscript({
      type: 'COMPACTION',
      status: 'SUCCESS',
      summary: cfg.summary || 'Conversation compacted.',
    })
    process.stdout.write('Conversation compacted\\r\\n❯ ')
    if (cfg.viaHook) {
      emitHook({
        hookEventName: 'CompactionEnd',
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        transcriptPath,
        compactionStatus: 'succeeded',
        summary: cfg.summary || 'Conversation compacted.',
      })
    }
  }
  currentIgnoreEsc = false
  busy = false
}

async function handlePromptTurn(promptText) {
  const script = readScript()
  const idx = nextCounter('turn')
  const turns = Array.isArray(script.turns) ? script.turns : []
  const turn = turns[idx] ?? script.defaultTurn ?? {}

  if (turn.omitConversationId) {
    activeConvId = null
  } else if (turn.conversationId) {
    activeConvId = turn.conversationId
  }

  fs.appendFileSync(
    turnLogPath,
    JSON.stringify({
      pid: process.pid,
      turnIndex: idx,
      kind: 'prompt',
      prompt: promptText,
      conversationId: activeConvId,
      modelArg,
      effortArg,
      cwd,
      receivedAt: Date.now(),
      mcpToolsReadyAtPrompt: mcpStartupReady,
      mcpReadyAt: mcpStartupReadyAt,
    }) + '\\n',
  )
  writeLogFile('[fake-agy] turn #' + idx + ' prompt=' + promptText.slice(0, 80))

  const turnOmitTranscript = turn.omitTranscript === true || omitTranscriptGlobal
  const turnUseHookRelay = turn.useHookRelay === true || useHookRelayGlobal
  const hookTranscriptField = !turnOmitTranscript ? { transcriptPath } : {}

  if (turn.echoPrompt) {
    process.stdout.write('\\x1b[36m❯ ' + promptText.replace(/\\n/g, '\\r\\n') + '\\x1b[0m\\r\\n❯ ')
  }
  if (turn.dropPrompt) {
    return
  }

  busy = true
  currentIgnoreEsc = Boolean(turn.ignoreEsc)
  process.stdout.write('\\r\\nWorking on: ' + promptText.split('\\n')[0].slice(0, 60) + '\\r\\n')

  if (!turnOmitTranscript) {
    appendTranscript({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>\\n' + promptText + '\\n</USER_REQUEST>',
    })
  }
  if (!turn.omitPreInvocation) {
    emitHook(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: promptText,
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        ...hookTranscriptField,
        cwd,
      },
      turnUseHookRelay,
    )
  }

  if (typeof turn.delayMs === 'number' && turn.delayMs > 0) {
    const cancelled = await sleepCancellable(turn.delayMs)
    if (cancelled) {
      process.stdout.write('Cancelled by user\\r\\n❯ ')
      emitHook(
        {
          hookEventName: 'Stop',
          terminationReason: 'USER_CANCELED',
          fullyIdle: true,
          ...(activeConvId ? { conversationId: activeConvId } : {}),
          ...hookTranscriptField,
          cwd,
        },
        turnUseHookRelay,
      )
      currentIgnoreEsc = false
      busy = false
      return
    }
  }

  if (typeof turn.exitCode === 'number') {
    process.exit(turn.exitCode)
  }

  if (turn.error) {
    process.stdout.write('Error: ' + turn.error + '\\r\\n❯ ')
    emitHook(
      {
        hookEventName: 'Stop',
        terminationReason: 'ERROR',
        error: turn.error,
        fullyIdle: true,
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        ...hookTranscriptField,
        cwd,
      },
      turnUseHookRelay,
    )
    currentIgnoreEsc = false
    busy = false
    return
  }

  const normalizedSteps = []
  if (Array.isArray(turn.toolSteps) && turn.toolSteps.length > 0) {
    for (const st of turn.toolSteps) {
      normalizedSteps.push(st)
    }
  } else if (
    (Array.isArray(turn.mcpCalls) && turn.mcpCalls.length > 0) ||
    (Array.isArray(turn.nativeCalls) && turn.nativeCalls.length > 0)
  ) {
    normalizedSteps.push({
      ...(turn.thinking ? { thinking: turn.thinking } : {}),
      content: '',
      nativeCalls: turn.nativeCalls ?? [],
      mcpCalls: turn.mcpCalls ?? [],
      parallelCalls: Boolean(turn.parallelMcpCalls),
      hookBeforeTranscript: Boolean(turn.hookBeforeTranscript),
      reverseHookOrder: Boolean(turn.reverseHookOrder),
      deferToolResults: Boolean(turn.deferToolResults),
      omitTranscriptToolIds: Boolean(turn.omitTranscriptToolIds),
    })
  }

  for (let sIdx = 0; sIdx < normalizedSteps.length; sIdx++) {
    const st = normalizedSteps[sIdx]
    const omitIds = Boolean(st.omitTranscriptToolIds ?? turn.omitTranscriptToolIds)
    const parallel = Boolean(st.parallelCalls ?? turn.parallelMcpCalls)
    const hookBeforeTranscript = Boolean(st.hookBeforeTranscript ?? turn.hookBeforeTranscript)
    const reverseHookOrder = Boolean(st.reverseHookOrder ?? turn.reverseHookOrder)
    const deferResults = Boolean(st.deferToolResults ?? turn.deferToolResults)

    const combinedCalls = []
    for (const nc of st.nativeCalls ?? []) {
      const i = combinedCalls.length
      const hookCallId = nc.hookCallId || (omitIds ? ('call_' + idx + '_' + sIdx + '_' + i) : ('tc_' + idx + '_' + sIdx + '_' + i))
      combinedCalls.push({
        kind: 'native',
        callId: hookCallId,
        rawName: nc.name,
        rawArgs: nc.args ?? {},
        nativeCfg: nc,
      })
    }
    for (const mc of st.mcpCalls ?? []) {
      const i = combinedCalls.length
      const hookCallId =
        mc.hookCallId ||
        (omitIds
          ? ('call_' + idx + '_' + sIdx + '_' + i)
          : (sIdx === 0 && !(st.nativeCalls?.length) ? ('tc_' + idx + '_' + i) : ('tc_' + idx + '_' + sIdx + '_' + i)))
      const mcpParams = { ServerName: 'opengit-bot_tools', ToolName: mc.name, Arguments: mc.args ?? {} }
      combinedCalls.push({
        kind: 'mcp',
        callId: hookCallId,
        rawName: 'call_mcp_tool',
        rawArgs: mcpParams,
        mcpName: mc.name,
        mcpArgs: mc.args ?? {},
      })
    }
    if (combinedCalls.length === 0) continue

    const writePlannerStep = () => {
      if (turnOmitTranscript) return
      const toolCalls = combinedCalls.map((c) =>
        omitIds
          ? { name: c.rawName, args: c.rawArgs }
          : { id: c.callId, name: c.rawName, args: c.rawArgs },
      )
      appendTranscript({
        type: 'PLANNER_RESPONSE',
        ...(st.thinking ? { thinking: st.thinking } : {}),
        content: st.content ?? '',
        tool_calls: toolCalls,
      })
    }

    const hookOrderCalls = reverseHookOrder ? [...combinedCalls].reverse() : combinedCalls
    const preHookIndexSet = Array.isArray(st.preHookIndices) ? new Set(st.preHookIndices) : null
    const preHookEmitted = new Set()

    if (preHookIndexSet && preHookIndexSet.size > 0) {
      for (let i = 0; i < combinedCalls.length; i++) {
        if (!preHookIndexSet.has(i)) continue
        const c = combinedCalls[i]
        preHookEmitted.add(c.callId)
        emitHook(
          {
            hookEventName: 'PreToolUse',
            toolCall: { id: c.callId, name: c.rawName, args: c.rawArgs },
            ...(activeConvId ? { conversationId: activeConvId } : {}),
            ...hookTranscriptField,
          },
          turnUseHookRelay,
        )
      }
      await sleepCancellable(80)
      writePlannerStep()
      await sleepCancellable(80)
    } else if (hookBeforeTranscript) {
      for (const c of hookOrderCalls) {
        preHookEmitted.add(c.callId)
        emitHook(
          {
            hookEventName: 'PreToolUse',
            toolCall: { id: c.callId, name: c.rawName, args: c.rawArgs },
            ...(activeConvId ? { conversationId: activeConvId } : {}),
            ...hookTranscriptField,
          },
          turnUseHookRelay,
        )
      }
      await sleepCancellable(60)
      writePlannerStep()
      await sleepCancellable(40)
    } else {
      writePlannerStep()
      if (parallel) {
        for (const c of hookOrderCalls) {
          preHookEmitted.add(c.callId)
          emitHook(
            {
              hookEventName: 'PreToolUse',
              toolCall: { id: c.callId, name: c.rawName, args: c.rawArgs },
              ...(activeConvId ? { conversationId: activeConvId } : {}),
              ...hookTranscriptField,
            },
            turnUseHookRelay,
          )
        }
        await sleepCancellable(60)
      }
    }

    const deferredResults = []
    for (let i = 0; i < combinedCalls.length; i++) {
      const c = combinedCalls[i]
      if (!preHookEmitted.has(c.callId)) {
        emitHook(
          {
            hookEventName: 'PreToolUse',
            toolCall: { id: c.callId, name: c.rawName, args: c.rawArgs },
            ...(activeConvId ? { conversationId: activeConvId } : {}),
            ...hookTranscriptField,
          },
          turnUseHookRelay,
        )
        if (deferResults) {
          await sleepCancellable(40)
        }
      }

      if (c.kind === 'native' && c.nativeCfg?.leaveUnresolved) {
        continue
      }

      let outText = ''
      let isErr = false
      let exitCode = undefined
      if (c.kind === 'mcp') {
        const resp = await callMcp(c.mcpName, c.mcpArgs)
        outText = resp?.result?.content?.[0]?.text ?? JSON.stringify(resp)
        isErr = Boolean(resp?.result?.isError || resp?.error)
      } else {
        if (typeof c.nativeCfg?.delayMs === 'number' && c.nativeCfg.delayMs > 0) {
          await sleepCancellable(c.nativeCfg.delayMs)
        }
        outText = c.nativeCfg?.output ?? ('Output for ' + c.rawName)
        exitCode = c.nativeCfg?.exitCode
        isErr = Boolean(c.nativeCfg?.isError || (typeof exitCode === 'number' && exitCode !== 0))
      }

      const resultEntry = omitIds
        ? {
            type: 'GENERIC',
            content: outText,
            ...(typeof exitCode === 'number' ? { exit_code: exitCode } : {}),
            ...(isErr ? { is_error: true, status: 'ERROR' } : { status: 'DONE' }),
          }
        : {
            type: 'GENERIC',
            tool_call_id: c.callId,
            tool_name: c.rawName,
            content: outText,
            ...(typeof exitCode === 'number' ? { exit_code: exitCode } : {}),
            is_error: isErr,
            status: isErr ? 'ERROR' : 'DONE',
          }

      const postHookPayload = {
        hookEventName: 'PostToolUse',
        toolCall: { id: c.callId, name: c.rawName, args: c.rawArgs },
        ...(turnOmitTranscript ? { output: outText } : {}),
        ...(isErr ? { error: outText } : {}),
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        ...hookTranscriptField,
      }

      if (deferResults || parallel) {
        deferredResults.push({ resultEntry, postHookPayload })
        if (!parallel) {
          emitHook(postHookPayload, turnUseHookRelay)
          await sleepCancellable(40)
        }
      } else {
        if (!turnOmitTranscript) {
          appendTranscript(resultEntry)
        }
        emitHook(postHookPayload, turnUseHookRelay)
      }
    }

    for (const item of deferredResults) {
      if (!turnOmitTranscript) {
        appendTranscript(item.resultEntry)
      }
      if (parallel) {
        emitHook(item.postHookPayload, turnUseHookRelay)
      }
    }
  }

  const responseText =
    typeof turn.response === 'string'
      ? turn.response
      : 'Interactive CLI reply: ' + promptText.split('\\n').at(-1)?.slice(0, 60)

  if (!turnOmitTranscript) {
    appendTranscript({
      type: 'PLANNER_RESPONSE',
      ...(!normalizedSteps.length && turn.thinking ? { thinking: turn.thinking } : {}),
      content: responseText,
    })
  }
  process.stdout.write(responseText + '\\r\\n❯ ')
  emitHook(
    {
      hookEventName: 'Stop',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      ...(turnOmitTranscript ? { lastAssistantMessage: responseText } : {}),
      ...(activeConvId ? { conversationId: activeConvId } : {}),
      ...hookTranscriptField,
      cwd,
    },
    turnUseHookRelay,
  )
  currentIgnoreEsc = false
  busy = false
}

const pendingLines = []
let processing = false

async function processQueue() {
  if (processing) return
  processing = true
  try {
    while (pendingLines.length > 0) {
      const line = pendingLines.shift()
      const trimmed = line.trim()
      if (!trimmed) {
        process.stdout.write('\\r\\n❯ ')
        continue
      }
      if (/^\\/compact(?:\\s|$)/i.test(trimmed)) {
        await handleCompaction(trimmed)
      } else if (trimmed.startsWith('/')) {
        const idx = nextCounter('slash')
        fs.appendFileSync(
          turnLogPath,
          JSON.stringify({
            pid: process.pid,
            turnIndex: idx,
            kind: 'slash',
            prompt: trimmed,
            conversationId: activeConvId,
            modelArg,
            effortArg,
            cwd,
          }) + '\\n',
        )
        process.stdout.write('\\r\\nSlash command handled: ' + trimmed + '\\r\\n❯ ')
      } else {
        await handlePromptTurn(trimmed)
      }
    }
  } finally {
    processing = false
  }
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
}
process.stdin.resume()
process.stdin.setEncoding('utf8')

process.stdin.on('data', (chunk) => {
  let i = 0
  while (i < chunk.length) {
    if (chunk.startsWith('\\x1b[200~', i)) {
      inBracketedPaste = true
      i += 6
      continue
    }
    if (chunk.startsWith('\\x1b[201~', i)) {
      inBracketedPaste = false
      inputBuf += pasteBuf
      pasteBuf = ''
      i += 6
      continue
    }
    if (inBracketedPaste) {
      pasteBuf += chunk[i]
      i += 1
      continue
    }
    const ch = chunk[i]
    if (ch === '\\x1b') {
      if (chunk[i + 1] === '[') {
        let j = i + 2
        while (j < chunk.length && !(chunk.charCodeAt(j) >= 0x40 && chunk.charCodeAt(j) <= 0x7e)) j++
        i = j + 1
        continue
      }
      // Standalone Esc
      if (busy && currentCancel && !currentIgnoreEsc) {
        currentCancel()
      } else if (!busy) {
        inputBuf = ''
        process.stdout.write('^[^\\r\\n❯ ')
      }
      i += 1
      continue
    }
    if (ch === '\\x03') {
      if (busy && currentCancel && !currentIgnoreEsc) {
        currentCancel()
      } else {
        inputBuf = ''
        process.stdout.write('^C\\r\\n❯ ')
      }
      i += 1
      continue
    }
    if (ch === '\\r' || ch === '\\n') {
      const submitted = inputBuf
      inputBuf = ''
      pendingLines.push(submitted)
      void processQueue()
      i += 1
      continue
    }
    if (ch === '\\x7f' || ch === '\\b') {
      inputBuf = inputBuf.slice(0, -1)
      i += 1
      continue
    }
    inputBuf += ch
    i += 1
  }
})

process.on('SIGTERM', () => {
  writeLogFile('[fake-agy] received SIGTERM')
  process.exit(0)
})
`

  await fs.writeFile(binPath, code, { mode: 0o755 })
  await fs.writeFile(scriptPath, JSON.stringify({}), 'utf8')
  return {
    binPath,
    processLogPath,
    turnLogPath,
    scriptPath,
    async setScript(script) {
      await fs.writeFile(scriptPath, JSON.stringify(script), 'utf8')
    },
    async readProcesses() {
      if (!existsSync(processLogPath)) return []
      const raw = await fs.readFile(processLogPath, 'utf8')
      return raw
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as FakeAgyProcessRecord)
    },
    async readTurns() {
      if (!existsSync(turnLogPath)) return []
      const raw = await fs.readFile(turnLogPath, 'utf8')
      return raw
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as FakeAgyTurnRecord)
    },
  }
}
