import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AGENTS, agentCommand, customAgentCommand, shellQuote, taskSlug } from '../src/shared/agents'
import { CLAUDE_HOOK_EVENTS, agentStatusArgs, agentStatusText, claudeHookSettings, statusFromHook } from '../src/shared/agentStatus'

/**
 * A folder of stand-ins for the agents, as the real ones exist: executables on
 * the PATH. Each prints how many arguments it was given, then the first two.
 */
let stubs = ''
beforeAll(() => {
  stubs = mkdtempSync(join(tmpdir(), 'opengit-agents-'))
  for (const agent of AGENTS) {
    const file = join(stubs, agent.command)
    writeFileSync(file, '#!/bin/sh\nprintf \'#%s:%s:%s:\' "$#" "$@"\n')
    chmodSync(file, 0o755)
  }
})
afterAll(() => rmSync(stubs, { recursive: true, force: true }))

/** What a stub prints for `args`: their count, then each, up to three fields, each ending in a colon. */
const printed = (args: string[]): string => [String(args.length), ...args, '', ''].slice(0, 3).join(':') + ':'

/** Run `command` in a POSIX shell that can start any of the agents. */
function shell(command: string): string {
  return execFileSync('sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${stubs}${process.env.PATH ? `:${process.env.PATH}` : ''}` } })
}

describe('shellQuote', () => {
  it('wraps in single quotes, and quotes a quote the one way a POSIX shell reads back', () => {
    expect(shellQuote('fix the login')).toBe("'fix the login'")
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`)
  })

  it('gives the shell back exactly what was quoted', () => {
    const odd = `It's "quoted" (and $HOME, ~, \`backticks\` and \\ too) 日本語`
    expect(shell(`printf '%s' ${shellQuote(odd)}`)).toBe(odd)
  })
})

describe('agentCommand', () => {
  it('gives every known agent the task as one argument, after its options', () => {
    expect(AGENTS.map((agent) => agent.id)).toEqual(['claude', 'cursor', 'codex', 'gemini', 'pi', 'opencode', 'copilot', 'aider'])
    for (const agent of AGENTS) {
      const options = agent.options ?? []
      expect(shell(agentCommand(agent, 'Fix the login')), agent.id).toBe(`#${printed([...options, 'Fix the login'])}`)
    }
  })

  it('carries more options straight after the command, before its own: what makes an agent take the settings given to it', () => {
    const claude = AGENTS.find((agent) => agent.id === 'claude')!
    // Quoted as the app quotes it, as a folder's name may hold anything; read back by the shell as the one argument it is.
    const settings = shellQuote("/data/it's settings.json")
    expect(shell(agentCommand(claude, 'Fix the login', ['--settings', settings]))).toBe("#3:--settings:/data/it's settings.json:#Fix the login:::")
  })

  it("keeps a task with quotes, variables and spaces as one argument", () => {
    const task = `Make "it's" print $HOME, then stop; rm -rf nothing`
    for (const agent of AGENTS) {
      const out = shell(agentCommand(agent, task))
      const options = agent.options ?? []
      expect(out, agent.id).toBe(`#${printed([...options, task])}`)
    }
  })
})

describe('customAgentCommand', () => {
  it('puts the task where {task} stands, quoted', () => {
    expect(shell(customAgentCommand('copilot --agent {task}', 'do it'))).toBe(`#${printed(['--agent', 'do it'])}`)
  })

  it('follows the command with the task when there is no placeholder', () => {
    expect(customAgentCommand('my-agent --fast', 'do it')).toBe(`my-agent --fast 'do it'`)
  })
})

describe('taskSlug', () => {
  it('keeps letters and digits, and folds everything else into single hyphens', () => {
    expect(taskSlug('Fix the login page')).toBe('fix-the-login-page')
    expect(taskSlug('  Add   tests: "edge" cases!  ')).toBe('add-tests-edge-cases')
    expect(taskSlug('Ünïcode café —— done')).toBe('unicode-cafe-done')
    // Digits stay, including a leading one.
    expect(taskSlug('2x faster')).toBe('2x-faster')
  })

  it('is cut to a length a branch name can live with, without a dangling hyphen', () => {
    expect(taskSlug('a'.repeat(60))).toHaveLength(40)
    // Forty characters cut in the middle of "word-last" leave "...word-", and the hyphen goes too.
    expect(taskSlug(`${'word-'.repeat(12)}last one`)).toBe(`${'word-'.repeat(7)}word`)
  })

  it('is still a name when nothing is left', () => {
    expect(taskSlug('!!!')).toBe('task')
    expect(taskSlug('日本語')).toBe('task')
  })
})

describe('statusFromHook', () => {
  const at = 1_700_000_000_000
  const told = (note: unknown) => statusFromHook(note, at)

  it("reads the moments of a session as Claude Code's hooks reference documents them", () => {
    expect(told({ hook_event_name: 'SessionStart', source: 'startup' })).toEqual({ activity: 'starting', detail: 'Starting', at })
    expect(told({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix the login\n\nIt fails when…' })).toEqual({ activity: 'working', detail: 'On: Fix the login', at })
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/work/src/login.ts' } })).toEqual({ activity: 'working', detail: 'Edit login.ts', at })
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/work/notes.md' } })).toEqual({ activity: 'working', detail: 'Write notes.md', at })
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm test 2>&1 | tee out.log', description: 'Run the tests' } })).toEqual({ activity: 'working', detail: 'Bash: Run the tests', at })
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm test' } })).toEqual({ activity: 'working', detail: 'Bash: pnpm test', at })
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'mcp__github__search_issues', tool_input: { query: 'login' } })).toEqual({ activity: 'working', detail: 'github__search_issues', at })
    expect(told({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf node_modules' } })).toEqual({
      activity: 'waiting',
      detail: 'Needs your permission: Bash: rm -rf node_modules',
      at,
    })
    expect(told({ hook_event_name: 'Notification', message: 'Claude needs your permission', notification_type: 'permission_prompt' })).toEqual({
      activity: 'waiting',
      detail: 'Needs your permission',
      at,
    })
    expect(told({ hook_event_name: 'Notification', notification_type: 'idle_prompt' })).toEqual({ activity: 'waiting', detail: 'Waiting for you', at })
    expect(told({ hook_event_name: 'Stop', last_assistant_message: 'Done: the login is fixed.\n\nDetails follow.' })).toEqual({
      activity: 'done',
      detail: 'Done: the login is fixed.',
      at,
    })
    expect(told({ hook_event_name: 'StopFailure', error: 'rate_limit', error_details: '429 Too Many Requests' })).toEqual({
      activity: 'failed',
      detail: 'rate_limit: 429 Too Many Requests',
      at,
    })
    expect(told({ hook_event_name: 'SessionEnd', reason: 'other' })).toEqual({ activity: 'ended', detail: 'Session ended (other)', at })
  })

  it('hears nothing new from what changes nothing for the one watching', () => {
    for (const note of [
      { hook_event_name: 'PreCompact' },
      { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm test' } },
      { hook_event_name: 'SubagentStop' },
      { hook_event_name: 'SessionStart', source: 'compact' },
      { hook_event_name: 'Notification', notification_type: 'auth_success' },
      { hook_event_name: 'MessageDisplay' },
    ]) {
      expect(told(note), JSON.stringify(note)).toBeNull()
    }
    expect(told('nothing')).toBeNull()
    expect(told(null)).toBeNull()
  })

  it('sees work going on in the background, a turn that ended in a question, and a session cleared', () => {
    expect(told({ hook_event_name: 'Stop', background_tasks: [{ id: 1 }, { id: 2 }] })).toEqual({ activity: 'working', detail: 'Waiting on 2 background tasks', at })
    expect(told({ hook_event_name: 'Stop', background_tasks: [{ id: 1 }] })).toEqual({ activity: 'working', detail: 'Waiting on 1 background task', at })
    expect(told({ hook_event_name: 'Notification', message: 'Which file do you mean?', notification_type: 'agent_needs_input' })).toEqual({
      activity: 'waiting',
      detail: 'Which file do you mean?',
      at,
    })
    expect(told({ hook_event_name: 'SessionStart', source: 'clear' })).toEqual({ activity: 'done', detail: 'Cleared; waiting for a task', at })
    // Told nothing of what it said: still that it is done.
    expect(told({ hook_event_name: 'Stop' })).toEqual({ activity: 'done', detail: 'Finished', at })
    // Whatever a tool is called or given, a few words come of it.
    expect(told({ hook_event_name: 'PreToolUse' })).toEqual({ activity: 'working', detail: 'a tool', at })
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: 'not an object' })).toEqual({ activity: 'working', detail: 'Read a file', at })
  })
})

describe('claudeHookSettings', () => {
  it('makes Claude Code note each moment that says what is going on, by running what it is given: told what the moment was on its input', () => {
    const tell = { command: '/bin/sh', args: ['/data/agent-status/note.sh', "/data/agent-status/it's.json"] }
    const settings = JSON.parse(claudeHookSettings(tell)) as { hooks: Record<string, unknown> }
    expect(Object.keys(settings.hooks)).toEqual([...CLAUDE_HOOK_EVENTS])
    // Run directly with its arguments, not through a shell: nothing in a folder's name can go wrong.
    for (const event of CLAUDE_HOOK_EVENTS) expect(settings.hooks[event], event).toEqual([{ hooks: [{ type: 'command', ...tell }] }])
  })
})

describe('agentStatusArgs', () => {
  it('gives what makes an agent take the settings it was given, and nothing for one that cannot tell', () => {
    expect(agentStatusArgs('claude', "/data/it's settings.json")).toEqual({ env: [], args: ['--settings', "'/data/it'\\''s settings.json'"] })
    expect(agentStatusArgs(undefined, '/data/a settings.json')).toEqual({ env: [], args: [] })
    expect(agentStatusArgs('pi', '/data/opengit-agent-status.ts')).toEqual({ env: [], args: ['-e', "'/data/opengit-agent-status.ts'"] })
    // OpenCode: its plugin in the configuration of this run alone, and a server of its own, before the option that takes the task.
    const opencode = agentStatusArgs('opencode', '/Application Support/opencode-status')
    expect(opencode).toEqual({ env: [`OPENCODE_CONFIG_CONTENT='{"plugins":["/Application Support/opencode-status"]}'`], args: ['--standalone'] })
    const agent = AGENTS.find((item) => item.id === 'opencode')!
    expect([...opencode.env, agentCommand(agent, 'Fix it', opencode.args)].join(' ')).toBe(
      `OPENCODE_CONFIG_CONTENT='{"plugins":["/Application Support/opencode-status"]}' opencode --standalone --prompt 'Fix it'`,
    )
  })
})

describe('agentStatusText', () => {
  const said = (activity: string, detail: string): string => agentStatusText({ activity: activity as never, detail, at: 0 })

  it('says in a few words what the agent is doing, and what it ended with', () => {
    expect(said('starting', 'Starting')).toBe('Starting')
    expect(said('working', 'Edit login.ts')).toBe('Edit login.ts')
    expect(said('waiting', 'Needs your permission')).toBe('Needs your permission')
    expect(said('done', 'Done: the login is fixed.')).toBe('Done')
    expect(said('failed', 'rate_limit: 429 Too Many Requests')).toBe('Failed: rate_limit: 429 Too Many Requests')
    expect(said('ended', 'Session ended (other)')).toBe('Ended')
  })
})
