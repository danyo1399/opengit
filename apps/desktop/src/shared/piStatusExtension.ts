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
import { appendFileSync, renameSync, writeFileSync } from 'node:fs'

// pi's tools by the names opengit shows them with, and their input as it reads it.
const TOOLS: Record<string, string> = { read: 'Read', edit: 'Edit', write: 'Write', bash: 'Bash', powershell: 'PowerShell' }

function textOf(message: any): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('\\n')
}

export default function (pi: any) {
  const harness = process.env.OPENGIT_AGENT_HARNESS
  if (harness && harness !== 'pi') return
  const note = process.env.OPENGIT_AGENT_NOTE
  if (!note) return
  const spool = process.env.OPENGIT_AGENT_SPOOL
  let count = 0
  let seq = 0
  let sessionId = ''
  let transcriptPath = ''
  const captureSession = (ctx: any) => {
    try {
      const id = ctx?.sessionManager?.getSessionId?.()
      if (typeof id === 'string' && id.trim()) sessionId = id.trim()
      const file = ctx?.sessionManager?.getSessionFile?.()
      if (typeof file === 'string' && file.trim()) transcriptPath = file.trim()
    } catch {
      // Session metadata is optional; never get in pi's way.
    }
  }
  // Written aside and moved into place, so that opengit never reads half a note.
  // Also appended losslessly to OPENGIT_AGENT_SPOOL when present for conversation capture.
  const tell = (moment: Record<string, unknown>, options?: { captureOnly?: boolean }) => {
    try {
      const payload = JSON.stringify({
        ...moment,
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
        event_id: 'pi:' + (++seq),
        opengit_agent: '${PI_NOTE_AGENT}',
      })
      if (spool) {
        try {
          appendFileSync(spool, payload + '\\n')
        } catch {
          // Never fail pi if spool append fails.
        }
      }
      if (!options?.captureOnly) {
        const aside = note + '.' + process.pid + '.' + count++
        writeFileSync(aside, payload)
        renameSync(aside, note)
      }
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
      raw_tool_name: name,
      ...(typeof event?.toolCallId === 'string' && event.toolCallId ? { tool_call_id: event.toolCallId } : {}),
      tool_input: { file_path: args.path ?? args.file_path, command: args.command, description: args.description },
      full_tool_input: args,
    })
  })
  pi.on('tool_execution_end', async (event: any, ctx: any) => {
    captureSession(ctx)
    const name = typeof event?.toolName === 'string' ? event.toolName : ''
    tell(
      {
        hook_event_name: 'PostToolUse',
        tool_name: TOOLS[name] ?? name,
        raw_tool_name: name,
        ...(typeof event?.toolCallId === 'string' && event.toolCallId ? { tool_call_id: event.toolCallId } : {}),
        tool_output: event?.result,
        is_error: Boolean(event?.isError),
      },
      { captureOnly: true },
    )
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
    if (spool && !transcriptPath) {
      for (const message of messages) {
        if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
        const hasTools = message.content.some((part: any) => part?.type === 'toolCall')
        for (const part of message.content) {
          if (part?.type === 'thinking' && typeof part.thinking === 'string' && part.thinking) {
            tell({ hook_event_name: 'AgentThinking', text: part.thinking }, { captureOnly: true })
          } else if (part?.type === 'text' && typeof part.text === 'string' && part.text) {
            tell({ hook_event_name: 'AgentAssistantMessage', text: part.text, intermediate: hasTools }, { captureOnly: true })
          }
        }
      }
    }
  })
  // Settled: pi will not go on by itself, after retries and queued messages.
  pi.on('agent_settled', async (event: any, ctx: any) => {
    captureSession(ctx)
    if (last?.stopReason === 'error') {
      tell({ hook_event_name: 'StopFailure', error: typeof last.errorMessage === 'string' ? last.errorMessage : 'The turn failed', turn_status: 'failed' })
      return
    }
    tell({
      hook_event_name: 'Stop',
      last_assistant_message: event?.aborted ? 'Stopped' : textOf(last),
      turn_status: event?.aborted ? 'aborted' : 'done',
    })
  })
  pi.on('session_shutdown', async (event: any, ctx: any) => {
    captureSession(ctx)
    if (event?.reason === 'quit') tell({ hook_event_name: 'SessionEnd', reason: 'quit' })
  })
}
`
