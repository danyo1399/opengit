import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PLUGIN_COMMAND, agentPlugins, installAgentPlugin, uninstallAgentPlugin, withPlugin, withoutPlugin } from '../src/main/agentPlugins'
import { statusFromHook } from '../src/shared/agentStatus'

let dir = ''
const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME, home: process.env.HOME }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opengit-plugins-'))
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  process.env.CODEX_HOME = join(dir, 'codex')
  // Cursor keeps its hooks in the home folder, with no variable to move them.
  process.env.HOME = join(dir, 'home')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  process.env.CLAUDE_CONFIG_DIR = saved.claude
  process.env.CODEX_HOME = saved.codex
  process.env.HOME = saved.home
})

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
    expect(added.hooks?.SessionStart?.[0].hooks?.[0].command).toBe(PLUGIN_COMMAND)
    // Added twice, it is there once.
    expect(withPlugin(added, ['SessionStart', 'Stop']).hooks?.Stop).toHaveLength(2)
    expect(withoutPlugin(added)).toEqual(user)
    // With no hooks of the user's, none are left behind.
    expect(withoutPlugin(withPlugin({ model: 'x' }, ['Stop']))).toEqual({ model: 'x' })
  })

  it('installs and uninstalls into each agent’s own file, and says which are installed', async () => {
    const claudeFile = join(dir, 'claude', 'settings.json')
    expect((await agentPlugins()).map((plugin) => [plugin.id, plugin.supported, plugin.installed])).toEqual([
      ['claude', true, false],
      ['codex', true, false],
      ['cursor', true, false],
      ['opencode', false, false],
    ])
    await installAgentPlugin('claude')
    await installAgentPlugin('codex')
    expect(Object.keys((read(claudeFile) as { hooks: object }).hooks)).toContain('PermissionRequest')
    expect(Object.keys((read(join(dir, 'codex', 'hooks.json')) as { hooks: object }).hooks)).toEqual(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'])
    expect((await agentPlugins()).filter((plugin) => plugin.installed).map((plugin) => plugin.id)).toEqual(['claude', 'codex'])
    await uninstallAgentPlugin('claude')
    expect(read(claudeFile)).toEqual({})
    await expect(installAgentPlugin('opencode')).rejects.toThrow(/not available/i)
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
    expect(installed.hooks.stop).toEqual([{ command: './hooks/ding.sh', timeout: 5 }, { command: PLUGIN_COMMAND }])
    // None that answers whether a tool may run: the plugin must never answer for the user.
    for (const permission of ['preToolUse', 'beforeShellExecution', 'beforeMCPExecution', 'beforeReadFile']) expect(installed.hooks[permission]).toBeUndefined()
    expect((await agentPlugins()).find((plugin) => plugin.id === 'cursor')?.installed).toBe(true)
    await uninstallAgentPlugin('cursor')
    expect(read(file)).toEqual(user)
    // A new file says its version, as Cursor wants.
    expect(withPlugin({}, ['stop'], 'cursor')).toEqual({ version: 1, hooks: { stop: [{ command: PLUGIN_COMMAND }] } })
  })

  it('reads what Cursor’s notes say', () => {
    const at = 1
    const base = { cursor_version: '2026.10.22', conversation_id: 'c', transcript_path: '/Users/x/.cursor/chats/c.jsonl' }
    expect(statusFromHook({ ...base, hook_event_name: 'sessionStart' }, at)).toMatchObject({ activity: 'starting' })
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

  it('runs the note script in opengit’s terminals, and nothing anywhere else', () => {
    const script = join(dir, 'note.sh')
    writeFileSync(script, '#!/bin/sh\ncat > "$1"\n')
    chmodSync(script, 0o755)
    const note = join(dir, 'note.json')
    const run = (env: Record<string, string>) =>
      execFileSync('/bin/sh', ['-c', PLUGIN_COMMAND], { input: '{"hook_event_name":"Stop"}', env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' })
    // Outside opengit: no output, no failure, no note.
    expect(run({})).toBe('')
    expect(existsSync(note)).toBe(false)
    // In one of its terminals: the note is written, and still nothing is said.
    expect(run({ OPENGIT_AGENT_HOOK: script, OPENGIT_AGENT_NOTE: note })).toBe('')
    expect(read(note)).toEqual({ hook_event_name: 'Stop' })
  })
})
