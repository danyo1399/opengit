import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildIdentity, isTempConfigStatusLine, isWorktreeDirty, type GitRunner } from '../build/buildIdentity'

const tempDirs: string[] = []

function makeTempDir(prefix = 'opengit-build-identity-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(): string {
  const dir = makeTempDir('opengit-git-repo-')
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trimEnd()
  run('init')
  run('config', 'user.name', 'Test User')
  run('config', 'user.email', 'test@example.com')

  mkdirSync(join(dir, 'apps', 'desktop', 'src', 'main'), { recursive: true })
  writeFileSync(join(dir, 'apps', 'desktop', 'package.json'), JSON.stringify({ name: 'opengit', version: '0.1.0' }, null, 2))
  writeFileSync(join(dir, 'apps', 'desktop', 'src', 'main', 'version.ts'), 'export const version = "0.1.0"\n')
  run('add', '.')
  run('commit', '-m', 'initial commit')
  return dir
}

function createMockGit(options: {
  sha?: string
  tag?: string | null
  statusOutput?: string
  throwOnRevParse?: boolean
  throwOnStatus?: boolean
}): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = []
  const sha = options.sha ?? 'abc1234'

  const git: GitRunner = (...args) => {
    calls.push(args)
    if (args[0] === 'rev-parse') {
      if (options.throwOnRevParse) throw new Error('not a git repository')
      return sha
    }
    if (args[0] === 'describe') {
      if (!options.tag) throw new Error('no tag exactly matches')
      return options.tag
    }
    if (args[0] === 'status') {
      if (options.throwOnStatus) throw new Error('status failed')
      return options.statusOutput ?? ''
    }
    throw new Error(`Unexpected git command: ${args.join(' ')}`)
  }

  return { git, calls }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('isTempConfigStatusLine', () => {
  it('matches untracked electron-vite temporary config artifacts across formats and platforms', () => {
    expect(isTempConfigStatusLine('?? apps/desktop/electron.vite.config.ts.1765000000000-deadbeef.mjs')).toBe(true)
    expect(isTempConfigStatusLine('?? apps/desktop/electron.vite.config.ts.1765000000000-deadbeef.cjs')).toBe(true)
    expect(isTempConfigStatusLine('?? electron.vite.config.ts.timestamp-123-abc.mjs')).toBe(true)
    expect(isTempConfigStatusLine('?? apps\\desktop\\electron.vite.config.ts.123-abc.mjs')).toBe(true)
    expect(isTempConfigStatusLine('?? "apps/desktop/electron.vite.config.ts.123-abc.mjs"')).toBe(true)
  })

  it('rejects tracked changes and unrelated files', () => {
    expect(isTempConfigStatusLine(' M apps/desktop/electron.vite.config.ts.123-abc.mjs')).toBe(false)
    expect(isTempConfigStatusLine('A  apps/desktop/electron.vite.config.ts.123-abc.mjs')).toBe(false)
    expect(isTempConfigStatusLine('?? apps/desktop/other-electron.vite.config.ts.123-abc.mjs')).toBe(false)
    expect(isTempConfigStatusLine('?? apps/desktop/electron.vite.config.ts')).toBe(false)
    expect(isTempConfigStatusLine('?? notes.txt')).toBe(false)
  })
})

describe('buildIdentity (mocked git runner)', () => {
  it('returns empty string on clean stable release tag and excludes apps/desktop/package.json', () => {
    const { git, calls } = createMockGit({ sha: '7d89e0d', tag: 'v0.1.8', statusOutput: '' })
    expect(buildIdentity({ git })).toBe('')
    expect(calls).toContainEqual(['status', '--porcelain', '--', '.', ':!apps/desktop/package.json'])
  })

  it('returns empty string on clean prerelease tag', () => {
    const { git } = createMockGit({ sha: '7d89e0d', tag: 'v0.2.0-rc.1', statusOutput: '' })
    expect(buildIdentity({ git })).toBe('')
  })

  it('ignores untracked electron-vite temp config artifacts on tagged builds', () => {
    const statusLines = [
      '?? apps/desktop/electron.vite.config.ts.1765000000000-deadbeef.mjs',
      '?? apps/desktop/electron.vite.config.ts.1765000000000-deadbeef.cjs',
      '?? electron.vite.config.ts.timestamp-123-abc.mjs',
      '?? apps\\desktop\\electron.vite.config.ts.123-abc.mjs',
      '?? "apps/desktop/electron.vite.config.ts.123-abc.mjs"',
    ].join('\r\n')
    const { git } = createMockGit({ sha: '7d89e0d', tag: 'v0.2.0', statusOutput: statusLines })
    expect(buildIdentity({ git })).toBe('')
  })

  it('returns <sha>-dirty on tagged builds with real uncommitted changes alongside temp config files', () => {
    const { git: modifiedGit } = createMockGit({
      sha: '7d89e0d',
      tag: 'v0.2.0',
      statusOutput: '?? apps/desktop/electron.vite.config.ts.123-abc.mjs\n M apps/desktop/src/main/version.ts',
    })
    expect(buildIdentity({ git: modifiedGit })).toBe('7d89e0d-dirty')

    const { git: untrackedGit } = createMockGit({
      sha: '7d89e0d',
      tag: 'v0.2.0',
      statusOutput: '?? apps/desktop/electron.vite.config.ts.123-abc.mjs\n?? notes.txt',
    })
    expect(buildIdentity({ git: untrackedGit })).toBe('7d89e0d-dirty')
  })

  it('returns <sha>-dirty on tagged builds when a temp-named file is tracked/modified', () => {
    const { git } = createMockGit({
      sha: '7d89e0d',
      tag: 'v0.2.0',
      statusOutput: ' M apps/desktop/electron.vite.config.ts.123-abc.mjs',
    })
    expect(buildIdentity({ git })).toBe('7d89e0d-dirty')
  })

  it('returns <sha> on clean untagged builds without excluding apps/desktop/package.json', () => {
    const { git: cleanGit, calls } = createMockGit({ sha: '7d89e0d', tag: null, statusOutput: '' })
    expect(buildIdentity({ git: cleanGit })).toBe('7d89e0d')
    expect(calls).toContainEqual(['status', '--porcelain'])

    const { git: tempOnlyGit } = createMockGit({
      sha: '7d89e0d',
      tag: null,
      statusOutput: '?? apps/desktop/electron.vite.config.ts.123-abc.mjs\n?? apps/desktop/electron.vite.config.ts.123-abc.cjs',
    })
    expect(buildIdentity({ git: tempOnlyGit })).toBe('7d89e0d')
  })

  it('returns <sha>-dirty on untagged dirty builds', () => {
    const dirtyStatuses = [
      ' M apps/desktop/package.json',
      ' M apps/desktop/src/main/version.ts',
      '?? notes.txt',
      '?? apps/desktop/other-electron.vite.config.ts.123-abc.mjs',
    ]
    for (const statusOutput of dirtyStatuses) {
      const { git } = createMockGit({ sha: '7d89e0d', tag: null, statusOutput })
      expect(buildIdentity({ git })).toBe('7d89e0d-dirty')
    }
  })

  it('returns empty string when git is unavailable, rev-parse is empty, or status throws', () => {
    expect(buildIdentity({ git: createMockGit({ throwOnRevParse: true }).git })).toBe('')
    expect(buildIdentity({ git: createMockGit({ sha: '   ' }).git })).toBe('')
    expect(buildIdentity({ git: createMockGit({ throwOnStatus: true }).git })).toBe('')
  })

  it('uses the shared isWorktreeDirty helper consistently', () => {
    const { git } = createMockGit({ statusOutput: '?? apps/desktop/electron.vite.config.ts.123-abc.mjs' })
    expect(isWorktreeDirty(git, { excludeDesktopPackageJson: true })).toBe(false)
    expect(isWorktreeDirty(git, { excludeDesktopPackageJson: false })).toBe(false)
  })
})

describe('buildIdentity (real git repository)', () => {
  it('returns empty string on clean tagged commit even with package.json edits and untracked temp config', () => {
    const repo = initGitRepo()
    execFileSync('git', ['tag', 'v0.2.0'], { cwd: repo })
    writeFileSync(join(repo, 'apps', 'desktop', 'package.json'), JSON.stringify({ name: 'opengit', version: '0.2.0' }, null, 2))
    writeFileSync(join(repo, 'apps', 'desktop', 'electron.vite.config.ts.1765000000000-deadbeef.mjs'), 'export default {}\n')

    expect(buildIdentity({ root: repo })).toBe('')
  })

  it('returns empty string on prerelease tagged commit with modified package.json', () => {
    const repo = initGitRepo()
    execFileSync('git', ['tag', 'v0.2.0-rc.1'], { cwd: repo })
    writeFileSync(join(repo, 'apps', 'desktop', 'package.json'), JSON.stringify({ name: 'opengit', version: '0.2.0-rc.1' }, null, 2))

    expect(buildIdentity({ root: repo })).toBe('')
  })

  it('returns <sha>-dirty on tagged commit with real uncommitted changes outside package.json', () => {
    const repo = initGitRepo()
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo }).toString().trim()
    execFileSync('git', ['tag', 'v0.2.0'], { cwd: repo })
    writeFileSync(join(repo, 'apps', 'desktop', 'src', 'main', 'version.ts'), 'export const version = "0.2.0"\n')

    expect(buildIdentity({ root: repo })).toBe(`${sha}-dirty`)
  })

  it('returns <sha> on commit with a non-release tag', () => {
    const repo = initGitRepo()
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo }).toString().trim()
    execFileSync('git', ['tag', 'nightly'], { cwd: repo })

    expect(buildIdentity({ root: repo })).toBe(sha)
  })

  it('returns empty string in a plain non-git directory', () => {
    const dir = makeTempDir('opengit-non-git-')
    expect(buildIdentity({ root: dir })).toBe('')
  })
})

describe('verify-build-identity.mjs', () => {
  const scriptPath = join(import.meta.dirname, '..', '..', '..', 'scripts', 'verify-build-identity.mjs')
  const runVerifier = (...args: string[]) => execFileSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', stdio: 'pipe' })

  it('passes on folded clean appVersion() even when unrelated dirty identifiers exist', () => {
    const dir = makeTempDir('opengit-verify-bundle-')
    const bundle = join(dir, 'index.js')
    writeFileSync(
      bundle,
      [
        'function appVersion() {',
        '  return app.getVersion();',
        '}',
        'const dirtyTranscripts = new Map();',
      ].join('\n'),
    )

    expect(() => runVerifier(bundle)).not.toThrow()
  })

  it('passes on unfolded clean appVersion()', () => {
    const dir = makeTempDir('opengit-verify-bundle-')
    const bundle = join(dir, 'index.js')
    writeFileSync(
      bundle,
      [
        'function appVersion() {',
        '  const build = "" ?? "";',
        '  return build ? `${app.getVersion()} (${build})` : app.getVersion();',
        '}',
      ].join('\n'),
    )

    expect(() => runVerifier(bundle)).not.toThrow()
  })

  it('fails when bundle embeds <sha>-dirty or non-empty <sha> in folded or unfolded form', () => {
    const dir = makeTempDir('opengit-verify-bundle-')

    const foldedDirty = join(dir, 'folded-dirty.js')
    writeFileSync(foldedDirty, 'function appVersion() {\n  return `${app.getVersion()} (7d89e0d-dirty)`;\n}\n')
    expect(() => runVerifier(foldedDirty)).toThrow()

    const unfoldedDirty = join(dir, 'unfolded-dirty.js')
    writeFileSync(
      unfoldedDirty,
      'function appVersion() {\n  const build = "7d89e0d-dirty" ?? "";\n  return build ? `${app.getVersion()} (${build})` : app.getVersion();\n}\n',
    )
    expect(() => runVerifier(unfoldedDirty)).toThrow()

    const foldedSha = join(dir, 'folded-sha.js')
    writeFileSync(foldedSha, 'function appVersion() {\n  return `${app.getVersion()} (7d89e0d)`;\n}\n')
    expect(() => runVerifier(foldedSha)).toThrow()

    const unfoldedSha = join(dir, 'unfolded-sha.js')
    writeFileSync(
      unfoldedSha,
      'function appVersion() {\n  const build = "7d89e0d" ?? "";\n  return build ? `${app.getVersion()} (${build})` : app.getVersion();\n}\n',
    )
    expect(() => runVerifier(unfoldedSha)).toThrow()
  })

  it('fails when OPENGIT_GIT_BUILD is not inlined, bundle is missing/empty, or appVersion() is absent', () => {
    const dir = makeTempDir('opengit-verify-bundle-')

    const uninlined = join(dir, 'uninlined.js')
    writeFileSync(
      uninlined,
      'function appVersion() {\n  const build = process.env.OPENGIT_GIT_BUILD ?? "";\n  return build ? `${app.getVersion()} (${build})` : app.getVersion();\n}\n',
    )
    expect(() => runVerifier(uninlined)).toThrow()

    const empty = join(dir, 'empty.js')
    writeFileSync(empty, '')
    expect(() => runVerifier(empty)).toThrow()

    const noFn = join(dir, 'no-fn.js')
    writeFileSync(noFn, 'console.log("hello");\n')
    expect(() => runVerifier(noFn)).toThrow()

    expect(() => runVerifier(join(dir, 'missing.js'))).toThrow()
  })
})
