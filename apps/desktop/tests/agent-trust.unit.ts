import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { trustAgentWorkspace } from '../src/main/agentTrust'

let dir = ''
const saved = {
  home: process.env.HOME,
  claude: process.env.CLAUDE_CONFIG_DIR,
  copilot: process.env.COPILOT_HOME,
  codex: process.env.CODEX_HOME,
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opengit-trust-'))
  process.env.HOME = join(dir, 'home')
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.COPILOT_HOME
  delete process.env.CODEX_HOME
  mkdirSync(process.env.HOME, { recursive: true })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  restore('HOME', saved.home)
  restore('CLAUDE_CONFIG_DIR', saved.claude)
  restore('COPILOT_HOME', saved.copilot)
  restore('CODEX_HOME', saved.codex)
})

describe('trustAgentWorkspace', () => {
  it('resolves symlinked workspace paths to both canonical and input paths', async () => {
    const realTarget = join(dir, 'real-worktree')
    const linkTarget = join(dir, 'link-worktree')
    mkdirSync(realTarget)
    symlinkSync(realTarget, linkTarget)

    const result = await trustAgentWorkspace('pi', linkTarget)
    expect(result.paths).toHaveLength(2)
    expect(result.paths[0]).not.toBe(linkTarget)
    expect(result.paths[1]).toBe(linkTarget)
  })

  it('pre-trusts Claude Code in ~/.claude.json and respects CLAUDE_CONFIG_DIR while preserving existing keys', async () => {
    const worktree = join(dir, 'worktree-claude')
    mkdirSync(worktree)
    const canonicalWorktree = realpathSync(worktree)

    // Uses ~/.claude.json when CLAUDE_CONFIG_DIR is unset.
    const homeClaude = join(process.env.HOME!, '.claude.json')
    writeFileSync(
      homeClaude,
      JSON.stringify({
        numStartups: 5,
        projects: {
          '/existing/repo': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] },
          [canonicalWorktree]: { customFlag: 'keep' },
        },
      }),
    )

    const result = await trustAgentWorkspace('claude', worktree)
    const canonical = result.paths[0]
    expect(canonical).toBe(canonicalWorktree)
    const updated = JSON.parse(readFileSync(homeClaude, 'utf8')) as {
      numStartups: number
      projects: Record<string, Record<string, unknown>>
    }
    expect(updated.numStartups).toBe(5)
    expect(updated.projects['/existing/repo']).toEqual({ hasTrustDialogAccepted: true, allowedTools: ['Bash'] })
    expect(updated.projects[canonical]).toEqual({ customFlag: 'keep', hasTrustDialogAccepted: true })

    // Idempotent on second call (does not rewrite unnecessarily).
    const beforeMtime = statSync(homeClaude).mtimeMs
    await new Promise((resolve) => setTimeout(resolve, 15))
    await trustAgentWorkspace('claude', worktree)
    expect(statSync(homeClaude).mtimeMs).toBe(beforeMtime)

    // Respects CLAUDE_CONFIG_DIR when set.
    const customDir = join(dir, 'claude-custom')
    process.env.CLAUDE_CONFIG_DIR = customDir
    await trustAgentWorkspace('claude', worktree)
    const customFile = join(customDir, '.claude.json')
    expect(existsSync(customFile)).toBe(true)
    const customJson = JSON.parse(readFileSync(customFile, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }
    expect(customJson.projects[canonical]?.hasTrustDialogAccepted).toBe(true)
  })

  it('leaves malformed ~/.claude.json untouched', async () => {
    const worktree = join(dir, 'worktree-bad-json')
    mkdirSync(worktree)
    const homeClaude = join(process.env.HOME!, '.claude.json')
    writeFileSync(homeClaude, '{ invalid json')

    const result = await trustAgentWorkspace('claude', worktree)
    expect(result.paths.length).toBeGreaterThan(0)
    expect(readFileSync(homeClaude, 'utf8')).toBe('{ invalid json')
  })

  it('pre-trusts GitHub Copilot in COPILOT_HOME/config.json without duplicating or overwriting settings', async () => {
    const worktree = join(dir, 'worktree-copilot')
    mkdirSync(worktree)
    const copilotHome = join(dir, 'copilot-home')
    process.env.COPILOT_HOME = copilotHome
    mkdirSync(copilotHome, { recursive: true })
    const configFile = join(copilotHome, 'config.json')
    writeFileSync(configFile, JSON.stringify({ banner: 'never', trusted_folders: ['/other/repo'] }))

    const result = await trustAgentWorkspace('copilot', worktree)
    const canonical = result.paths[0]
    const updated = JSON.parse(readFileSync(configFile, 'utf8')) as { banner: string; trusted_folders: string[] }
    expect(updated).toEqual({ banner: 'never', trusted_folders: ['/other/repo', ...result.paths] })

    // Calling again does not duplicate entries.
    await trustAgentWorkspace('copilot', worktree)
    const second = JSON.parse(readFileSync(configFile, 'utf8')) as { trusted_folders: string[] }
    expect(second.trusted_folders.filter((item) => item === canonical)).toHaveLength(1)

    // Malformed JSON is left untouched.
    writeFileSync(configFile, 'not-json')
    await trustAgentWorkspace('copilot', worktree)
    expect(readFileSync(configFile, 'utf8')).toBe('not-json')
  })

  it('skips config-file mutation for antigravity and codex on POSIX, and updates config files on win32', async () => {
    const worktree = join(dir, 'worktree-cli-flags')
    mkdirSync(worktree)
    process.env.CODEX_HOME = join(dir, 'codex-home')

    const agyFile = join(process.env.HOME!, '.gemini', 'antigravity-cli', 'settings.json')
    const codexFile = join(process.env.CODEX_HOME, 'config.toml')

    // On POSIX (darwin / linux), neither file is created or modified.
    await trustAgentWorkspace('antigravity', worktree, { platform: 'darwin' })
    await trustAgentWorkspace('codex', worktree, { platform: 'linux' })
    expect(existsSync(agyFile)).toBe(false)
    expect(existsSync(codexFile)).toBe(false)

    // On win32, fallback writes trustedWorkspaces and config.toml sections idempotently.
    const agyResult = await trustAgentWorkspace('antigravity', worktree, { platform: 'win32' })
    const agyJson = JSON.parse(readFileSync(agyFile, 'utf8')) as { trustedWorkspaces: string[] }
    expect(agyJson.trustedWorkspaces).toEqual(agyResult.paths)

    const codexResult = await trustAgentWorkspace('codex', worktree, { platform: 'win32' })
    const firstToml = readFileSync(codexFile, 'utf8')
    for (const p of codexResult.paths) {
      expect(firstToml).toContain(`[projects.${JSON.stringify(p)}]\ntrust_level = "trusted"`)
    }
    await trustAgentWorkspace('codex', worktree, { platform: 'win32' })
    expect(readFileSync(codexFile, 'utf8')).toBe(firstToml)
  })

  it('writes no config files for cursor, pi, or opencode', async () => {
    const worktree = join(dir, 'worktree-noop')
    mkdirSync(worktree)

    for (const id of ['cursor', 'pi', 'opencode']) {
      const result = await trustAgentWorkspace(id, worktree)
      expect(result.paths.length).toBeGreaterThan(0)
    }
    expect(existsSync(join(process.env.HOME!, '.claude.json'))).toBe(false)
    expect(existsSync(join(process.env.HOME!, '.copilot'))).toBe(false)
    expect(existsSync(join(process.env.HOME!, '.gemini'))).toBe(false)
    expect(existsSync(join(process.env.HOME!, '.codex'))).toBe(false)
  })
})
