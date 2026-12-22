/**
 * The notes of what a coding agent is doing, one file per session, written by
 * the hook the agent runs and read by the app as they change, for as long as
 * the session's shell runs. What a note means is `statusFromHook`.
 */
import { promises as fs, watch as watchFolder } from 'node:fs'
import path from 'node:path'
import { claudeHookSettings, promptFromHook, sessionIdFromHook, statusFromHook, type AgentHooks, type AgentStatus } from '../shared/agentStatus'
import { PI_EXTENSION_FILE, PI_NOTE_AGENT, PI_STATUS_EXTENSION } from '../shared/piStatusExtension'
import { OPENCODE_NOTE_AGENT, OPENCODE_PLUGIN_FOLDER, OPENCODE_STATUS_PLUGIN } from '../shared/opencodeStatusPlugin'
import { activeProfileDataDir } from './profiles'
import { broadcast } from './rpc'

/**
 * What the agent's hook runs: it writes what it was told to the file named
 * first, all at once under a name of its own and then in place, so that the
 * app never reads half a note. Told on its input, as Claude Code's hooks tell;
 * or as the last argument, as a notification program is told.
 */
const NOTE_SCRIPT = `#!/bin/sh
# opengit: a note of what a coding agent is doing, for opengit to read as the agent works.
note="$1"
tmp="$note.$$"
if [ $# -gt 1 ]; then
  shift
  printf '%s' "$1" > "$tmp"
else
  cat > "$tmp"
fi && mv "$tmp" "$note"
`

/** The folder the notes are kept in, with the script that writes them. */
const folder = (): string => path.join(activeProfileDataDir(), 'agent-status')
const script = (): string => path.join(folder(), 'note.sh')
const noteOf = (id: string): string => path.join(folder(), `${id}.json`)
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
}

/** The note each terminal's session last read, by the id of its terminal: a write is reported more than once. */
const watching = new Map<string, { last: string }>()
/** Optional main-process listener notified before broadcasting `agent:status`. */
let statusListener: ((event: AgentStatusNoteEvent) => string | undefined | void) | null = null
/** One watcher on the folder serves every terminal: the note's name says whose it is. */
let folderWatcher: { close: () => void } | null = null

/** Connect a main-process listener that receives parsed hook notes (returning an optional `cliAgentId`). */
export function setAgentStatusListener(fn: ((event: AgentStatusNoteEvent) => string | undefined | void) | null): void {
  statusListener = fn
}

function watchNotes(): void {
  if (folderWatcher) return
  const watcher = watchFolder(folder(), (_event, name) => {
    const id = typeof name === 'string' && name.endsWith('.json') && !name.endsWith('.settings.json') ? name.slice(0, -'.json'.length) : ''
    if (id && watching.has(id)) void announce(id)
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
  // Antigravity CLI uses camelCase `transcriptPath` (under ~/.gemini/antigravity-cli/) and `artifactDirectoryPath`.
  const agyTranscript = (note as { transcriptPath?: unknown } | null)?.transcriptPath
  if (
    (typeof agyTranscript === 'string' && /[\\/]antigravity(?:-cli|-ide)?[\\/]/.test(agyTranscript)) ||
    typeof (note as { artifactDirectoryPath?: unknown } | null)?.artifactDirectoryPath === 'string'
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

/** Read a session's note and tell the interface what it says, where it says something. */
async function announce(id: string): Promise<void> {
  const text = await fs.readFile(noteOf(id), 'utf8').catch(() => '')
  const session = watching.get(id)
  // The same note as last time, however many times its arrival is reported.
  if (!session || text === session.last) return
  session.last = text
  if (!text.trim()) return
  let note: unknown
  try {
    note = JSON.parse(text)
  } catch {
    return
  }
  const status = statusFromHook(note, Date.now())
  const sessionId = sessionIdFromHook(note)
  const prompt = promptFromHook(note)
  const rawReason = (note as { reason?: unknown } | null)?.reason
  const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : undefined
  if (status || sessionId || prompt) {
    const agent = agentOfNote(note)
    const cliAgentId = statusListener?.({
      id,
      ...(status ? { status } : {}),
      agent,
      ...(sessionId ? { sessionId } : {}),
      ...(prompt ? { prompt } : {}),
      ...(reason ? { reason } : {}),
    })
    broadcast('agent:status', {
      id,
      ...(status ? { status } : {}),
      agent,
      ...(sessionId ? { sessionId } : {}),
      ...(prompt ? { prompt } : {}),
      ...(cliAgentId ? { cliAgentId } : {}),
    })
  }
}

/**
 * Make ready for an agent in the terminal `id` to tell what it is doing: the
 * script its hooks run and the empty note they write to, which every terminal
 * is given in its environment, for an agent plugin's hook to find. For an agent
 * of kind `hooks`, started for a session, also the settings that make its hooks
 * run without a plugin, which it is started with. The note is read each time it changes.
 */
export async function openAgentStatus(id: string, hooks?: AgentHooks): Promise<{ settings?: string; env: Record<string, string> }> {
  const note = noteOf(id)
  const hook = await ensureScript()
  await fs.writeFile(note, '')
  let settings: string | undefined
  if (hooks === 'pi') {
    // pi's extension finds the note in its terminal's environment: the same file serves every session.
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
  watching.set(id, { last: '' })
  watchNotes()
  return { settings, env: { OPENGIT_AGENT_NOTE: note, OPENGIT_AGENT_HOOK: hook } }
}

/** Stop reading a session's notes, and take them and its settings away. */
export function closeAgentStatus(id: string): void {
  watching.delete(id)
  if (watching.size === 0 && folderWatcher) {
    folderWatcher.close()
    folderWatcher = null
  }
  void fs.rm(noteOf(id), { force: true })
  void fs.rm(settingsOf(id), { force: true })
}
