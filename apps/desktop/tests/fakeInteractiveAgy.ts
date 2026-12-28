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
}

export interface FakeInteractiveAgyScript {
  conversationId?: string
  omitConversationId?: boolean
  emitServerRestartBanner?: boolean
  startupExitCode?: number
  defaultTurn?: FakeInteractiveAgyTurnScript
  turns?: FakeInteractiveAgyTurnScript[]
  compactions?: FakeInteractiveAgyCompactScript[]
  defaultCompaction?: FakeInteractiveAgyCompactScript
}

export interface FakeInteractiveAgyTurnScript {
  conversationId?: string
  omitConversationId?: boolean
  delayMs?: number
  ignoreEsc?: boolean
  thinking?: string
  response?: string
  error?: string
  exitCode?: number
  mcpCalls?: Array<{ name: string; args?: Record<string, unknown> }>
  /** Emit all PreToolUse hooks upfront before invoking MCP calls (exercises parallel tool call tracking). */
  parallelMcpCalls?: boolean
  /** Defer writing GENERIC tool_result rows until after all PostToolUse hooks fire. */
  deferToolResults?: boolean
}

export interface FakeInteractiveAgyCompactScript {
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
import fs from 'node:fs'
import path from 'node:path'

const processLogPath = ${JSON.stringify(processLogPath)}
const turnLogPath = ${JSON.stringify(turnLogPath)}
const scriptPath = ${JSON.stringify(scriptPath)}
const stateCounterPath = ${JSON.stringify(stateCounterPath)}

const argv = process.argv.slice(2)
const cwd = process.cwd()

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

function emitHook(obj) {
  if (!spoolPath) return
  try {
    fs.appendFileSync(spoolPath, JSON.stringify(obj) + '\\n', 'utf8')
  } catch {}
}

const initialScript = readScript()
const omitConvGlobal =
  initialScript.omitConversationId === true ||
  (Array.isArray(initialScript.turns) && initialScript.turns[0]?.omitConversationId === true)

let activeConvId = omitConvGlobal
  ? null
  : (conversationArg ?? initialScript.conversationId ?? ('agy-conv-' + process.pid + '-' + Date.now()))

const transcriptDir = path.join(cwd, '.fake-agy-transcripts', activeConvId || ('ephemeral-' + process.pid))
const transcriptPath = path.join(transcriptDir, 'transcript_full.jsonl')
fs.mkdirSync(transcriptDir, { recursive: true })
if (!fs.existsSync(transcriptPath)) {
  fs.writeFileSync(transcriptPath, '', 'utf8')
}

let stepSeq = 0
try {
  const existingLines = fs.readFileSync(transcriptPath, 'utf8').split('\\n').filter(Boolean)
  stepSeq = existingLines.length
} catch {}

function appendTranscript(entry) {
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
    envHookPresent: 'OPENGIT_AGENT_HOOK' in process.env || 'OPENGIT_AGENT_NOTE' in process.env || 'OPENGIT_AGENT_SPOOL' in process.env,
    botSpoolPresent: Boolean(spoolPath),
    agentsMdExists: fs.existsSync(path.join(cwd, 'AGENTS.md')),
  }) + '\\n',
)

writeLogFile('[fake-agy] started pid=' + process.pid + ' conv=' + String(activeConvId) + ' model=' + String(modelArg) + ' effort=' + String(effortArg))

if (typeof initialScript.startupExitCode === 'number') {
  process.stdout.write('Fatal startup error\\r\\n')
  process.exit(initialScript.startupExitCode)
}

if (initialScript.emitServerRestartBanner && conversationArg) {
  process.stdout.write('Previous turn stopped due to server restart.\\r\\n')
}

// Announce interactive TUI readiness and SessionStart hook.
emitHook({
  hookEventName: 'SessionStart',
  ...(activeConvId ? { conversationId: activeConvId } : {}),
  transcriptPath,
  cwd,
})
process.stdout.write('Antigravity CLI ready (pid ' + process.pid + ')\\r\\n❯ ')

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
    }) + '\\n',
  )
  writeLogFile('[fake-agy] turn #' + idx + ' prompt=' + promptText.slice(0, 80))

  busy = true
  currentIgnoreEsc = Boolean(turn.ignoreEsc)
  process.stdout.write('\\r\\nWorking on: ' + promptText.split('\\n')[0].slice(0, 60) + '\\r\\n')

  appendTranscript({
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    content: '<USER_REQUEST>\\n' + promptText + '\\n</USER_REQUEST>',
  })
  emitHook({
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    lastUserInput: promptText,
    ...(activeConvId ? { conversationId: activeConvId } : {}),
    transcriptPath,
    cwd,
  })

  if (typeof turn.delayMs === 'number' && turn.delayMs > 0) {
    const cancelled = await sleepCancellable(turn.delayMs)
    if (cancelled) {
      process.stdout.write('Cancelled by user\\r\\n❯ ')
      emitHook({
        hookEventName: 'Stop',
        terminationReason: 'USER_CANCELED',
        fullyIdle: true,
        ...(activeConvId ? { conversationId: activeConvId } : {}),
        transcriptPath,
        cwd,
      })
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
    emitHook({
      hookEventName: 'Stop',
      terminationReason: 'ERROR',
      error: turn.error,
      fullyIdle: true,
      ...(activeConvId ? { conversationId: activeConvId } : {}),
      transcriptPath,
      cwd,
    })
    currentIgnoreEsc = false
    busy = false
    return
  }

  if (Array.isArray(turn.mcpCalls) && turn.mcpCalls.length > 0) {
    const toolCalls = []
    for (let i = 0; i < turn.mcpCalls.length; i++) {
      const call = turn.mcpCalls[i]
      const callId = 'tc_' + idx + '_' + i
      const mcpParams = { ServerName: 'opengit-bot_tools', ToolName: call.name, Arguments: call.args ?? {} }
      toolCalls.push({ id: callId, name: 'call_mcp_tool', args: mcpParams })
    }
    appendTranscript({
      type: 'PLANNER_RESPONSE',
      ...(turn.thinking ? { thinking: turn.thinking } : {}),
      content: '',
      tool_calls: toolCalls,
    })
    const deferredResults = []
    if (turn.parallelMcpCalls) {
      for (let i = 0; i < turn.mcpCalls.length; i++) {
        const call = turn.mcpCalls[i]
        const callId = 'tc_' + idx + '_' + i
        const mcpParams = { ServerName: 'opengit-bot_tools', ToolName: call.name, Arguments: call.args ?? {} }
        emitHook({
          hookEventName: 'PreToolUse',
          toolCall: { id: callId, name: 'call_mcp_tool', args: mcpParams },
          ...(activeConvId ? { conversationId: activeConvId } : {}),
          transcriptPath,
        })
      }
      await sleepCancellable(60)
    }
    for (let i = 0; i < turn.mcpCalls.length; i++) {
      const call = turn.mcpCalls[i]
      const callId = 'tc_' + idx + '_' + i
      const mcpParams = { ServerName: 'opengit-bot_tools', ToolName: call.name, Arguments: call.args ?? {} }
      if (!turn.parallelMcpCalls) {
        emitHook({
          hookEventName: 'PreToolUse',
          toolCall: { id: callId, name: 'call_mcp_tool', args: mcpParams },
          ...(activeConvId ? { conversationId: activeConvId } : {}),
          transcriptPath,
        })
        if (turn.deferToolResults) {
          await sleepCancellable(40)
        }
      }
      const resp = await callMcp(call.name, call.args ?? {})
      const outText = resp?.result?.content?.[0]?.text ?? JSON.stringify(resp)
      const isErr = Boolean(resp?.result?.isError || resp?.error)
      const resultEntry = {
        type: 'GENERIC',
        tool_call_id: callId,
        tool_name: 'call_mcp_tool',
        content: outText,
        is_error: isErr,
        status: isErr ? 'ERROR' : 'DONE',
      }
      if (turn.deferToolResults || turn.parallelMcpCalls) {
        deferredResults.push({ callId, mcpParams, isErr, outText, resultEntry })
        if (!turn.parallelMcpCalls) {
          emitHook({
            hookEventName: 'PostToolUse',
            toolCall: { id: callId, name: 'call_mcp_tool', args: mcpParams },
            ...(isErr ? { error: outText } : {}),
            ...(activeConvId ? { conversationId: activeConvId } : {}),
            transcriptPath,
          })
          await sleepCancellable(40)
        }
      } else {
        appendTranscript(resultEntry)
        emitHook({
          hookEventName: 'PostToolUse',
          toolCall: { id: callId, name: 'call_mcp_tool', args: mcpParams },
          ...(isErr ? { error: outText } : {}),
          ...(activeConvId ? { conversationId: activeConvId } : {}),
          transcriptPath,
        })
      }
    }
    for (const item of deferredResults) {
      appendTranscript(item.resultEntry)
      if (turn.parallelMcpCalls) {
        emitHook({
          hookEventName: 'PostToolUse',
          toolCall: { id: item.callId, name: 'call_mcp_tool', args: item.mcpParams },
          ...(item.isErr ? { error: item.outText } : {}),
          ...(activeConvId ? { conversationId: activeConvId } : {}),
          transcriptPath,
        })
      }
    }
  }

  const responseText =
    typeof turn.response === 'string'
      ? turn.response
      : 'Interactive CLI reply: ' + promptText.split('\\n').at(-1)?.slice(0, 60)

  appendTranscript({
    type: 'PLANNER_RESPONSE',
    ...(!turn.mcpCalls?.length && turn.thinking ? { thinking: turn.thinking } : {}),
    content: responseText,
  })
  process.stdout.write(responseText + '\\r\\n❯ ')
  emitHook({
    hookEventName: 'Stop',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    ...(activeConvId ? { conversationId: activeConvId } : {}),
    transcriptPath,
    cwd,
  })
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
