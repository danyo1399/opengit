/**
 * The OpenCode plugin that makes OpenCode tell opengit what it is doing.
 *
 * OpenCode runs its plugins in its server, and by default that is one
 * background service shared by every OpenCode, which cannot tell in whose
 * terminal a session is. Sessions opengit starts are run with `--standalone`
 * instead: a private server, a child of the terminal's own OpenCode, which
 * carries the terminal's note (`OPENGIT_AGENT_NOTE`) in its environment. The
 * plugin is given to that run alone, in `OPENCODE_CONFIG_CONTENT`, as a folder
 * whose `index.js` is this; an OpenCode started by hand never loads it.
 *
 * It writes each moment as Claude Code's hooks tell theirs, so that
 * `statusFromHook` reads both alike. The moments are those OpenCode 2's event
 * stream was seen to send for a turn: `session.execution.started`, the tool's
 * name in `session.tool.input.started` and its input in `session.tool.called`,
 * the answer in `session.text.ended`, then `session.execution.succeeded`.
 */

/** What the notes say wrote them: `agentOfNote` names the agent by it. */
export const OPENCODE_NOTE_AGENT = 'opencode'

/** The folder the plugin is kept in, beside the notes; OpenCode takes a configured plugin only as a folder. */
export const OPENCODE_PLUGIN_FOLDER = 'opencode-status'

/** The configuration that adds the plugin at `folder` to one run of OpenCode, beside the user's own. */
export function opencodePluginConfig(folder: string): string {
  return JSON.stringify({ plugins: [folder] })
}

export const OPENCODE_STATUS_PLUGIN = `// opengit-agent-status: tells opengit what OpenCode is doing, in a session opengit started.
import { appendFileSync, renameSync, writeFileSync } from 'node:fs'

// OpenCode's tools by the names opengit shows them with.
const TOOLS = { shell: 'Bash', bash: 'Bash', read: 'Read', edit: 'Edit', multiedit: 'Edit', apply_patch: 'Edit', write: 'Write' }

async function setup(ctx) {
  const noop = async () => {}
  const harness = process.env.OPENGIT_AGENT_HARNESS
  if (harness && harness !== 'opencode') return noop
  const note = process.env.OPENGIT_AGENT_NOTE
  const spool = process.env.OPENGIT_AGENT_SPOOL
  // OpenCode may look at a plugin with no context; whatever goes wrong, it must not fail OpenCode.
  try {
    if (!note || !ctx || typeof ctx.event?.subscribe !== 'function') return noop
    let count = 0
    let seq = 0
    let sessionID = ''
    const tell = (moment, options) => {
      try {
        const payload = JSON.stringify({
          ...moment,
          ...(sessionID ? { session_id: sessionID } : {}),
          event_id: 'oc:' + (++seq),
          opengit_agent: '${OPENCODE_NOTE_AGENT}',
        })
        if (spool) {
          try {
            appendFileSync(spool, payload + '\\n')
          } catch {}
        }
        if (!options?.captureOnly) {
          const aside = note + '.' + process.pid + '.' + count++
          writeFileSync(aside, payload)
          renameSync(aside, note)
        }
      } catch {}
    }
    // A subagent works in a session of its own, under the one the user talks to: only that one is told.
    const children = new Set()
    const toolNames = new Map()
    let prompt = ''
    let answer = ''
    let emittedAssistantInTurn = false
    const controller = new AbortController()
    const consume = async () => {
      for await (const input of ctx.event.subscribe({ signal: controller.signal })) {
        const type = input?.type
        const data = input?.data ?? {}
        if (type === 'session.created') {
          if (data.parentID) {
            children.add(data.sessionID)
          } else if (typeof data.sessionID === 'string' && data.sessionID) {
            sessionID = data.sessionID
            tell({ hook_event_name: 'SessionStart', source: 'startup' })
          }
          continue
        }
        if (data.sessionID && children.has(data.sessionID)) continue
        if (typeof data.sessionID === 'string' && data.sessionID) sessionID = data.sessionID
        switch (type) {
          case 'session.inbox.enqueued':
            if (data.item?.type === 'user' && typeof data.item.payload?.text === 'string') prompt = data.item.payload.text
            break
          case 'session.execution.started':
            answer = ''
            emittedAssistantInTurn = false
            tell({ hook_event_name: 'UserPromptSubmit', prompt })
            break
          case 'session.tool.input.started':
            toolNames.set(data.id, data.name)
            break
          case 'session.tool.called': {
            const name = toolNames.get(data.id) ?? (typeof data.name === 'string' ? data.name : '')
            const args = data.input && typeof data.input === 'object' ? data.input : {}
            tell({
              hook_event_name: 'PreToolUse',
              tool_name: TOOLS[name] ?? name,
              raw_tool_name: name,
              ...(typeof data.id === 'string' && data.id ? { tool_call_id: data.id } : {}),
              tool_input: { file_path: args.filePath ?? args.file_path ?? args.path, command: args.command, description: args.description },
              full_tool_input: args,
            })
            break
          }
          case 'session.tool.succeeded':
          case 'session.tool.completed':
          case 'session.tool.result':
          case 'session.tool.output': {
            const callId = typeof data.id === 'string' ? data.id : typeof data.callID === 'string' ? data.callID : ''
            const name = toolNames.get(callId) ?? (typeof data.name === 'string' ? data.name : '')
            tell(
              {
                hook_event_name: 'PostToolUse',
                tool_name: TOOLS[name] ?? name,
                raw_tool_name: name,
                ...(callId ? { tool_call_id: callId } : {}),
                tool_output: data.output ?? data.result ?? data.content ?? '',
                is_error: Boolean(data.isError ?? data.is_error),
              },
              { captureOnly: true },
            )
            break
          }
          case 'session.tool.failed':
          case 'session.tool.errored': {
            const callId = typeof data.id === 'string' ? data.id : typeof data.callID === 'string' ? data.callID : ''
            const name = toolNames.get(callId) ?? (typeof data.name === 'string' ? data.name : '')
            const errMsg = typeof data.error?.message === 'string' ? data.error.message : typeof data.error === 'string' ? data.error : 'Tool failed'
            tell(
              {
                hook_event_name: 'PostToolUse',
                tool_name: TOOLS[name] ?? name,
                raw_tool_name: name,
                ...(callId ? { tool_call_id: callId } : {}),
                tool_output: data.output ?? data.result ?? '',
                is_error: true,
                error: errMsg,
              },
              { captureOnly: true },
            )
            break
          }
          case 'session.reasoning.ended':
          case 'session.thinking.ended': {
            const thought = typeof data.text === 'string' ? data.text : typeof data.reasoning === 'string' ? data.reasoning : ''
            if (thought) {
              tell({ hook_event_name: 'AgentThinking', text: thought }, { captureOnly: true })
            }
            break
          }
          case 'permission.asked':
          case 'permission.v2.asked':
            tell({ hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: 'Needs your permission' + (data.action ? ': ' + data.action : '') })
            break
          case 'form.created':
          case 'question.asked':
            tell({ hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: data.form?.title || 'Needs your input' })
            break
          case 'permission.replied':
          case 'permission.v2.replied':
          case 'permission.rejected':
          case 'form.replied':
          case 'form.cancelled':
          case 'question.replied':
          case 'question.rejected':
            tell({ hook_event_name: 'UserPromptSubmit', prompt, status_only: true })
            break
          case 'session.text.ended':
            if (typeof data.text === 'string' && data.text.trim()) {
              answer = data.text
              emittedAssistantInTurn = true
              tell({ hook_event_name: 'AgentAssistantMessage', text: data.text }, { captureOnly: true })
            }
            break
          case 'session.execution.succeeded':
            tell({
              hook_event_name: 'Stop',
              last_assistant_message: answer,
              turn_status: 'done',
              ...(emittedAssistantInTurn ? { assistant_already_emitted: true } : {}),
            })
            break
          case 'session.execution.interrupted':
            tell({
              hook_event_name: 'Stop',
              last_assistant_message: 'Stopped',
              turn_status: 'aborted',
              ...(emittedAssistantInTurn ? { assistant_already_emitted: true } : {}),
            })
            break
          case 'session.execution.failed':
            tell({
              hook_event_name: 'StopFailure',
              error: typeof data.error?.message === 'string' ? data.error.message : typeof data.error === 'string' ? data.error : 'The turn failed',
              turn_status: 'failed',
            })
            break
          case 'location.shutdown':
            tell({ hook_event_name: 'SessionEnd', reason: 'quit' })
            break
        }
      }
    }
    const consuming = consume().catch(() => {})
    tell({ hook_event_name: 'SessionStart', source: 'startup' })
    return async () => {
      try {
        controller.abort()
        // A stream that does not end when told to must not hold OpenCode's unloading up.
        await Promise.race([consuming, new Promise((resolve) => setTimeout(resolve, 1000))])
      } catch {}
    }
  } catch {
    return noop
  }
}

// OpenCode's loader also asks for a server(); this plugin has nothing for it.
export default { id: 'opengit-agent-status', server: async () => ({}), setup }
`
