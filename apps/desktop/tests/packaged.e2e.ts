import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { _electron } from 'playwright-core'
import { promisify } from 'node:util'
import type { AppInfo, UpdateState } from '../src/shared/types'
import { expect, test } from 'vitest'
import { releaseDataFolder, standInAgentModel, waitFor } from './harness'
import { clearAgentStatusEnv } from './agentStatusEnv'

const run = promisify(execFile)

// The packaged app, as `pnpm --filter opengit package` builds it on this machine.
const packaged = path.resolve(import.meta.dirname, '../release/mac-arm64/opengit.app/Contents/MacOS/opengit')

test.skipIf(!existsSync(packaged))('the packaged app starts and can use git', { timeout: 120_000 }, async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-packaged-'))
  const env: Record<string, string> = {
    ...process.env,
    OPENGIT_USER_DATA_DIR: userDataDir,
    OPENGIT_MOCK_KEYCHAIN: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
  if (process.env.OPENGIT_E2E_SHOW !== '1') env.OPENGIT_HIDDEN_WINDOW = '1'
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENGIT_ORIGINAL_GIT_CONFIG_GLOBAL
  delete env.GIT_CONFIG_SYSTEM
  delete env.GIT_CONFIG_PARAMETERS
  clearAgentStatusEnv(env)
  const app = await _electron.launch({ executablePath: packaged, env })
  try {
    const page = await app.firstWindow()
    if (!page) throw new Error('The packaged app opened no window')
    await page.getByTestId('welcome-view').waitFor()

    // Launched like from Finder, without a terminal's PATH: git must still be found.
    const info = await page.evaluate(() => window.opengit.invoke<AppInfo>('app.getInfo', []))
    if (!info.ok) throw new Error(info.error.message)
    expect(info.value.git).toMatch(/^git version \d+\.\d+\.\d+/)
    expect(info.value.gitPath).not.toBe('git')
    // A build from an untagged commit, which local builds are, shows the commit next to the version.
    expect(info.value.version).toMatch(/^0\.1\.0( \([0-9a-f]{7,}(-dirty)?\))?$/)

    const updateState = await page.evaluate(() => window.opengit.invoke<UpdateState>('app.getUpdateState', []))
    expect(updateState).toEqual({
      ok: true,
      value: { status: 'disabled', autoUpdate: true, receiveReleaseCandidates: false, disabledReason: 'env' },
    })

    // The built-in terminal needs native code, which is loaded from outside the app's archive.
    const folder = await mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-packaged-terminal-'))
    try {
      const terminal = await page.evaluate(async (dir: string) => {
        const opened = await window.opengit.invoke<{ id: string; shell: string; pid: number }>('terminal.open', [dir, { cols: 80, rows: 24 }])
        if (!opened.ok) return { error: opened.error.message, output: '' }
        let output = ''
        const stop = window.opengit.on('terminal:data', ({ data }) => {
          output += data
        })
        window.opengit.invoke('terminal.write', [opened.value.id, 'echo packaged-$((6 * 7))\r'])
        // Only the shell's answer has the sum worked out, not the command as it was typed.
        const deadline = Date.now() + 15_000
        while (!output.includes('packaged-42') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
        stop()
        window.opengit.invoke('terminal.close', [opened.value.id])
        return { error: '', output, shell: opened.value.shell }
      }, folder)
      expect(terminal.error).toBe('')
      expect(terminal.output).toContain('packaged-42')
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  } finally {
    await app.close()
    await rm(userDataDir, { recursive: true, force: true })
  }
})

test.skipIf(!existsSync(packaged))('agent chat runs in the packaged app with app-managed config', { timeout: 120_000 }, async () => {
  const model = await standInAgentModel()
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-packaged-'))
  const folder = await mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-packaged-chat-'))
  const env: Record<string, string> = {
    ...process.env,
    OPENGIT_USER_DATA_DIR: userDataDir,
    OPENGIT_MOCK_KEYCHAIN: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
  if (process.env.OPENGIT_E2E_SHOW !== '1') env.OPENGIT_HIDDEN_WINDOW = '1'
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENGIT_ORIGINAL_GIT_CONFIG_GLOBAL
  delete env.GIT_CONFIG_SYSTEM
  delete env.GIT_CONFIG_PARAMETERS
  clearAgentStatusEnv(env)
  const app = await _electron.launch({ executablePath: packaged, env })
  try {
    const page = await app.firstWindow()
    if (!page) throw new Error('The packaged app opened no window')
    await page.getByTestId('welcome-view').waitFor()
    const result = await page.evaluate(async ({ dir, url }: { dir: string; url: string }) => {
      await window.opengit.invoke('app.updateSettings', [
        {
          ai: {
            providers: [
              {
                id: 'standin',
                name: 'Stand-in',
                kind: 'custom',
                enabled: true,
                api: 'openai-completions',
                baseUrl: url,
                apiKey: 'stand-in-key',
                models: [{ id: 'stand-in', name: 'Stand-in', images: true }],
              },
            ],
            defaultModel: { provider: 'standin', id: 'stand-in' },
            chatModel: null,
          },
        },
      ])
      const opened = await window.opengit.invoke<{ model: { id: string } | null }>('chat.open', [dir])
      if (!opened.ok) return { error: opened.error.message, text: '', tool: '' }
      let text = ''
      let tool = ''
      const settled = new Promise<void>((resolve) => {
        const stop = window.opengit.on('chat:event', ({ event }) => {
          if (event.type === 'text') text += event.delta
          if (event.type === 'tool_end') tool = event.output
          if (event.type === 'approval') void window.opengit.invoke('chat.answer', [event.requestId, 'once'])
          if (event.type === 'settled') {
            stop()
            resolve()
          }
        })
      })
      const prompted = await window.opengit.invoke('chat.prompt', [dir, 'What does echo print?'])
      if (!prompted.ok) return { error: prompted.error.message, text, tool }
      await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 30_000))])
      return { error: '', text, tool, model: opened.value.model?.id }
    }, { dir: folder, url: model.url })
    expect(result).toMatchObject({ error: '', model: 'stand-in' })
    expect(result.tool).toContain('agent-was-here')
    expect(result.text).toContain('The command printed **agent-was-here**.')
  } finally {
    await app.close()
    await model.close()
    for (const dir of [userDataDir, folder]) await rm(dir, { recursive: true, force: true })
  }
})

/**
 * The packaged app started again in `profile`, as a switch of profiles does. A
 * process counts only when its command begins with exactly how the app is
 * started: the helper that starts it again carries that command on its own
 * command line for a moment first, and is not the app.
 */
async function restartedIn(profile: string): Promise<number[]> {
  const { stdout } = await run('ps', ['-axo', 'pid=,command='])
  return stdout
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((found): found is RegExpExecArray => found !== null && found[2].startsWith(`${packaged} --opengit-profile=${profile}`))
    .map((found) => Number(found[1]))
}

test.skipIf(!existsSync(packaged))('switching profiles restarts the packaged app in the other profile', { timeout: 120_000 }, async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-packaged-'))
  // A home and a global configuration of the test's own: the profile is about to say who git commits as.
  const home = await mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-packaged-home-'))
  const gitconfig = path.join(home, 'gitconfig')
  const env: Record<string, string> = {
    ...process.env,
    OPENGIT_USER_DATA_DIR: userDataDir,
    OPENGIT_MOCK_KEYCHAIN: '1',
    HOME: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
  if (process.env.OPENGIT_E2E_SHOW !== '1') env.OPENGIT_HIDDEN_WINDOW = '1'
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENGIT_ORIGINAL_GIT_CONFIG_GLOBAL
  delete env.GIT_CONFIG_SYSTEM
  delete env.GIT_CONFIG_PARAMETERS
  clearAgentStatusEnv(env)
  let restarted: number[] = []
  try {
    const app = await _electron.launch({ executablePath: packaged, env })
    try {
      const page = await app.firstWindow()
      if (!page) throw new Error('The packaged app opened no window')
      await page.getByTestId('welcome-view').waitFor()

      // A profile that keeps the global .gitconfig updated with who it commits as. Nothing is written while the app is not in it.
      await page.getByTestId('profile-button').click()
      await page.getByRole('menu').getByRole('menuitem', { name: 'New profile…' }).click()
      const form = page.getByRole('dialog')
      await form.getByLabel('Profile name').fill('Work')
      await form.getByLabel('Author name').fill('Ada Lovelace')
      await form.getByLabel('Email', { exact: true }).fill('ada@example.com')
      await form.getByLabel('Keep my .gitconfig updated with my profile info').check()
      await form.getByRole('button', { name: 'Create profile' }).click()
      await page.getByText('Profile "Work" created').waitFor()
      expect(await readFile(gitconfig, 'utf8').catch(() => '')).not.toContain('Ada Lovelace')

      // Chosen, with what it comes to said: the app quits.
      await page.getByTestId('profile-button').click()
      await page.getByRole('menu').getByRole('menuitem', { name: 'Work — Ada Lovelace <ada@example.com>' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Restart' }).click()
      await waitFor(() => page.isClosed(), (closed) => closed, 'the packaged app to quit for the switch')
    } finally {
      await app.close()
    }

    // And comes back as the same executable, with the profile named on its command line and nothing else needed.
    restarted = await waitFor(() => restartedIn('work'), (pids) => pids.length === 1, 'the packaged app to start again in the profile', 30_000)
    // In that profile, it does what that profile says: git's identity on this computer is the profile's.
    await waitFor(() => readFile(gitconfig, 'utf8').catch(() => ''), (text) => text.includes('Ada Lovelace') && text.includes('ada@example.com'), 'the restarted app to keep .gitconfig updated', 30_000)
    // In the profile's own folder, beside the default profile's.
    expect(existsSync(path.join(userDataDir, 'profiles', 'work'))).toBe(true)
  } finally {
    for (const pid of restarted) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        /* gone already */
      }
    }
    await waitFor(() => restartedIn('work'), (left) => left.length === 0, 'the restarted app to stop', 30_000)
    // Its helpers follow it within a moment: the folder is not taken from under them.
    await releaseDataFolder(path.join(userDataDir, 'profiles', 'work'))
    await rm(userDataDir, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})
