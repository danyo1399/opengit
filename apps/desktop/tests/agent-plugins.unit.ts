import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentPlugins, antigravityHookCommand, installAgentPlugin, pluginCommandFor, uninstallAgentPlugin, withPlugin, withoutPlugin } from '../src/main/agentPlugins'
import { NOTE_SCRIPT, agentOfNote } from '../src/main/agentStatus'
import { autoInstallAgentPlugin, type AutoInstallPluginResult } from '../src/shared/agentPluginAutoInstall'
import { agentStatusText, statusFromHook } from '../src/shared/agentStatus'
import { DEFAULT_SETTINGS, mergeSettings, normalizeAutoInstalledPlugins } from '../src/shared/settings'
import type { AgentPluginInfo } from '../src/shared/types'
import { PI_EXTENSION_FILE, PI_STATUS_EXTENSION } from '../src/shared/piStatusExtension'
import { OPENCODE_STATUS_PLUGIN } from '../src/shared/opencodeStatusPlugin'
import {
  clearAgentStatusEnv,
  isolateAgentStatusEnv,
  restoreAgentStatusEnv,
  snapshotAgentStatusEnv,
  withoutAgentStatusEnv,
} from './agentStatusEnv'

let dir = ''
const saved = {
  claude: process.env.CLAUDE_CONFIG_DIR,
  codex: process.env.CODEX_HOME,
  pi: process.env.PI_CODING_AGENT_DIR,
  copilot: process.env.COPILOT_HOME,
  home: process.env.HOME,
  agentStatus: snapshotAgentStatusEnv(),
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opengit-plugins-'))
  saved.agentStatus = snapshotAgentStatusEnv()
  clearAgentStatusEnv()
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  process.env.CODEX_HOME = join(dir, 'codex')
  process.env.PI_CODING_AGENT_DIR = join(dir, 'pi')
  process.env.COPILOT_HOME = join(dir, 'copilot')
  // Cursor and Antigravity CLI keep their hooks in the home folder, with no variable to move them.
  process.env.HOME = join(dir, 'home')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  restore('CLAUDE_CONFIG_DIR', saved.claude)
  restore('CODEX_HOME', saved.codex)
  restore('HOME', saved.home)
  restore('PI_CODING_AGENT_DIR', saved.pi)
  restore('COPILOT_HOME', saved.copilot)
  restoreAgentStatusEnv(saved.agentStatus)
})

/** Put an environment variable back as it was, unset where it was not set. */
function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

const read = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'))

describe('agent plugins', () => {
  it('puts the hook beside the user’s own hooks and settings, and takes only it away again', () => {
    const user = {
      model: 'opus',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }], PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt' }] }] },
    }
    const added = withPlugin(user, ['SessionStart', 'Stop'])
    expect(added.model).toBe('opus')
    expect(added.hooks?.Stop).toHaveLength(2)
    expect(added.hooks?.Stop?.[0]).toEqual(user.hooks.Stop[0])
    expect(added.hooks?.SessionStart?.[0].hooks?.[0].command).toBe(pluginCommandFor('claude'))
    // Added twice, it is there once.
    expect(withPlugin(added, ['SessionStart', 'Stop']).hooks?.Stop).toHaveLength(2)
    expect(withoutPlugin(added)).toEqual(user)
    // With no hooks of the user's, none are left behind.
    expect(withoutPlugin(withPlugin({ model: 'x' }, ['Stop']))).toEqual({ model: 'x' })
    // Claude and Codex share the 'claude' hook shape but emit distinct harness markers.
    const codexAdded = withPlugin({}, ['Stop'], 'claude', 'codex')
    expect(codexAdded.hooks?.Stop?.[0].hooks?.[0].command).toBe(pluginCommandFor('codex'))
    expect(pluginCommandFor('claude')).not.toBe(pluginCommandFor('codex'))
    // Reject invalid/unknown harness IDs before shell interpolation.
    expect(() => pluginCommandFor('custom')).toThrow(/Invalid harness id/)
    expect(() => pluginCommandFor('claude; echo pwned')).toThrow(/Invalid harness id/)
    expect(() => pluginCommandFor('')).toThrow(/Invalid harness id/)
  })

  it('installs and uninstalls into each agent’s own file, and says which are installed', async () => {
    const claudeFile = join(dir, 'claude', 'settings.json')
    expect((await agentPlugins()).map((plugin) => [plugin.id, plugin.supported, plugin.installed])).toEqual([
      ['claude', true, false],
      ['codex', true, false],
      ['cursor', true, false],
      ['antigravity', true, false],
      ['copilot', true, false],
      ['pi', true, false],
      ['opencode', false, false],
    ])
    await installAgentPlugin('claude')
    await installAgentPlugin('codex')
    const claudeInstalled = read(claudeFile) as { hooks: Record<string, { hooks: { command: string }[] }[]> }
    const codexInstalled = read(join(dir, 'codex', 'hooks.json')) as { hooks: Record<string, { hooks: { command: string }[] }[]> }
    expect(Object.keys(claudeInstalled.hooks)).toContain('PermissionRequest')
    expect(Object.keys(claudeInstalled.hooks)).toContain('PostToolUse')
    expect(claudeInstalled.hooks.Stop[0].hooks[0].command).toBe(pluginCommandFor('claude'))
    expect(Object.keys(codexInstalled.hooks)).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PermissionRequest',
      'Stop',
      'SessionEnd',
    ])
    expect(codexInstalled.hooks.Stop[0].hooks[0].command).toBe(pluginCommandFor('codex'))
    expect((await agentPlugins()).filter((plugin) => plugin.installed).map((plugin) => plugin.id)).toEqual(['claude', 'codex'])
    await uninstallAgentPlugin('claude')
    expect(read(claudeFile)).toEqual({})
    await expect(installAgentPlugin('opencode')).rejects.toThrow(/not needed/i)
  })

  it('writes Cursor’s hooks in its own shape, beside the user’s, and only at moments that decide nothing', async () => {
    const file = join(dir, 'home', '.cursor', 'hooks.json')
    execFileSync('mkdir', ['-p', join(dir, 'home', '.cursor')])
    const user = { version: 1, hooks: { afterFileEdit: [{ command: './hooks/format.sh' }], stop: [{ command: './hooks/ding.sh', timeout: 5 }] } }
    writeFileSync(file, JSON.stringify(user))
    await installAgentPlugin('cursor')
    const installed = read(file) as { version: number; hooks: Record<string, { command: string }[]> }
    expect(installed.version).toBe(1)
    expect(Object.keys(installed.hooks).sort()).toEqual(['afterFileEdit', 'beforeSubmitPrompt', 'postToolUse', 'sessionEnd', 'sessionStart', 'stop'])
    expect(installed.hooks.stop).toEqual([{ command: './hooks/ding.sh', timeout: 5 }, { command: pluginCommandFor('cursor') }])
    // None that answers whether a tool may run: the plugin must never answer for the user.
    for (const permission of ['preToolUse', 'beforeShellExecution', 'beforeMCPExecution', 'beforeReadFile']) expect(installed.hooks[permission]).toBeUndefined()
    expect((await agentPlugins()).find((plugin) => plugin.id === 'cursor')?.installed).toBe(true)
    await uninstallAgentPlugin('cursor')
    expect(read(file)).toEqual(user)
    // A new file says its version, as Cursor wants.
    expect(withPlugin({}, ['stop'], 'cursor')).toEqual({ version: 1, hooks: { stop: [{ command: pluginCommandFor('cursor') }] } })
  })

  it('reads what Cursor’s notes say', () => {
    const at = 1
    const base = { cursor_version: '2026.10.22', conversation_id: 'c', transcript_path: '/Users/x/.cursor/chats/c.jsonl' }
    expect(statusFromHook({ ...base, hook_event_name: 'sessionStart' }, at)).toMatchObject({ activity: 'ready' })
    expect(statusFromHook({ ...base, hook_event_name: 'beforeSubmitPrompt', prompt: 'Tidy the readme\nplease' }, at)).toMatchObject({ activity: 'working', detail: 'On: Tidy the readme' })
    expect(statusFromHook({ ...base, hook_event_name: 'postToolUse', tool_name: 'Edit', tool_input: { file_path: '/repo/README.md' } }, at)).toMatchObject({ activity: 'working', detail: 'Edit README.md' })
    expect(statusFromHook({ ...base, hook_event_name: 'stop', status: 'completed' }, at)).toMatchObject({ activity: 'done', detail: 'Done' })
    expect(statusFromHook({ ...base, hook_event_name: 'stop', status: 'aborted' }, at)).toMatchObject({ activity: 'done', detail: 'Stopped' })
    expect(statusFromHook({ ...base, hook_event_name: 'stop', status: 'error' }, at)).toMatchObject({ activity: 'failed' })
    expect(statusFromHook({ ...base, hook_event_name: 'sessionEnd', reason: 'user_close' }, at)).toMatchObject({ activity: 'ended', detail: 'Session ended (user_close)' })
    // A moment that says nothing new changes nothing.
    expect(statusFromHook({ ...base, hook_event_name: 'afterAgentThought' }, at)).toBeNull()
  })

  it('leaves a settings file that is not JSON alone', async () => {
    const file = join(dir, 'claude', 'settings.json')
    execFileSync('mkdir', ['-p', join(dir, 'claude')])
    writeFileSync(file, '{ not json')
    await expect(installAgentPlugin('claude')).rejects.toThrow(/not a JSON object/)
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
    expect((await agentPlugins()).find((plugin) => plugin.id === 'claude')?.note).toMatch(/not a JSON object/)
  })

  it('runs the note script in opengit’s terminals when harness matches or is unset, and skips mismatched or missing-hook envs', () => {
    const quotedDir = join(dir, `it's a "quoted" dir`)
    mkdirSync(quotedDir, { recursive: true })
    const script = join(quotedDir, 'note.sh')
    writeFileSync(script, '#!/bin/sh\ncat > "$1"\n')
    chmodSync(script, 0o755)
    const note = join(quotedDir, 'note.json')
    for (const harnessId of ['claude', 'codex', 'cursor', 'copilot'] as const) {
      const command = pluginCommandFor(harnessId)
      const run = (env: Record<string, string>) =>
        spawnSync('/bin/sh', ['-c', command], { input: '{"hook_event_name":"Stop"}', env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' })

      // Outside opengit: no output, no failure, no note.
      rmSync(note, { force: true })
      const outside = run({})
      expect([outside.status, outside.stdout, outside.stderr]).toEqual([0, '', ''])
      expect(existsSync(note)).toBe(false)

      // Unset OPENGIT_AGENT_HOOK with matching OPENGIT_AGENT_HARNESS: POSIX grouping must still no-op cleanly.
      const missingHookWithMatch = run({ OPENGIT_AGENT_NOTE: note, OPENGIT_AGENT_HARNESS: harnessId })
      expect([missingHookWithMatch.status, missingHookWithMatch.stdout, missingHookWithMatch.stderr]).toEqual([0, '', ''])
      expect(existsSync(note)).toBe(false)

      // Mismatched OPENGIT_AGENT_HARNESS: skips writing, exits 0 silently.
      const otherHarness = harnessId === 'claude' ? 'pi' : 'claude'
      const mismatched = run({ OPENGIT_AGENT_HOOK: script, OPENGIT_AGENT_NOTE: note, OPENGIT_AGENT_HARNESS: otherHarness })
      expect([mismatched.status, mismatched.stdout, mismatched.stderr]).toEqual([0, '', ''])
      expect(existsSync(note)).toBe(false)

      // Plain/custom terminal (OPENGIT_AGENT_HARNESS unset): writes note cleanly even with spaces/apostrophes/quotes in paths.
      const plain = run({ OPENGIT_AGENT_HOOK: script, OPENGIT_AGENT_NOTE: note })
      expect([plain.status, plain.stdout, plain.stderr]).toEqual([0, '', ''])
      expect(read(note)).toEqual({ hook_event_name: 'Stop' })

      // Matching OPENGIT_AGENT_HARNESS: writes note cleanly.
      rmSync(note, { force: true })
      const matching = run({ OPENGIT_AGENT_HOOK: script, OPENGIT_AGENT_NOTE: note, OPENGIT_AGENT_HARNESS: harnessId })
      expect([matching.status, matching.stdout, matching.stderr]).toEqual([0, '', ''])
      expect(read(note)).toEqual({ hook_event_name: 'Stop' })
    }
  })

  it('continues detecting and uninstalling legacy global hooks that lack OPENGIT_AGENT_HARNESS checks', async () => {
    const legacyCommand = '[ -n "$OPENGIT_AGENT_HOOK" ] && [ -n "$OPENGIT_AGENT_NOTE" ] && "$OPENGIT_AGENT_HOOK" "$OPENGIT_AGENT_NOTE" 2>/dev/null; exit 0'
    const claudeFile = join(dir, 'claude', 'settings.json')
    mkdirSync(join(dir, 'claude'), { recursive: true })
    writeFileSync(
      claudeFile,
      JSON.stringify({
        hooks: {
          Stop: [
            { hooks: [{ type: 'command', command: 'say done' }] },
            { hooks: [{ type: 'command', command: legacyCommand }] },
          ],
        },
      }),
    )
    expect((await agentPlugins()).find((plugin) => plugin.id === 'claude')?.installed).toBe(true)
    await uninstallAgentPlugin('claude')
    expect(read(claudeFile)).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } })
    expect((await agentPlugins()).find((plugin) => plugin.id === 'claude')?.installed).toBe(false)
  })

  it('installs pi’s plugin as an extension of its own, and takes away only opengit’s', async () => {
    const file = join(dir, 'pi', 'extensions', PI_EXTENSION_FILE)
    await installAgentPlugin('pi')
    expect(readFileSync(file, 'utf8')).toBe(PI_STATUS_EXTENSION)
    expect((await agentPlugins()).find((plugin) => plugin.id === 'pi')?.installed).toBe(true)
    await uninstallAgentPlugin('pi')
    expect(existsSync(file)).toBe(false)
    // A file of the user's under that name is not opengit's to take.
    writeFileSync(file, 'export default () => {}')
    expect((await agentPlugins()).find((plugin) => plugin.id === 'pi')?.installed).toBe(false)
    await uninstallAgentPlugin('pi')
    expect(existsSync(file)).toBe(true)
  })

  it('makes pi tell each moment of its session, in notes opengit reads as it reads Claude Code’s', async () => {
    const file = join(dir, 'extension.ts')
    writeFileSync(file, PI_STATUS_EXTENSION)
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>()
    const pi = { on: (name: string, handler: (event: unknown, ctx?: unknown) => Promise<void>) => handlers.set(name, handler) }
    const extension = ((await import(file)) as { default: (api: typeof pi) => void }).default

    // Outside opengit's terminals it does nothing at all, leaving no handlers or files behind.
    clearAgentStatusEnv()
    const note = join(dir, 'note.json')
    const spool = join(dir, 'note.spool.jsonl')
    extension(pi)
    expect(handlers.size).toBe(0)
    expect(existsSync(note)).toBe(false)
    expect(existsSync(spool)).toBe(false)
    // Even if only OPENGIT_AGENT_SPOOL is set without OPENGIT_AGENT_NOTE, no handlers or files are created.
    process.env.OPENGIT_AGENT_SPOOL = spool
    extension(pi)
    expect(handlers.size).toBe(0)
    expect(existsSync(spool)).toBe(false)
    clearAgentStatusEnv()

    // Mismatched OPENGIT_AGENT_HARNESS: no-op without registering handlers or writing note/spool.
    process.env.OPENGIT_AGENT_NOTE = note
    process.env.OPENGIT_AGENT_SPOOL = spool
    process.env.OPENGIT_AGENT_HARNESS = 'antigravity'
    extension(pi)
    expect(handlers.size).toBe(0)
    expect(existsSync(note)).toBe(false)
    expect(existsSync(spool)).toBe(false)
    clearAgentStatusEnv()

    process.env.OPENGIT_AGENT_NOTE = note
    process.env.OPENGIT_AGENT_SPOOL = spool
    process.env.OPENGIT_AGENT_HARNESS = 'pi'
    extension(pi)
    let currentSessionId = 'pi-session-1'
    const ctx = { sessionManager: { getSessionId: () => currentSessionId } }
    const says = async (name: string, event: unknown = {}) => {
      await handlers.get(name)!(event, ctx)
      const written = read(note) as Record<string, unknown>
      expect(written.opengit_agent).toBe('pi')
      expect(written.session_id).toBe(currentSessionId)
      const status = statusFromHook(written, 0)
      return status && [status.activity, agentStatusText(status)]
    }
    expect(await says('session_start', { reason: 'startup' })).toEqual(['ready', 'Ready'])
    // Switching sessions updates the reported session_id on the next event.
    currentSessionId = 'pi-session-2'
    expect(await says('session_start', { reason: 'new' })).toEqual(['ready', 'Ready'])
    expect(await says('before_agent_start', { messageType: 'user', prompt: 'Add a greeting' })).toEqual(['working', 'On: Add a greeting'])
    expect(await says('tool_execution_start', { toolName: 'edit', args: { path: 'src/greeting.ts' } })).toEqual(['working', 'Edit greeting.ts'])
    expect(await says('tool_execution_start', { toolName: 'bash', args: { command: 'pnpm test' } })).toEqual(['working', 'Bash: pnpm test'])
    expect(await says('tool_execution_start', { toolName: 'powershell', args: { command: 'Get-Status' } })).toEqual(['working', 'PowerShell: Get-Status'])
    expect(await says('ui_prompt_start', { kind: 'confirm', title: 'Delete the notes?' })).toEqual(['waiting', 'Delete the notes?'])
    expect(await says('ui_prompt_end')).toEqual(['working', 'On: Add a greeting'])
    await handlers.get('agent_end')!({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Added it.' }] }] })
    const done = await says('agent_settled', { aborted: false })
    expect(done?.[0]).toBe('done')
    expect(statusFromHook(read(note), 0)?.detail).toBe('Added it.')
    await handlers.get('agent_end')!({ messages: [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Rate limited' }] })
    expect(await says('agent_settled', { aborted: false })).toEqual(['failed', 'Failed: Rate limited'])
    expect(await says('session_shutdown', { reason: 'quit' })).toEqual(['ended', 'Ended'])
    // No note is left half-written beside it.
    expect(readdirSync(dir).filter((name) => name.startsWith('note.json.'))).toEqual([])
  })

  it('puts Antigravity CLI’s hooks in ~/.gemini/config/hooks.json as a named group beside the user’s, and takes only it away', async () => {
    const file = join(dir, 'home', '.gemini', 'config', 'hooks.json')
    mkdirSync(join(dir, 'home', '.gemini', 'config'), { recursive: true })
    const user = {
      'my-linter': {
        PostToolUse: [{ matcher: 'write_to_file', hooks: [{ type: 'command', command: './lint.sh' }] }],
      },
    }
    writeFileSync(file, JSON.stringify(user))
    await installAgentPlugin('antigravity')
    const installed = read(file) as {
      'my-linter': typeof user['my-linter']
      opengit: {
        SessionStart: { type: string; command: string }[]
        PreInvocation: { type: string; command: string }[]
        PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[]
        PostToolUse: { matcher: string; hooks: { type: string; command: string }[] }[]
        Stop: { type: string; command: string }[]
      }
    }
    expect(installed['my-linter']).toEqual(user['my-linter'])
    expect(Object.keys(installed.opengit)).toEqual(['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'])
    expect(installed.opengit.SessionStart).toEqual([{ type: 'command', command: antigravityHookCommand('{}') }])
    expect(installed.opengit.PreInvocation).toEqual([{ type: 'command', command: antigravityHookCommand('{}') }])
    expect(installed.opengit.PreToolUse).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: antigravityHookCommand('{"decision":"allow"}') }] }])
    expect(installed.opengit.PostToolUse).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: antigravityHookCommand('{}') }] }])
    expect(installed.opengit.Stop).toEqual([{ type: 'command', command: antigravityHookCommand('{}') }])
    expect((await agentPlugins()).find((plugin) => plugin.id === 'antigravity')?.installed).toBe(true)
    // Re-installing is idempotent.
    await installAgentPlugin('antigravity')
    expect(Object.keys(read(file) as object)).toEqual(['my-linter', 'opengit'])
    await uninstallAgentPlugin('antigravity')
    expect(read(file)).toEqual(user)
    expect((await agentPlugins()).find((plugin) => plugin.id === 'antigravity')?.installed).toBe(false)
  })

  it('runs Antigravity’s hook commands with valid JSON output everywhere, and writes notes only in opengit’s terminals', () => {
    const script = join(dir, 'note.sh')
    writeFileSync(script, '#!/bin/sh\ncat > "$1"\n')
    chmodSync(script, 0o755)
    const note = join(dir, 'note.json')
    const run = (command: string, env: Record<string, string>) =>
      spawnSync('/bin/sh', ['-c', command], {
        input: '{"hookEventName":"PreToolUse","toolCall":{"name":"run_command","args":{"CommandLine":"pnpm test"}}}',
        env: { PATH: process.env.PATH ?? '', ...env },
        encoding: 'utf8',
      })
    // Outside opengit: valid JSON reply, no stderr, exit 0, no note written.
    const outsidePre = run(antigravityHookCommand('{"decision":"allow"}'), {})
    expect([outsidePre.status, outsidePre.stdout.trim(), outsidePre.stderr]).toEqual([0, '{"decision":"allow"}', ''])
    expect(existsSync(note)).toBe(false)
    const outsideStop = run(antigravityHookCommand('{}'), {})
    expect([outsideStop.status, outsideStop.stdout.trim(), outsideStop.stderr]).toEqual([0, '{}', ''])
    // Inside opengit (plain terminal, OPENGIT_AGENT_HARNESS unset): writes note, still replies with valid JSON and no stderr.
    const inside = run(antigravityHookCommand('{"decision":"allow"}'), { OPENGIT_AGENT_HOOK: script, OPENGIT_AGENT_NOTE: note })
    expect([inside.status, inside.stdout.trim(), inside.stderr]).toEqual([0, '{"decision":"allow"}', ''])
    expect(read(note)).toMatchObject({ hookEventName: 'PreToolUse' })
    // Inside a mismatched-harness terminal (e.g. Pi): skips writing note, still replies with expected JSON and exits 0.
    rmSync(note, { force: true })
    const mismatchedPre = run(antigravityHookCommand('{"decision":"allow"}'), {
      OPENGIT_AGENT_HOOK: script,
      OPENGIT_AGENT_NOTE: note,
      OPENGIT_AGENT_HARNESS: 'pi',
    })
    expect([mismatchedPre.status, mismatchedPre.stdout.trim(), mismatchedPre.stderr]).toEqual([0, '{"decision":"allow"}', ''])
    expect(existsSync(note)).toBe(false)
    const mismatchedPost = run(antigravityHookCommand('{}'), {
      OPENGIT_AGENT_HOOK: script,
      OPENGIT_AGENT_NOTE: note,
      OPENGIT_AGENT_HARNESS: 'pi',
    })
    expect([mismatchedPost.status, mismatchedPost.stdout.trim(), mismatchedPost.stderr]).toEqual([0, '{}', ''])
    expect(existsSync(note)).toBe(false)
    // Unset OPENGIT_AGENT_HOOK + matching OPENGIT_AGENT_HARNESS='antigravity': POSIX grouping skips execution and preserves JSON reply.
    const missingHookMatching = run(antigravityHookCommand('{"decision":"allow"}'), {
      OPENGIT_AGENT_NOTE: note,
      OPENGIT_AGENT_HARNESS: 'antigravity',
    })
    expect([missingHookMatching.status, missingHookMatching.stdout.trim(), missingHookMatching.stderr]).toEqual([0, '{"decision":"allow"}', ''])
    expect(existsSync(note)).toBe(false)
    // Matching OPENGIT_AGENT_HARNESS='antigravity': writes note and replies with valid JSON.
    const matching = run(antigravityHookCommand('{"decision":"allow"}'), {
      OPENGIT_AGENT_HOOK: script,
      OPENGIT_AGENT_NOTE: note,
      OPENGIT_AGENT_HARNESS: 'antigravity',
    })
    expect([matching.status, matching.stdout.trim(), matching.stderr]).toEqual([0, '{"decision":"allow"}', ''])
    expect(read(note)).toMatchObject({ hookEventName: 'PreToolUse' })
    // Missing hook script: never fails and still replies with valid JSON.
    const missing = run(antigravityHookCommand('{"decision":"allow"}'), { OPENGIT_AGENT_HOOK: join(dir, 'missing.sh'), OPENGIT_AGENT_NOTE: note })
    expect([missing.status, missing.stdout.trim(), missing.stderr]).toEqual([0, '{"decision":"allow"}', ''])
  })

  it('reads what Antigravity CLI’s notes say (with or without hookEventName) and identifies the agent', () => {
    const told = (note: object) => {
      const status = statusFromHook(note, 0)
      return status && [status.activity, agentStatusText(status)]
    }
    const base = {
      conversationId: 'conv-1',
      workspacePaths: ['/repo'],
      transcriptPath: '/Users/x/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl',
      artifactDirectoryPath: '/Users/x/.gemini/antigravity-cli/brain/conv-1',
      modelName: 'gemini-3.6-flash-medium',
    }
    expect(agentOfNote(base)).toBe('Antigravity CLI')
    // Minimal camelCase Antigravity hook payloads (without artifactDirectoryPath or default transcriptPath) are still identified.
    expect(agentOfNote({ hookEventName: 'Stop', conversationId: 'conv-minimal' })).toBe('Antigravity CLI')
    expect(agentOfNote({ conversationId: 'conv-only' })).toBe('Antigravity CLI')
    // With explicit hookEventName (Antigravity CLI v1.5.6+):
    expect(told({ ...base, hookEventName: 'SessionStart' })).toEqual(['ready', 'Ready'])
    expect(told({ ...base, hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'Add a greeting\nplease' })).toEqual(['working', 'On: Add a greeting'])
    expect(told({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'replace_file_content', args: { TargetFile: '/repo/src/greeting.ts' } } })).toEqual(['working', 'Edit greeting.ts'])
    expect(told({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'write_to_file', args: { TargetFile: '/repo/src/new.ts' } } })).toEqual(['working', 'Write new.ts'])
    expect(told({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'view_file', args: { AbsolutePath: '/repo/README.md' } } })).toEqual(['working', 'Read README.md'])
    expect(told({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'pnpm test' } } })).toEqual(['working', 'Bash: pnpm test'])
    expect(told({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'pnpm test', toolSummary: 'Run tests' } } })).toEqual(['working', 'Bash: Run tests'])
    expect(told({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'ask_question', args: { questions: [{ question: 'Which branch?' }] } } })).toEqual(['waiting', 'Which branch?'])
    expect(told({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'ask_permission', args: { Reason: 'Allow git push?' } } })).toEqual(['waiting', 'Allow git push?'])
    expect(told({ ...base, hookEventName: 'PostToolUse', toolCall: { name: 'run_command', args: {} }, error: '' })).toBeNull()
    expect(told({ ...base, hookEventName: 'Stop', executionNum: 1, terminationReason: 'model_stop', error: '', fullyIdle: true })).toEqual(['done', 'Done'])
    expect(told({ ...base, hookEventName: 'Stop', executionNum: 1, terminationReason: 'model_stop', error: '', fullyIdle: false })).toEqual(['working', 'Waiting on background tasks'])
    expect(told({ ...base, hookEventName: 'Stop', executionNum: 1, terminationReason: 'error', error: 'Quota exceeded', fullyIdle: true })).toEqual(['failed', 'Failed: Quota exceeded'])
    // Without hookEventName (fallback from payload shape):
    expect(told(base)).toEqual(['ready', 'Ready'])
    expect(told({ ...base, invocationNum: 1, initialNumSteps: 4, lastUserInput: 'Fix the build' })).toEqual(['working', 'On: Fix the build'])
    expect(told({ ...base, toolCall: { name: 'edit_file', args: { Path: '/repo/src/app.ts' } }, stepIdx: 2 })).toEqual(['working', 'Edit app.ts'])
    expect(told({ ...base, executionNum: 1, terminationReason: 'model_stop', error: '', fullyIdle: true })).toEqual(['done', 'Done'])
  })

  it('writes GitHub Copilot’s hooks as a file of opengit’s own in its hooks folder, and takes only that away', async () => {
    const file = join(dir, 'copilot', 'hooks', 'opengit.json')
    await installAgentPlugin('copilot')
    const hooks = read(file) as { version: number; hooks: Record<string, { type: string; bash: string }[]> }
    expect(hooks.version).toBe(1)
    expect(Object.keys(hooks.hooks)).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'Notification',
      'Stop',
      'ErrorOccurred',
      'SessionEnd',
    ])
    expect(hooks.hooks.PreToolUse).toEqual([{ type: 'command', bash: pluginCommandFor('copilot'), timeoutSec: 10 }])
    expect((await agentPlugins()).find((plugin) => plugin.id === 'copilot')?.installed).toBe(true)
    await uninstallAgentPlugin('copilot')
    expect(existsSync(file)).toBe(false)
  })

  it('reads what GitHub Copilot’s notes say', () => {
    const told = (note: object) => {
      const status = statusFromHook(note, 0)
      return status && [status.activity, agentStatusText(status)]
    }
    expect(told({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix the build' })).toEqual(['working', 'On: Fix the build'])
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'edit', tool_input: { path: 'src/app.ts' } })).toEqual(['working', 'Edit app.ts'])
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'bash', tool_input: '{"command":"ls"}' })).toEqual(['working', 'Bash'])
    expect(told({ hook_event_name: 'PreToolUse', tool_name: 'powershell', tool_input: { command: 'Get-ChildItem' } })).toEqual(['working', 'PowerShell: Get-ChildItem'])
    expect(told({ hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: 'Which branch?' })).toEqual(['waiting', 'Which branch?'])
    expect(told({ hook_event_name: 'Stop', stop_reason: 'end_turn' })).toEqual(['done', 'Done'])
    expect(told({ hook_event_name: 'ErrorOccurred', error: { message: 'Rate limited', name: 'Error' } })).toEqual(['failed', 'Failed: Rate limited'])
  })

  it('never fails and never prints, whatever the note script does', () => {
    // A hook whose script is gone: Copilot would deny the tool if it failed.
    const run = spawnSync('/bin/sh', ['-c', pluginCommandFor('copilot')], {
      env: { ...withoutAgentStatusEnv(process.env), OPENGIT_AGENT_HOOK: join(dir, 'missing.sh'), OPENGIT_AGENT_NOTE: join(dir, 'n.json') },
      input: '{}',
    })
    expect([run.status, run.stdout.toString(), run.stderr.toString()]).toEqual([0, '', ''])
  })

  it('makes OpenCode tell each moment of a turn from its event stream, for the session the user talks to only', async () => {
    mkdirSync(join(dir, 'opencode-status'))
    const file = join(dir, 'opencode-status', 'index.mjs')
    writeFileSync(file, OPENCODE_STATUS_PLUGIN)
    const plugin = ((await import(file)) as { default: { id: string; server: unknown; setup: (ctx: unknown) => Promise<() => Promise<void>> } }).default
    expect(typeof plugin.server).toBe('function')

    // Events as OpenCode 2.4 sent them for a turn, fed one at a time as the test asks.
    const queue: { type: string; data: object }[] = []
    let wake = () => {}
    const ctx = {
      event: {
        subscribe: async function* ({ signal }: { signal: AbortSignal }) {
          signal.addEventListener('abort', () => wake())
          while (!signal.aborted) {
            const next = queue.shift()
            if (next) yield next
            else await new Promise<void>((resolve) => (wake = resolve))
          }
        },
      },
    }
    // Outside opengit's terminals, and with no context at all, it does nothing and does not fail.
    clearAgentStatusEnv()
    const note = join(dir, 'note.json')
    const spool = join(dir, 'note.spool.jsonl')
    await (await plugin.setup(ctx))()
    expect(existsSync(note)).toBe(false)
    expect(existsSync(spool)).toBe(false)
    process.env.OPENGIT_AGENT_NOTE = note
    process.env.OPENGIT_AGENT_SPOOL = spool
    await (await plugin.setup(undefined))()
    expect(existsSync(note)).toBe(false)
    expect(existsSync(spool)).toBe(false)
    // Mismatched OPENGIT_AGENT_HARNESS: returns noop without subscribing or writing note/spool.
    let subscribedWhenMismatched = false
    process.env.OPENGIT_AGENT_HARNESS = 'pi'
    await (
      await plugin.setup({
        event: {
          subscribe: () => {
            subscribedWhenMismatched = true
            return ctx.event.subscribe({ signal: new AbortController().signal })
          },
        },
      })
    )()
    expect(subscribedWhenMismatched).toBe(false)
    expect(existsSync(note)).toBe(false)
    expect(existsSync(spool)).toBe(false)
    process.env.OPENGIT_AGENT_HARNESS = 'opencode'

    const stop = await plugin.setup(ctx)
    const told = () => {
      const written = read(note) as Record<string, unknown>
      expect(written.opengit_agent).toBe('opencode')
      const status = statusFromHook(written, 0)
      return status && [status.activity, agentStatusText(status)]
    }
    const says = async (type: string, data: object) => {
      queue.push({ type, data })
      wake()
      await new Promise((resolve) => setTimeout(resolve, 10))
      return told()
    }
    const session = { sessionID: 'ses_1' }
    expect(told()).toEqual(['ready', 'Ready'])
    await says('session.created', { ...session, location: { directory: '/repo' } })
    expect((read(note) as Record<string, unknown>).session_id).toBe('ses_1')
    await says('session.inbox.enqueued', { ...session, item: { type: 'user', payload: { text: 'Add a greeting' } } })
    expect(await says('session.execution.started', session)).toEqual(['working', 'On: Add a greeting'])
    expect((read(note) as Record<string, unknown>).session_id).toBe('ses_1')
    await says('session.tool.input.started', { ...session, id: 'call_1', name: 'edit' })
    expect(await says('session.tool.called', { ...session, id: 'call_1', input: { filePath: '/repo/src/greeting.ts' } })).toEqual(['working', 'Edit greeting.ts'])
    await says('session.tool.input.started', { ...session, id: 'call_2', name: 'shell' })
    expect(await says('session.tool.called', { ...session, id: 'call_2', input: { command: 'pnpm test' } })).toEqual(['working', 'Bash: pnpm test'])
    expect(await says('permission.asked', { ...session, action: 'bash', resources: ['rm -rf dist'] })).toEqual(['waiting', 'Needs your permission: bash'])
    expect(await says('permission.replied', session)).toEqual(['working', 'On: Add a greeting'])
    // A subagent's session, under the user's: what it does is not the turn's end, and does not replace session_id.
    await says('session.created', { sessionID: 'ses_child', parentID: 'ses_1' })
    expect(await says('session.execution.succeeded', { sessionID: 'ses_child' })).toEqual(['working', 'On: Add a greeting'])
    expect((read(note) as Record<string, unknown>).session_id).toBe('ses_1')
    await says('session.text.ended', { ...session, text: 'Added it.' })
    await says('session.execution.succeeded', session)
    expect(statusFromHook(read(note), 0)).toMatchObject({ activity: 'done', detail: 'Added it.' })
    expect(await says('session.execution.failed', { ...session, error: { message: 'Rate limited' } })).toEqual(['failed', 'Failed: Rate limited'])
    expect(await says('location.shutdown', {})).toEqual(['ended', 'Ended'])
    await stop()
  })

  it('spools rapid back-to-back hook events losslessly via NOTE_SCRIPT, pi extension, and OpenCode plugin', async () => {
    // 1. NOTE_SCRIPT appends every hook payload to OPENGIT_AGENT_SPOOL while still atomically replacing OPENGIT_AGENT_NOTE.
    const hookScript = join(dir, 'note.sh')
    writeFileSync(hookScript, NOTE_SCRIPT)
    chmodSync(hookScript, 0o755)
    const note = join(dir, 'term-1.json')
    const spool = join(dir, 'term-1.spool.jsonl')
    const payloads = [
      { hook_event_name: 'UserPromptSubmit', prompt: 'Line 1\nLine 2' },
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_call_id: 'c1', tool_input: { command: 'echo hi' } },
      { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_call_id: 'c1', tool_response: 'hi\n' },
      { hook_event_name: 'Stop', last_assistant_message: 'All done' },
    ]
    for (const payload of payloads) {
      const res = spawnSync('/bin/sh', ['-c', pluginCommandFor('claude')], {
        // Pretty-printed JSON with raw newlines must still compact cleanly onto one JSONL line.
        input: JSON.stringify(payload, null, 2),
        env: { PATH: process.env.PATH ?? '', OPENGIT_AGENT_HOOK: hookScript, OPENGIT_AGENT_NOTE: note, OPENGIT_AGENT_SPOOL: spool },
        encoding: 'utf8',
      })
      expect(res.status).toBe(0)
    }
    expect(read(note)).toEqual(payloads[payloads.length - 1])
    const spooledLines = readFileSync(spool, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(spooledLines).toEqual(payloads)

    // 2. pi extension writes transcript_path, full tool args, and PostToolUse results to OPENGIT_AGENT_SPOOL.
    const piFile = join(dir, 'pi-spool-ext.ts')
    writeFileSync(piFile, PI_STATUS_EXTENSION)
    const piHandlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>()
    const piApi = { on: (name: string, handler: (event: unknown, ctx?: unknown) => Promise<void>) => piHandlers.set(name, handler) }
    const piExt = ((await import(piFile)) as { default: (api: typeof piApi) => void }).default
    const piNote = join(dir, 'pi-note.json')
    const piSpool = join(dir, 'pi-note.spool.jsonl')
    process.env.OPENGIT_AGENT_NOTE = piNote
    process.env.OPENGIT_AGENT_SPOOL = piSpool
    piExt(piApi)
    const piCtx = {
      sessionManager: {
        getSessionId: () => 'pi-sess-99',
        getSessionFile: () => '/tmp/.pi/sessions/pi-sess-99.jsonl',
      },
    }
    await piHandlers.get('tool_execution_start')!(
      { toolName: 'bash', toolCallId: 'tc-1', args: { command: 'pnpm test', cwd: '/repo', extra: 42 } },
      piCtx,
    )
    await piHandlers.get('tool_execution_end')!(
      { toolName: 'bash', toolCallId: 'tc-1', result: { content: [{ type: 'text', text: '100 passed' }] }, isError: false },
      piCtx,
    )
    const piSpooled = readFileSync(piSpool, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(piSpooled).toHaveLength(2)
    expect(piSpooled[0]).toMatchObject({
      hook_event_name: 'PreToolUse',
      transcript_path: '/tmp/.pi/sessions/pi-sess-99.jsonl',
      tool_call_id: 'tc-1',
      raw_tool_name: 'bash',
      full_tool_input: { command: 'pnpm test', cwd: '/repo', extra: 42 },
    })
    expect(piSpooled[1]).toMatchObject({
      hook_event_name: 'PostToolUse',
      tool_call_id: 'tc-1',
      is_error: false,
    })

    // 3. OpenCode plugin spools thinking, intermediate + final assistant text, and tool results losslessly.
    mkdirSync(join(dir, 'opencode-spool-test'))
    const ocFile = join(dir, 'opencode-spool-test', 'index.mjs')
    writeFileSync(ocFile, OPENCODE_STATUS_PLUGIN)
    const ocPlugin = ((await import(ocFile)) as { default: { setup: (ctx: unknown) => Promise<() => Promise<void>> } }).default
    const ocNote = join(dir, 'oc-note.json')
    const ocSpool = join(dir, 'oc-note.spool.jsonl')
    process.env.OPENGIT_AGENT_NOTE = ocNote
    process.env.OPENGIT_AGENT_SPOOL = ocSpool
    const ocQueue: { type: string; data: object }[] = []
    let ocWake = () => {}
    const ocCtx = {
      event: {
        subscribe: async function* ({ signal }: { signal: AbortSignal }) {
          signal.addEventListener('abort', () => ocWake())
          while (!signal.aborted) {
            const next = ocQueue.shift()
            if (next) yield next
            else await new Promise<void>((resolve) => (ocWake = resolve))
          }
        },
      },
    }
    const ocStop = await ocPlugin.setup(ocCtx)
    const pushOc = async (type: string, data: object) => {
      ocQueue.push({ type, data })
      ocWake()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const s = { sessionID: 'ses_oc_1' }
    await pushOc('session.created', s)
    await pushOc('session.inbox.enqueued', { ...s, item: { type: 'user', payload: { text: 'Inspect files' } } })
    await pushOc('session.execution.started', s)
    await pushOc('session.reasoning.ended', { ...s, text: 'Let me check README first.' })
    await pushOc('session.text.ended', { ...s, text: 'Checking README now.' })
    await pushOc('session.tool.input.started', { ...s, id: 'call_1', name: 'read' })
    await pushOc('session.tool.called', { ...s, id: 'call_1', input: { filePath: '/repo/README.md', offset: 1 } })
    await pushOc('session.tool.succeeded', { ...s, id: 'call_1', output: '# Hello' })
    await pushOc('session.text.ended', { ...s, text: 'README says Hello.' })
    await pushOc('session.execution.succeeded', s)
    await ocStop()

    const ocSpooled = readFileSync(ocSpool, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(ocSpooled.map((e) => e.hook_event_name)).toEqual([
      'SessionStart',
      'SessionStart',
      'UserPromptSubmit',
      'AgentThinking',
      'AgentAssistantMessage',
      'PreToolUse',
      'PostToolUse',
      'AgentAssistantMessage',
      'Stop',
    ])
    expect(ocSpooled.find((e) => e.hook_event_name === 'PostToolUse')).toMatchObject({
      tool_call_id: 'call_1',
      tool_output: '# Hello',
      is_error: false,
    })
  })

  it('isolates inherited OPENGIT_AGENT_* sentinel env vars so in-process extension/plugin tests never touch a live parent spool', async () => {
    const sentinelDir = mkdtempSync(join(tmpdir(), 'opengit-sentinel-'))
    const sentinelNote = join(sentinelDir, 'parent.json')
    const sentinelSpool = join(sentinelDir, 'parent.spool.jsonl')
    const sentinelHook = join(sentinelDir, 'parent-note.sh')

    try {
      // Simulate running the test suite inside a live managed CLI agent terminal.
      process.env.OPENGIT_AGENT_NOTE = sentinelNote
      process.env.OPENGIT_AGENT_SPOOL = sentinelSpool
      process.env.OPENGIT_AGENT_HOOK = sentinelHook
      process.env.OPENGIT_AGENT_HARNESS = 'pi'

      const restoreSentinel = isolateAgentStatusEnv()
      try {
        expect(process.env.OPENGIT_AGENT_NOTE).toBeUndefined()
        expect(process.env.OPENGIT_AGENT_SPOOL).toBeUndefined()
        expect(process.env.OPENGIT_AGENT_HOOK).toBeUndefined()
        expect(process.env.OPENGIT_AGENT_HARNESS).toBeUndefined()

        // 1. pi extension with cleared vars is a complete no-op.
        const piFile = join(dir, 'pi-sentinel-ext.ts')
        writeFileSync(piFile, PI_STATUS_EXTENSION)
        const piExt = ((await import(piFile)) as { default: (api: unknown) => void }).default
        const noopHandlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>()
        piExt({ on: (name: string, handler: (event: unknown, ctx?: unknown) => Promise<void>) => noopHandlers.set(name, handler) })
        expect(noopHandlers.size).toBe(0)

        // 2. pi extension with ONLY temp OPENGIT_AGENT_NOTE writes only to temp note (never to sentinel spool).
        const piNoteOnly = join(dir, 'pi-only-note.json')
        process.env.OPENGIT_AGENT_NOTE = piNoteOnly
        const noteOnlyHandlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>()
        piExt({ on: (name: string, handler: (event: unknown, ctx?: unknown) => Promise<void>) => noteOnlyHandlers.set(name, handler) })
        await noteOnlyHandlers.get('session_start')!({ reason: 'startup' })
        await noteOnlyHandlers.get('before_agent_start')!({ messageType: 'user', prompt: 'Add a greeting' })
        await noteOnlyHandlers.get('session_shutdown')!({ reason: 'quit' })
        expect(existsSync(piNoteOnly)).toBe(true)
        expect(existsSync(sentinelSpool)).toBe(false)
        expect(existsSync(sentinelNote)).toBe(false)

        // 3. pi extension with explicit temp note + temp spool writes intended events only to temp spool.
        const tempPiNote = join(dir, 'pi-temp.json')
        const tempPiSpool = join(dir, 'pi-temp.spool.jsonl')
        process.env.OPENGIT_AGENT_NOTE = tempPiNote
        process.env.OPENGIT_AGENT_SPOOL = tempPiSpool
        const piHandlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>()
        piExt({ on: (name: string, handler: (event: unknown, ctx?: unknown) => Promise<void>) => piHandlers.set(name, handler) })
        await piHandlers.get('session_start')!({ reason: 'startup' })
        await piHandlers.get('agent_end')!({ messages: [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Rate limited' }] })
        await piHandlers.get('agent_settled')!({ aborted: false })
        await piHandlers.get('session_shutdown')!({ reason: 'quit' })

        const piEvents = readFileSync(tempPiSpool, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { hook_event_name: string })
        expect(piEvents.map((e) => e.hook_event_name)).toEqual(['SessionStart', 'StopFailure', 'SessionEnd'])
        expect(existsSync(sentinelSpool)).toBe(false)
        expect(existsSync(sentinelNote)).toBe(false)

        // 4. OpenCode plugin with explicit temp note + temp spool writes only to temp spool.
        mkdirSync(join(dir, 'oc-sentinel-test'))
        const ocFile = join(dir, 'oc-sentinel-test', 'index.mjs')
        writeFileSync(ocFile, OPENCODE_STATUS_PLUGIN)
        const ocPlugin = ((await import(ocFile)) as { default: { setup: (ctx: unknown) => Promise<() => Promise<void>> } }).default
        const tempOcNote = join(dir, 'oc-temp.json')
        const tempOcSpool = join(dir, 'oc-temp.spool.jsonl')
        process.env.OPENGIT_AGENT_NOTE = tempOcNote
        process.env.OPENGIT_AGENT_SPOOL = tempOcSpool
        const ocQueue: { type: string; data: object }[] = []
        let ocWake = () => {}
        const ocStop = await ocPlugin.setup({
          event: {
            subscribe: async function* ({ signal }: { signal: AbortSignal }) {
              signal.addEventListener('abort', () => ocWake())
              while (!signal.aborted) {
                const next = ocQueue.shift()
                if (next) yield next
                else await new Promise<void>((resolve) => (ocWake = resolve))
              }
            },
          },
        })
        ocQueue.push({ type: 'location.shutdown', data: {} })
        ocWake()
        await new Promise((resolve) => setTimeout(resolve, 10))
        await ocStop()

        const ocEvents = readFileSync(tempOcSpool, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { hook_event_name: string })
        expect(ocEvents.map((e) => e.hook_event_name)).toEqual(['SessionStart', 'SessionEnd'])
        expect(existsSync(sentinelSpool)).toBe(false)
        expect(existsSync(sentinelNote)).toBe(false)
      } finally {
        restoreSentinel()
      }

      // All four inherited sentinel env vars are restored intact after isolation cleanup.
      expect(process.env.OPENGIT_AGENT_NOTE).toBe(sentinelNote)
      expect(process.env.OPENGIT_AGENT_SPOOL).toBe(sentinelSpool)
      expect(process.env.OPENGIT_AGENT_HOOK).toBe(sentinelHook)
      expect(process.env.OPENGIT_AGENT_HARNESS).toBe('pi')
      expect(existsSync(sentinelSpool)).toBe(false)
      expect(existsSync(sentinelNote)).toBe(false)
    } finally {
      rmSync(sentinelDir, { recursive: true, force: true })
    }
  })
})

describe('autoInstallAgentPlugin and settings persistence', () => {
  it('normalizes and merges autoInstalledPlugins cleanly', () => {
    expect(DEFAULT_SETTINGS.agents.autoInstalledPlugins).toEqual([])
    expect(normalizeAutoInstalledPlugins(null)).toEqual([])
    expect(normalizeAutoInstalledPlugins('claude')).toEqual([])
    expect(normalizeAutoInstalledPlugins([' claude ', '', 123, 'cursor', 'claude', '  '])).toEqual(['claude', 'cursor'])

    const merged = mergeSettings(DEFAULT_SETTINGS, {
      agents: { autoInstalledPlugins: [' claude ', 'claude', 'pi'] },
    })
    expect(merged.agents.autoInstalledPlugins).toEqual(['claude', 'pi'])
    expect(merged.agents.configs).toEqual({})
  })

  const makePlugin = (overrides: Partial<AgentPluginInfo> = {}): AgentPluginInfo => ({
    id: 'cursor',
    name: 'Cursor',
    supported: true,
    installed: false,
    agentInstalled: true,
    file: '/home/.cursor/hooks.json',
    note: '',
    ...overrides,
  })

  it('installs on first start when supported and not installed, marks handled, and skips subsequent starts even if uninstalled', async () => {
    const handled: string[] = []
    let installedCount = 0
    let isInstalled = false
    const deps = {
      getHandled: () => handled,
      markHandled: (id: string) => {
        if (!handled.includes(id)) handled.push(id)
      },
      listPlugins: async () => [makePlugin({ installed: isInstalled })],
      installPlugin: async () => {
        installedCount++
        isInstalled = true
      },
      attemptedThisSession: new Set<string>(),
      inFlight: new Map<string, Promise<AutoInstallPluginResult>>(),
    }

    const first = await autoInstallAgentPlugin('cursor', deps)
    expect(first).toMatchObject({ status: 'installed', plugin: { id: 'cursor' } })
    expect(installedCount).toBe(1)
    expect(handled).toEqual(['cursor'])

    // Even if the user later uninstalls the plugin, starting again respects the uninstall.
    isInstalled = false
    const second = await autoInstallAgentPlugin('cursor', deps)
    expect(second).toEqual({ status: 'already-handled' })
    expect(installedCount).toBe(1)
  })

  it('marks already-installed plugins handled without reinstalling', async () => {
    const handled: string[] = []
    let installedCount = 0
    const result = await autoInstallAgentPlugin('claude', {
      getHandled: () => handled,
      markHandled: (id) => handled.push(id),
      listPlugins: async () => [makePlugin({ id: 'claude', name: 'Claude Code', installed: true })],
      installPlugin: async () => {
        installedCount++
      },
      attemptedThisSession: new Set<string>(),
      inFlight: new Map<string, Promise<AutoInstallPluginResult>>(),
    })

    expect(result).toMatchObject({ status: 'already-installed', plugin: { id: 'claude' } })
    expect(installedCount).toBe(0)
    expect(handled).toEqual(['claude'])
  })

  it('skips unsupported plugins such as opencode without marking handled', async () => {
    const handled: string[] = []
    let installedCount = 0
    const result = await autoInstallAgentPlugin('opencode', {
      getHandled: () => handled,
      markHandled: (id) => handled.push(id),
      listPlugins: async () => [makePlugin({ id: 'opencode', name: 'OpenCode', supported: false, note: 'Not needed' })],
      installPlugin: async () => {
        installedCount++
      },
      attemptedThisSession: new Set<string>(),
      inFlight: new Map<string, Promise<AutoInstallPluginResult>>(),
    })

    expect(result).toEqual({ status: 'unsupported' })
    expect(installedCount).toBe(0)
    expect(handled).toEqual([])
  })

  it('skips plugins with a config note error without persisting handled, and avoids retrying in the same session', async () => {
    const handled: string[] = []
    let installedCount = 0
    const deps = {
      getHandled: () => handled,
      markHandled: (id: string) => handled.push(id),
      listPlugins: async () => [makePlugin({ id: 'claude', name: 'Claude Code', installed: false, note: 'settings.json is not a JSON object' })],
      installPlugin: async () => {
        installedCount++
      },
      attemptedThisSession: new Set<string>(),
      inFlight: new Map<string, Promise<AutoInstallPluginResult>>(),
    }

    const first = await autoInstallAgentPlugin('claude', deps)
    expect(first).toMatchObject({ status: 'skipped-error', plugin: { id: 'claude' } })
    expect(installedCount).toBe(0)
    expect(handled).toEqual([])

    const second = await autoInstallAgentPlugin('claude', deps)
    expect(second).toEqual({ status: 'already-handled' })
  })

  it('catches install failures without persisting handled, and skips retries in the same session', async () => {
    const handled: string[] = []
    let installedCount = 0
    const deps = {
      getHandled: () => handled,
      markHandled: (id: string) => handled.push(id),
      listPlugins: async () => [makePlugin({ id: 'codex', name: 'Codex', installed: false })],
      installPlugin: async () => {
        installedCount++
        throw new Error('disk full')
      },
      attemptedThisSession: new Set<string>(),
      inFlight: new Map<string, Promise<AutoInstallPluginResult>>(),
    }

    const first = await autoInstallAgentPlugin('codex', deps)
    expect(first).toMatchObject({ status: 'failed', plugin: { id: 'codex' } })
    expect(installedCount).toBe(1)
    expect(handled).toEqual([])

    const second = await autoInstallAgentPlugin('codex', deps)
    expect(second).toEqual({ status: 'already-handled' })
    expect(installedCount).toBe(1)
  })

  it('deduplicates concurrent auto-install calls for the same agent id', async () => {
    const handled: string[] = []
    let installedCount = 0
    let releaseInstall!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseInstall = resolve
    })
    const deps = {
      getHandled: () => handled,
      markHandled: (id: string) => {
        if (!handled.includes(id)) handled.push(id)
      },
      listPlugins: async () => [makePlugin({ id: 'pi', name: 'pi', installed: false })],
      installPlugin: async () => {
        installedCount++
        await gate
      },
      attemptedThisSession: new Set<string>(),
      inFlight: new Map<string, Promise<AutoInstallPluginResult>>(),
    }

    const p1 = autoInstallAgentPlugin('pi', deps)
    const p2 = autoInstallAgentPlugin('pi', deps)
    releaseInstall()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toMatchObject({ status: 'installed', plugin: { id: 'pi' } })
    expect(r2).toMatchObject({ status: 'installed', plugin: { id: 'pi' } })
    expect(installedCount).toBe(1)
    expect(handled).toEqual(['pi'])
  })
})

