/**
 * Prepares files, images, and git context items (commits, branches, worktrees,
 * and changed files) attached to an agent chat message: text files go inline as
 * `<file>` blocks, images are converted/resized for model limits, binary/large
 * files or folders are named for the agent's tools, and git items go inline as
 * `<git-context>` blocks with metadata, logs, status, and diffs.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import * as core from '@opengit/core/git'
import {
  describeDiffSource,
  fileBlock,
  formatLineRange,
  gitContextBlock,
  gitContextDetail,
  gitContextLabel,
  isGitContextAttachment,
  looksBinary,
  MAX_INLINE_FILE_BYTES,
  MODEL_IMAGE_TYPES,
  type AgentAttachment,
  type AgentDiffContext,
  type AgentGitContext,
} from '../shared/agentChat'
import type { IssueDetails } from '../shared/types'
import type { PreparedAttachments } from './aiBackend'
import { collectIgnoredPaths } from './fileExplorer'

/** Optional contextual readers supplied by the main process when preparing attachments. */
export interface ReadAttachmentsOptions {
  /** Load full GitHub issue details (body and comments) for a repository checkout. */
  readGitHubIssue?: (repoPath: string, number: number) => Promise<IssueDetails>
}

/** Image conversion and resizing helpers supplied by the active backend. */
export interface AttachmentImageTools {
  detectSupportedImageMimeTypeFromFile(filePath: string): Promise<string | null>
  convertToPng(base64Data: string, mimeType: string): Promise<{ data: string; mimeType: string } | null>
  resizeImage(
    buffer: Buffer,
    mimeType: string,
  ): Promise<{ data: string; mimeType: string; originalWidth: number; originalHeight: number; width: number; height: number; wasResized: boolean } | null>
  formatDimensionNote(resized: { originalWidth: number; originalHeight: number; width: number; height: number; wasResized: boolean }): string | undefined
}

/** The most items that one message takes. */
export const MAX_ATTACHMENTS = 20

/** The largest image read before resizing. */
const MAX_IMAGE_BYTES = 50 * 1024 * 1024

/** Maximum text characters included inline for a single git context attachment. */
export const MAX_GIT_CONTEXT_CHARS = 24_000

function trimGitContext(text: string, hint: string): string {
  const trimmed = text.trimEnd()
  if (trimmed.length <= MAX_GIT_CONTEXT_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_GIT_CONTEXT_CHARS).trimEnd()}\n\n… (truncated; ${hint})`
}

async function openGitRepo(repoPath: string, label: string): Promise<core.Repo> {
  const repo = await core.openRepo(repoPath)
  if (!repo) throw new Error(`${label} is not in a git repository.`)
  return repo
}

async function prepareCommitContext(cwd: string, attachment: Extract<AgentGitContext, { kind: 'commit' }>): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  const repo = await openGitRepo(cwd, `Commit ${attachment.sha.slice(0, 7)}`)
  const fullSha = await repo.text(['rev-parse', '--verify', `${attachment.sha}^{commit}`]).catch(() => '')
  if (!fullSha) throw new Error(`Commit ${attachment.sha.slice(0, 7)} could not be found.`)

  const [header, subject, statText, patch] = await Promise.all([
    repo.text(['show', '-s', '--format=Commit: %H%nAuthor: %an <%ae>%nDate: %aI%nParents: %P%n%n%B', fullSha]).catch(() => ''),
    repo.text(['show', '-s', '--format=%s', fullSha]).catch(() => ''),
    repo.text(['show', '--format=', '--no-color', '--stat', fullSha]).catch(() => ''),
    repo.text(['show', '--format=', '--no-color', '--unified=3', fullSha]).catch(() => ''),
  ])

  const sections = [
    header.trim(),
    statText.trim() ? `Changed files:\n${statText.trim()}` : '',
    patch.trim() ? `Diff:\n${patch.trim()}` : '',
  ].filter(Boolean)

  const resolved: Extract<AgentGitContext, { kind: 'commit' }> = {
    kind: 'commit',
    sha: fullSha,
    summary: attachment.summary || subject || undefined,
  }
  const body = trimGitContext(sections.join('\n\n'), `run \`git show ${fullSha.slice(0, 7)}\` to inspect the rest`)
  return {
    text: gitContextBlock('commit', { sha: fullSha }, body),
    shown: {
      name: gitContextLabel(resolved),
      kind: 'commit',
      detail: gitContextDetail(resolved),
    },
  }
}

async function findBaseBranch(repo: core.Repo, branchName: string, ref: string): Promise<{ name: string; mergeBase: string } | null> {
  const [override, gitflow, remotes] = await Promise.all([
    core.getDefaultBranchOverride(repo).catch(() => null),
    core.gitflowConfig(repo).catch(() => null),
    core.listRemotes(repo).catch(() => []),
  ])
  const ordered = [...remotes].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
    if (a.name === 'origin') return -1
    if (b.name === 'origin') return 1
    return a.name.localeCompare(b.name)
  })
  const remoteDefaults = (
    await Promise.all(
      ordered.map(async (remote) => {
        const name = await core.getDefaultBranch(repo, remote.name).catch(() => null)
        return name ? { name, preferredRemote: remote.name } : null
      }),
    )
  ).filter((entry): entry is { name: string; preferredRemote: string } => Boolean(entry))

  const seen = new Set<string>()
  const candidates: { name: string; preferredRemote?: string }[] = []
  const addCandidate = (entry: { name: string; preferredRemote?: string } | null | undefined): void => {
    if (!entry?.name || seen.has(entry.name)) return
    seen.add(entry.name)
    candidates.push(entry)
  }
  addCandidate(override ? { name: override } : null)
  addCandidate(gitflow?.develop ? { name: gitflow.develop } : null)
  for (const entry of remoteDefaults) addCandidate(entry)
  addCandidate(gitflow?.main ? { name: gitflow.main } : null)
  for (const name of ['main', 'master', 'develop']) addCandidate({ name })

  for (const candidate of candidates) {
    if (candidate.name === branchName) continue
    const localRef = `refs/heads/${candidate.name}`
    const localSha = await repo.text(['rev-parse', '--verify', `${localRef}^{commit}`]).catch(() => '')
    if (localSha) {
      const mergeBase = await repo.text(['merge-base', localRef, ref]).catch(() => '')
      if (mergeBase) return { name: candidate.name, mergeBase }
      continue
    }
    const remotesToTry = [
      ...(candidate.preferredRemote ? [candidate.preferredRemote] : []),
      ...ordered.map((remote) => remote.name).filter((name) => name !== candidate.preferredRemote),
    ]
    for (const remoteName of remotesToTry) {
      const remoteBranchName = `${remoteName}/${candidate.name}`
      if (remoteBranchName === branchName) continue
      const remoteRef = `refs/remotes/${remoteName}/${candidate.name}`
      const remoteSha = await repo.text(['rev-parse', '--verify', `${remoteRef}^{commit}`]).catch(() => '')
      if (!remoteSha) continue
      const mergeBase = await repo.text(['merge-base', remoteRef, ref]).catch(() => '')
      if (mergeBase) return { name: remoteBranchName, mergeBase }
    }
  }
  const headBranch = await repo.text(['symbolic-ref', '--short', 'HEAD']).catch(() => '')
  if (headBranch && headBranch !== branchName) {
    const mergeBase = await repo.text(['merge-base', 'HEAD', ref]).catch(() => '')
    if (mergeBase) return { name: headBranch, mergeBase }
  }
  return null
}

async function prepareBranchContext(cwd: string, attachment: Extract<AgentGitContext, { kind: 'branch' }>): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  const repo = await openGitRepo(cwd, `Branch "${attachment.name}"`)
  const primaryRef = attachment.isRemote ? `refs/remotes/${attachment.name}` : `refs/heads/${attachment.name}`
  let ref = primaryRef
  let tipSha = await repo.text(['rev-parse', '--verify', `${primaryRef}^{commit}`]).catch(() => '')
  if (!tipSha) {
    ref = attachment.name
    tipSha = await repo.text(['rev-parse', '--verify', `${attachment.name}^{commit}`]).catch(() => '')
  }

  if (!tipSha) {
    // Allow an unborn current branch (a repository with no commits yet).
    const unbornHead = await repo.text(['symbolic-ref', '--short', 'HEAD']).catch(() => '')
    if (unbornHead === attachment.name) {
      const resolved: Extract<AgentGitContext, { kind: 'branch' }> = { ...attachment, sha: '' }
      return {
        text: gitContextBlock('branch', { name: attachment.name }, `Branch: ${attachment.name}\nType: local\nStatus: unborn branch (no commits yet)`),
        shown: { name: gitContextLabel(resolved), kind: 'branch', detail: gitContextDetail(resolved) },
      }
    }
    throw new Error(`Branch "${attachment.name}" could not be found.`)
  }

  const [upstream, worktrees, base] = await Promise.all([
    attachment.isRemote ? Promise.resolve('') : repo.text(['rev-parse', '--abbrev-ref', `${ref}@{upstream}`]).catch(() => ''),
    core.listWorktrees(repo).catch(() => []),
    findBaseBranch(repo, attachment.name, ref),
  ])

  const trackingCounts = upstream ? await repo.text(['rev-list', '--left-right', '--count', `${upstream}...${ref}`]).catch(() => '') : ''
  const checkedOutIn = !attachment.isRemote ? worktrees.find((wt) => !wt.isBare && wt.branch === attachment.name) : undefined

  const meta = [
    `Branch: ${attachment.name}`,
    `Type: ${attachment.isRemote ? 'remote-tracking' : 'local'}`,
    `Tip: ${tipSha}`,
    upstream ? `Upstream: ${upstream}${trackingCounts ? ` (behind/ahead: ${trackingCounts.replace(/\s+/g, '/')})` : ''}` : '',
    checkedOutIn ? `Checked out in worktree: ${checkedOutIn.path}` : '',
  ].filter(Boolean)

  const sections = [meta.join('\n')]
  if (base && base.mergeBase !== tipSha) {
    const range = `${base.mergeBase}..${ref}`
    const [log, statText, patch] = await Promise.all([
      repo.text(['log', '--oneline', '-n', '30', range]).catch(() => ''),
      repo.text(['diff', '--no-color', '--stat', base.mergeBase, ref]).catch(() => ''),
      repo.text(['diff', '--no-color', '--unified=2', base.mergeBase, ref]).catch(() => ''),
    ])
    if (log.trim()) sections.push(`Commits ahead of ${base.name} (base ${base.mergeBase.slice(0, 7)}):\n${log.trim()}`)
    if (statText.trim()) sections.push(`Diff stat vs ${base.name}:\n${statText.trim()}`)
    if (patch.trim()) sections.push(`Diff vs ${base.name}:\n${patch.trim()}`)
  } else {
    const [log, latestStat] = await Promise.all([
      repo.text(['log', '--oneline', '-n', '20', ref]).catch(() => ''),
      repo.text(['show', '--format=', '--no-color', '--stat', ref]).catch(() => ''),
    ])
    if (log.trim()) sections.push(`Recent commits:\n${log.trim()}`)
    if (latestStat.trim()) sections.push(`Latest commit files:\n${latestStat.trim()}`)
  }

  const resolved: Extract<AgentGitContext, { kind: 'branch' }> = {
    kind: 'branch',
    name: attachment.name,
    sha: tipSha,
    isRemote: attachment.isRemote,
  }
  const body = trimGitContext(sections.join('\n\n'), `run \`git log\` or \`git diff\` on ${attachment.name} to inspect the rest`)
  return {
    text: gitContextBlock('branch', { name: attachment.name, sha: tipSha, remote: attachment.isRemote ? 'true' : undefined }, body),
    shown: {
      name: gitContextLabel(resolved),
      kind: 'branch',
      detail: gitContextDetail(resolved),
    },
  }
}

async function prepareTagContext(cwd: string, attachment: Extract<AgentGitContext, { kind: 'tag' }>): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  const repo = await openGitRepo(cwd, `Tag "${attachment.name}"`)
  const ref = `refs/tags/${attachment.name}`
  const tipSha = await repo.text(['rev-parse', '--verify', `${ref}^{commit}`]).catch(() => '')
  if (!tipSha) throw new Error(`Tag "${attachment.name}" could not be found.`)

  const [tags, base, previousTag] = await Promise.all([
    core.listTags(repo).catch(() => []),
    findBaseBranch(repo, attachment.name, ref),
    repo.text(['describe', '--tags', '--abbrev=0', `${tipSha}^`]).catch(() => ''),
  ])
  const tagInfo = tags.find((item) => item.name === attachment.name)
  const annotated = tagInfo?.annotated ?? attachment.annotated ?? false
  const message = tagInfo?.message ?? attachment.message

  const meta = [
    `Tag: ${attachment.name}`,
    `Type: ${annotated ? 'annotated' : 'lightweight'}`,
    `Commit: ${tipSha}`,
    tagInfo?.tagger ? `Tagger: ${tagInfo.tagger.name}${tagInfo.tagger.email ? ` <${tagInfo.tagger.email}>` : ''}` : '',
    message ? `Message:\n${message}` : '',
  ].filter(Boolean)

  const sections = [meta.join('\n')]
  if (base && base.mergeBase !== tipSha) {
    const range = `${base.mergeBase}..${ref}`
    const [log, statText, patch] = await Promise.all([
      repo.text(['log', '--oneline', '-n', '30', range]).catch(() => ''),
      repo.text(['diff', '--no-color', '--stat', base.mergeBase, ref]).catch(() => ''),
      repo.text(['diff', '--no-color', '--unified=2', base.mergeBase, ref]).catch(() => ''),
    ])
    if (log.trim()) sections.push(`Commits ahead of ${base.name} (base ${base.mergeBase.slice(0, 7)}):\n${log.trim()}`)
    if (statText.trim()) sections.push(`Diff stat vs ${base.name}:\n${statText.trim()}`)
    if (patch.trim()) sections.push(`Diff vs ${base.name}:\n${patch.trim()}`)
  } else if (previousTag.trim()) {
    const prev = previousTag.trim()
    const range = `${prev}..${ref}`
    const [log, statText, patch] = await Promise.all([
      repo.text(['log', '--oneline', '-n', '30', range]).catch(() => ''),
      repo.text(['diff', '--no-color', '--stat', prev, ref]).catch(() => ''),
      repo.text(['diff', '--no-color', '--unified=2', prev, ref]).catch(() => ''),
    ])
    if (log.trim()) sections.push(`Commits since ${prev}:\n${log.trim()}`)
    if (statText.trim()) sections.push(`Diff stat since ${prev}:\n${statText.trim()}`)
    if (patch.trim()) sections.push(`Diff since ${prev}:\n${patch.trim()}`)
  } else {
    const [log, latestStat] = await Promise.all([
      repo.text(['log', '--oneline', '-n', '20', ref]).catch(() => ''),
      repo.text(['show', '--format=', '--no-color', '--stat', tipSha]).catch(() => ''),
    ])
    if (log.trim()) sections.push(`Recent commits:\n${log.trim()}`)
    if (latestStat.trim()) sections.push(`Tagged commit files:\n${latestStat.trim()}`)
  }

  const resolved: Extract<AgentGitContext, { kind: 'tag' }> = {
    kind: 'tag',
    name: attachment.name,
    sha: tipSha,
    ...(annotated ? { annotated: true } : {}),
    ...(message ? { message } : {}),
  }
  const body = trimGitContext(sections.join('\n\n'), `run \`git show ${attachment.name}\` to inspect the rest`)
  return {
    text: gitContextBlock('tag', { name: attachment.name, sha: tipSha, annotated: annotated ? 'true' : undefined }, body),
    shown: {
      name: gitContextLabel(resolved),
      kind: 'tag',
      detail: gitContextDetail(resolved),
    },
  }
}

async function prepareWorktreeContext(attachment: Extract<AgentGitContext, { kind: 'worktree' }>): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  const wtPath = path.resolve(attachment.path)
  const info = await stat(wtPath).catch(() => null)
  if (!info?.isDirectory()) throw new Error(`Worktree "${attachment.name}" (${wtPath}) could not be found.`)

  const repo = await openGitRepo(wtPath, `Worktree "${attachment.name}"`)
  const [branch, headSha, statusText, logText, stagedStat, stagedDiff, unstagedStat, unstagedDiff] = await Promise.all([
    repo.text(['symbolic-ref', '--short', 'HEAD']).catch(() => ''),
    repo.text(['rev-parse', 'HEAD']).catch(() => ''),
    repo.text(['status', '--short', '--branch']).catch(() => ''),
    repo.text(['log', '--oneline', '-n', '10']).catch(() => ''),
    repo.text(['diff', '--cached', '--no-color', '--stat']).catch(() => ''),
    repo.text(['diff', '--cached', '--no-color', '--unified=2']).catch(() => ''),
    repo.text(['diff', '--no-color', '--stat']).catch(() => ''),
    repo.text(['diff', '--no-color', '--unified=2']).catch(() => ''),
  ])

  const effectiveBranch = branch || attachment.branch
  const meta = [
    `Worktree: ${attachment.name}`,
    `Path: ${wtPath}`,
    attachment.isMain !== undefined ? `Role: ${attachment.isMain ? 'main worktree' : 'linked worktree'}` : '',
    effectiveBranch ? `Branch: ${effectiveBranch}` : headSha ? `HEAD: detached at ${headSha.slice(0, 7)}` : 'HEAD: unborn',
    headSha ? `Commit: ${headSha}` : '',
  ].filter(Boolean)

  const sections = [
    meta.join('\n'),
    statusText.trim() ? `Status:\n${statusText.trim()}` : 'Status: clean',
    logText.trim() ? `Recent commits:\n${logText.trim()}` : '',
    stagedStat.trim() ? `Staged changes stat:\n${stagedStat.trim()}` : '',
    stagedDiff.trim() ? `Staged diff:\n${stagedDiff.trim()}` : '',
    unstagedStat.trim() ? `Unstaged changes stat:\n${unstagedStat.trim()}` : '',
    unstagedDiff.trim() ? `Unstaged diff:\n${unstagedDiff.trim()}` : '',
  ].filter(Boolean)

  const resolved: Extract<AgentGitContext, { kind: 'worktree' }> = {
    kind: 'worktree',
    path: wtPath,
    name: attachment.name,
    branch: effectiveBranch || undefined,
    sha: headSha || attachment.sha || undefined,
    isMain: attachment.isMain,
  }
  const body = trimGitContext(sections.join('\n\n'), `inspect ${wtPath} with your tools for the rest`)
  return {
    text: gitContextBlock('worktree', { name: attachment.name, path: wtPath, branch: effectiveBranch || undefined, sha: headSha || undefined }, body),
    shown: {
      name: gitContextLabel(resolved),
      path: wtPath,
      kind: 'worktree',
      detail: gitContextDetail(resolved),
    },
  }
}

async function prepareFileContext(cwd: string, attachment: Extract<AgentGitContext, { kind: 'file' }>): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  const relativePath = attachment.path.replace(/\\/g, '/').replace(/^\.\//, '')
  const originalPath = attachment.originalPath?.replace(/\\/g, '/').replace(/^\.\//, '')
  const repoRoot = path.resolve(cwd)
  const absolutePath = path.resolve(repoRoot, relativePath)
  const rel = path.relative(repoRoot, absolutePath)
  if (!relativePath || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`File "${attachment.path}" is outside the repository.`)
  }

  const repo = await openGitRepo(cwd, `File "${relativePath}"`)
  const literalPath = `:(literal)${relativePath}`
  const diffPathspecs = originalPath ? [`:(literal)${originalPath}`, literalPath] : [literalPath]

  const [statusOut, stagedDiff, unstagedDiff, fileInfo] = await Promise.all([
    repo
      .run(['status', '--short', '--', ...diffPathspecs])
      .then((res) => res.stdout.trimEnd())
      .catch(() => ''),
    repo.text(['diff', '--cached', '-M', '--no-color', '--unified=3', '--', ...diffPathspecs]).catch(() => ''),
    repo.text(['diff', '-M', '--no-color', '--unified=3', '--', ...diffPathspecs]).catch(() => ''),
    stat(absolutePath).catch(() => null),
  ])

  if (!fileInfo && !statusOut.trim() && !stagedDiff.trim() && !unstagedDiff.trim()) {
    throw new Error(`File "${relativePath}" could not be found.`)
  }

  let contentSection: string
  if (!fileInfo) {
    contentSection = 'Working tree file: deleted (not present on disk)'
  } else if (fileInfo.isDirectory()) {
    contentSection = 'Working tree entry: directory or submodule'
  } else if (fileInfo.size === 0) {
    contentSection = 'Current file content:\n[An empty file.]'
  } else if (fileInfo.size > MAX_INLINE_FILE_BYTES) {
    contentSection = `Current file content:\n[Not included inline: it is ${sizeText(fileInfo.size)}. Read ${relativePath} with your tools if needed.]`
  } else {
    const bytes = await readFile(absolutePath)
    if (looksBinary(bytes)) {
      contentSection = `Current file content:\n[Not included inline: binary file (${sizeText(fileInfo.size)}). Inspect ${relativePath} with your tools if needed.]`
    } else {
      contentSection = `Current file content:\n${bytes.toString('utf8').replace(/^\uFEFF/, '')}`
    }
  }

  const meta = [
    `File: ${relativePath}`,
    `Path: ${absolutePath}`,
    originalPath ? `Renamed from: ${originalPath}` : '',
    statusOut.trim() ? `Status:\n${statusOut}` : 'Status: clean (no uncommitted changes)',
  ].filter(Boolean)

  const sections = [
    meta.join('\n'),
    stagedDiff.trim() ? `Staged diff:\n${stagedDiff.trim()}` : '',
    unstagedDiff.trim() ? `Unstaged diff:\n${unstagedDiff.trim()}` : '',
    contentSection,
  ].filter(Boolean)

  const resolved: Extract<AgentGitContext, { kind: 'file' }> = {
    kind: 'file',
    path: relativePath,
    ...(originalPath ? { originalPath } : {}),
  }
  const body = trimGitContext(sections.join('\n\n'), `inspect ${relativePath} with your tools for the rest`)
  return {
    text: gitContextBlock('file', { path: relativePath, originalPath }, body),
    shown: {
      name: gitContextLabel(resolved),
      path: absolutePath,
      kind: 'file',
      detail: gitContextDetail(resolved),
    },
  }
}

const MAX_FOLDER_LISTING_ENTRIES = 200

async function prepareFolderContext(
  cwd: string,
  attachment: Extract<AgentGitContext, { kind: 'folder' }>,
): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  const relativePath = attachment.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
  const repoRoot = path.resolve(cwd)
  const absolutePath = path.resolve(repoRoot, relativePath)
  const rel = path.relative(repoRoot, absolutePath)
  if (!relativePath || !rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Folder "${attachment.path}" is outside the repository.`)
  }
  if (relativePath.split('/')[0] === '.git') {
    throw new Error('Cannot attach the .git directory.')
  }

  const folderInfo = await stat(absolutePath).catch(() => null)
  if (!folderInfo) {
    throw new Error(`Folder "${relativePath}" could not be found.`)
  }
  if (!folderInfo.isDirectory()) {
    throw new Error(`Folder "${relativePath}" is not a directory.`)
  }

  const repo = await openGitRepo(cwd, `Folder "${relativePath}"`)
  const literalPath = `:(literal)${relativePath}`
  const [statusOut, ignoredPaths] = await Promise.all([
    repo
      .run(['status', '--short', '--', literalPath])
      .then((res) => res.stdout.trimEnd())
      .catch(() => ''),
    collectIgnoredPaths(repo),
  ])

  const listed: string[] = []
  let truncated = false

  const walk = async (absDir: string, repoRelDir: string, localRelDir: string): Promise<void> => {
    if (truncated) return
    const dirents = await readdir(absDir, { withFileTypes: true }).catch(() => [])
    dirents.sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1
      const bDir = b.isDirectory() ? 0 : 1
      if (aDir !== bDir) return aDir - bDir
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })

    for (const dirent of dirents) {
      if (truncated) return
      if (dirent.name === '.git') continue
      const repoRel = `${repoRelDir}/${dirent.name}`
      const localRel = localRelDir ? `${localRelDir}/${dirent.name}` : dirent.name
      const isDir = dirent.isDirectory()
      if (isDir ? ignoredPaths.dirs.has(repoRel) : ignoredPaths.files.has(repoRel)) continue

      if (listed.length >= MAX_FOLDER_LISTING_ENTRIES) {
        truncated = true
        return
      }
      listed.push(isDir ? `${localRel}/` : localRel)
      if (isDir) {
        await walk(path.join(absDir, dirent.name), repoRel, localRel)
      }
    }
  }

  await walk(absolutePath, relativePath, '')

  const meta = [
    `Folder: ${relativePath}/`,
    `Path: ${absolutePath}`,
    statusOut.trim() ? `Status:\n${statusOut}` : 'Status: clean (no uncommitted changes)',
  ]

  const contentsSection =
    listed.length === 0
      ? 'Contents:\n[An empty folder.]'
      : truncated
        ? `Contents:\n${listed.join('\n')}\n\n… (showing first ${MAX_FOLDER_LISTING_ENTRIES} entries; inspect ${relativePath}/ with your tools for the rest)`
        : `Contents:\n${listed.join('\n')}`

  const resolved: Extract<AgentGitContext, { kind: 'folder' }> = {
    kind: 'folder',
    path: relativePath,
  }
  const body = trimGitContext([meta.join('\n'), contentsSection].join('\n\n'), `inspect ${relativePath}/ with your tools for the rest`)
  return {
    text: gitContextBlock('folder', { path: relativePath }, body),
    shown: {
      name: gitContextLabel(resolved),
      path: absolutePath,
      kind: 'folder',
      detail: gitContextDetail(resolved),
    },
  }
}

const SURROUNDING_CODE_RADIUS = 20

async function readDiskText(absolutePath: string): Promise<string | null> {
  const fileInfo = await stat(absolutePath).catch(() => null)
  if (!fileInfo || fileInfo.isDirectory() || fileInfo.size === 0 || fileInfo.size > MAX_INLINE_FILE_BYTES) {
    return null
  }
  const bytes = await readFile(absolutePath).catch(() => null)
  if (!bytes || looksBinary(bytes)) return null
  return bytes.toString('utf8').replace(/^\uFEFF/, '')
}

async function readIndexText(repo: core.Repo, filePath: string): Promise<string | null> {
  const blob = await core.readBlob(repo, `:0:${filePath}`, { maxBytes: MAX_INLINE_FILE_BYTES }).catch(() => null)
  if (!blob || blob.truncated || blob.bytes.includes(0)) return null
  return new TextDecoder().decode(blob.bytes).replace(/^\uFEFF/, '')
}

async function readRevText(repo: core.Repo, rev: string, filePath: string): Promise<string | null> {
  const content = await core.getFileContent(repo, rev, filePath, { maxBytes: MAX_INLINE_FILE_BYTES }).catch(() => null)
  if (!content || content.binary || content.truncated) return null
  return content.content.replace(/^\uFEFF/, '')
}

function formatSurroundingCode(
  content: string,
  startLine: number,
  endLine: number,
): { formatted: string; winStart: number; winEnd: number } | null {
  const rawLines = content.split(/\r?\n/)
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (rawLines.length === 0) return null
  const clampedStart = Math.max(1, Math.min(startLine, rawLines.length))
  const clampedEnd = Math.max(clampedStart, Math.min(endLine, rawLines.length))
  const winStart = Math.max(1, clampedStart - SURROUNDING_CODE_RADIUS)
  const winEnd = Math.min(rawLines.length, clampedEnd + SURROUNDING_CODE_RADIUS)
  const width = String(winEnd).length
  const out: string[] = []
  for (let lineNo = winStart; lineNo <= winEnd; lineNo++) {
    const marker = lineNo >= clampedStart && lineNo <= clampedEnd ? '>' : ' '
    out.push(`${marker} ${String(lineNo).padStart(width)} | ${rawLines[lineNo - 1] ?? ''}`)
  }
  return { formatted: out.join('\n'), winStart, winEnd }
}

async function loadSurroundingCode(
  repo: core.Repo | null,
  attachment: AgentDiffContext,
  relativePath: string,
  oldFile: string,
  safeAbsPath: string | null,
  resolvedCommitSha?: string,
): Promise<{ revLabel: string; winStart: number; winEnd: number; formatted: string } | null> {
  const { source } = attachment
  if (source.kind === 'conflict') return null

  const useOld = attachment.newStartLine === undefined && attachment.oldStartLine !== undefined
  const startLine = useOld ? attachment.oldStartLine : attachment.newStartLine
  if (startLine === undefined) return null
  const endLine = (useOld ? attachment.oldEndLine : attachment.newEndLine) ?? startLine

  let revLabel = ''
  let content: string | null = null

  if (!useOld) {
    switch (source.kind) {
      case 'unstaged':
      case 'worktree':
      case 'againstWorktree':
        if (safeAbsPath) {
          revLabel = 'working tree'
          content = await readDiskText(safeAbsPath)
        }
        break
      case 'staged':
        if (repo) {
          revLabel = 'staged index'
          content = await readIndexText(repo, relativePath)
        }
        break
      case 'commit':
        if (repo) {
          const rev = resolvedCommitSha || source.sha
          revLabel = rev.slice(0, 7)
          content = await readRevText(repo, rev, relativePath)
        }
        break
      case 'range':
        if (repo) {
          revLabel = source.to.slice(0, 12)
          content = await readRevText(repo, source.to, relativePath)
        }
        break
      case 'stash':
        if (repo) {
          const rev = source.sha ?? `stash@{${source.index}}`
          revLabel = `stash@{${source.index}}`
          content = await readRevText(repo, rev, relativePath)
        }
        break
    }
  } else if (repo) {
    switch (source.kind) {
      case 'unstaged':
        revLabel = 'staged index'
        content = await readIndexText(repo, oldFile)
        if (content === null) {
          revLabel = 'HEAD'
          content = await readRevText(repo, 'HEAD', oldFile)
        }
        break
      case 'staged':
      case 'worktree':
        revLabel = 'HEAD'
        content = await readRevText(repo, 'HEAD', oldFile)
        break
      case 'againstWorktree': {
        const rev = resolvedCommitSha || source.sha
        revLabel = rev.slice(0, 7)
        content = await readRevText(repo, rev, oldFile)
        break
      }
      case 'commit': {
        const base = resolvedCommitSha || source.sha
        const rev = `${base}^${(source.parent ?? 0) + 1}`
        revLabel = `${base.slice(0, 7)}^${(source.parent ?? 0) + 1}`
        content = await readRevText(repo, rev, oldFile)
        break
      }
      case 'range':
        revLabel = source.from.slice(0, 12)
        content = await readRevText(repo, source.from, oldFile)
        break
      case 'stash': {
        const rev = source.baseSha ?? `stash@{${source.index}}^1`
        revLabel = source.baseSha ? source.baseSha.slice(0, 7) : `stash@{${source.index}}^1`
        content = await readRevText(repo, rev, oldFile)
        break
      }
    }
  }

  if (content === null) return null
  const slice = formatSurroundingCode(content, startLine, endLine)
  if (!slice) return null
  return { revLabel, ...slice }
}

async function prepareDiffContext(
  cwd: string,
  attachment: Extract<AgentGitContext, { kind: 'diff' }>,
): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  const relativePath = attachment.path.replace(/\\/g, '/').replace(/^\.\//, '')
  const originalPath = attachment.originalPath?.replace(/\\/g, '/').replace(/^\.\//, '')
  const oldFile = originalPath || relativePath
  const repoRoot = path.resolve(cwd)
  const candidatePath = path.resolve(repoRoot, relativePath)
  const rel = path.relative(repoRoot, candidatePath)
  const safeAbsPath = relativePath && !rel.startsWith('..') && !path.isAbsolute(rel) ? candidatePath : null

  const repo = await core.openRepo(cwd).catch(() => null)
  const [repoBranch, repoHeadSha] = repo
    ? await Promise.all([
        attachment.branch ? Promise.resolve('') : repo.text(['symbolic-ref', '--short', 'HEAD']).catch(() => ''),
        attachment.headSha ? Promise.resolve('') : repo.text(['rev-parse', 'HEAD']).catch(() => ''),
      ])
    : ['', '']
  const effectiveBranch = attachment.branch || repoBranch || undefined
  const effectiveHeadSha = attachment.headSha || repoHeadSha || undefined

  let resolvedCommitSha: string | undefined
  let commitHeader = ''
  let commitSubject = ''
  let statusOut = ''
  let rangeFromSha = ''
  let rangeToSha = ''
  let conflictTheirsSubject = ''

  if (repo) {
    const { source } = attachment
    if (source.kind === 'commit' || source.kind === 'againstWorktree') {
      resolvedCommitSha = (await repo.text(['rev-parse', '--verify', `${source.sha}^{commit}`]).catch(() => '')) || source.sha
      const [hdr, subj] = await Promise.all([
        repo.text(['show', '-s', '--format=Commit: %H%nAuthor: %an <%ae>%nDate: %aI%nParents: %P%nSubject: %s', resolvedCommitSha]).catch(() => ''),
        repo.text(['show', '-s', '--format=%s', resolvedCommitSha]).catch(() => ''),
      ])
      commitHeader = hdr.trim()
      commitSubject = subj.trim()
    } else if (source.kind === 'range') {
      const [fromSha, toSha] = await Promise.all([
        repo.text(['rev-parse', '--verify', `${source.from}^{commit}`]).catch(() => ''),
        repo.text(['rev-parse', '--verify', `${source.to}^{commit}`]).catch(() => ''),
      ])
      rangeFromSha = fromSha
      rangeToSha = toSha
    } else if (source.kind === 'unstaged' || source.kind === 'staged' || source.kind === 'worktree') {
      const literalPath = `:(literal)${relativePath}`
      const pathspecs = originalPath ? [`:(literal)${originalPath}`, literalPath] : [literalPath]
      statusOut = await repo
        .run(['status', '--short', '--', ...pathspecs])
        .then((res) => res.stdout.trimEnd())
        .catch(() => '')
    } else if (source.kind === 'conflict' && source.theirsSha) {
      conflictTheirsSubject = await repo.text(['show', '-s', '--format=%s', source.theirsSha]).catch(() => '')
    }
  }

  const resolvedSource =
    attachment.source.kind === 'commit'
      ? {
          ...attachment.source,
          sha: resolvedCommitSha || attachment.source.sha,
          ...(attachment.source.summary || commitSubject ? { summary: attachment.source.summary || commitSubject } : {}),
        }
      : attachment.source.kind === 'againstWorktree'
        ? { ...attachment.source, sha: resolvedCommitSha || attachment.source.sha }
        : attachment.source

  const resolved: AgentDiffContext = {
    ...attachment,
    path: relativePath,
    ...(originalPath ? { originalPath } : {}),
    source: resolvedSource,
    ...(effectiveBranch ? { branch: effectiveBranch } : {}),
    ...(effectiveHeadSha ? { headSha: effectiveHeadSha } : {}),
  }

  const surroundingCode = await loadSurroundingCode(repo, resolved, relativePath, oldFile, safeAbsPath, resolvedCommitSha)

  const workspaceMeta = attachment.workspace
    ? [
        `Workspace: ${attachment.workspace.name} (${attachment.workspace.path})`,
        attachment.workspace.isLinkedWorktree
          ? `Worktree role: linked worktree${attachment.workspace.mainWorktreePath ? ` (main: ${attachment.workspace.mainWorktreePath})` : ''}`
          : '',
        attachment.workspace.workspaceGroup ? `Workspace group: ${attachment.workspace.workspaceGroup}` : '',
      ].filter(Boolean)
    : [`Workspace: ${path.basename(repoRoot)} (${repoRoot})`]

  const oldLineLabel = formatLineRange(attachment.oldStartLine, attachment.oldEndLine)
  const newLineLabel = formatLineRange(attachment.newStartLine, attachment.newEndLine)
  const hasColumns = attachment.startColumn !== undefined && attachment.endColumn !== undefined
  const columnAttr = hasColumns
    ? attachment.startColumn === attachment.endColumn
      ? `${attachment.startColumn}`
      : `${attachment.startColumn}-${attachment.endColumn}`
    : undefined
  const primaryStartLine = attachment.newStartLine ?? attachment.oldStartLine
  const primaryEndLine = (attachment.newStartLine !== undefined ? attachment.newEndLine : attachment.oldEndLine) ?? primaryStartLine
  const selectedRangeLine =
    hasColumns && primaryStartLine !== undefined
      ? primaryStartLine === primaryEndLine
        ? `Selected range: line ${primaryStartLine}, ${
            attachment.startColumn === attachment.endColumn
              ? `column ${attachment.startColumn}`
              : `columns ${attachment.startColumn}-${attachment.endColumn}`
          } (1-based inclusive)`
        : `Selected range: ${primaryStartLine}:${attachment.startColumn}-${primaryEndLine}:${attachment.endColumn} (1-based line:column, inclusive)`
      : ''

  const sourceDetails: string[] = [`Diff source: ${describeDiffSource(resolvedSource)}`]
  if (commitHeader) sourceDetails.push(commitHeader)
  if (resolvedSource.kind === 'range' && (rangeFromSha || rangeToSha)) {
    sourceDetails.push(`Range commits: ${rangeFromSha || resolvedSource.from}..${rangeToSha || resolvedSource.to}`)
  }
  if (resolvedSource.kind === 'stash') {
    if (resolvedSource.sha) sourceDetails.push(`Stash commit: ${resolvedSource.sha}`)
    if (resolvedSource.baseSha) sourceDetails.push(`Stash base commit: ${resolvedSource.baseSha}`)
  }
  if (resolvedSource.kind === 'conflict') {
    if (resolvedSource.theirsSha) {
      sourceDetails.push(`Incoming commit: ${resolvedSource.theirsSha}${conflictTheirsSubject ? ` (${conflictTheirsSubject})` : ''}`)
    }
    if (resolvedSource.ontoSha) sourceDetails.push(`Onto commit: ${resolvedSource.ontoSha}`)
    if (resolvedSource.origHeadSha) sourceDetails.push(`Original HEAD: ${resolvedSource.origHeadSha}`)
    if (resolvedSource.rebasedBranch) sourceDetails.push(`Rebased branch: ${resolvedSource.rebasedBranch}`)
    if (resolvedSource.step !== undefined && resolvedSource.total !== undefined) {
      sourceDetails.push(`Rebase step: ${resolvedSource.step}/${resolvedSource.total}`)
    }
    if (resolvedSource.lastAction) sourceDetails.push(`Last rebase action: ${resolvedSource.lastAction}`)
  }

  const meta = [
    `File: ${relativePath}`,
    safeAbsPath ? `Path: ${safeAbsPath}` : '',
    originalPath ? `Renamed from: ${originalPath}` : '',
    attachment.status ? `Diff status: ${attachment.status}` : '',
    statusOut.trim() ? `Working tree status: ${statusOut.trim()}` : '',
    ...workspaceMeta,
    effectiveBranch ? `Branch: ${effectiveBranch}` : effectiveHeadSha ? `HEAD: detached at ${effectiveHeadSha.slice(0, 7)}` : '',
    effectiveHeadSha ? `HEAD commit: ${effectiveHeadSha}` : '',
    ...sourceDetails,
    attachment.side ? `Side: ${attachment.side}` : '',
    oldLineLabel ? `Old line numbers: ${oldLineLabel}` : '',
    newLineLabel ? `New line numbers: ${newLineLabel}` : '',
    selectedRangeLine,
    hasColumns
      ? 'Selection scope: partial line selection — focus on the exact "Highlighted text" below; the diff and file snippets are surrounding context.'
      : '',
    attachment.section ? `Enclosing section: ${attachment.section}` : '',
  ].filter(Boolean)

  const isConflict = resolvedSource.kind === 'conflict'
  const sections = [
    meta.join('\n'),
    attachment.selectedText ? `Highlighted text:\n${attachment.selectedText}` : '',
    attachment.surroundingDiff
      ? `${isConflict ? 'Surrounding conflict context' : 'Diff context'} (${
          hasColumns ? "lines marked with '>' contain the selection" : "lines marked with '>' are highlighted"
        }):\n${attachment.surroundingDiff}`
      : '',
    surroundingCode
      ? `Surrounding file code (${surroundingCode.revLabel}, lines ${surroundingCode.winStart}-${surroundingCode.winEnd}):\n${surroundingCode.formatted}`
      : '',
  ].filter(Boolean)

  const blockSha =
    resolvedSource.kind === 'commit' || resolvedSource.kind === 'againstWorktree'
      ? resolvedSource.sha
      : resolvedSource.kind === 'stash'
        ? resolvedSource.sha
        : resolvedSource.kind === 'range'
          ? `${resolvedSource.from}..${resolvedSource.to}`
          : resolvedSource.kind === 'conflict'
            ? (resolvedSource.theirsSha ?? effectiveHeadSha)
            : effectiveHeadSha

  const lineAttr = newLineLabel ?? oldLineLabel
  const body = trimGitContext(sections.join('\n\n'), `inspect ${relativePath} with your tools for the rest`)
  return {
    text: gitContextBlock(
      'diff',
      {
        path: relativePath,
        originalPath,
        source: resolvedSource.kind,
        sha: blockSha,
        branch: effectiveBranch,
        lines: lineAttr,
        columns: columnAttr,
        side: attachment.side,
      },
      body,
    ),
    shown: {
      name: gitContextLabel(resolved),
      ...(safeAbsPath ? { path: safeAbsPath } : {}),
      kind: 'diff',
      detail: gitContextDetail(resolved),
    },
  }
}

function prepareTerminalContext(
  attachment: Extract<AgentGitContext, { kind: 'terminal' }>,
  cwd?: string,
): { text: string; shown: PreparedAttachments['shown'][number] } {
  const title = attachment.title.trim() || 'Terminal'
  const effectiveCwd = attachment.cwd || cwd
  const meta = [
    `Terminal: ${title}`,
    effectiveCwd ? `Directory: ${effectiveCwd}` : '',
  ].filter(Boolean)
  const sections = [
    meta.join('\n'),
    attachment.selectedText ? `Selected output:\n${attachment.selectedText}` : '',
  ].filter(Boolean)
  const resolved: Extract<AgentGitContext, { kind: 'terminal' }> = {
    ...attachment,
    title,
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
  }
  const body = trimGitContext(sections.join('\n\n'), 'output was truncated to fit context limits')
  return {
    text: gitContextBlock('terminal', { title, cwd: effectiveCwd }, body),
    shown: {
      name: gitContextLabel(resolved),
      kind: 'terminal',
      detail: gitContextDetail(resolved),
    },
  }
}

async function prepareIssueContext(
  cwd: string | undefined,
  attachment: Extract<AgentGitContext, { kind: 'issue' }>,
  readGitHubIssue?: (repoPath: string, number: number) => Promise<IssueDetails>,
): Promise<{ text: string; shown: PreparedAttachments['shown'][number] }> {
  let details: IssueDetails | null = null
  if (cwd && readGitHubIssue && attachment.number > 0) {
    try {
      details = await readGitHubIssue(cwd, attachment.number)
    } catch {
      details = null
    }
  }

  const repoSlug = attachment.repoSlug?.trim() || undefined
  const title = (details?.title || attachment.title).trim()
  const state = details?.state ?? attachment.state
  const stateReason = details ? details.stateReason : attachment.stateReason
  const author = details?.author || attachment.author || undefined
  const labels = (details ? details.labels : (attachment.labels ?? [])).map((label) => label.trim()).filter(Boolean)
  const assignees = (details ? details.assignees : (attachment.assignees ?? [])).map((assignee) => assignee.trim()).filter(Boolean)
  const url = details?.url || attachment.url || undefined

  const resolved: Extract<AgentGitContext, { kind: 'issue' }> = {
    kind: 'issue',
    number: details?.number ?? attachment.number,
    title,
    ...(repoSlug ? { repoSlug } : {}),
    ...(state ? { state } : {}),
    ...(stateReason !== undefined && stateReason !== null ? { stateReason } : {}),
    ...(author ? { author } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(assignees.length > 0 ? { assignees } : {}),
    ...(url ? { url } : {}),
  }

  const stateLabel = state === 'closed' && stateReason ? `closed (${stateReason})` : state
  const meta = [
    `Issue: #${resolved.number}${title ? ` — ${title}` : ''}`,
    repoSlug ? `Repository: ${repoSlug}` : '',
    stateLabel ? `State: ${stateLabel}` : '',
    author ? `Author: ${author}` : '',
    labels.length > 0 ? `Labels: ${labels.join(', ')}` : '',
    assignees.length > 0 ? `Assignees: ${assignees.join(', ')}` : '',
    url ? `URL: ${url}` : '',
  ].filter(Boolean)

  const sections: string[] = [meta.join('\n')]
  if (details) {
    const bodyText = details.body.trim()
    sections.push(bodyText ? `Description:\n${bodyText}` : 'Description:\n[No description provided.]')
    if (details.comments.length > 0) {
      const formatted = details.comments.map((comment) => {
        const who = comment.author || 'unknown'
        const when = comment.createdAt > 0 ? ` (${new Date(comment.createdAt).toISOString()})` : ''
        const text = comment.body.trim() || '[Empty comment]'
        return `${who}${when}:\n${text}`
      })
      sections.push(`Comments (${details.comments.length}):\n${formatted.join('\n\n---\n\n')}`)
    } else if (details.commentsUnavailable) {
      sections.push(`Comments: unavailable (${details.commentsUnavailable})`)
    }
  } else {
    sections.push('Note: Full issue description and comments could not be loaded; only list metadata is included.')
  }

  const hint = repoSlug
    ? `run \`gh issue view ${resolved.number} --repo ${repoSlug}\` to inspect the rest`
    : `run \`gh issue view ${resolved.number}\` to inspect the rest`
  const body = trimGitContext(sections.join('\n\n'), hint)
  return {
    text: gitContextBlock(
      'issue',
      {
        number: String(resolved.number),
        repo: repoSlug,
        state: resolved.state,
        url,
      },
      body,
    ),
    shown: {
      name: gitContextLabel(resolved),
      kind: 'issue',
      detail: gitContextDetail(resolved),
    },
  }
}

export async function readAttachments(
  tools: AttachmentImageTools,
  attachments: AgentAttachment[],
  cwd?: string,
  options?: ReadAttachmentsOptions,
): Promise<PreparedAttachments> {
  if (attachments.length > MAX_ATTACHMENTS) throw new Error(`A message can take at most ${MAX_ATTACHMENTS} files.`)
  const read: PreparedAttachments = { text: '', images: [], shown: [] }

  const addImage = async (bytes: Uint8Array, mimeType: string, name: string, file?: string) => {
    const label = file ?? name
    let data = Buffer.from(bytes).toString('base64')
    let type = mimeType
    if (!MODEL_IMAGE_TYPES.has(type)) {
      const png = await tools.convertToPng(data, type)
      if (!png) {
        read.text += fileBlock(label, '[Image left out: it could not be made into a PNG.]')
        read.shown.push({ name, path: file })
        return
      }
      ;({ data, mimeType: type } = png)
    }
    const resized = await tools.resizeImage(Buffer.from(data, 'base64'), type)
    if (!resized) {
      read.text += fileBlock(label, '[Image left out: it could not be made small enough to send.]')
      read.shown.push({ name, path: file })
      return
    }
    read.images.push({ type: 'image', data: resized.data, mimeType: resized.mimeType })
    read.text += fileBlock(label, tools.formatDimensionNote(resized) ?? '')
    read.shown.push({ name, path: file, image: `data:${resized.mimeType};base64,${resized.data}` })
  }

  for (const attachment of attachments) {
    if (isGitContextAttachment(attachment)) {
      if (attachment.kind === 'worktree') {
        const prepared = await prepareWorktreeContext(attachment)
        read.text += prepared.text
        read.shown.push(prepared.shown)
        continue
      }
      if (attachment.kind === 'terminal') {
        const prepared = prepareTerminalContext(attachment, cwd)
        read.text += prepared.text
        read.shown.push(prepared.shown)
        continue
      }
      if (attachment.kind === 'issue') {
        const prepared = await prepareIssueContext(cwd, attachment, options?.readGitHubIssue)
        read.text += prepared.text
        read.shown.push(prepared.shown)
        continue
      }
      if (!cwd) throw new Error('No repository path is available to read git context.')
      const prepared =
        attachment.kind === 'commit'
          ? await prepareCommitContext(cwd, attachment)
          : attachment.kind === 'branch'
            ? await prepareBranchContext(cwd, attachment)
            : attachment.kind === 'tag'
              ? await prepareTagContext(cwd, attachment)
              : attachment.kind === 'diff'
                ? await prepareDiffContext(cwd, attachment)
                : attachment.kind === 'folder'
                  ? await prepareFolderContext(cwd, attachment)
                  : await prepareFileContext(cwd, attachment)
      read.text += prepared.text
      read.shown.push(prepared.shown)
      continue
    }
    if (!('path' in attachment)) {
      const bytes = Buffer.from(attachment.data, 'base64')
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${attachment.name} is too large to send.`)
      await addImage(bytes, attachment.mimeType, attachment.name)
      continue
    }
    const file = path.resolve(attachment.path)
    const name = path.basename(file)
    const info = await stat(file).catch(() => null)
    if (!info) throw new Error(`${file} could not be found.`)
    if (info.isDirectory()) {
      read.text += fileBlock(file, '[A folder. Look in it with your tools if you need to.]')
      read.shown.push({ name, path: file })
      continue
    }
    const imageType = await tools.detectSupportedImageMimeTypeFromFile(file)
    if (imageType) {
      if (info.size > MAX_IMAGE_BYTES) throw new Error(`${name} is too large to send.`)
      await addImage(await readFile(file), imageType, name, file)
      continue
    }
    read.shown.push({ name, path: file })
    if (info.size === 0) {
      read.text += fileBlock(file, '[An empty file.]')
      continue
    }
    if (info.size > MAX_INLINE_FILE_BYTES) {
      read.text += fileBlock(file, `[Not put in the message: it is ${sizeText(info.size)}. Read it with your tools if you need it.]`)
      continue
    }
    const bytes = await readFile(file)
    if (looksBinary(bytes)) {
      read.text += fileBlock(file, `[Not put in the message: it is not text (${sizeText(info.size)}). Look at it with your tools if you need to.]`)
      continue
    }
    read.text += fileBlock(file, bytes.toString('utf8').replace(/^﻿/, ''))
  }
  return read
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
