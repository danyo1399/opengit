import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AGENTS,
  CUSTOM_AGENT,
  MAX_AGENT_MODEL_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  agentCommand,
  agentResumeCommand,
  agentTrustArgs,
  antigravitySettingsArgs,
  buildAntigravitySessionSettings,
  buildResumeSessionCommand,
  buildSessionCommand,
  cleanSessionTitle,
  customAgentCommand,
  externalAttachmentDirs,
  findAgentByName,
  formatPromptWithAttachments,
  getAgentTemplateCapabilities,
  inlineAttachmentMode,
  normalizeSessionName,
  sanitizeSessionNameInput,
  sessionNameError,
  shellQuote,
  taskSlug,
  validateAgentLaunchOverrides,
  validateSessionName,
} from '../src/shared/agents'
import {
  OPENCODE_REASONING_SUGGESTIONS,
  buildOpenCodeConfigObject,
  parseOpenCodeVariantToken,
  resolveOpenCodeModelSelector,
} from '../src/shared/opencodeConfig'
import { AgentIcon, KNOWN_AGENT_ICON_IDS, resolveAgentIconId } from '@renderer/ui/AgentIcon'
import { agentTerminalLabel, sessionTip } from '@renderer/util/agentSession'
import { ADJECTIVES, SCIENTISTS, generateWorkspaceName } from '../src/shared/agentNames'
import { CLAUDE_HOOK_EVENTS, CLAUDE_HOOK_GUARD_SCRIPT, agentStatusArgs, agentStatusText, claudeHookSettings, promptFromHook, resumedAgentStatus, sessionIdFromHook, statusFromHook } from '../src/shared/agentStatus'
import {
  createAntigravityApprovalPromptDetector,
  detectAntigravityApprovalPrompt,
  normalizePtyChunkForSignals,
} from '../src/shared/antigravityPty'
import {
  ANTIGRAVITY_KNOWN_BROKEN_VERSIONS,
  ANTIGRAVITY_TESTED_MAX_VERSION,
  ANTIGRAVITY_TESTED_MIN_VERSION,
  compareSemver,
  evaluateAntigravityVersion,
  parseAntigravityVersion,
} from '../src/shared/antigravityVersion'
import { shouldNotifyAgentExit } from '../src/shared/notifications'
import {
  isSavedSessionLiveInTab,
  mergeSavedAgentSessions,
  parseSavedAgentSessions,
  pickSurvivingRepoStore,
} from '../src/shared/savedAgentSessions'
import { mergeCliAgentResumedConfig, type CliAgentLaunchConfig } from '../src/shared/cliAgents'
import { DEFAULT_SETTINGS, mergeSettings, normalizeAgentConfigs, normalizeCustomTerminal } from '../src/shared/settings'
import { customTerminalLabel } from '../src/shared/terminals'
import { needsPromptFile, PROMPT_FILE_LIMIT, stageSessionFiles } from '../src/main/sessionFiles'
import { MAX_INLINE_PTY_COMMAND_BYTES, preparePtyStartupCommand } from '../src/main/terminal'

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
    expect(AGENTS.map((agent) => agent.id)).toEqual(['claude', 'cursor', 'codex', 'antigravity', 'pi', 'opencode', 'copilot'])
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

describe('generateWorkspaceName', () => {
  it('uses curated, duplicate-free lowercase ASCII word lists with ample variety', () => {
    expect(new Set(ADJECTIVES).size).toBe(ADJECTIVES.length)
    expect(new Set(SCIENTISTS).size).toBe(SCIENTISTS.length)
    for (const word of ADJECTIVES) expect(word).toMatch(/^[a-z]+$/)
    for (const word of SCIENTISTS) expect(word).toMatch(/^[a-z]+$/)
    expect(ADJECTIVES.length * SCIENTISTS.length).toBeGreaterThanOrEqual(10_000)
  })

  it('generates Docker-style <adjective>-<scientist> names', () => {
    const first = generateWorkspaceName([], () => 0)
    expect(first).toBe(`${ADJECTIVES[0]}-${SCIENTISTS[0]}`)
    expect(first).toMatch(/^[a-z]+-[a-z]+$/)

    const last = generateWorkspaceName([], () => 0.999999)
    expect(last).toBe(`${ADJECTIVES[ADJECTIVES.length - 1]}-${SCIENTISTS[SCIENTISTS.length - 1]}`)
  })

  it('avoids case-insensitive collisions even if random repeatedly hits taken pairs', () => {
    const first = `${ADJECTIVES[0]}-${SCIENTISTS[0]}`
    const second = `${ADJECTIVES[0]}-${SCIENTISTS[1]}`
    const picked = generateWorkspaceName([first.toUpperCase(), second], () => 0)
    expect(picked).toBe(`${ADJECTIVES[0]}-${SCIENTISTS[2]}`)
  })

  it('handles out-of-range and non-finite random values safely', () => {
    expect(generateWorkspaceName([], () => -1)).toBe(`${ADJECTIVES[0]}-${SCIENTISTS[0]}`)
    expect(generateWorkspaceName([], () => 1)).toBe(`${ADJECTIVES[ADJECTIVES.length - 1]}-${SCIENTISTS[SCIENTISTS.length - 1]}`)
    expect(generateWorkspaceName([], () => Number.NaN)).toBe(`${ADJECTIVES[0]}-${SCIENTISTS[0]}`)
  })

  it('falls back to a numeric suffix only when every adjective-scientist pair is taken', () => {
    const allPairs: string[] = []
    for (const adj of ADJECTIVES) {
      for (const sci of SCIENTISTS) {
        allPairs.push(`${adj}-${sci}`)
      }
    }
    expect(generateWorkspaceName(allPairs, () => 0)).toBe(`${ADJECTIVES[0]}-${SCIENTISTS[0]}-2`)
  })
})

describe('statusFromHook', () => {
  const at = 1_700_000_000_000
  const told = (note: unknown) => statusFromHook(note, at)

  it("reads the moments of a session as Claude Code's hooks reference documents them", () => {
    expect(told({ hook_event_name: 'SessionStart', source: 'startup' })).toEqual({ activity: 'ready', detail: 'Waiting for a task', at })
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
      // A minute idle after its turn: still done, not waiting on the user.
      { hook_event_name: 'Notification', notification_type: 'idle_prompt' },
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
    expect(told({ hook_event_name: 'SessionStart', source: 'clear' })).toEqual({ activity: 'ready', detail: 'Cleared; waiting for a task', at })
    // Told nothing of what it said: still that it is done.
    expect(told({ hook_event_name: 'Stop' })).toEqual({ activity: 'done', detail: 'Finished', at })
    // Whatever a tool is called or given, a few words come of it.
    expect(told({ hook_event_name: 'PreToolUse' })).toEqual({ activity: 'working', detail: 'a tool', at })
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: 'not an object' })).toEqual({ activity: 'working', detail: 'Read a file', at })
  })
})

describe('claudeHookSettings', () => {
  it('guards Claude --settings hooks with OPENGIT_AGENT_HARNESS while preserving direct argv execution and apostrophe-safe paths', () => {
    const tell = { command: '/bin/sh', args: ['/data/agent-status/note.sh', "/data/agent-status/it's.json"] }
    const settings = JSON.parse(claudeHookSettings(tell)) as {
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; args: string[] }> }>>
    }
    expect(Object.keys(settings.hooks)).toEqual([...CLAUDE_HOOK_EVENTS])
    for (const event of CLAUDE_HOOK_EVENTS) {
      expect(settings.hooks[event], event).toEqual([
        {
          hooks: [
            {
              type: 'command',
              command: '/bin/sh',
              args: ['-c', CLAUDE_HOOK_GUARD_SCRIPT, '_', tell.command, ...tell.args],
            },
          ],
        },
      ])
    }

    // Execute the generated argv directly via spawnSync (matching stand-in Claude harnesses)
    // with spaces and apostrophes in paths.
    const tmp = mkdtempSync(join(tmpdir(), "opengit-claude-it's-"))
    try {
      const noteScript = join(tmp, "note's script.sh")
      const noteFile = join(tmp, "it's note.json")
      writeFileSync(noteScript, '#!/bin/sh\ncat > "$1"\n', { mode: 0o755 })
      chmodSync(noteScript, 0o755)
      const generated = JSON.parse(claudeHookSettings({ command: '/bin/sh', args: [noteScript, noteFile] })) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string; args: string[] }> }>>
      }
      const hook = generated.hooks.Stop[0].hooks[0]
      const runHook = (env: Record<string, string>) =>
        spawnSync(hook.command, hook.args, {
          input: '{"hook_event_name":"Stop"}',
          env: { PATH: process.env.PATH ?? '', ...env },
          encoding: 'utf8',
        })

      // Mismatched harness: skips execution, writes no note, exits 0 silently.
      const mismatched = runHook({ OPENGIT_AGENT_HARNESS: 'pi' })
      expect([mismatched.status, mismatched.stdout, mismatched.stderr]).toEqual([0, '', ''])
      expect(existsSync(noteFile)).toBe(false)

      // Unset harness (plain/custom terminal): writes note cleanly with apostrophe paths.
      const unset = runHook({})
      expect([unset.status, unset.stdout, unset.stderr]).toEqual([0, '', ''])
      expect(JSON.parse(readFileSync(noteFile, 'utf8'))).toEqual({ hook_event_name: 'Stop' })

      // Matching harness: writes note cleanly.
      rmSync(noteFile, { force: true })
      const matching = runHook({ OPENGIT_AGENT_HARNESS: 'claude' })
      expect([matching.status, matching.stdout, matching.stderr]).toEqual([0, '', ''])
      expect(JSON.parse(readFileSync(noteFile, 'utf8'))).toEqual({ hook_event_name: 'Stop' })

      // Missing script still exits 0 silently.
      const missingHook = (
        JSON.parse(claudeHookSettings({ command: '/bin/sh', args: [join(tmp, 'missing.sh'), noteFile] })) as {
          hooks: Record<string, Array<{ hooks: Array<{ command: string; args: string[] }> }>>
        }
      ).hooks.Stop[0].hooks[0]
      const missingRes = spawnSync(missingHook.command, missingHook.args, {
        input: '{}',
        env: { PATH: process.env.PATH ?? '', OPENGIT_AGENT_HARNESS: 'claude' },
        encoding: 'utf8',
      })
      expect([missingRes.status, missingRes.stdout, missingRes.stderr]).toEqual([0, '', ''])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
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
    expect(said('ready', 'Waiting for a task')).toBe('Ready')
    expect(said('working', 'Edit login.ts')).toBe('Edit login.ts')
    expect(said('waiting', 'Needs your permission')).toBe('Needs your permission')
    expect(said('done', 'Done: the login is fixed.')).toBe('Done')
    expect(said('failed', 'rate_limit: 429 Too Many Requests')).toBe('Failed: rate_limit: 429 Too Many Requests')
    expect(said('ended', 'Session ended (other)')).toBe('Ended')
  })

  it('initializes resumed sessions as Ready without triggering exit completion notifications', () => {
    const status = resumedAgentStatus(1234)
    expect(status).toEqual({ activity: 'ready', detail: 'Waiting for a task', at: 1234 })
    expect(agentStatusText(status)).toBe('Ready')
    expect(shouldNotifyAgentExit(true, status.activity)).toBe(false)
  })
})

describe('agentResumeCommand', () => {
  it('resumes every known agent by its own session id flag or subcommand', () => {
    const byId = new Map(AGENTS.map((agent) => [agent.id, agent]))
    expect(agentResumeCommand(byId.get('claude')!, 'uuid-1', ['--settings', "'/tmp/s.json'"])).toBe("claude --settings '/tmp/s.json' --resume 'uuid-1'")
    expect(agentResumeCommand(byId.get('cursor')!, 'chat-1')).toBe("cursor-agent --resume 'chat-1'")
    expect(agentResumeCommand(byId.get('codex')!, 'thr_1')).toBe("codex resume 'thr_1'")
    expect(agentResumeCommand(byId.get('antigravity')!, 'conv-1')).toBe("agy --conversation 'conv-1'")
    expect(agentResumeCommand(byId.get('pi')!, 'pi-1', ['-e', "'/tmp/ext.ts'"])).toBe("pi -e '/tmp/ext.ts' --session-id 'pi-1'")
    expect(agentResumeCommand(byId.get('opencode')!, 'ses_1', ['--standalone'])).toBe("opencode --standalone --session 'ses_1'")
    expect(agentResumeCommand(byId.get('copilot')!, 'cop-1')).toBe("copilot --resume 'cop-1'")
    // Shell-quotes session ids safely for every known agent.
    for (const agent of AGENTS) {
      expect(shell(agentResumeCommand(agent, "id's 1")), agent.id).toBe(`#${printed([...agent.resumeArgs, "id's 1"])}`)
    }
  })

  it('finds known agents by display name', () => {
    expect(findAgentByName('Claude Code')?.id).toBe('claude')
    expect(findAgentByName('Antigravity CLI')?.id).toBe('antigravity')
    expect(findAgentByName('OpenCode')?.id).toBe('opencode')
    expect(findAgentByName('Unknown')).toBeUndefined()
  })
})

describe('sessionIdFromHook', () => {
  it('extracts the session or conversation id from each harness note shape', () => {
    expect(sessionIdFromHook({ session_id: 'claude-123' })).toBe('claude-123')
    expect(sessionIdFromHook({ sessionId: 'copilot-456' })).toBe('copilot-456')
    expect(sessionIdFromHook({ conversationId: 'agy-789' })).toBe('agy-789')
    expect(sessionIdFromHook({ conversation_id: 'cursor-abc' })).toBe('cursor-abc')
    expect(sessionIdFromHook({ session_id: '  trimmed  ' })).toBe('trimmed')
    expect(sessionIdFromHook({ session_id: '   ' })).toBeUndefined()
    expect(sessionIdFromHook({})).toBeUndefined()
    expect(sessionIdFromHook(null)).toBeUndefined()
  })

  it('extracts the user prompt from prompt submission hooks across agents', () => {
    expect(promptFromHook({ hook_event_name: 'UserPromptSubmit', prompt: '  Fix login redirect  ' })).toBe('Fix login redirect')
    expect(promptFromHook({ hook_event_name: 'beforeSubmitPrompt', prompt: 'Audit auth flow\nwith details' })).toBe('Audit auth flow\nwith details')
    expect(promptFromHook({ hookEventName: 'PreInvocation', lastUserInput: 'Investigate flaky test' })).toBe('Investigate flaky test')
    expect(promptFromHook({ invocationNum: 0, lastUserInput: 'Fallback shape prompt' })).toBe('Fallback shape prompt')

    expect(promptFromHook({ hook_event_name: 'UserPromptSubmit', prompt: '   ' })).toBeUndefined()
    expect(promptFromHook({ hookEventName: 'PreInvocation', lastUserInput: '   ' })).toBeUndefined()
    expect(promptFromHook({ hook_event_name: 'PreToolUse', tool_name: 'Read' })).toBeUndefined()
    expect(promptFromHook({ hookEventName: 'Stop', fullyIdle: true })).toBeUndefined()
    expect(promptFromHook(null)).toBeUndefined()
    expect(promptFromHook({ hook_event_name: 'UserPromptSubmit', prompt: 'x'.repeat(2500) })).toHaveLength(2000)
  })
})

describe('cleanSessionTitle', () => {
  it('collapses whitespace, strips outer quotes, and truncates cleanly at word boundaries', () => {
    expect(cleanSessionTitle('  "Fix   the login\nmore details"  ')).toBe('Fix the login')
    expect(cleanSessionTitle('`Refactor auth middleware`')).toBe('Refactor auth middleware')
    expect(cleanSessionTitle('word '.repeat(20), 18)).toBe('word word word')
    expect(cleanSessionTitle('   \n   ')).toBe('')
    expect(cleanSessionTitle('\x1b[31mAlert\x1b[0m \x07now')).toBe('Alert now')
    expect(cleanSessionTitle('Fix\tlogin\tbug')).toBe('Fix login bug')
    expect(cleanSessionTitle('Fix\rlogin\u2028bug')).toBe('Fix login bug')
  })
})

describe('session name normalization and validation', () => {
  it('sanitizes control characters and line breaks into a single line while preserving user spacing in inputs', () => {
    expect(sanitizeSessionNameInput('Line 1\r\nLine 2\t\x00\x07 ')).toBe('Line 1 Line 2  ')
    expect(sanitizeSessionNameInput('\x1b[32mAuth audit\x1b[0m\u2028part 2')).toBe('Auth audit part 2')
    expect(normalizeSessionName('  Fix\r\n  login\t\x07bug  ')).toBe('Fix login bug')
    expect(normalizeSessionName('  "Keep quotes" 日本語 🚀  ')).toBe('"Keep quotes" 日本語 🚀')
    expect(normalizeSessionName('   \n\r\t\x00\x07\x1b[31m\x1b[0m   ')).toBe('')
  })

  it('enforces the shared maximum length cap and treats blank values as fallback (undefined)', () => {
    const exactMax = 'a'.repeat(MAX_SESSION_NAME_LENGTH)
    const tooLong = 'a'.repeat(MAX_SESSION_NAME_LENGTH + 1)
    expect(sessionNameError('')).toBeUndefined()
    expect(sessionNameError(`  ${exactMax}  `)).toBeUndefined()
    expect(sessionNameError(tooLong)).toBe(`Session name must be ${MAX_SESSION_NAME_LENGTH} characters or fewer.`)

    expect(validateSessionName(undefined)).toEqual({ value: undefined })
    expect(validateSessionName(null)).toEqual({ value: undefined })
    expect(validateSessionName('   \n\t\x07  ')).toEqual({ value: undefined })
    expect(validateSessionName('  Deploy\nchecks  ')).toEqual({ value: 'Deploy checks' })
    expect(validateSessionName(`  ${exactMax}  `)).toEqual({ value: exactMax })
    expect(validateSessionName(tooLong)).toEqual({
      value: undefined,
      error: `Session name must be ${MAX_SESSION_NAME_LENGTH} characters or fewer.`,
    })
  })
})

describe('savedAgentSessions', () => {
  it('parses valid entries, drops unknown agents and malformed records, and deduplicates by (cwd, agentId, sessionId)', () => {
    const parsed = parseSavedAgentSessions([
      { id: 't1', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 's1', task: '', savedAt: 10 },
      // Duplicate with trailing slash on cwd.
      { id: 't2', repoPath: '/repo', cwd: '/repo/', agentId: 'claude', agentName: 'Claude Code', sessionId: 's1', task: '', savedAt: 20 },
      // Removed/unknown agent id is ignored.
      { id: 't3', repoPath: '/repo', cwd: '/repo', agentId: 'aider', agentName: 'Aider', sessionId: 's2', task: '', savedAt: 30 },
      // Missing sessionId is ignored.
      { id: 't4', repoPath: '/repo', cwd: '/repo', agentId: 'pi', agentName: 'pi', sessionId: '', task: '', savedAt: 40 },
      // Valid OpenCode session in a worktree with missing agentName falls back to canonical name.
      { id: 't5', repoPath: '/repo', cwd: '/repo.worktrees/feat', agentId: 'opencode', sessionId: 'ses_1', savedAt: 50 },
    ])
    expect(parsed).toEqual([
      { id: 't1', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 's1', task: '', savedAt: 10 },
      { id: 't5', repoPath: '/repo', cwd: '/repo.worktrees/feat', agentId: 'opencode', agentName: 'OpenCode', sessionId: 'ses_1', task: '', savedAt: 50 },
    ])
  })

  it('merges paused and live sessions, letting live sessions replace matching paused ones while keeping other paused sessions', () => {
    const paused = [
      { id: 'old-1', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 's1', task: '', savedAt: 10 },
      { id: 'old-2', repoPath: '/other', cwd: '/other', agentId: 'opencode', agentName: 'OpenCode', sessionId: 'ses_2', task: '', savedAt: 20 },
    ]
    const live = [
      { id: 'new-1', repoPath: '/repo', cwd: '/repo/', agentId: 'claude', agentName: 'Claude Code', sessionId: 's1', task: '', savedAt: 30 },
      { id: 'new-3', repoPath: '/repo', cwd: '/repo.worktrees/a', agentId: 'pi', agentName: 'pi', sessionId: 'pi_3', task: 'Fix', savedAt: 40 },
    ]
    expect(mergeSavedAgentSessions(paused, live)).toEqual([
      paused[1],
      live[0],
      live[1],
    ])
  })

  it('preserves optional sessionName and cliAgentId, deduplicates duplicate cliAgentId by newer savedAt, and reconciles live sessionId drift', () => {
    const parsed = parseSavedAgentSessions([
      { id: 't1', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 's1', task: 'Do X', sessionName: '  Fix auth  ', savedAt: 10 },
    ])
    expect(parsed).toEqual([
      { id: 't1', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 's1', task: 'Do X', sessionName: 'Fix auth', savedAt: 10 },
    ])

    // Parses optional cliAgentId while remaining backward-compatible with legacy entries,
    // preferring newer savedAt on duplicate cliAgentId (even when sessionId drifted) and
    // upgrading legacy tuple matches when a canonical cliAgentId entry is present.
    const parsedWithIds = parseSavedAgentSessions([
      { id: 'term-1', cliAgentId: '  agent-1  ', repoPath: '/repo', cwd: '/repo', agentId: 'pi', agentName: 'pi', sessionId: 'old-sess', task: 'T', savedAt: 100 },
      { id: 'term-1', cliAgentId: 'agent-1', repoPath: '/repo', cwd: '/repo', agentId: 'pi', agentName: 'pi', sessionId: 'new-sess', task: 'T', savedAt: 200 },
      { id: 'term-1', cliAgentId: 'agent-1', repoPath: '/repo', cwd: '/repo', agentId: 'pi', agentName: 'pi', sessionId: 'stale-older', task: 'T', savedAt: 50 },
      { id: 'legacy-1', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 'legacy-s', task: '', savedAt: 10 },
      { id: 'term-2', cliAgentId: 'agent-2', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 'legacy-s', task: '', savedAt: 15 },
      { id: 'legacy-only', repoPath: '/repo', cwd: '/repo', agentId: 'codex', agentName: 'Codex', sessionId: 'codex-1', task: '', savedAt: 30 },
    ])
    expect(parsedWithIds).toEqual([
      { id: 'term-1', cliAgentId: 'agent-1', repoPath: '/repo', cwd: '/repo', agentId: 'pi', agentName: 'pi', sessionId: 'new-sess', task: 'T', savedAt: 200 },
      { id: 'term-2', cliAgentId: 'agent-2', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 'legacy-s', task: '', savedAt: 15 },
      { id: 'legacy-only', repoPath: '/repo', cwd: '/repo', agentId: 'codex', agentName: 'Codex', sessionId: 'codex-1', task: '', savedAt: 30 },
    ])

    // Live updates supersede paused entries by cliAgentId AND by terminal id when sessionId changes,
    // preventing ghost paused rows on disk.
    const pausedWithDrift = [
      { id: 'term-pi', cliAgentId: 'agent-pi', repoPath: '/repo', cwd: '/repo', agentId: 'pi', agentName: 'pi', sessionId: '01a2ceb9', task: 'Build', savedAt: 100 },
      { id: 'term-unmanaged', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 'old-claude', task: '', savedAt: 120 },
      { id: 'other-paused', cliAgentId: 'agent-other', repoPath: '/repo', cwd: '/repo', agentId: 'codex', agentName: 'Codex', sessionId: 'codex-paused', task: '', savedAt: 90 },
    ]
    const liveAfterDrift = [
      { id: 'term-pi-new', cliAgentId: 'agent-pi', repoPath: '/repo', cwd: '/repo', agentId: 'pi', agentName: 'pi', sessionId: '8110a361', task: 'Build', savedAt: 300 },
      { id: 'term-unmanaged', repoPath: '/repo', cwd: '/repo', agentId: 'claude', agentName: 'Claude Code', sessionId: 'new-claude', task: '', savedAt: 310 },
    ]
    expect(mergeSavedAgentSessions(pausedWithDrift, liveAfterDrift)).toEqual([
      pausedWithDrift[2],
      liveAfterDrift[0],
      liveAfterDrift[1],
    ])

    // Canonical live exclusion for AgentsPanel pausedFor: matches by cliAgentId, terminal id, or legacy (agentId, sessionId).
    expect(
      isSavedSessionLiveInTab(
        { id: 'old-term', cliAgentId: 'agent-pi', agentId: 'pi', sessionId: 'drifted-old' },
        { id: 'new-term', agent: { id: 'pi', cliAgentId: 'agent-pi', sessionId: 'current-new' } },
      ),
    ).toBe(true)
    expect(
      isSavedSessionLiveInTab(
        { id: 'term-same', agentId: 'pi', sessionId: 'drifted-old' },
        { id: 'term-same', agent: { id: 'pi', sessionId: 'current-new' } },
      ),
    ).toBe(true)
    expect(
      isSavedSessionLiveInTab(
        { id: 'legacy-term', agentId: 'claude', sessionId: 'same-sess' },
        { id: 'other-term', agent: { id: 'claude', sessionId: 'same-sess' } },
      ),
    ).toBe(true)
    expect(
      isSavedSessionLiveInTab(
        { id: 'paused-other', cliAgentId: 'agent-2', agentId: 'claude', sessionId: 'other-sess' },
        { id: 'live-1', agent: { id: 'claude', cliAgentId: 'agent-1', sessionId: 'live-sess' } },
      ),
    ).toBe(false)
  })

  it('mergeCliAgentResumedConfig preserves bot ownership on owner resume with or without template provenance while keeping user sessions user-owned', () => {
    const base = (overrides: Partial<CliAgentLaunchConfig>): CliAgentLaunchConfig => ({
      harnessId: 'claude',
      agentName: 'Claude Code',
      customCommand: null,
      customArgs: [],
      launchCommand: null,
      model: 'sonnet',
      usesDefaultModel: false,
      allowAllTools: false,
      setupCommands: [],
      trustPaths: [],
      attachments: [],
      task: 'Task',
      sessionName: null,
      harnessSessionId: 'sess-1',
      resumed: false,
      hooksKind: null,
      hookSettingsCreated: false,
      ...overrides,
    })

    // 1. Bot-launched WITHOUT template provenance resumed by owner -> preserves origin: 'bot' and launchedByBotId!
    const untemplatedBot = mergeCliAgentResumedConfig(
      base({ origin: 'bot', launchedByBotId: 'bot-legacy' }),
      base({ origin: 'user', launchedByBotId: null, resumed: true }),
    )
    expect(untemplatedBot?.origin).toBe('bot')
    expect(untemplatedBot?.launchedByBotId).toBe('bot-legacy')
    expect(untemplatedBot?.template).toBeUndefined()

    // 2. Bot-launched WITH template provenance resumed by owner -> preserves origin, launchedByBotId, and frozen template!
    const templatedBot = mergeCliAgentResumedConfig(
      base({
        origin: 'bot',
        launchedByBotId: 'bot-1',
        model: 'claude-sonnet-4-5',
        template: {
          templateId: 'tpl-1',
          templateName: 'Reviewer',
          revisionId: 'rev-1',
          revision: 1,
          effectiveConfigHash: 'abc',
          harnessId: 'claude',
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          systemPromptHash: null,
          systemPromptBytes: 0,
          skills: [],
          mcpServerNames: [],
        },
      }),
      base({ origin: 'user', launchedByBotId: null, model: 'different', resumed: true }),
    )
    expect(templatedBot?.origin).toBe('bot')
    expect(templatedBot?.launchedByBotId).toBe('bot-1')
    expect(templatedBot?.model).toBe('claude-sonnet-4-5')
    expect(templatedBot?.reasoningEffort).toBe('high')
    expect(templatedBot?.template?.templateId).toBe('tpl-1')

    // 3. Owner-launched session resumed by owner -> remains origin: 'user' with no launchedByBotId.
    const userResumed = mergeCliAgentResumedConfig(
      base({ origin: 'user' }),
      base({ origin: 'user', resumed: true }),
    )
    expect(userResumed?.origin).toBe('user')
    expect(userResumed?.launchedByBotId ?? null).toBeNull()
  })

  it('picks the best surviving store in the same repo for a foreign-cwd terminal', () => {
    const otherRepo = { path: '/other', commonDir: '/other/.git', isLinkedWorktree: false, store: 'other' }
    const linked = { path: '/repo.worktrees/wt-b', commonDir: '/repo/.git', isLinkedWorktree: true, store: 'wt-b' }
    const activeWt = { path: '/repo.worktrees/wt-c', commonDir: '/repo/.git', isLinkedWorktree: true, store: 'wt-c' }
    const main = { path: '/repo', commonDir: '/repo/.git', isLinkedWorktree: false, store: 'main' }

    // 1. Exact cwd match wins over active tab and main checkout.
    expect(
      pickSurvivingRepoStore([otherRepo, main, activeWt, linked], {
        effectiveCwd: '/repo.worktrees/wt-b/',
        sourceCommonDir: '/repo/.git',
        activeRepoPath: '/repo.worktrees/wt-c',
      }),
    ).toBe('wt-b')

    // 2. Otherwise the currently active tab in the same repo wins over main.
    expect(
      pickSurvivingRepoStore([otherRepo, main, activeWt], {
        effectiveCwd: '/repo.worktrees/wt-b',
        sourceCommonDir: '/repo/.git',
        activeRepoPath: '/repo.worktrees/wt-c',
      }),
    ).toBe('wt-c')

    // 3. Otherwise the main checkout in the same repo wins over another linked worktree.
    expect(
      pickSurvivingRepoStore([otherRepo, activeWt, main], {
        effectiveCwd: '/repo.worktrees/wt-b',
        sourceCommonDir: '/repo/.git',
        activeRepoPath: '/other',
      }),
    ).toBe('main')

    // 4. Otherwise any surviving store in the same repo.
    expect(
      pickSurvivingRepoStore([otherRepo, activeWt], {
        effectiveCwd: '/repo.worktrees/wt-b',
        sourceCommonDir: '/repo/.git',
        activeRepoPath: null,
      }),
    ).toBe('wt-c')

    // 5. Never crosses over to an unrelated repository.
    expect(
      pickSurvivingRepoStore([otherRepo], {
        effectiveCwd: '/repo.worktrees/wt-b',
        sourceCommonDir: '/repo/.git',
        activeRepoPath: '/other',
      }),
    ).toBeUndefined()
  })
})

describe('session attachments, prompt files, and agent launch options', () => {
  const byId = new Map(AGENTS.map((agent) => [agent.id, agent]))

  it('formats inline attachment paths according to agent capability', () => {
    const attachments = [
      { path: '/tmp/shot.png', image: true },
      { path: '/repo/src/app.ts', image: false },
    ]
    expect(inlineAttachmentMode('pi')).toBe('none')
    expect(inlineAttachmentMode('codex')).toBe('non-images')
    expect(inlineAttachmentMode('claude')).toBe('all')

    expect(formatPromptWithAttachments('Fix bug', attachments, 'none')).toBe('Fix bug')
    expect(formatPromptWithAttachments('Fix bug', attachments, 'non-images')).toBe('Fix bug\n\nAttached files:\n- /repo/src/app.ts')
    expect(formatPromptWithAttachments('Fix bug', attachments, 'all')).toBe('Fix bug\n\nAttached files:\n- /tmp/shot.png\n- /repo/src/app.ts')
    expect(formatPromptWithAttachments('', attachments, 'all')).toBe('Inspect the attached files:\n- /tmp/shot.png\n- /repo/src/app.ts')
  })

  it('deduplicates attachment parent dirs outside cwd', () => {
    const dirs = externalAttachmentDirs(
      [
        { path: '/repo/src/a.ts', image: false },
        { path: '/repo/b.ts', image: false },
        { path: '/tmp/shots/1.png', image: true },
        { path: '/tmp/shots/2.png', image: true },
        { path: '/other/notes.md', image: false },
      ],
      '/repo',
    )
    expect(dirs).toEqual(['/tmp/shots', '/other'])
  })

  it('passes --name for pi and claude (normalized to a single line) and ignores it on agents without nameFlag', () => {
    expect(agentCommand(byId.get('pi')!, 'Fix login', [], { sessionName: 'Fix login' })).toBe("pi --name 'Fix login' 'Fix login'")
    expect(agentCommand(byId.get('claude')!, '', [], { sessionName: '  Audit\nauth\x07  ' })).toBe("claude --name 'Audit auth'")
    expect(agentCommand(byId.get('claude')!, 'Fix login', [], { sessionName: '  \n\t  ' })).toBe("claude 'Fix login'")
    expect(agentCommand(byId.get('codex')!, 'Fix login', [], { sessionName: 'Fix login' })).toBe("codex 'Fix login'")
  })

  it('passes @files for pi, -i for codex images, --add-dir for external dirs, and -- before positional prompt when needed', () => {
    const attachments = [
      { path: '/tmp/shots/ui.png', image: true },
      { path: '/repo/src/login.ts', image: false },
    ]
    // pi receives @file args and separates leading-dash prompts with --
    const piCmd = agentCommand(byId.get('pi')!, '- check this', [], { attachments, sessionName: 'Check UI' })
    expect(piCmd).toBe("pi --name 'Check UI' -- '@/tmp/shots/ui.png' '@/repo/src/login.ts' '- check this'")
    expect(shell(piCmd)).toBe("#6:--name:Check UI:#--:@/tmp/shots/ui.png:@/repo/src/login.ts:#- check this:::")

    // pi with attachments and empty prompt
    expect(agentCommand(byId.get('pi')!, '', [], { attachments })).toBe("pi '@/tmp/shots/ui.png' '@/repo/src/login.ts'")

    // codex gets -i for images only and terminates variadic -i with --
    const codexCmd = agentCommand(byId.get('codex')!, 'Fix layout', [], { attachments })
    expect(codexCmd).toBe("codex -i '/tmp/shots/ui.png' -- 'Fix layout'")

    // codex with image only gets a fallback prompt
    expect(agentCommand(byId.get('codex')!, '', [], { attachments: [{ path: '/tmp/ui.png', image: true }] })).toBe(
      "codex -i '/tmp/ui.png' -- 'See attached image(s).'",
    )

    // claude gets --add-dir for external folder only and terminates variadic --add-dir with --
    const claudeCmd = agentCommand(byId.get('claude')!, 'Fix layout', [], { attachments, cwd: '/repo' })
    expect(claudeCmd).toBe("claude --add-dir '/tmp/shots' -- 'Fix layout'")

    // copilot uses -i
    expect(agentCommand(byId.get('copilot')!, 'Fix layout')).toBe("copilot -i 'Fix layout'")
  })

  it('reads long/multi-line prompts from promptFile safely via shell command substitution', () => {
    const promptFile = join(stubs, "my prompt's.txt")
    const body = 'Line 1 with $HOME and "quotes"\nLine 2'
    writeFileSync(promptFile, body, 'utf8')
    const cmd = agentCommand(byId.get('claude')!, body, [], { promptFile })
    expect(cmd).toBe(`claude "$(cat '${promptFile.replaceAll("'", `'\\''`)}')"`)
    expect(shell(cmd)).toBe(`#${printed([body])}`)

    const custom = customAgentCommand('copilot --agent {task}', body, { promptFile })
    expect(shell(custom)).toBe(`#${printed(['--agent', body])}`)
  })

  it('stages pasted base64 images and long/multi-line prompts to disk when needed', async () => {
    const base = mkdtempSync(join(tmpdir(), 'opengit-stage-'))
    try {
      const short = await stageSessionFiles(
        {
          prompt: 'Fix typo',
          attachments: [{ path: '/repo/README.md', image: false }],
          inlinePaths: 'none',
        },
        base,
      )
      expect(short.promptFile).toBeUndefined()
      expect(short.prompt).toBe('Fix typo')
      expect(short.attachments).toEqual([{ path: '/repo/README.md', image: false }])

      const multi = await stageSessionFiles(
        {
          prompt: 'Inspect screenshot',
          attachments: [
            { name: 'Pasted image.png', mimeType: 'image/png', data: Buffer.from('pngbytes').toString('base64'), image: true },
            { name: 'Pasted image.png', mimeType: 'image/png', data: Buffer.from('pngbytes2').toString('base64'), image: true },
          ],
          inlinePaths: 'all',
        },
        base,
      )
      expect(multi.attachments).toHaveLength(2)
      expect(multi.attachments[0].path).not.toBe(multi.attachments[1].path)
      expect(readFileSync(multi.attachments[0].path, 'utf8')).toBe('pngbytes')
      expect(readFileSync(multi.attachments[1].path, 'utf8')).toBe('pngbytes2')
      expect(multi.promptFile).toBeDefined()
      expect(readFileSync(multi.promptFile!, 'utf8')).toBe(multi.prompt)
      expect(multi.prompt).toContain('Inspect screenshot')
      expect(multi.prompt).toContain(multi.attachments[0].path)

      // Single-line prompts exceeding PROMPT_FILE_LIMIT (in chars or UTF-8 bytes) or containing \r stage to prompt.txt.
      expect(needsPromptFile('a'.repeat(PROMPT_FILE_LIMIT))).toBe(false)
      expect(needsPromptFile('a'.repeat(PROMPT_FILE_LIMIT + 1))).toBe(true)
      expect(needsPromptFile('🎉'.repeat(70))).toBe(true) // 140 UTF-16 code units, 280 UTF-8 bytes
      expect(needsPromptFile('line1\rline2')).toBe(true)

      const longSingleLine = 'x'.repeat(PROMPT_FILE_LIMIT + 50)
      const stagedLong = await stageSessionFiles({ prompt: longSingleLine, attachments: [], inlinePaths: 'all' }, base)
      expect(stagedLong.promptFile).toBeDefined()
      expect(readFileSync(stagedLong.promptFile!, 'utf8')).toBe(longSingleLine)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('stages over-length POSIX PTY startup commands via a self-cleaning 0600 script below macOS MAX_CANON (1024B)', () => {
    const base = mkdtempSync(join(tmpdir(), 'opengit-pty-cmd-'))
    try {
      const shortCmd = `echo ${'a'.repeat(100)}`
      expect(preparePtyStartupCommand(shortCmd, { shell: '/bin/zsh', platform: 'darwin', baseTmpDir: base })).toEqual({
        command: shortCmd,
      })

      const marker = 'END_MARKER_OK'
      const longCmd = `printf '%s:%s' '${'A'.repeat(1_400)}' '${marker}'`
      expect(Buffer.byteLength(longCmd, 'utf8')).toBeGreaterThan(1024)

      // Windows leaves long commands inline (no POSIX dot-sourcing).
      expect(preparePtyStartupCommand(longCmd, { shell: 'powershell.exe', platform: 'win32', baseTmpDir: base })).toEqual({
        command: longCmd,
      })

      // POSIX (zsh/bash/sh) stages into a 0o600 script and runs `. <quoted-path>`.
      const stagedPosix = preparePtyStartupCommand(longCmd, { shell: '/bin/zsh', platform: 'darwin', baseTmpDir: base })
      expect(stagedPosix.stagedFile).toBeDefined()
      expect(stagedPosix.command.startsWith('. ')).toBe(true)
      expect(Buffer.byteLength(stagedPosix.command, 'utf8')).toBeLessThan(MAX_INLINE_PTY_COMMAND_BYTES)
      if (process.platform !== 'win32') {
        expect(statSync(stagedPosix.stagedFile!).mode & 0o777).toBe(0o600)
        const out = execFileSync('/bin/sh', ['-c', stagedPosix.command], { encoding: 'utf8' })
        expect(out).toBe(`${'A'.repeat(1_400)}:${marker}`)
        expect(existsSync(stagedPosix.stagedFile!)).toBe(false)
      }

      // Fish uses `source` and fish-compatible cleanup.
      const stagedFish = preparePtyStartupCommand(longCmd, { shell: '/opt/homebrew/bin/fish', platform: 'darwin', baseTmpDir: base })
      expect(stagedFish.stagedFile).toBeDefined()
      expect(stagedFish.command.startsWith('source ')).toBe(true)
      expect(readFileSync(stagedFish.stagedFile!, 'utf8')).toContain('; or true')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('per-agent allowAllTools configuration', () => {
  const expectedFlags: Record<string, string[]> = {
    claude: ['--dangerously-skip-permissions'],
    cursor: ['--force'],
    codex: ['--dangerously-bypass-approvals-and-sandbox'],
    antigravity: [
      '--settings',
      JSON.stringify({ artifactReviewPolicy: 'always-proceed' }),
      '--dangerously-skip-permissions',
    ],
    pi: [],
    opencode: ['--auto'],
    copilot: ['--allow-all-tools'],
  }

  const shellOutput = (args: string[]): string => {
    const items = [String(args.length), ...args]
    let out = ''
    for (let i = 0; i < items.length; i += 3) {
      out += `#${items[i] ?? ''}:${items[i + 1] ?? ''}:${items[i + 2] ?? ''}:`
    }
    return out
  }

  it('passes per-agent allowAllTools CLI flags when enabled, both with and without a prompt', () => {
    for (const agent of AGENTS) {
      const flags = expectedFlags[agent.id]
      const options = agent.options ?? []
      expect(shell(agentCommand(agent, 'Fix it', [], { allowAllTools: true })), `${agent.id} with prompt`).toBe(
        shellOutput([...flags, ...options, 'Fix it']),
      )
      expect(shell(agentCommand(agent, '', [], { allowAllTools: true })), `${agent.id} without prompt`).toBe(
        shellOutput(flags),
      )
      expect(shell(agentCommand(agent, 'Fix it', ['--extra', 'val'], { allowAllTools: true })), `${agent.id} with extra`).toBe(
        shellOutput(['--extra', 'val', ...flags, ...options, 'Fix it']),
      )
    }
  })

  it('omits allowAllTools CLI flags when disabled or unset', () => {
    for (const agent of AGENTS) {
      const options = agent.options ?? []
      expect(shell(agentCommand(agent, 'Fix it', [], { allowAllTools: false })), agent.id).toBe(
        shellOutput([...options, 'Fix it']),
      )
      expect(agentCommand(agent, '', [], { allowAllTools: false }), agent.id).toBe(agent.command)
    }
  })

  it('passes per-agent allowAllTools CLI flags before resumeArgs when resuming', () => {
    for (const agent of AGENTS) {
      const flags = expectedFlags[agent.id]
      expect(shell(agentResumeCommand(agent, 'sess-1', [], { allowAllTools: true })), agent.id).toBe(
        shellOutput([...flags, ...agent.resumeArgs, 'sess-1']),
      )
      expect(shell(agentResumeCommand(agent, 'sess-1', ['--hook', 'h'], { allowAllTools: true })), `${agent.id} with extra`).toBe(
        shellOutput(['--hook', 'h', ...flags, ...agent.resumeArgs, 'sess-1']),
      )
    }
  })

  it('normalizes and merges per-agent configs cleanly', () => {
    expect(DEFAULT_SETTINGS.agents.configs).toEqual({})
    expect(normalizeAgentConfigs(null)).toEqual({})
    expect(normalizeAgentConfigs([])).toEqual({})
    expect(
      normalizeAgentConfigs({
        '': { allowAllTools: true },
        claude: { allowAllTools: true },
        cursor: { allowAllTools: false },
        codex: 'invalid',
        antigravity: { allowAllTools: true, extra: 1 },
      }),
    ).toEqual({
      claude: { allowAllTools: true },
      antigravity: { allowAllTools: true },
    })

    const merged = mergeSettings(DEFAULT_SETTINGS, {
      agents: { configs: { antigravity: { allowAllTools: true } } },
    })
    expect(merged.agents.configs).toEqual({ antigravity: { allowAllTools: true } })
    expect(merged.agents.showWorktreeWip).toBe(true)
    expect(merged.agents.switchWorktreeOnSessionStart).toBe(true)

    const disabledSwitch = mergeSettings(DEFAULT_SETTINGS, {
      agents: { switchWorktreeOnSessionStart: false },
    })
    expect(disabledSwitch.agents.switchWorktreeOnSessionStart).toBe(false)
    expect(DEFAULT_SETTINGS.agents.switchWorktreeOnSessionStart).toBe(true)
  })

  it('normalizes custom terminal config and does not include an agent terminal setting', () => {
    expect('terminal' in DEFAULT_SETTINGS.agents).toBe(false)
    expect(DEFAULT_SETTINGS.customTerminal).toEqual({ command: '', args: '', commandArgs: '' })

    expect(customTerminalLabel({ command: '', args: '', commandArgs: '' })).toBe('Custom terminal')
    expect(customTerminalLabel({ command: '/Applications/kitty.app', args: '', commandArgs: '' })).toBe('Custom (kitty)')
    expect(customTerminalLabel({ command: 'C:\\Tools\\wezterm.exe', args: '', commandArgs: '' })).toBe('Custom (wezterm)')

    expect(normalizeCustomTerminal(null)).toEqual({ command: '', args: '', commandArgs: '' })
    expect(normalizeCustomTerminal({ command: 'kitty', args: 42, commandArgs: '-e {command}' })).toEqual({
      command: 'kitty',
      args: '',
      commandArgs: '-e {command}',
    })
    const mergedCustom = mergeSettings(DEFAULT_SETTINGS, { customTerminal: { command: 'kitty' } })
    expect(mergedCustom.customTerminal).toEqual({ command: 'kitty', args: '', commandArgs: '' })
  })
})

describe('agentTrustArgs and CLI trust overrides', () => {
  const byId = new Map(AGENTS.map((agent) => [agent.id, agent]))

  // Matches the stub executable format `#<count>:<arg1>:<arg2>:...`, which joins 3 fields at a time.
  const shellOutput = (args: string[]): string => {
    const items = [String(args.length), ...args]
    let out = ''
    for (let i = 0; i < items.length; i += 3) {
      out += `#${items[i] ?? ''}:${items[i + 1] ?? ''}:${items[i + 2] ?? ''}:`
    }
    return out
  }

  it('deduplicates and trims paths, and emits inline trust overrides only for antigravity and codex on POSIX', () => {
    const dir = `/tmp/work tree/it's-branch`
    expect(agentTrustArgs('antigravity', [' ', dir, dir])).toEqual([
      '--settings',
      shellQuote(JSON.stringify({ trustedWorkspaces: [dir] })),
    ])
    expect(agentTrustArgs('codex', [' ', dir, dir])).toEqual([
      '-c',
      shellQuote(`projects.${JSON.stringify(dir)}.trust_level="trusted"`),
    ])

    for (const id of ['claude', 'cursor', 'pi', 'opencode', 'copilot']) {
      expect(agentTrustArgs(id, [dir]), id).toEqual([])
    }
    expect(agentTrustArgs('antigravity', [])).toEqual([])
    expect(agentTrustArgs('codex', ['  ', ''])).toEqual([])
  })

  it('returns no CLI trust args on win32 for any agent', () => {
    for (const agent of AGENTS) {
      expect(agentTrustArgs(agent.id, ['C:\\repo.worktrees\\feat'], 'win32'), agent.id).toEqual([])
    }
  })

  it('places trust args before allowAllTools and prompt/resume args and survives POSIX shell quoting', () => {
    const dir = `/tmp/work trees/it's "ready"`
    const agy = byId.get('antigravity')!
    const agyTurboSettings = JSON.stringify({
      trustedWorkspaces: [dir],
      artifactReviewPolicy: 'always-proceed',
    })
    const agyTrustOnlySettings = JSON.stringify({ trustedWorkspaces: [dir] })
    const agyStart = agentCommand(agy, 'Fix bug', [], { allowAllTools: true, trustPaths: [dir] })
    expect(shell(agyStart)).toBe(
      shellOutput(['--settings', agyTurboSettings, '--dangerously-skip-permissions', '--prompt-interactive', 'Fix bug']),
    )

    expect(shell(agentCommand(agy, '', [], { allowAllTools: true, trustPaths: [dir] }))).toBe(
      shellOutput(['--settings', agyTurboSettings, '--dangerously-skip-permissions']),
    )

    expect(shell(agentResumeCommand(agy, 'conv-1', [], { allowAllTools: true, trustPaths: [dir] }))).toBe(
      shellOutput(['--settings', agyTurboSettings, '--dangerously-skip-permissions', '--conversation', 'conv-1']),
    )

    // With allowAllTools disabled, Antigravity omits artifactReviewPolicy and keeps trustedWorkspaces only.
    expect(shell(agentCommand(agy, 'Fix bug', [], { allowAllTools: false, trustPaths: [dir] }))).toBe(
      shellOutput(['--settings', agyTrustOnlySettings, '--prompt-interactive', 'Fix bug']),
    )
    expect(shell(agentResumeCommand(agy, 'conv-1', [], { allowAllTools: false, trustPaths: [dir] }))).toBe(
      shellOutput(['--settings', agyTrustOnlySettings, '--conversation', 'conv-1']),
    )

    const codex = byId.get('codex')!
    const codexOverride = `projects.${JSON.stringify(dir)}.trust_level="trusted"`
    expect(shell(agentCommand(codex, 'Fix bug', [], { allowAllTools: true, trustPaths: [dir] }))).toBe(
      shellOutput(['-c', codexOverride, '--dangerously-bypass-approvals-and-sandbox', 'Fix bug']),
    )

    expect(shell(agentResumeCommand(codex, 'thr-1', [], { allowAllTools: true, trustPaths: [dir] }))).toBe(
      shellOutput(['-c', codexOverride, '--dangerously-bypass-approvals-and-sandbox', 'resume', 'thr-1']),
    )

    for (const id of ['claude', 'cursor', 'pi', 'opencode', 'copilot']) {
      const agent = byId.get(id)!
      expect(agentCommand(agent, 'Fix bug', [], { trustPaths: [dir] }), id).toBe(agentCommand(agent, 'Fix bug'))
      expect(agentResumeCommand(agent, 'sess-1', [], { trustPaths: [dir] }), id).toBe(agentResumeCommand(agent, 'sess-1'))
    }
  })
})

describe('per-agent defaultModel configuration', () => {
  const byId = new Map(AGENTS.map((agent) => [agent.id, agent]))
  const shellOutput = (args: string[]): string => {
    const items = [String(args.length), ...args]
    let out = ''
    for (let i = 0; i < items.length; i += 3) {
      out += `#${items[i] ?? ''}:${items[i + 1] ?? ''}:${items[i + 2] ?? ''}:`
    }
    return out
  }

  it('passes --model for flag-based agents with and without prompt, extra args, allowAllTools, and trustPaths', () => {
    const flagAgents = AGENTS.filter((agent) => Boolean(agent.modelFlag))
    expect(flagAgents.map((agent) => agent.id)).toEqual(['claude', 'cursor', 'codex', 'antigravity', 'pi', 'copilot'])
    for (const agent of flagAgents) {
      const options = agent.options ?? []
      const model = "org/model's:high[1]"
      expect(shell(agentCommand(agent, 'Fix it', [], { model })), `${agent.id} with prompt`).toBe(
        shellOutput(['--model', model, ...options, 'Fix it']),
      )
      expect(shell(agentCommand(agent, '', [], { model })), `${agent.id} without prompt`).toBe(
        shellOutput(['--model', model]),
      )
      expect(shell(agentCommand(agent, 'Fix it', ['--extra', 'val'], { model })), `${agent.id} with extra`).toBe(
        shellOutput(['--extra', 'val', '--model', model, ...options, 'Fix it']),
      )
      const permissionArgs =
        agent.id === 'antigravity'
          ? [
              '--settings',
              JSON.stringify({ artifactReviewPolicy: 'always-proceed' }),
              ...(agent.allowAllToolsArgs ?? []),
            ]
          : (agent.allowAllToolsArgs ?? [])
      expect(
        shell(agentCommand(agent, 'Fix it', [], { allowAllTools: true, model: '  claude-sonnet-4-5  ' })),
        `${agent.id} with allowAllTools`,
      ).toBe(shellOutput([...permissionArgs, '--model', 'claude-sonnet-4-5', ...options, 'Fix it']))
    }

    const agy = byId.get('antigravity')!
    const dir = '/tmp/worktree'
    expect(shell(agentCommand(agy, 'Fix it', [], { allowAllTools: true, trustPaths: [dir], model: 'gemini-2.5-pro' }))).toBe(
      shellOutput([
        '--settings',
        JSON.stringify({ trustedWorkspaces: [dir], artifactReviewPolicy: 'always-proceed' }),
        '--dangerously-skip-permissions',
        '--model',
        'gemini-2.5-pro',
        '--prompt-interactive',
        'Fix it',
      ]),
    )
  })

  it('builds merged Antigravity per-session settings without duplicate flags and handles Windows staged settings files safely', () => {
    expect(buildAntigravitySessionSettings({})).toBeNull()
    expect(buildAntigravitySessionSettings({ allowAllTools: false, trustPaths: ['  ', ''] })).toBeNull()
    expect(buildAntigravitySessionSettings({ allowAllTools: false, trustPaths: ['/a', ' /a ', '/b'] })).toEqual({
      trustedWorkspaces: ['/a', '/b'],
    })
    expect(buildAntigravitySessionSettings({ allowAllTools: true })).toEqual({
      artifactReviewPolicy: 'always-proceed',
    })
    expect(buildAntigravitySessionSettings({ allowAllTools: true, trustPaths: ['/a', '/a'] })).toEqual({
      trustedWorkspaces: ['/a'],
      artifactReviewPolicy: 'always-proceed',
    })

    // Windows without staged settings file must never emit inline JSON.
    expect(antigravitySettingsArgs({ allowAllTools: true, trustPaths: ['C:\\repo'], platform: 'win32' })).toEqual([])

    // Windows with staged settings file quotes path safely for PowerShell (single quotes doubled).
    const winSettingsPath = "C:\\Users\\O'Connor\\AppData\\cli-agent-runtime\\sessions\\s1\\antigravity-settings.json"
    expect(
      antigravitySettingsArgs({
        allowAllTools: true,
        trustPaths: ['C:\\repo'],
        settingsFile: winSettingsPath,
        platform: 'win32',
      }),
    ).toEqual(['--settings', "'C:\\Users\\O''Connor\\AppData\\cli-agent-runtime\\sessions\\s1\\antigravity-settings.json'"])

    const agy = byId.get('antigravity')!
    const winStart = buildSessionCommand(
      { task: 'Check build', agent: 'antigravity', command: '', setup: '' },
      undefined,
      {
        platform: 'win32',
        allowAllTools: true,
        trustPaths: ['C:\\repo'],
        antigravitySettingsFile: winSettingsPath,
        model: 'gemini-2.5-pro',
      },
    )
    expect(winStart).toBe(
      "agy --settings 'C:\\Users\\O''Connor\\AppData\\cli-agent-runtime\\sessions\\s1\\antigravity-settings.json' --dangerously-skip-permissions --model 'gemini-2.5-pro' --prompt-interactive 'Check build'",
    )
    expect(winStart.match(/--settings/g)).toHaveLength(1)

    const winResume = buildResumeSessionCommand('antigravity', 'conv-9', undefined, {
      platform: 'win32',
      allowAllTools: true,
      trustPaths: ['C:\\repo'],
      antigravitySettingsFile: winSettingsPath,
      model: 'gemini-2.5-pro',
    })
    expect(winResume).toBe(
      "agy --settings 'C:\\Users\\O''Connor\\AppData\\cli-agent-runtime\\sessions\\s1\\antigravity-settings.json' --dangerously-skip-permissions --model 'gemini-2.5-pro' --conversation 'conv-9'",
    )
    expect(winResume?.match(/--settings/g)).toHaveLength(1)

    // POSIX start/resume emit exactly one --settings flag even with both trustPaths and allowAllTools.
    const posixStart = buildSessionCommand(
      { task: 'Check build', agent: 'antigravity', command: '', setup: '' },
      undefined,
      { platform: 'darwin', allowAllTools: true, trustPaths: ['/tmp/wt'], model: 'gemini-2.5-pro' },
    )
    expect(posixStart.match(/--settings/g)).toHaveLength(1)
    expect(posixStart).toContain(
      `--settings '${JSON.stringify({ trustedWorkspaces: ['/tmp/wt'], artifactReviewPolicy: 'always-proceed' })}'`,
    )
    // With allowAllTools: false and no trustPaths, no --settings flag is emitted.
    const posixPlain = buildSessionCommand(
      { task: 'Check build', agent: 'antigravity', command: '', setup: '' },
      undefined,
      { platform: 'darwin', allowAllTools: false },
    )
    expect(posixPlain).not.toContain('--settings')
    expect(posixPlain).not.toContain('artifactReviewPolicy')
    expect(agentCommand(agy, 'Check build', [], { allowAllTools: false })).not.toContain('artifactReviewPolicy')
  })

  it('passes OpenCode model via OPENCODE_CONFIG_CONTENT and --standalone without duplicating --standalone', () => {
    const opencode = byId.get('opencode')!
    expect(agentCommand(opencode, 'Fix it', [], { model: 'anthropic/claude-sonnet-4-5' })).toBe(
      `OPENCODE_CONFIG_CONTENT='{"model":"anthropic/claude-sonnet-4-5"}' opencode --standalone --prompt 'Fix it'`,
    )
    expect(agentCommand(opencode, '', [], { model: 'anthropic/claude-sonnet-4-5' })).toBe(
      `OPENCODE_CONFIG_CONTENT='{"model":"anthropic/claude-sonnet-4-5"}' opencode --standalone`,
    )
    expect(agentCommand(opencode, 'Fix it', ['--standalone'], { model: 'anthropic/claude-sonnet-4-5' })).toBe(
      `OPENCODE_CONFIG_CONTENT='{"model":"anthropic/claude-sonnet-4-5"}' opencode --standalone --prompt 'Fix it'`,
    )
    expect(shell(agentCommand(opencode, 'Fix it', [], { allowAllTools: true, model: 'anthropic/claude-sonnet-4-5' }))).toBe(
      shellOutput(['--auto', '--standalone', '--prompt', 'Fix it']),
    )
  })

  it('merges OpenCode model into OPENCODE_CONFIG_CONTENT alongside status plugin in agentStatusArgs', () => {
    const status = agentStatusArgs('opencode', '/Application Support/opencode-status', { model: 'anthropic/claude-sonnet-4-5' })
    expect(status).toEqual({
      env: [`OPENCODE_CONFIG_CONTENT='{"plugins":["/Application Support/opencode-status"],"model":"anthropic/claude-sonnet-4-5"}'`],
      args: ['--standalone'],
    })
    const opencode = byId.get('opencode')!
    expect([...status.env, agentCommand(opencode, 'Fix it', status.args)].join(' ')).toBe(
      `OPENCODE_CONFIG_CONTENT='{"plugins":["/Application Support/opencode-status"],"model":"anthropic/claude-sonnet-4-5"}' opencode --standalone --prompt 'Fix it'`,
    )
    expect(agentStatusArgs('opencode', '/Application Support/opencode-status', { model: '   ' })).toEqual({
      env: [`OPENCODE_CONFIG_CONTENT='{"plugins":["/Application Support/opencode-status"]}'`],
      args: ['--standalone'],
    })
  })

  it('omits model args when model is unset or whitespace, and never passes model to agentResumeCommand', () => {
    for (const agent of AGENTS) {
      expect(agentCommand(agent, 'Fix it', [], { model: undefined }), agent.id).toBe(agentCommand(agent, 'Fix it'))
      expect(agentCommand(agent, 'Fix it', [], { model: '   ' }), agent.id).toBe(agentCommand(agent, 'Fix it'))
      expect(agentCommand(agent, '', [], { model: '   ' }), `${agent.id} empty`).toBe(agent.command)
      expect(agentResumeCommand(agent, 'sess-1'), `${agent.id} resume`).not.toContain('--model')
    }
  })

  it('normalizes and merges per-agent configs with defaultModel', () => {
    expect(
      normalizeAgentConfigs({
        '': { defaultModel: 'sonnet' },
        claude: { allowAllTools: false, defaultModel: '  claude-sonnet-4-5  ' },
        cursor: { allowAllTools: false, defaultModel: '   ' },
        codex: { defaultModel: 123 },
        opencode: { allowAllTools: true, defaultModel: 'anthropic/claude-sonnet-4-5' },
        pi: { allowAllTools: true, defaultModel: '' },
      }),
    ).toEqual({
      claude: { allowAllTools: false, defaultModel: 'claude-sonnet-4-5' },
      opencode: { allowAllTools: true, defaultModel: 'anthropic/claude-sonnet-4-5' },
      pi: { allowAllTools: true },
    })

    const merged = mergeSettings(DEFAULT_SETTINGS, {
      agents: {
        configs: {
          claude: { allowAllTools: false, defaultModel: '  sonnet  ' },
          cursor: { allowAllTools: false, defaultModel: '   ' },
        },
      },
    })
    expect(merged.agents.configs).toEqual({
      claude: { allowAllTools: false, defaultModel: 'sonnet' },
    })
  })
})

describe('AgentIcon and agent session formatting', () => {
  it('maps every entry in AGENTS to a dedicated icon id (exhaustiveness check)', () => {
    expect(KNOWN_AGENT_ICON_IDS).toEqual(AGENTS.map((agent) => agent.id))
    for (const agent of AGENTS) {
      expect(resolveAgentIconId(agent.id)).toBe(agent.id)
      expect(resolveAgentIconId(undefined, agent.name)).toBe(agent.id)
    }
  })

  it('resolves known ids, falls back via findAgentByName, and returns custom for unknown/custom agents', () => {
    expect(resolveAgentIconId('claude', 'Custom label')).toBe('claude')
    expect(resolveAgentIconId(undefined, 'Antigravity CLI')).toBe('antigravity')
    expect(resolveAgentIconId(CUSTOM_AGENT, 'aider')).toBe('custom')
    expect(resolveAgentIconId('unknown-id', 'my-agent')).toBe('custom')
    expect(resolveAgentIconId(undefined, 'fake-agent')).toBe('custom')
    expect(resolveAgentIconId(undefined, undefined)).toBe('custom')
  })

  it('renders distinct currentColor inline SVGs with accessible labels and optional tooltips', () => {
    const svgs = new Set<string>()
    for (const agent of AGENTS) {
      const html = renderToStaticMarkup(createElement(AgentIcon, { agentId: agent.id, agentName: agent.name }))
      expect(html).toContain('role="img"')
      expect(html).toContain(`aria-label="${agent.name}"`)
      expect(html).toContain('data-testid="agent-harness-icon"')
      expect(html).toContain(`data-agent-id="${agent.id}"`)
      expect(html).toContain(`data-tip="${agent.name}"`)
      expect(html).toContain('currentColor')
      svgs.add(html.replace(/aria-label="[^"]*"|data-agent-id="[^"]*"|data-tip="[^"]*"/g, ''))
    }

    const customHtml = renderToStaticMarkup(createElement(AgentIcon, { agentId: CUSTOM_AGENT, agentName: 'aider' }))
    expect(customHtml).toContain('aria-label="aider"')
    expect(customHtml).toContain('data-agent-id="custom"')
    expect(customHtml).toContain('data-tip="aider"')
    svgs.add(customHtml.replace(/aria-label="[^"]*"|data-agent-id="[^"]*"|data-tip="[^"]*"/g, ''))
    expect(svgs.size).toBe(AGENTS.length + 1)

    const noTipHtml = renderToStaticMarkup(createElement(AgentIcon, { agentId: 'pi', agentName: 'pi', showTip: false }))
    expect(noTipHtml).toContain('aria-label="pi"')
    expect(noTipHtml).not.toContain('data-tip=')

    const defaultHtml = renderToStaticMarkup(createElement(AgentIcon, {}))
    expect(defaultHtml).toContain('aria-label="Agent"')
    expect(defaultHtml).toContain('data-agent-id="custom"')
  })

  it('always includes the harness name in sessionTip even for unnamed sessions with status detail', () => {
    expect(
      sessionTip(
        {
          exitCode: null,
          agent: { id: 'claude', name: 'Claude Code', task: '', status: { activity: 'working', detail: 'Edit login.ts', at: 1 } },
        },
        'repo',
      ),
    ).toBe('Claude Code: Edit login.ts')

    expect(
      sessionTip(
        {
          exitCode: null,
          agent: {
            id: 'claude',
            name: 'Claude Code',
            task: '',
            sessionName: 'Fix login',
            status: { activity: 'waiting', detail: 'Needs your permission', at: 1 },
          },
        },
        'repo',
      ),
    ).toBe('Fix login (Claude Code): Needs your permission')

    expect(sessionTip({ exitCode: null, agent: { id: 'cursor', name: 'Cursor', task: '' } }, 'wt-a')).toContain(
      'Cursor in wt-a. It has not said what it is doing',
    )

    expect(sessionTip({ exitCode: 0, agent: { id: 'cursor', name: 'Cursor', task: '', live: undefined } }, 'wt-a')).toBe(
      'Cursor in wt-a',
    )
  })

  it('formats terminal tab labels as sessionName || task || cwdBasename with agent.name fallback', () => {
    expect(agentTerminalLabel({ name: 'Claude Code', task: 'Fix bug', sessionName: 'Auth fix' }, '/repos/wt-a')).toBe('Auth fix')
    expect(agentTerminalLabel({ name: 'Claude Code', task: 'Fix bug' }, '/repos/wt-a')).toBe('Fix bug')
    expect(agentTerminalLabel({ name: 'Claude Code', task: '' }, '/repos/wt-a/')).toBe('wt-a')
    expect(agentTerminalLabel({ name: 'Claude Code', task: '' }, 'C:\\repos\\wt-b\\')).toBe('wt-b')
    expect(agentTerminalLabel({ name: 'Claude Code', task: '' })).toBe('Claude Code')
  })
})

describe('antigravityPty approval prompt detector (issue #237)', () => {
  it('detects Grant requested permission? with extracted tool label across ANSI escapes, cursor moves, and chunk splits', () => {
    const detector = createAntigravityApprovalPromptDetector()
    // Split mid-ANSI escape and mid-phrase across multiple chunks.
    expect(detector.feed('\x1b[1;3')).toBeNull()
    expect(detector.feed('3m│ Grant requ')).toBeNull()
    expect(detector.feed('ested permission?\x1b[0m\x1b[2;1H')).toEqual({
      type: 'enter',
      tool: null,
      detail: 'Needs your permission',
    })
    // Next chunk supplies the tool label -> upgrades detail cleanly.
    expect(detector.feed('\x1b[2Ctool:update_steps\r\n❯ Allow once\r\n  Deny\r\n')).toEqual({
      type: 'update',
      tool: 'tool:update_steps',
      detail: 'Needs your permission: tool:update_steps',
    })
    // Repeated TUI redraws (even with cursor moves or full-screen clear) are deduplicated.
    expect(
      detector.feed(
        '\x1b[2J\x1b[1;1H│ Grant requested permission? │\x1b[2;1H│ tool:update_steps │\x1b[3;1H  Allow once\x1b[4;1H❯ Deny',
      ),
    ).toBeNull()
    expect(detector.current()).toEqual({
      tool: 'tool:update_steps',
      detail: 'Needs your permission: tool:update_steps',
    })
    // Screen clear to working output exits cleanly.
    expect(detector.feed('\x1b[2J\x1b[1;1HWorking on updating steps...\r\n')).toEqual({ type: 'exit' })
    expect(detector.current()).toBeNull()
    // Subsequent unrelated output never re-triggers.
    expect(detector.feed('All steps updated.\r\n')).toBeNull()
  })

  it('exits on explicit permission outcome, bare idle prompt, or reset() without re-triggering on stale tail', () => {
    const d1 = createAntigravityApprovalPromptDetector()
    expect(d1.feed('Grant requested permission?\r\ntool:run_command\r\n❯ Allow once\r\n')).toEqual({
      type: 'enter',
      tool: 'tool:run_command',
      detail: 'Needs your permission: tool:run_command',
    })
    expect(d1.feed('Permission denied\r\n')).toEqual({ type: 'exit' })
    expect(d1.feed('Continuing without running tool.\r\n')).toBeNull()

    const d2 = createAntigravityApprovalPromptDetector()
    expect(d2.feed('Grant requested permission?\r\ntool:update_steps\r\n')).toEqual({
      type: 'enter',
      tool: 'tool:update_steps',
      detail: 'Needs your permission: tool:update_steps',
    })
    // Hook clear calls reset(); subsequent output must NOT re-detect old buffered prompt.
    d2.reset({ preserveAnsiCarry: true })
    expect(d2.current()).toBeNull()
    expect(d2.feed('Step list updated.\r\n')).toBeNull()

    const d3 = createAntigravityApprovalPromptDetector()
    expect(d3.feed('Grant requested permission?\r\n❯ Allow\r\n')).toEqual({
      type: 'enter',
      tool: null,
      detail: 'Needs your permission',
    })
    expect(d3.feed('\r\n❯ \r\n')).toEqual({ type: 'exit' })
  })

  it('avoids false positives on normal prompts, loading/auth screens, prose mentions, and historical scrollback', () => {
    const { normalized: normalPrompt } = normalizePtyChunkForSignals(
      '\x1b[2J\x1b[1;1H│ > Ask anything... │\x1b[2;1HAuto mode · gemini-2.5-pro\x1b[3;1H? for shortcuts',
    )
    expect(detectAntigravityApprovalPrompt(normalPrompt)).toBeNull()

    expect(detectAntigravityApprovalPrompt('Starting language server...\nAuthenticating with Google...\n')).toBeNull()
    expect(detectAntigravityApprovalPrompt('The docs explain "Grant requested permission?" in detail.\n')).toBeNull()

    // Historical scrollback: prompt scrolled past >12 lines of subsequent output.
    const historical = [
      'Grant requested permission?',
      'tool:update_steps',
      ...Array.from({ length: 15 }, (_, i) => `output line ${i + 1}`),
    ].join('\n')
    expect(detectAntigravityApprovalPrompt(historical)).toBeNull()
  })

  it('matches emoji variation selector-16 (⚠️) and preserves active waiting across repeated menu-only cursor redraws', () => {
    // Emoji warning sign with variation selector-16 (\u26A0\uFE0F) must match cleanly.
    const emojiPrompt = '⚠️ Grant requested permission?\n  tool:update_steps\n❯ Allow once\n  Deny\n'
    expect(detectAntigravityApprovalPrompt(emojiPrompt)).toEqual({
      tool: 'tool:update_steps',
      detail: 'Needs your permission: tool:update_steps',
    })

    // Repeated menu-only cursor redraws (without clearing screen or reprinting header) must stay active.
    const detector = createAntigravityApprovalPromptDetector()
    expect(
      detector.feed('⚠️ Grant requested permission?\r\n  tool:update_steps\r\n❯ Allow once\r\n  Allow for this session\r\n  Deny\r\n'),
    ).toEqual({
      type: 'enter',
      tool: 'tool:update_steps',
      detail: 'Needs your permission: tool:update_steps',
    })

    // Simulate 6 arrow-key redraws (18 option lines appended without \x1b[2J and without header reprint).
    const menuRedraws = [
      '\x1b[5;1H│   Allow once\x1b[6;1H│ ❯ Allow for this session\x1b[7;1H│   Deny',
      '\x1b[5;1H│   Allow once\x1b[6;1H│   Allow for this session\x1b[7;1H│ ❯ Deny',
      '\x1b[5;1H│ ❯ Allow once\x1b[6;1H│   Allow for this session\x1b[7;1H│   Deny',
      '\x1b[5;1H│   Allow once\x1b[6;1H│ ❯ Allow for this session\x1b[7;1H│   Deny',
      '\x1b[5;1H│   Allow once\x1b[6;1H│   Allow for this session\x1b[7;1H│ ❯ Deny',
      '\x1b[5;1H│ ❯ Allow once\x1b[6;1H│   Allow for this session\x1b[7;1H│   Deny',
    ]
    for (const redraw of menuRedraws) {
      expect(detector.feed(redraw)).toBeNull()
      expect(detector.current()).toEqual({
        tool: 'tool:update_steps',
        detail: 'Needs your permission: tool:update_steps',
      })
    }

    // Genuine exit still clears deterministically after repeated menu redraws.
    expect(detector.feed('\r\nPermission denied\r\n')).toEqual({ type: 'exit' })
    expect(detector.current()).toBeNull()
    expect(detector.feed('Resuming without tool execution.\r\n')).toBeNull()

    // Non-menu bulleted agent output (e.g. `• Step N` or `❯ user prompt`) is NOT mistaken for menu
    // redraws, so scrolling past >12 normal lines still clears waiting cleanly with zero scrollback leak.
    const bulletDetector = createAntigravityApprovalPromptDetector()
    expect(
      bulletDetector.feed('⚠️ Grant requested permission?\r\ntool:update_steps\r\n❯ Allow once\r\n  Deny\r\n'),
    ).toEqual({
      type: 'enter',
      tool: 'tool:update_steps',
      detail: 'Needs your permission: tool:update_steps',
    })
    let exitedOnNormalOutput = false
    for (let i = 1; i <= 14; i += 1) {
      const ev = bulletDetector.feed(`• Step ${i}: analyzing repository files\r\n`)
      if (ev?.type === 'exit') exitedOnNormalOutput = true
    }
    expect(exitedOnNormalOutput).toBe(true)
    expect(bulletDetector.current()).toBeNull()
  })
})

describe('antigravityVersion semver parser and compatibility policy (issue #237)', () => {
  it('parses plain semver, v-prefixed, and tool-prefixed outputs while rejecting invalid output', () => {
    expect(parseAntigravityVersion('1.6.7\n')).toEqual({
      major: 1,
      minor: 6,
      patch: 7,
      prerelease: null,
      raw: '1.6.7',
    })
    expect(parseAntigravityVersion('\x1b[32mv1.6.5-rc.1+build.9\x1b[0m\n')).toEqual({
      major: 1,
      minor: 6,
      patch: 5,
      prerelease: 'rc.1',
      raw: '1.6.5-rc.1',
    })
    expect(parseAntigravityVersion('Antigravity CLI 1.6.6\n')).toMatchObject({ raw: '1.6.6' })
    expect(parseAntigravityVersion('')).toBeNull()
    expect(parseAntigravityVersion('error: command failed with code 1.2.3')).toBeNull()
    expect(compareSemver(parseAntigravityVersion('1.6.5')!, parseAntigravityVersion('1.6.7')!)).toBe(-1)
    expect(compareSemver(parseAntigravityVersion('1.6.7-rc.1')!, parseAntigravityVersion('1.6.7')!)).toBe(-1)
  })

  it('evaluates default tested range 1.6.5–1.6.7, untested warnings, known-broken blocks, and null fallback', () => {
    expect(ANTIGRAVITY_TESTED_MIN_VERSION).toBe('1.6.5')
    expect(ANTIGRAVITY_TESTED_MAX_VERSION).toBe('1.6.7')
    expect(ANTIGRAVITY_KNOWN_BROKEN_VERSIONS).toEqual([])

    expect(evaluateAntigravityVersion('1.6.5')).toEqual({
      version: '1.6.5',
      versionStatus: 'ok',
      versionWarning: null,
      blockedReason: null,
    })
    expect(evaluateAntigravityVersion('1.6.7')).toEqual({
      version: '1.6.7',
      versionStatus: 'ok',
      versionWarning: null,
      blockedReason: null,
    })

    const below = evaluateAntigravityVersion('1.6.4')
    expect(below.versionStatus).toBe('untested')
    expect(below.versionWarning).toContain('1.6.4')
    expect(below.versionWarning).toContain('1.6.5–1.6.7')
    expect(below.blockedReason).toBeNull()

    const above = evaluateAntigravityVersion('1.7.0')
    expect(above.versionStatus).toBe('untested')
    expect(above.blockedReason).toBeNull()

    const broken = evaluateAntigravityVersion('1.6.9', {
      testedMin: '1.6.5',
      testedMax: '1.6.7',
      knownBroken: ['1.6.9'],
    })
    expect(broken.versionStatus).toBe('blocked')
    expect(broken.blockedReason).toContain('1.6.9')
    expect(broken.versionWarning).toContain('1.6.9')

    expect(evaluateAntigravityVersion(null)).toEqual({
      version: null,
      versionWarning: null,
      blockedReason: null,
    })
    expect(evaluateAntigravityVersion('unparseable')).toEqual({
      version: null,
      versionWarning: null,
      blockedReason: null,
    })
  })
})

describe('OpenCode reasoning variants via provider/model#variant (issue #255)', () => {
  it('declares OpenCode reasoningEffort capability with model-suffix mechanism, suggestions, and no strict values enum', () => {
    const opencode = getAgentTemplateCapabilities('opencode')!
    expect(opencode.reasoningEffort.supported).toBe(true)
    expect(opencode.reasoningEffort.mechanism).toBe('model-suffix')
    expect(opencode.reasoningEffort.suggestions).toEqual([
      'low',
      'medium',
      'high',
      'minimal',
      'xhigh',
      'max',
      'none',
      'thinking',
    ])
    expect(opencode.reasoningEffort.values).toBeUndefined()
    expect(opencode.reasoningEffort.reason).toBeUndefined()

    expect(getAgentTemplateCapabilities('claude')!.reasoningEffort.mechanism).toBe('flag')
    expect(getAgentTemplateCapabilities('codex')!.reasoningEffort.mechanism).toBe('config')
    expect(getAgentTemplateCapabilities('antigravity')!.reasoningEffort.mechanism).toBe('flag')
    expect(getAgentTemplateCapabilities('pi')!.reasoningEffort.mechanism).toBe('flag')
  })

  it('parses, normalizes, and enforces precedence and validation rules on OpenCode selectors and variants', () => {
    // Plain base model, embedded #variant, separate override, and default clearing.
    expect(resolveOpenCodeModelSelector('  openai/gpt-5  ', '')).toEqual({
      ok: true,
      value: { baseModel: 'openai/gpt-5', variant: null, composedSelector: 'openai/gpt-5' },
    })
    expect(resolveOpenCodeModelSelector('  openai/gpt-5#high  ', '')).toEqual({
      ok: true,
      value: { baseModel: 'openai/gpt-5', variant: 'high', composedSelector: 'openai/gpt-5#high' },
    })
    expect(resolveOpenCodeModelSelector('openai/gpt-5#low', '  xhigh  ')).toEqual({
      ok: true,
      value: { baseModel: 'openai/gpt-5', variant: 'xhigh', composedSelector: 'openai/gpt-5#xhigh' },
    })
    expect(resolveOpenCodeModelSelector('openai/gpt-5#high', 'DEFAULT')).toEqual({
      ok: true,
      value: { baseModel: 'openai/gpt-5', variant: null, composedSelector: 'openai/gpt-5' },
    })
    expect(resolveOpenCodeModelSelector('openai/gpt-5#Default', '')).toEqual({
      ok: true,
      value: { baseModel: 'openai/gpt-5', variant: null, composedSelector: 'openai/gpt-5' },
    })
    expect(resolveOpenCodeModelSelector('', 'default')).toEqual({
      ok: true,
      value: { baseModel: '', variant: null, composedSelector: null },
    })

    // Safe custom single-line variant tokens (letters, digits, -, _, ., :).
    expect(resolveOpenCodeModelSelector('openai/gpt-6.1-sol', 'custom_tier-2.5:deep')).toEqual({
      ok: true,
      value: {
        baseModel: 'openai/gpt-6.1-sol',
        variant: 'custom_tier-2.5:deep',
        composedSelector: 'openai/gpt-6.1-sol#custom_tier-2.5:deep',
      },
    })
    expect(parseOpenCodeVariantToken('  custom-v1_2.3:pro  ')).toEqual({
      ok: true,
      variant: 'custom-v1_2.3:pro',
    })

    // Reject malformed # selectors, invalid variant chars, blank effective model + non-default variant, and > MAX_AGENT_MODEL_LENGTH.
    expect(resolveOpenCodeModelSelector('#high', '')).toMatchObject({ ok: false, field: 'model' })
    expect(resolveOpenCodeModelSelector('openai/gpt-5#', '')).toMatchObject({ ok: false, field: 'model' })
    expect(resolveOpenCodeModelSelector('openai/gpt-5#a#b', '')).toMatchObject({ ok: false, field: 'model' })
    expect(resolveOpenCodeModelSelector('openai/gpt-5 #high', '')).toMatchObject({ ok: false, field: 'model' })
    expect(resolveOpenCodeModelSelector('openai/gpt-5# high', '')).toMatchObject({ ok: false, field: 'model' })
    expect(resolveOpenCodeModelSelector('openai/gpt-5#bad space', '')).toMatchObject({ ok: false, field: 'model' })
    expect(resolveOpenCodeModelSelector('openai/gpt-5', 'bad space')).toMatchObject({
      ok: false,
      field: 'reasoningEffort',
    })
    expect(resolveOpenCodeModelSelector('openai/gpt-5', 'high#extra')).toMatchObject({
      ok: false,
      field: 'reasoningEffort',
    })
    expect(resolveOpenCodeModelSelector('openai/gpt-5', 'high\nlow')).toMatchObject({
      ok: false,
      field: 'reasoningEffort',
    })
    expect(resolveOpenCodeModelSelector('openai/gpt-5', 'high/low')).toMatchObject({
      ok: false,
      field: 'reasoningEffort',
    })
    expect(resolveOpenCodeModelSelector('', 'high')).toMatchObject({
      ok: false,
      field: 'reasoningEffort',
    })

    // Composed length enforcement at MAX_AGENT_MODEL_LENGTH (200).
    const base195 = `p/${'a'.repeat(193)}`
    expect(base195.length).toBe(195)
    expect(resolveOpenCodeModelSelector(base195, 'high')).toMatchObject({ ok: true })
    expect(resolveOpenCodeModelSelector(base195, 'xhigh')).toMatchObject({
      ok: false,
      field: 'reasoningEffort',
    })
    expect(resolveOpenCodeModelSelector(`${base195}#xhigh`, '')).toMatchObject({
      ok: false,
      field: 'model',
    })
    expect(MAX_AGENT_MODEL_LENGTH).toBe(200)

    // validateAgentLaunchOverrides uses the shared helper for OpenCode and accepts custom tokens.
    expect(validateAgentLaunchOverrides('opencode', { model: 'openai/gpt-5#low', reasoningEffort: 'custom_1:a-b.c' })).toEqual({
      ok: true,
      value: { model: 'openai/gpt-5', reasoningEffort: 'custom_1:a-b.c' },
    })
    expect(validateAgentLaunchOverrides('opencode', { model: 'openai/gpt-5#high' })).toEqual({
      ok: true,
      value: { model: 'openai/gpt-5', reasoningEffort: 'high' },
    })
    expect(validateAgentLaunchOverrides('opencode', { model: 'openai/gpt-5#high', reasoningEffort: 'default' })).toEqual({
      ok: true,
      value: { model: 'openai/gpt-5', reasoningEffort: '' },
    })
    expect(validateAgentLaunchOverrides('opencode', { model: '', reasoningEffort: 'high' })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    })
    expect(validateAgentLaunchOverrides('opencode', { model: 'openai/gpt-5#' })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    })
  })

  it('composes OPENCODE_CONFIG_CONTENT via the shared helper across agentStatusArgs, launch, resume, quoting, and win32 prompt-file', () => {
    const opencode = AGENTS.find((agent) => agent.id === 'opencode')!

    // No variant -> compact config without agents block.
    expect(buildOpenCodeConfigObject({ model: 'anthropic/claude-sonnet-4-5' })).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
    })
    expect(buildOpenCodeConfigObject({ model: 'anthropic/claude-sonnet-4-5#default' })).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
    })
    expect(buildOpenCodeConfigObject({ model: 'anthropic/claude-sonnet-4-5#high', reasoningEffort: 'DEFAULT' })).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
    })

    // Base model + separate variant -> root base model + agents.build.model.
    expect(
      buildOpenCodeConfigObject({
        plugins: ['/path/to/plugin'],
        model: 'openai/gpt-6.1-sol',
        reasoningEffort: 'high',
        instructionsFile: '/tmp/sys.md',
        skillsDir: '/tmp/skills',
      }),
    ).toEqual({
      plugins: ['/path/to/plugin'],
      model: 'openai/gpt-6.1-sol',
      agents: { build: { model: 'openai/gpt-6.1-sol#high' } },
      instructions: ['/tmp/sys.md'],
      skills: { paths: ['/tmp/skills'] },
    })

    // Embedded #variant directly in model applies via agents.build.model.
    expect(agentCommand(opencode, 'Fix it', [], { model: 'openai/gpt-6.1-sol#high' })).toBe(
      `OPENCODE_CONFIG_CONTENT='{"model":"openai/gpt-6.1-sol","agents":{"build":{"model":"openai/gpt-6.1-sol#high"}}}' opencode --standalone --prompt 'Fix it'`,
    )

    // Explicit separate variant overrides embedded #variant (never double-appends).
    expect(
      agentCommand(opencode, 'Fix it', [], { model: 'openai/gpt-6.1-sol#low', reasoningEffort: 'xhigh' }),
    ).toBe(
      `OPENCODE_CONFIG_CONTENT='{"model":"openai/gpt-6.1-sol","agents":{"build":{"model":"openai/gpt-6.1-sol#xhigh"}}}' opencode --standalone --prompt 'Fix it'`,
    )

    // Explicit default clears embedded #variant and restores compact model-only config.
    expect(
      agentCommand(opencode, 'Fix it', [], { model: 'openai/gpt-6.1-sol#high', reasoningEffort: 'default' }),
    ).toBe(
      `OPENCODE_CONFIG_CONTENT='{"model":"openai/gpt-6.1-sol"}' opencode --standalone --prompt 'Fix it'`,
    )

    // Single OPENCODE_CONFIG_CONTENT on buildSessionCommand & buildResumeSessionCommand with status hooks + instructions + skills.
    const startWithHooks = buildSessionCommand(
      { task: 'Ship feature', agent: 'opencode', command: '', setup: '' },
      "/Users/o'reilly/App Support/opencode-status",
      {
        model: 'openai/gpt-6.1-sol#low',
        reasoningEffort: 'custom_tier-2.5:deep',
        systemPromptFile: "/tmp/o'reilly/prompt.md",
        skillsDir: '/tmp/my skills',
      },
    )
    expect(startWithHooks.match(/OPENCODE_CONFIG_CONTENT=/g)).toHaveLength(1)
    expect(startWithHooks.match(/--standalone/g)).toHaveLength(1)
    // Verify real POSIX shell parses the quoted OPENCODE_CONFIG_CONTENT JSON cleanly.
    const parsedStartEnv = JSON.parse(
      execFileSync('/bin/sh', ['-c', `${startWithHooks.split(' opencode ')[0]} /bin/sh -c 'printf %s "$OPENCODE_CONFIG_CONTENT"'`], {
        encoding: 'utf8',
      }),
    )
    expect(parsedStartEnv).toEqual({
      plugins: ["/Users/o'reilly/App Support/opencode-status"],
      model: 'openai/gpt-6.1-sol',
      agents: { build: { model: 'openai/gpt-6.1-sol#custom_tier-2.5:deep' } },
      instructions: ["/tmp/o'reilly/prompt.md"],
      skills: { paths: ['/tmp/my skills'] },
    })

    const resumeWithHooks = buildResumeSessionCommand('opencode', 'ses_42', '/tmp/status', {
      model: 'openai/gpt-6.1-sol',
      reasoningEffort: 'high',
      systemPromptFile: '/tmp/prompt.md',
      skillsDir: '/tmp/skills',
    })!
    expect(resumeWithHooks.match(/OPENCODE_CONFIG_CONTENT=/g)).toHaveLength(1)
    expect(resumeWithHooks.match(/--standalone/g)).toHaveLength(1)
    expect(resumeWithHooks).toContain('"model":"openai/gpt-6.1-sol"')
    expect(resumeWithHooks).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#high"}}')
    expect(resumeWithHooks).toContain('"instructions":["/tmp/prompt.md"]')
    expect(resumeWithHooks).toContain('"skills":{"paths":["/tmp/skills"]}')
    expect(resumeWithHooks).toContain("--session 'ses_42'")

    // Resume without status hooks also emits OPENCODE_CONFIG_CONTENT with agents.build.model.
    const resumeNoHooks = agentResumeCommand(opencode, 'ses_42', [], {
      model: 'openai/gpt-6.1-sol',
      reasoningEffort: 'thinking',
    })
    expect(resumeNoHooks).toBe(
      `OPENCODE_CONFIG_CONTENT='{"model":"openai/gpt-6.1-sol","agents":{"build":{"model":"openai/gpt-6.1-sol#thinking"}}}' opencode --standalone --session 'ses_42'`,
    )

    // Existing win32 prompt-file/path quoting behavior remains intact when OpenCode variant is set.
    const winCmd = buildSessionCommand(
      {
        task: 'Multi-line\nprompt',
        agent: 'opencode',
        command: '',
        setup: '',
        promptFile: "C:\\Users\\o'reilly\\prompt.txt",
      },
      undefined,
      {
        platform: 'win32',
        model: 'openai/gpt-6.1-sol',
        reasoningEffort: 'high',
      },
    )
    expect(winCmd).toContain(`"agents":{"build":{"model":"openai/gpt-6.1-sol#high"}}`)
    expect(winCmd).toContain(`--prompt (Get-Content -Raw -Encoding UTF8 'C:\\Users\\o''reilly\\prompt.txt')`)
    expect(OPENCODE_REASONING_SUGGESTIONS.length).toBe(8)
  })
})
