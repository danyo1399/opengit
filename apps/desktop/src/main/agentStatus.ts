/**
 * The notes of what a coding agent is doing, one file per session, written by
 * the hook the agent runs and read by the app as they change, for as long as
 * the session's shell runs. What a note means is `statusFromHook`.
 *
 * Alongside the overwritten status note (`OPENGIT_AGENT_NOTE`), an append-only
 * JSONL event spool (`OPENGIT_AGENT_SPOOL`) records every hook payload losslessly
 * so back-to-back tool/prompt/stop moments are never dropped for conversation capture.
 */
import { closeSync, openSync, promises as fs, readSync, statSync, watch as watchFolder } from 'node:fs'
import path from 'node:path'
import { findAgentById } from '../shared/agents'
import {
  claudeHookSettings,
  promptFromHook,
  sessionIdFromHook,
  statusFromHook,
  type AgentHooks,
  type AgentStatus,
  type CliAgentStartupState,
} from '../shared/agentStatus'
import { PI_EXTENSION_FILE, PI_NOTE_AGENT, PI_STATUS_EXTENSION } from '../shared/piStatusExtension'
import { OPENCODE_NOTE_AGENT, OPENCODE_PLUGIN_FOLDER, OPENCODE_STATUS_PLUGIN } from '../shared/opencodeStatusPlugin'
import { activeProfileDataDir } from './profiles'
import type { EventPublisher } from './events'
import { broadcast } from './rpc'

/**
 * What the agent's hook runs: it writes what it was told to the file named
 * first, all at once under a name of its own and then in place, so that the
 * app never reads half a note. When `OPENGIT_AGENT_SPOOL` is set, it also
 * appends the full JSON payload as a single line to the append-only spool so
 * rapid sequential hooks are never lost.
 */
export const NOTE_SCRIPT = `#!/bin/sh
# opengit: a note of what a coding agent is doing, for opengit to read as the agent works.
note="$1"
spool="\${OPENGIT_AGENT_SPOOL:-}"
tmp="$note.$$"
if [ $# -gt 1 ]; then
  shift
  printf '%s' "$1" > "$tmp"
else
  cat > "$tmp"
fi && {
  if [ -n "$spool" ] && [ -s "$tmp" ]; then
    (tr '\\r\\n' '  ' < "$tmp"; printf '\\n') >> "$spool" 2>/dev/null || true
  fi
  mv "$tmp" "$note"
}
`

/** The folder the notes are kept in, with the script that writes them. */
const folder = (): string => path.join(activeProfileDataDir(), 'agent-status')
const script = (): string => path.join(folder(), 'note.sh')
const noteOf = (id: string): string => path.join(folder(), `${id}.json`)
const spoolOf = (id: string): string => path.join(folder(), `${id}.spool.jsonl`)
const settingsOf = (id: string): string => path.join(folder(), `${id}.settings.json`)
/** The pi extension every pi session opengit starts is given: one for all, as it finds its note in its terminal. */
const piExtension = (): string => path.join(folder(), PI_EXTENSION_FILE)
/** The OpenCode plugin every OpenCode session opengit starts is given: a folder, as OpenCode takes a configured plugin. */
const opencodePlugin = (): string => path.join(folder(), OPENCODE_PLUGIN_FOLDER)

export interface AgentStatusNoteEvent {
  id: string
  status?: AgentStatus
  agent?: string
  sessionId?: string
  prompt?: string
  reason?: string
  /** Full, untruncated hook payload parsed from the lossless spool (or note fallback). */
  rawNote?: Record<string, unknown>
}

interface WatchedSession {
  last: string
  spoolOffset: number
  spoolRemainder: string
  draining: boolean
  drainQueued: boolean
}

/** Per-terminal watch state, keyed by terminal id. */
const watching = new Map<string, WatchedSession>()
/** Optional main-process listener notified before broadcasting `agent:status`. Return `false` to suppress an uncommitted managed projection. */
let statusListener: ((event: AgentStatusNoteEvent) => string | false | undefined | void) | null = null
/** Optional main-process event bus publisher for `agent.status` domain facts. */
let statusEventBus: EventPublisher | null = null
/** One watcher on the folder serves every terminal: the file's name says whose it is. */
let folderWatcher: { close: () => void } | null = null

/** Connect a main-process listener that receives parsed hook notes (returning an optional `cliAgentId`). */
export function setAgentStatusListener(fn: ((event: AgentStatusNoteEvent) => string | false | undefined | void) | null): void {
  statusListener = fn
}

/** Connect the main-process event bus so hook status updates publish `agent.status` instead of calling `broadcast` directly. */
export function setAgentStatusEventBus(bus: EventPublisher | null): void {
  statusEventBus = bus
}

/** Publish a live agent status payload over the configured event bus (or direct IPC broadcast fallback). */
export function publishAgentStatus(payload: {
  id: string
  status?: AgentStatus
  agent?: string
  sessionId?: string
  prompt?: string
  cliAgentId?: string
  startupState?: CliAgentStartupState
  pendingTurn?: boolean
}): void {
  if (statusEventBus) {
    statusEventBus.publish('agent.status', payload)
  } else {
    broadcast('agent:status', payload)
  }
}

function terminalIdFromFileName(name: string): { id: string; kind: 'note' | 'spool' } | null {
  if (name.endsWith('.spool.jsonl')) {
    const id = name.slice(0, -'.spool.jsonl'.length)
    return id ? { id, kind: 'spool' } : null
  }
  if (name.endsWith('.json') && !name.endsWith('.settings.json')) {
    const id = name.slice(0, -'.json'.length)
    return id ? { id, kind: 'note' } : null
  }
  return null
}

function watchNotes(): void {
  if (folderWatcher) return
  const watcher = watchFolder(folder(), (_event, name) => {
    if (typeof name !== 'string') return
    const target = terminalIdFromFileName(name)
    if (!target || !watching.has(target.id)) return
    if (target.kind === 'spool') {
      void drainSpool(target.id)
    } else {
      void announce(target.id)
    }
  })
  watcher.on('error', () => {
    folderWatcher = null
  })
  folderWatcher = watcher
}

/**
 * Which agent wrote a note, where it says: each keeps its transcripts in a folder of its own.
 * A session started in a plain terminal is known by it.
 */
export function agentOfNote(note: unknown): string | undefined {
  // opengit's own extensions say whose they are.
  const own = (note as { opengit_agent?: unknown } | null)?.opengit_agent
  if (own === PI_NOTE_AGENT) return 'pi'
  if (own === OPENCODE_NOTE_AGENT) return 'OpenCode'
  // Cursor says so in every note, its own hooks' and the Claude Code hooks it runs too.
  if (typeof (note as { cursor_version?: unknown } | null)?.cursor_version === 'string') return 'Cursor'
  // Antigravity CLI uses camelCase `hookEventName`, `conversationId`, `transcriptPath`, and `artifactDirectoryPath`.
  const agy = note as {
    hookEventName?: unknown
    conversationId?: unknown
    transcriptPath?: unknown
    artifactDirectoryPath?: unknown
  } | null
  if (
    typeof agy?.hookEventName === 'string' ||
    typeof agy?.conversationId === 'string' ||
    (typeof agy?.transcriptPath === 'string' && /[\\/]antigravity(?:-cli|-ide)?[\\/]/.test(agy.transcriptPath)) ||
    typeof agy?.artifactDirectoryPath === 'string'
  ) {
    return 'Antigravity CLI'
  }
  const transcript = (note as { transcript_path?: unknown } | null)?.transcript_path
  if (typeof transcript !== 'string') return undefined
  if (/[\\/]\.codex[\\/]/.test(transcript)) return 'Codex'
  if (/[\\/]\.claude[\\/]/.test(transcript)) return 'Claude Code'
  if (/[\\/]\.cursor[\\/]/.test(transcript)) return 'Cursor'
  if (/[\\/]\.copilot[\\/]/.test(transcript)) return 'GitHub Copilot'
  return undefined
}

/** Write `file` once it is not there, or is not what it should be. */
async function ensureFile(file: string, wanted: string, mode = 0o644): Promise<string> {
  const there = await fs.readFile(file, 'utf8').catch(() => '')
  if (there !== wanted) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, wanted, { mode })
    await fs.chmod(file, mode).catch(() => undefined)
  }
  return file
}

/** The note script, for hooks to run. */
const ensureScript = (): Promise<string> => ensureFile(script(), NOTE_SCRIPT, 0o755)

export function dispatchParsedNote(id: string, note: unknown): void {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return
  const rawNote = note as Record<string, unknown>
  const status = statusFromHook(rawNote, Date.now())
  const sessionId = sessionIdFromHook(rawNote)
  const prompt = promptFromHook(rawNote)
  const rawReason = rawNote.reason
  const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : undefined
  const agent = agentOfNote(rawNote)
  const listenerResult = statusListener?.({
    id,
    ...(status ? { status } : {}),
    agent,
    ...(sessionId ? { sessionId } : {}),
    ...(prompt ? { prompt } : {}),
    ...(reason ? { reason } : {}),
    rawNote,
  })
  // A managed listener returns `false` when SQLite rejected the hook transition.
  // The runtime will publish a coherent status only after a successful commit;
  // never fall back to the raw, metadata-free projection in that case.
  if (listenerResult === false) return
  const cliAgentId = typeof listenerResult === 'string' ? listenerResult : undefined
  if (status || sessionId || prompt) {
    const payload = {
      id,
      ...(status ? { status } : {}),
      agent,
      ...(sessionId ? { sessionId } : {}),
      ...(prompt ? { prompt } : {}),
      ...(cliAgentId ? { cliAgentId } : {}),
    }
    publishAgentStatus(payload)
  }
}

function consumeSpoolChunk(id: string, session: WatchedSession, chunk: string, flushTrailing: boolean): void {
  const combined = session.spoolRemainder + chunk
  const lines = combined.split('\n')
  session.spoolRemainder = flushTrailing ? '' : (lines.pop() ?? '')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    dispatchParsedNote(id, parsed)
  }
}

/** Incrementally drain newly appended lines from `<id>.spool.jsonl` in exact arrival order. */
async function drainSpool(id: string): Promise<boolean> {
  const session = watching.get(id)
  if (!session) return false
  if (session.draining) {
    session.drainQueued = true
    return session.spoolOffset > 0
  }
  session.draining = true
  try {
    do {
      session.drainQueued = false
      const current = watching.get(id)
      if (!current) break
      const file = spoolOf(id)
      let size = 0
      try {
        size = (await fs.stat(file)).size
      } catch {
        break
      }
      if (size < current.spoolOffset) {
        current.spoolOffset = 0
        current.spoolRemainder = ''
      }
      if (size > current.spoolOffset) {
        const length = size - current.spoolOffset
        const handle = await fs.open(file, 'r')
        try {
          const buf = Buffer.allocUnsafe(length)
          let total = 0
          while (total < length) {
            const { bytesRead } = await handle.read(buf, total, length - total, current.spoolOffset + total)
            if (bytesRead <= 0) break
            total += bytesRead
          }
          current.spoolOffset += total
          if (total > 0) {
            consumeSpoolChunk(id, current, buf.subarray(0, total).toString('utf8'), false)
          }
        } finally {
          await handle.close()
        }
      }
    } while (session.drainQueued && watching.has(id))
  } catch {
    // Spool file may have been removed on close.
  } finally {
    session.draining = false
  }
  return session.spoolOffset > 0
}

/** Synchronously drain any remaining bytes from `<id>.spool.jsonl` before terminal close removes it. */
function drainSpoolSync(id: string): void {
  const session = watching.get(id)
  if (!session) return
  const file = spoolOf(id)
  let size = 0
  try {
    size = statSync(file).size
  } catch {
    return
  }
  if (size < session.spoolOffset) {
    session.spoolOffset = 0
    session.spoolRemainder = ''
  }
  if (size <= session.spoolOffset) {
    if (session.spoolRemainder.trim()) {
      consumeSpoolChunk(id, session, '', true)
    }
    return
  }
  const length = size - session.spoolOffset
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.allocUnsafe(length)
    let total = 0
    while (total < length) {
      const bytesRead = readSync(fd, buf, total, length - total, session.spoolOffset + total)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    session.spoolOffset += total
    consumeSpoolChunk(id, session, buf.subarray(0, total).toString('utf8'), true)
  } catch {
    // Ignore read errors on teardown.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Read a session's note and tell the interface what it says, falling back when the spool is unused. */
async function announce(id: string): Promise<void> {
  const hasSpool = await drainSpool(id)
  const session = watching.get(id)
  if (!session) return
  // When the lossless spool is active, every hook write has already been delivered in order from the spool.
  if (hasSpool) return
  const text = await fs.readFile(noteOf(id), 'utf8').catch(() => '')
  // The same note as last time, however many times its arrival is reported.
  if (text === session.last) return
  session.last = text
  if (!text.trim()) return
  let note: unknown
  try {
    note = JSON.parse(text)
  } catch {
    return
  }
  dispatchParsedNote(id, note)
}

/**
 * Make ready for an agent in the terminal `id` to tell what it is doing: the
 * script its hooks run, the empty note they write to, and the append-only spool
 * file that preserves every hook event losslessly, all exposed in the terminal's
 * environment. For an agent of kind `hooks`, started for a session, also the
 * settings that make its hooks run without a plugin, which it is started with.
 */
export async function openAgentStatus(
  id: string,
  hooks?: AgentHooks,
  harnessId?: string | null,
): Promise<{ settings?: string; env: Record<string, string> }> {
  const note = noteOf(id)
  const spool = spoolOf(id)
  const hook = await ensureScript()
  await fs.writeFile(note, '')
  await fs.writeFile(spool, '')
  let settings: string | undefined
  if (hooks === 'pi') {
    // pi's extension finds the note and spool in its terminal's environment: the same file serves every session.
    settings = await ensureFile(piExtension(), PI_STATUS_EXTENSION)
  } else if (hooks === 'opencode') {
    // Likewise OpenCode's plugin, a folder with the plugin as its index.
    await ensureFile(path.join(opencodePlugin(), 'index.js'), OPENCODE_STATUS_PLUGIN)
    settings = opencodePlugin()
  } else if (hooks) {
    // Told by running the shell with the script and the note's file: no quoting to go wrong, whatever the folder is called.
    const tell = { command: '/bin/sh', args: [script(), note] }
    settings = settingsOf(id)
    await fs.writeFile(settings, hooks === 'claude' ? claudeHookSettings(tell) : '')
  }
  // Watched in its folder, as the note arrives under another name and is moved into place.
  watching.set(id, { last: '', spoolOffset: 0, spoolRemainder: '', draining: false, drainQueued: false })
  watchNotes()
  const knownHarness = harnessId ? findAgentById(harnessId)?.id : undefined
  return {
    settings,
    env: {
      OPENGIT_AGENT_NOTE: note,
      OPENGIT_AGENT_HOOK: hook,
      OPENGIT_AGENT_SPOOL: spool,
      ...(knownHarness ? { OPENGIT_AGENT_HARNESS: knownHarness } : {}),
    },
  }
}

/** Stop reading a session's notes, drain any final spooled events, and clean up its temp files. */
export function closeAgentStatus(id: string): void {
  drainSpoolSync(id)
  watching.delete(id)
  if (watching.size === 0 && folderWatcher) {
    folderWatcher.close()
    folderWatcher = null
  }
  void fs.rm(noteOf(id), { force: true })
  void fs.rm(spoolOf(id), { force: true })
  void fs.rm(settingsOf(id), { force: true })
}
