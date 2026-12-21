/**
 * The pi extension that makes pi tell opengit what it is doing. pi has no
 * hooks that run a command; an extension, a module it loads, sees the moments
 * of its session instead. This one writes each moment to the note of the
 * terminal it runs in (`OPENGIT_AGENT_NOTE`), in the shape Claude Code's hooks
 * tell theirs, so that `statusFromHook` reads both alike. Outside opengit's
 * terminals there is no note, and it does nothing.
 *
 * It is given to pi with `-e` in the sessions opengit starts, and installed
 * among pi's own extensions as its plugin, for a pi started by hand.
 */

/** How the extension is known again, to say it is installed and to take it away. */
export const PI_EXTENSION_MARK = 'opengit-agent-status'

/** The name of the file it is installed under, among pi's extensions. */
export const PI_EXTENSION_FILE = `${PI_EXTENSION_MARK}.ts`

/** What the notes say wrote them: `agentOfNote` names the agent by it. */
export const PI_NOTE_AGENT = 'pi'

// Plain enough to load in any pi: no imports of pi's own, whose package name has changed before.
export const PI_STATUS_EXTENSION = `// ${PI_EXTENSION_MARK}: tells opengit what pi is doing, while pi runs in one of opengit's terminals.
// Written by opengit; uninstall it from opengit's Agent plugins. Outside opengit it does nothing.
import { renameSync, writeFileSync } from 'node:fs'

// pi's tools by the names opengit shows them with, and their input as it reads it.
const TOOLS: Record<string, string> = { read: 'Read', edit: 'Edit', write: 'Write', bash: 'Bash', powershell: 'PowerShell' }

function textOf(message: any): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('\\n')
}

export default function (pi: any) {
  const note = process.env.OPENGIT_AGENT_NOTE
  if (!note) return
  let count = 0
  let sessionId = ''
  const captureSession = (ctx: any) => {
    try {
      const id = ctx?.sessionManager?.getSessionId?.()
      if (typeof id === 'string' && id.trim()) sessionId = id.trim()
    } catch {
      // Session id is optional; never get in pi's way.
    }
  }
  // Written aside and moved into place, so that opengit never reads half a note.
  const tell = (moment: Record<string, unknown>) => {
    try {
      const aside = note + '.' + process.pid + '.' + count++
      writeFileSync(aside, JSON.stringify({ ...moment, ...(sessionId ? { session_id: sessionId } : {}), opengit_agent: '${PI_NOTE_AGENT}' }))
      renameSync(aside, note)
    } catch {
      // Telling opengit must never get in pi's way.
    }
  }
  let prompt = ''
  let last: any = null

  pi.on('session_start', async (event: any, ctx: any) => {
    captureSession(ctx)
    tell({ hook_event_name: 'SessionStart', source: event?.reason === 'new' ? 'clear' : 'startup' })
  })
  pi.on('before_agent_start', async (event: any, ctx: any) => {
    captureSession(ctx)
    if (event?.messageType !== 'user') return
    prompt = typeof event.prompt === 'string' ? event.prompt : ''
    last = null
    tell({ hook_event_name: 'UserPromptSubmit', prompt })
  })
  pi.on('tool_execution_start', async (event: any, ctx: any) => {
    captureSession(ctx)
    const name = typeof event?.toolName === 'string' ? event.toolName : ''
    const args = event?.args && typeof event.args === 'object' ? event.args : {}
    tell({
      hook_event_name: 'PreToolUse',
      tool_name: TOOLS[name] ?? name,
      tool_input: { file_path: args.path ?? args.file_path, command: args.command, description: args.description },
    })
  })
  pi.on('ui_prompt_start', async (event: any, ctx: any) => {
    captureSession(ctx)
    tell({ hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: typeof event?.title === 'string' ? event.title : '' })
  })
  pi.on('ui_prompt_end', async (_event: any, ctx: any) => {
    captureSession(ctx)
    tell({ hook_event_name: 'UserPromptSubmit', prompt })
  })
  pi.on('agent_end', async (event: any, ctx: any) => {
    captureSession(ctx)
    const messages = Array.isArray(event?.messages) ? event.messages : []
    last = [...messages].reverse().find((message: any) => message?.role === 'assistant') ?? last
  })
  // Settled: pi will not go on by itself, after retries and queued messages.
  pi.on('agent_settled', async (event: any, ctx: any) => {
    captureSession(ctx)
    if (last?.stopReason === 'error') {
      tell({ hook_event_name: 'StopFailure', error: typeof last.errorMessage === 'string' ? last.errorMessage : 'The turn failed' })
      return
    }
    tell({ hook_event_name: 'Stop', last_assistant_message: event?.aborted ? 'Stopped' : textOf(last) })
  })
  pi.on('session_shutdown', async (event: any, ctx: any) => {
    captureSession(ctx)
    if (event?.reason === 'quit') tell({ hook_event_name: 'SessionEnd', reason: 'quit' })
  })
}
`
