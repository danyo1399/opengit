import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_ATTACHMENTS, readAttachments } from '../src/main/agentAttachments'
import { MAX_INLINE_FILE_BYTES } from '../src/shared/agentChat'

type Pi = typeof import('@earendil-works/pi-coding-agent')

// A 2×2 red PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64')

let sdk: Pi
let dir: string
const file = (name: string) => path.join(dir, name)

beforeAll(async () => {
  sdk = await import('@earendil-works/pi-coding-agent')
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-attach-'))
  await fs.writeFile(file('notes.md'), '﻿# Notes\nsome text\n')
  await fs.writeFile(file('blob.bin'), Buffer.from([1, 2, 0, 3, 4]))
  await fs.writeFile(file('big.log'), 'x'.repeat(MAX_INLINE_FILE_BYTES + 1))
  await fs.writeFile(file('empty.txt'), '')
  await fs.writeFile(file('red.png'), PNG)
  // A PNG by its signature whose image data is damaged.
  await fs.writeFile(file('broken.png'), Buffer.concat([PNG.subarray(0, 40), Buffer.alloc(20, 7)]))
  await fs.mkdir(file('folder'))
}, 30_000)

afterAll(() => fs.rm(dir, { recursive: true, force: true }))

describe('attachments to agent chat', () => {
  it('puts a text file into the message whole', async () => {
    const read = await readAttachments(sdk, [{ path: file('notes.md') }])
    expect(read.text).toBe(`<file name="${file('notes.md')}">\n# Notes\nsome text\n\n</file>\n`)
    expect(read.images).toEqual([])
    expect(read.shown).toEqual([{ name: 'notes.md', path: file('notes.md') }])
  })

  it('names files it does not put in: not text, too long, empty, or a folder', async () => {
    const read = await readAttachments(sdk, ['blob.bin', 'big.log', 'empty.txt', 'folder'].map((name) => ({ path: file(name) })))
    expect(read.images).toEqual([])
    expect(read.text).toContain(`<file name="${file('blob.bin')}">\n[Not put in the message: it is not text`)
    expect(read.text).toContain(`<file name="${file('big.log')}">\n[Not put in the message: it is 195 KB.`)
    expect(read.text).toContain(`<file name="${file('empty.txt')}">\n[An empty file.]`)
    expect(read.text).toContain(`<file name="${file('folder')}">\n[A folder.`)
    expect(read.text).not.toContain('xxxx')
    expect(read.shown.map((item) => item.name)).toEqual(['blob.bin', 'big.log', 'empty.txt', 'folder'])
  })

  it('sends an image file and a pasted one as images', async () => {
    const read = await readAttachments(sdk, [{ path: file('red.png') }, { name: 'Pasted image 1.png', mimeType: 'image/png', data: PNG.toString('base64') }])
    expect(read.images).toHaveLength(2)
    expect(read.images[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(read.images[0]?.data.length).toBeGreaterThan(0)
    expect(read.text).toBe(`<file name="${file('red.png')}"></file>\n<file name="Pasted image 1.png"></file>\n`)
    expect(read.shown[0]).toMatchObject({ name: 'red.png', path: file('red.png') })
    expect(read.shown[0]?.image).toMatch(/^data:image\/png;base64,/)
    expect(read.shown[1]).toMatchObject({ name: 'Pasted image 1.png' })
  }, 30_000)

  it('says so when an image cannot be read', async () => {
    const read = await readAttachments(sdk, [{ path: file('broken.png') }])
    expect(read.images).toEqual([])
    expect(read.text).toContain('[Image left out:')
    expect(read.shown).toEqual([{ name: 'broken.png', path: file('broken.png') }])
  })

  it('refuses what it cannot send', async () => {
    await expect(readAttachments(sdk, [{ path: file('missing.txt') }])).rejects.toThrow('could not be found')
    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, () => ({ path: file('notes.md') }))
    await expect(readAttachments(sdk, many)).rejects.toThrow(`at most ${MAX_ATTACHMENTS}`)
  })
})

describe('git context attachments to agent chat', () => {
  let repoDir: string
  let wtDir: string
  let mainSha: string
  let featureSha: string

  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Test Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      },
    }).trim()

  beforeAll(async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-git-ctx-'))
    wtDir = `${repoDir}-wt`
    git(repoDir, ['init', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const version = 1\n')
    git(repoDir, ['add', 'app.ts'])
    git(repoDir, ['commit', '-m', 'Initial commit'])
    mainSha = git(repoDir, ['rev-parse', 'HEAD'])

    git(repoDir, ['checkout', '-b', 'feature/greeting'])
    await fs.writeFile(path.join(repoDir, 'greet.ts'), 'export const greet = () => "hello world"\n')
    git(repoDir, ['add', 'greet.ts'])
    git(repoDir, ['commit', '-m', 'Add greeting helper'])
    featureSha = git(repoDir, ['rev-parse', 'HEAD'])

    git(repoDir, ['checkout', 'main'])
    git(repoDir, ['worktree', 'add', '-b', 'wt/experiment', wtDir, 'main'])
    await fs.writeFile(path.join(wtDir, 'app.ts'), 'export const version = 2\n')
    await fs.writeFile(path.join(wtDir, 'draft.txt'), 'work in progress\n')
  }, 30_000)

  afterAll(async () => {
    await fs.rm(wtDir, { recursive: true, force: true })
    await fs.rm(repoDir, { recursive: true, force: true })
  })

  it('includes commit metadata and diff for an attached commit', async () => {
    const read = await readAttachments(sdk, [{ kind: 'commit', sha: featureSha, summary: 'Add greeting helper' }], repoDir)
    expect(read.images).toEqual([])
    expect(read.text).toContain(`<git-context kind="commit" sha="${featureSha}">`)
    expect(read.text).toContain('Add greeting helper')
    expect(read.text).toContain('export const greet = () => "hello world"')
    expect(read.shown).toEqual([
      {
        name: `${featureSha.slice(0, 7)} Add greeting helper`,
        kind: 'commit',
        detail: `Commit ${featureSha}\nAdd greeting helper`,
      },
    ])
  })

  it('includes branch commits and diff against base for an attached branch', async () => {
    const read = await readAttachments(sdk, [{ kind: 'branch', name: 'feature/greeting', sha: featureSha }], repoDir)
    expect(read.text).toContain(`<git-context kind="branch" name="feature/greeting" sha="${featureSha}">`)
    expect(read.text).toContain('Commits ahead of main')
    expect(read.text).toContain('Add greeting helper')
    expect(read.text).toContain('greet.ts')
    expect(read.shown).toEqual([
      {
        name: 'feature/greeting',
        kind: 'branch',
        detail: `Branch feature/greeting (${featureSha.slice(0, 7)})`,
      },
    ])
  })

  it('prefers Gitflow develop over main and falls back to a remote-tracking default branch when no local copy exists', async () => {
    const flowRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-branch-base-'))
    const remoteRepo = `${flowRepo}-remote.git`
    try {
      git(flowRepo, ['init', '-b', 'main'])
      await fs.writeFile(path.join(flowRepo, 'base.txt'), 'base\n')
      git(flowRepo, ['add', 'base.txt'])
      git(flowRepo, ['commit', '-m', 'Initial commit'])

      git(flowRepo, ['checkout', '-b', 'develop'])
      await fs.writeFile(path.join(flowRepo, 'dev.txt'), 'dev\n')
      git(flowRepo, ['add', 'dev.txt'])
      git(flowRepo, ['commit', '-m', 'Develop commit'])

      git(flowRepo, ['checkout', '-b', 'feature/dev-work'])
      await fs.writeFile(path.join(flowRepo, 'feat.txt'), 'feat\n')
      git(flowRepo, ['add', 'feat.txt'])
      git(flowRepo, ['commit', '-m', 'Feature commit'])
      const featSha = git(flowRepo, ['rev-parse', 'HEAD'])

      git(flowRepo, ['config', 'gitflow.branch.develop', 'develop'])
      git(flowRepo, ['config', 'gitflow.branch.master', 'main'])

      const gitflowRead = await readAttachments(sdk, [{ kind: 'branch', name: 'feature/dev-work', sha: featSha }], flowRepo)
      expect(gitflowRead.text).toContain('Commits ahead of develop')
      expect(gitflowRead.text).not.toContain('Commits ahead of main')

      // Remove Gitflow config and local develop, keeping origin/develop as remote HEAD.
      git(flowRepo, ['init', '--bare', remoteRepo])
      git(flowRepo, ['remote', 'add', 'origin', remoteRepo])
      git(flowRepo, ['push', 'origin', 'main', 'develop'])
      git(flowRepo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'])
      git(flowRepo, ['config', '--unset', 'gitflow.branch.develop'])
      git(flowRepo, ['config', '--unset', 'gitflow.branch.master'])
      git(flowRepo, ['branch', '-D', 'develop'])

      const remoteDefaultRead = await readAttachments(sdk, [{ kind: 'branch', name: 'feature/dev-work', sha: featSha }], flowRepo)
      expect(remoteDefaultRead.text).toContain('Commits ahead of origin/develop')

      // Explicit opengit.defaultBranch override wins over Gitflow develop and remote HEAD.
      git(flowRepo, ['checkout', '-b', 'integration', 'HEAD~1'])
      await fs.writeFile(path.join(flowRepo, 'int.txt'), 'int\n')
      git(flowRepo, ['add', 'int.txt'])
      git(flowRepo, ['commit', '-m', 'Integration commit'])
      git(flowRepo, ['config', 'gitflow.branch.develop', 'main'])
      git(flowRepo, ['config', '--local', 'opengit.defaultBranch', 'integration'])

      const overrideRead = await readAttachments(sdk, [{ kind: 'branch', name: 'feature/dev-work', sha: featSha }], flowRepo)
      expect(overrideRead.text).toContain('Commits ahead of integration')

      // Stale override silently falls back to Gitflow develop, then origin/develop.
      git(flowRepo, ['config', '--local', 'opengit.defaultBranch', 'missing-branch'])
      const staleWithGitflow = await readAttachments(sdk, [{ kind: 'branch', name: 'feature/dev-work', sha: featSha }], flowRepo)
      expect(staleWithGitflow.text).toContain('Commits ahead of main')

      git(flowRepo, ['config', '--unset', 'gitflow.branch.develop'])
      const staleRead = await readAttachments(sdk, [{ kind: 'branch', name: 'feature/dev-work', sha: featSha }], flowRepo)
      expect(staleRead.text).toContain('Commits ahead of origin/develop')
    } finally {
      await fs.rm(remoteRepo, { recursive: true, force: true })
      await fs.rm(flowRepo, { recursive: true, force: true })
    }
  })

  it('includes worktree path, branch, status, and uncommitted changes for an attached worktree', async () => {
    const read = await readAttachments(
      sdk,
      [{ kind: 'worktree', path: wtDir, name: path.basename(wtDir), branch: 'wt/experiment', sha: mainSha, isMain: false }],
      repoDir,
    )
    expect(read.text).toContain(`kind="worktree"`)
    expect(read.text).toContain('Branch: wt/experiment')
    expect(read.text).toContain('draft.txt')
    expect(read.text).toContain('export const version = 2')
    expect(read.shown).toEqual([
      {
        name: `${path.basename(wtDir)} (wt/experiment)`,
        path: path.resolve(wtDir),
        kind: 'worktree',
        detail: `Worktree ${path.basename(wtDir)}\n${path.resolve(wtDir)}\nBranch: wt/experiment`,
      },
    ])
  })

  it('rejects missing commits, branches, or worktrees', async () => {
    await expect(readAttachments(sdk, [{ kind: 'commit', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }], repoDir)).rejects.toThrow('could not be found')
    await expect(readAttachments(sdk, [{ kind: 'branch', name: 'no-such-branch' }], repoDir)).rejects.toThrow('could not be found')
    await expect(readAttachments(sdk, [{ kind: 'tag', name: 'no-such-tag' }], repoDir)).rejects.toThrow('could not be found')
    await expect(readAttachments(sdk, [{ kind: 'worktree', path: path.join(repoDir, 'missing-wt'), name: 'missing-wt' }], repoDir)).rejects.toThrow('could not be found')
  })

  it('includes tag metadata, commits, and diff for lightweight and annotated tags', async () => {
    const tagRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-tag-ctx-'))
    try {
      git(tagRepo, ['init', '-b', 'main'])
      await fs.writeFile(path.join(tagRepo, 'a.txt'), 'one\n')
      git(tagRepo, ['add', 'a.txt'])
      git(tagRepo, ['commit', '-m', 'First commit'])
      const firstSha = git(tagRepo, ['rev-parse', 'HEAD'])
      git(tagRepo, ['tag', 'v0.1.0'])

      await fs.writeFile(path.join(tagRepo, 'b.txt'), 'two\n')
      git(tagRepo, ['add', 'b.txt'])
      git(tagRepo, ['commit', '-m', 'Second commit'])
      const secondSha = git(tagRepo, ['rev-parse', 'HEAD'])
      git(tagRepo, ['tag', '-a', 'v0.2.0', '-m', 'Second release'])

      git(tagRepo, ['checkout', '-b', 'topic', firstSha])
      await fs.writeFile(path.join(tagRepo, 'c.txt'), 'three\n')
      git(tagRepo, ['add', 'c.txt'])
      git(tagRepo, ['commit', '-m', 'Topic commit'])
      const topicSha = git(tagRepo, ['rev-parse', 'HEAD'])
      git(tagRepo, ['tag', 'v0.2.0-topic'])
      git(tagRepo, ['checkout', 'main'])

      const annotatedRead = await readAttachments(sdk, [{ kind: 'tag', name: 'v0.2.0' }], tagRepo)
      expect(annotatedRead.text).toContain(`<git-context kind="tag" name="v0.2.0" sha="${secondSha}" annotated="true">`)
      expect(annotatedRead.text).toContain('Type: annotated')
      expect(annotatedRead.text).toContain('Message:\nSecond release')
      expect(annotatedRead.text).toContain('Commits since v0.1.0:')
      expect(annotatedRead.text).toContain('Diff since v0.1.0:')
      expect(annotatedRead.shown).toEqual([
        {
          name: 'v0.2.0',
          kind: 'tag',
          detail: `Annotated tag v0.2.0 (${secondSha.slice(0, 7)})\nSecond release`,
        },
      ])

      const topicRead = await readAttachments(sdk, [{ kind: 'tag', name: 'v0.2.0-topic' }], tagRepo)
      expect(topicRead.text).toContain(`<git-context kind="tag" name="v0.2.0-topic" sha="${topicSha}">`)
      expect(topicRead.text).toContain('Type: lightweight')
      expect(topicRead.text).toContain('Commits ahead of main')
      expect(topicRead.text).toContain('Topic commit')
      expect(topicRead.shown).toEqual([
        {
          name: 'v0.2.0-topic',
          kind: 'tag',
          detail: `Tag v0.2.0-topic (${topicSha.slice(0, 7)})`,
        },
      ])
    } finally {
      await fs.rm(tagRepo, { recursive: true, force: true })
    }
  })

  it('includes staged diff, unstaged diff, status, and content for changed files', async () => {
    const fileRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-file-ctx-'))
    try {
      git(fileRepo, ['init', '-b', 'main'])
      await fs.mkdir(path.join(fileRepo, 'pages'), { recursive: true })
      await fs.writeFile(path.join(fileRepo, 'app.ts'), 'export const v = 1\n')
      await fs.writeFile(path.join(fileRepo, 'pages', '[[...slug]].ts'), 'export const slug = true\n')
      await fs.writeFile(path.join(fileRepo, 'old.ts'), 'export const renamed = () => 1\n')
      git(fileRepo, ['add', '.'])
      git(fileRepo, ['commit', '-m', 'Initial'])

      // 1. Modified file with both staged and unstaged changes.
      await fs.writeFile(path.join(fileRepo, 'app.ts'), 'export const v = 2\n')
      git(fileRepo, ['add', 'app.ts'])
      await fs.writeFile(path.join(fileRepo, 'app.ts'), 'export const v = 3\n')
      const modified = await readAttachments(sdk, [{ kind: 'file', path: 'app.ts' }], fileRepo)
      expect(modified.images).toEqual([])
      expect(modified.text).toContain('<git-context kind="file" path="app.ts">')
      expect(modified.text).toContain('MM app.ts')
      expect(modified.text).toContain('Staged diff:')
      expect(modified.text).toContain('+export const v = 2')
      expect(modified.text).toContain('Unstaged diff:')
      expect(modified.text).toContain('+export const v = 3')
      expect(modified.text).toContain('Current file content:\nexport const v = 3')
      expect(modified.shown).toEqual([
        {
          name: 'app.ts',
          path: path.resolve(fileRepo, 'app.ts'),
          kind: 'file',
          detail: 'Changed file app.ts',
        },
      ])

      // 2. Untracked file.
      await fs.writeFile(path.join(fileRepo, 'notes.txt'), 'untracked note\n')
      const untracked = await readAttachments(sdk, [{ kind: 'file', path: 'notes.txt' }], fileRepo)
      expect(untracked.text).toContain('?? notes.txt')
      expect(untracked.text).toContain('Current file content:\nuntracked note')

      // 3. Deleted unstaged file with square brackets in path.
      await fs.rm(path.join(fileRepo, 'pages', '[[...slug]].ts'))
      const deleted = await readAttachments(sdk, [{ kind: 'file', path: 'pages/[[...slug]].ts' }], fileRepo)
      expect(deleted.text).toContain('<git-context kind="file" path="pages/[[...slug]].ts">')
      expect(deleted.text).toContain('Unstaged diff:')
      expect(deleted.text).toContain('-export const slug = true')
      expect(deleted.text).toContain('Working tree file: deleted (not present on disk)')
      expect(deleted.shown).toEqual([
        {
          name: '[[...slug]].ts',
          path: path.resolve(fileRepo, 'pages/[[...slug]].ts'),
          kind: 'file',
          detail: 'Changed file pages/[[...slug]].ts',
        },
      ])

      // 4. Renamed staged file.
      await fs.rename(path.join(fileRepo, 'old.ts'), path.join(fileRepo, 'new.ts'))
      git(fileRepo, ['add', 'old.ts', 'new.ts'])
      const renamed = await readAttachments(sdk, [{ kind: 'file', path: 'new.ts', originalPath: 'old.ts' }], fileRepo)
      expect(renamed.text).toContain('<git-context kind="file" path="new.ts" originalPath="old.ts">')
      expect(renamed.text).toContain('Renamed from: old.ts')
      expect(renamed.text).toContain('Staged diff:')
      expect(renamed.shown).toEqual([
        {
          name: 'new.ts',
          path: path.resolve(fileRepo, 'new.ts'),
          kind: 'file',
          detail: 'Changed file new.ts\nRenamed from: old.ts',
        },
      ])

      // 5. Missing file and path traversal errors.
      await expect(readAttachments(sdk, [{ kind: 'file', path: 'does-not-exist.ts' }], fileRepo)).rejects.toThrow('could not be found')
      await expect(readAttachments(sdk, [{ kind: 'file', path: '../outside.txt' }], fileRepo)).rejects.toThrow('outside the repository')
    } finally {
      await fs.rm(fileRepo, { recursive: true, force: true })
    }
  })

  it('prepares rich diff context for commits, pending changes, stashes, deletions, and conflicts', async () => {
    const diffRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-diff-ctx-'))
    try {
      git(diffRepo, ['init', '-b', 'main'])
      const initialLines = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1}`)
      await fs.writeFile(path.join(diffRepo, 'service.ts'), `${initialLines.join('\n')}\n`)
      git(diffRepo, ['add', 'service.ts'])
      git(diffRepo, ['commit', '-m', 'Initial service'])
      const baseSha = git(diffRepo, ['rev-parse', 'HEAD'])

      git(diffRepo, ['checkout', '-b', 'feat/diff-ctx'])
      const commitLines = [...initialLines]
      commitLines[14] = 'const line15 = "updated in commit"'
      await fs.writeFile(path.join(diffRepo, 'service.ts'), `${commitLines.join('\n')}\n`)
      git(diffRepo, ['add', 'service.ts'])
      git(diffRepo, ['commit', '-m', 'Update line 15 in service'])
      const commitSha = git(diffRepo, ['rev-parse', 'HEAD'])

      // 1. Historical commit diff snippet (enriches commit header + surrounding code from commit revision).
      const commitRead = await readAttachments(
        sdk,
        [
          {
            kind: 'diff',
            path: 'service.ts',
            source: { kind: 'commit', sha: commitSha.slice(0, 7) },
            side: 'new',
            newStartLine: 15,
            newEndLine: 15,
            selectedText: 'const line15 = "updated in commit"',
            surroundingDiff: '@@ -12,7 +12,7 @@\n> 15 15 |+const line15 = "updated in commit"',
            workspace: { name: 'diff-repo', path: diffRepo },
            branch: 'feat/diff-ctx',
          },
        ],
        diffRepo,
      )
      expect(commitRead.text).toContain(`<git-context kind="diff" path="service.ts" source="commit" sha="${commitSha}" branch="feat/diff-ctx" lines="15" side="new">`)
      expect(commitRead.text).toContain(`Commit: ${commitSha}`)
      expect(commitRead.text).toContain('Subject: Update line 15 in service')
      expect(commitRead.text).toContain('Workspace: diff-repo')
      expect(commitRead.text).toContain('Branch: feat/diff-ctx')
      expect(commitRead.text).toContain('Highlighted text:\nconst line15 = "updated in commit"')
      expect(commitRead.text).toContain(`Surrounding file code (${commitSha.slice(0, 7)}, lines 1-30):`)
      expect(commitRead.text).toContain('> 15 | const line15 = "updated in commit"')
      expect(commitRead.shown[0]).toMatchObject({
        name: `service.ts:15 @${commitSha.slice(0, 7)}`,
        kind: 'diff',
        path: path.resolve(diffRepo, 'service.ts'),
      })

      // 2. Old-side deleted line from commit (fetches parent revision ^1).
      const oldRead = await readAttachments(
        sdk,
        [
          {
            kind: 'diff',
            path: 'service.ts',
            source: { kind: 'commit', sha: commitSha, parent: 0 },
            side: 'old',
            oldStartLine: 15,
            oldEndLine: 15,
            selectedText: 'const line15 = 15',
          },
        ],
        diffRepo,
      )
      expect(oldRead.text).toContain(`Surrounding file code (${commitSha.slice(0, 7)}^1, lines 1-30):`)
      expect(oldRead.text).toContain('> 15 | const line15 = 15')

      // 3. Staged and unstaged pending changes.
      const stagedLines = [...commitLines]
      stagedLines[4] = 'const line5 = "staged edit"'
      await fs.writeFile(path.join(diffRepo, 'service.ts'), `${stagedLines.join('\n')}\n`)
      git(diffRepo, ['add', 'service.ts'])
      const unstagedLines = [...stagedLines]
      unstagedLines[24] = 'const line25 = "unstaged edit"'
      await fs.writeFile(path.join(diffRepo, 'service.ts'), `${unstagedLines.join('\n')}\n`)

      const stagedRead = await readAttachments(
        sdk,
        [
          {
            kind: 'diff',
            path: 'service.ts',
            source: { kind: 'staged' },
            side: 'new',
            newStartLine: 5,
            newEndLine: 5,
            selectedText: 'const line5 = "staged edit"',
          },
        ],
        diffRepo,
      )
      expect(stagedRead.text).toContain('Surrounding file code (staged index, lines 1-25):')
      expect(stagedRead.text).toContain('>  5 | const line5 = "staged edit"')
      expect(stagedRead.text).toContain('Working tree status: MM service.ts')

      const unstagedRead = await readAttachments(
        sdk,
        [
          {
            kind: 'diff',
            path: 'service.ts',
            source: { kind: 'unstaged' },
            side: 'new',
            newStartLine: 25,
            newEndLine: 25,
            selectedText: 'const line25 = "unstaged edit"',
          },
        ],
        diffRepo,
      )
      expect(unstagedRead.text).toContain('Surrounding file code (working tree, lines 5-30):')
      expect(unstagedRead.text).toContain('> 25 | const line25 = "unstaged edit"')

      // 3b. Partial-line (word) selection includes column attributes, selected range, scope hint, and tooltip preview.
      const partialUnstagedRead = await readAttachments(
        sdk,
        [
          {
            kind: 'diff',
            path: 'service.ts',
            source: { kind: 'unstaged' },
            side: 'new',
            newStartLine: 25,
            newEndLine: 25,
            startColumn: 16,
            endColumn: 28,
            selectedText: 'unstaged edit',
            surroundingDiff: '@@ -22,4 +22,4 @@\n> 25 25 |+const line25 = "unstaged edit"',
          },
        ],
        diffRepo,
      )
      expect(partialUnstagedRead.text).toContain('columns="16-28"')
      expect(partialUnstagedRead.text).toContain('Selected range: line 25, columns 16-28 (1-based inclusive)')
      expect(partialUnstagedRead.text).toContain('Selection scope: partial line selection')
      expect(partialUnstagedRead.text).toContain('Highlighted text:\nunstaged edit')
      expect(partialUnstagedRead.text).toContain("Diff context (lines marked with '>' contain the selection):")
      expect(partialUnstagedRead.shown[0]).toMatchObject({
        name: 'service.ts:25:16-28 (unstaged)',
        kind: 'diff',
      })
      expect(partialUnstagedRead.shown[0]?.detail).toContain('L25:16-28')
      expect(partialUnstagedRead.shown[0]?.detail).toContain('Selected: unstaged edit')

      // 4. Stash diff context.
      git(diffRepo, ['stash', 'push', '-m', 'WIP stash'])
      const stashSha = git(diffRepo, ['rev-parse', 'stash@{0}'])
      const stashRead = await readAttachments(
        sdk,
        [
          {
            kind: 'diff',
            path: 'service.ts',
            source: { kind: 'stash', index: 0, sha: stashSha, baseSha: commitSha, branch: 'feat/diff-ctx', message: 'WIP stash' },
            side: 'new',
            newStartLine: 25,
            newEndLine: 25,
            selectedText: 'const line25 = "unstaged edit"',
          },
        ],
        diffRepo,
      )
      expect(stashRead.text).toContain(`source="stash" sha="${stashSha}"`)
      expect(stashRead.text).toContain('stash@{0} (on feat/diff-ctx: WIP stash)')
      expect(stashRead.text).toContain('Surrounding file code (stash@{0}, lines 5-30):')

      // 5. Rebase conflict diff context + graceful fallback when commit SHA does not exist.
      const conflictRead = await readAttachments(
        sdk,
        [
          {
            kind: 'diff',
            path: 'service.ts',
            source: {
              kind: 'conflict',
              operation: 'rebase',
              pane: 'theirs',
              oursLabel: 'main',
              theirsLabel: 'feat/diff-ctx',
              theirsSha: commitSha,
              ontoSha: baseSha,
              origHeadSha: commitSha,
              rebasedBranch: 'feat/diff-ctx',
              step: 1,
              total: 2,
              lastAction: `pick ${commitSha.slice(0, 7)}`,
            },
            side: 'theirs',
            newStartLine: 15,
            newEndLine: 15,
            selectedText: 'const line15 = "updated in commit"',
            surroundingDiff: 'theirs (feat/diff-ctx) lines 14-16:\n> 15 | const line15 = "updated in commit"',
          },
          {
            kind: 'diff',
            path: 'missing-commit.ts',
            source: { kind: 'commit', sha: '0000000000000000000000000000000000000000' },
            side: 'new',
            newStartLine: 3,
            newEndLine: 3,
            selectedText: 'fallback snippet',
          },
        ],
        diffRepo,
      )
      expect(conflictRead.text).toContain('Diff source: rebase conflict (theirs pane; ours: main, theirs: feat/diff-ctx)')
      expect(conflictRead.text).toContain(`Incoming commit: ${commitSha} (Update line 15 in service)`)
      expect(conflictRead.text).toContain(`Onto commit: ${baseSha}`)
      expect(conflictRead.text).toContain('Rebase step: 1/2')
      expect(conflictRead.text).toContain('Surrounding conflict context (lines marked with \'>\' are highlighted):')
      expect(conflictRead.text).toContain('Highlighted text:\nfallback snippet')
    } finally {
      await fs.rm(diffRepo, { recursive: true, force: true })
    }
  })

  it('prepares selected terminal output as a terminal git-context block', async () => {
    const read = await readAttachments(sdk, [
      {
        kind: 'terminal',
        title: 'zsh',
        cwd: '/tmp/repo',
        selectedText: 'error: boom\nat line 42',
        lineCount: 2,
      },
    ])

    expect(read.images).toEqual([])
    expect(read.text).toContain('<git-context kind="terminal" title="zsh" cwd="/tmp/repo">')
    expect(read.text).toContain('Terminal: zsh\nDirectory: /tmp/repo')
    expect(read.text).toContain('Selected output:\nerror: boom\nat line 42')
    expect(read.shown).toEqual([
      {
        name: 'zsh (2 lines)',
        kind: 'terminal',
        detail: expect.stringContaining('error: boom'),
      },
    ])
  })

  it('includes folder contents, status, and skips gitignored entries for an attached folder', async () => {
    const folderRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-folder-ctx-'))
    try {
      git(folderRepo, ['init', '-b', 'main'])
      await fs.writeFile(path.join(folderRepo, '.gitignore'), 'src/ignored.log\nsrc/build/\n')
      await fs.mkdir(path.join(folderRepo, 'src', 'components'), { recursive: true })
      await fs.mkdir(path.join(folderRepo, 'src', 'empty-sub'), { recursive: true })
      await fs.mkdir(path.join(folderRepo, 'src', 'build'), { recursive: true })
      await fs.mkdir(path.join(folderRepo, 'empty-dir'), { recursive: true })
      await fs.writeFile(path.join(folderRepo, 'src', 'index.ts'), 'export const a = 1\n')
      await fs.writeFile(path.join(folderRepo, 'src', 'components', 'Button.tsx'), 'export const Button = () => null\n')
      git(folderRepo, ['add', '.gitignore', 'src/index.ts', 'src/components/Button.tsx'])
      git(folderRepo, ['commit', '-m', 'Initial commit'])

      await fs.writeFile(path.join(folderRepo, 'src', 'index.ts'), 'export const a = 2\n')
      await fs.writeFile(path.join(folderRepo, 'src', 'ignored.log'), 'ignore me\n')
      await fs.writeFile(path.join(folderRepo, 'src', 'build', 'out.js'), 'console.log(1)\n')

      const read = await readAttachments(sdk, [{ kind: 'folder', path: 'src' }], folderRepo)
      expect(read.images).toEqual([])
      expect(read.text).toContain('<git-context kind="folder" path="src">')
      expect(read.text).toContain(`Folder: src/\nPath: ${path.resolve(folderRepo, 'src')}`)
      expect(read.text).toContain('M src/index.ts')
      expect(read.text).toContain('components/\ncomponents/Button.tsx\nempty-sub/\nindex.ts')
      expect(read.text).not.toContain('ignored.log')
      expect(read.text).not.toContain('build/')
      expect(read.shown).toEqual([
        {
          name: 'src/',
          path: path.resolve(folderRepo, 'src'),
          kind: 'folder',
          detail: 'Folder src/',
        },
      ])

      const emptyRead = await readAttachments(sdk, [{ kind: 'folder', path: 'empty-dir' }], folderRepo)
      expect(emptyRead.text).toContain('Contents:\n[An empty folder.]')
      expect(emptyRead.text).toContain('Status: clean (no uncommitted changes)')
      expect(emptyRead.shown).toEqual([
        {
          name: 'empty-dir/',
          path: path.resolve(folderRepo, 'empty-dir'),
          kind: 'folder',
          detail: 'Folder empty-dir/',
        },
      ])

      await expect(readAttachments(sdk, [{ kind: 'folder', path: 'missing-dir' }], folderRepo)).rejects.toThrow('could not be found')
      await expect(readAttachments(sdk, [{ kind: 'folder', path: 'src/index.ts' }], folderRepo)).rejects.toThrow('not a directory')
      await expect(readAttachments(sdk, [{ kind: 'folder', path: '.git' }], folderRepo)).rejects.toThrow('Cannot attach the .git directory')
      await expect(readAttachments(sdk, [{ kind: 'folder', path: '../outside' }], folderRepo)).rejects.toThrow('outside the repository')
    } finally {
      await fs.rm(folderRepo, { recursive: true, force: true })
    }
  })

  it('prepares GitHub issue attachments with full details, graceful fallback, and truncation', async () => {
    const readFull = await readAttachments(
      sdk,
      [
        {
          kind: 'issue',
          number: 44,
          title: 'Commit and Merge is unusable',
          repoSlug: 'octocat/demo',
          state: 'open',
          author: 'linus',
          labels: ['bug'],
          assignees: ['ada'],
          url: 'https://github.com/octocat/demo/issues/44',
        },
      ],
      '/tmp/repo',
      {
        readGitHubIssue: async (_repoPath, number) => ({
          number,
          title: 'Commit and Merge is unusable after conflict resolution',
          state: 'open',
          stateReason: null,
          author: 'linus',
          authorAvatarUrl: '',
          url: 'https://github.com/octocat/demo/issues/44',
          createdAt: Date.parse('2026-12-01T10:00:00Z'),
          updatedAt: Date.parse('2026-12-02T12:00:00Z'),
          labels: ['bug', 'merge'],
          assignees: ['ada'],
          body: 'Steps to reproduce:\n1. Resolve conflicts\n2. Try to commit',
          comments: [
            {
              author: 'ada',
              createdAt: Date.parse('2026-12-02T11:30:00Z'),
              body: 'Confirmed on macOS.',
              url: 'https://github.com/octocat/demo/issues/44#issuecomment-1',
            },
          ],
          isAuthor: false,
          isAssignee: true,
        }),
      },
    )

    expect(readFull.images).toEqual([])
    expect(readFull.text).toContain(
      '<git-context kind="issue" number="44" repo="octocat/demo" state="open" url="https://github.com/octocat/demo/issues/44">',
    )
    expect(readFull.text).toContain('Issue: #44 — Commit and Merge is unusable after conflict resolution')
    expect(readFull.text).toContain('Repository: octocat/demo')
    expect(readFull.text).toContain('Labels: bug, merge')
    expect(readFull.text).toContain('Description:\nSteps to reproduce:\n1. Resolve conflicts\n2. Try to commit')
    expect(readFull.text).toContain('Comments (1):\nada (2026-12-02T11:30:00.000Z):\nConfirmed on macOS.')
    expect(readFull.shown).toEqual([
      {
        name: '#44 Commit and Merge is unusable after conflict resolution',
        kind: 'issue',
        detail: expect.stringContaining('GitHub Issue octocat/demo#44: Commit and Merge is unusable after conflict resolution'),
      },
    ])

    // Graceful fallback when readGitHubIssue fails (e.g. offline / network error).
    const readFallback = await readAttachments(
      sdk,
      [
        {
          kind: 'issue',
          number: 7,
          title: 'Nothing works',
          repoSlug: 'octocat/demo',
          state: 'closed',
          stateReason: 'not planned',
          author: 'linus',
          labels: ['bug'],
          url: 'https://github.com/octocat/demo/issues/7',
        },
      ],
      '/tmp/repo',
      {
        readGitHubIssue: async () => {
          throw new Error('network down')
        },
      },
    )
    expect(readFallback.text).toContain('Issue: #7 — Nothing works')
    expect(readFallback.text).toContain('State: closed (not planned)')
    expect(readFallback.text).toContain('Note: Full issue description and comments could not be loaded; only list metadata is included.')
    expect(readFallback.shown[0]).toMatchObject({
      name: '#7 Nothing works',
      kind: 'issue',
    })

    // Empty body + commentsUnavailable + truncation cap.
    const longBody = 'x'.repeat(30_000)
    const readTruncated = await readAttachments(
      sdk,
      [
        {
          kind: 'issue',
          number: 99,
          title: 'Huge issue',
          repoSlug: 'octocat/demo',
        },
      ],
      '/tmp/repo',
      {
        readGitHubIssue: async (_repoPath, number) => ({
          number,
          title: 'Huge issue',
          state: 'open',
          stateReason: null,
          author: 'linus',
          authorAvatarUrl: '',
          url: 'https://github.com/octocat/demo/issues/99',
          createdAt: 0,
          updatedAt: 0,
          labels: [],
          assignees: [],
          body: longBody,
          comments: [],
          isAuthor: false,
          isAssignee: false,
        }),
      },
    )
    expect(readTruncated.text).toContain('… (truncated; run `gh issue view 99 --repo octocat/demo` to inspect the rest)')
  })
})
