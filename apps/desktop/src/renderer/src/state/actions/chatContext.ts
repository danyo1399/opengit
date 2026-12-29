/** Actions that attach commits, branches, tags, worktrees, changed files, diff snippets, terminal selections, or GitHub issues to the repository's AI chat. */
import type { Branch, FileChange, FileDiff, Sha, Tag, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import {
  normalizeFolderPath,
  validateChatFolderRelativePath,
  type AgentDiffContext,
  type AgentDiffSource,
  type AgentGitContext,
} from '@shared/agentChat'
import { defaultBranchName } from '@shared/defaultBranch'
import type { Issue } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import type { DiffChatSelection } from '@renderer/components/diff/diffActions'
import type { MergeChatSelection } from '@renderer/components/merge/mergeChatContext'
import { useApp } from '@renderer/state/appStore'
import type { DiffTarget, RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { baseName, shortSha } from '@renderer/util/format'
import { isSameOrSubpath, joinPath, samePath } from '@renderer/util/paths'

/** Attach one or more commits to the agent chat and open the chat panel. */
export function addCommitsToChat(store: StoreApi<RepoState>, shas: readonly Sha[]): void {
  const state = store.getState()
  const lookup = new Map((state.graphResults ?? []).map((commit) => [commit.sha, commit.summary]))
  for (const commit of state.commits) lookup.set(commit.sha, commit.summary)
  const items: AgentGitContext[] = shas.map((sha) => ({
    kind: 'commit',
    sha,
    ...(lookup.get(sha) ? { summary: lookup.get(sha) } : {}),
  }))
  state.addChatContext(items)
}

/** Attach a local or remote branch to the agent chat and open the chat panel. */
export function addBranchToChat(store: StoreApi<RepoState>, branch: Branch): void {
  store.getState().addChatContext({
    kind: 'branch',
    name: branch.name,
    ...(branch.sha ? { sha: branch.sha } : {}),
    ...(branch.isRemote ? { isRemote: true } : {}),
  })
}

/** Attach a tag to the agent chat and open the chat panel. */
export function addTagToChat(store: StoreApi<RepoState>, tag: Tag): void {
  store.getState().addChatContext({
    kind: 'tag',
    name: tag.name,
    ...(tag.sha ? { sha: tag.sha } : {}),
    ...(tag.annotated ? { annotated: true } : {}),
    ...(tag.message ? { message: tag.message } : {}),
  })
}

/** Attach a worktree checkout to the agent chat and open the chat panel. */
export function addWorktreeToChat(
  store: StoreApi<RepoState>,
  worktree: Pick<Worktree, 'path' | 'name' | 'branch' | 'sha' | 'isMain'>,
): void {
  store.getState().addChatContext({
    kind: 'worktree',
    path: worktree.path,
    name: worktree.name,
    ...(worktree.branch ? { branch: worktree.branch } : {}),
    ...(worktree.sha ? { sha: worktree.sha } : {}),
    ...(worktree.isMain !== undefined ? { isMain: worktree.isMain } : {}),
  })
}

/** Attach a changed file from the working tree to the agent chat and open the chat panel. */
export function addFileToChat(store: StoreApi<RepoState>, file: Pick<FileChange, 'path' | 'originalPath'>): void {
  store.getState().addChatContext({
    kind: 'file',
    path: file.path,
    ...(file.originalPath ? { originalPath: file.originalPath } : {}),
  })
}

/** Attach one or more files to the agent chat and open the chat panel. */
export function addFilesToChat(
  store: StoreApi<RepoState>,
  files: readonly Pick<FileChange, 'path' | 'originalPath'>[],
): void {
  if (files.length === 0) return
  const items: AgentGitContext[] = files.map((file) => ({
    kind: 'file',
    path: file.path,
    ...(file.originalPath ? { originalPath: file.originalPath } : {}),
  }))
  store.getState().addChatContext(items)
}

/** Attach a working-tree folder to the agent chat and open the chat panel. */
export function addFolderToChat(store: StoreApi<RepoState>, folderPath: string): void {
  const normalized = normalizeFolderPath(folderPath)
  if (!normalized) return
  store.getState().addChatContext({ kind: 'folder', path: normalized })
}

/**
 * Validate a working-tree folder target and open a brand-new, empty, uncommitted
 * built-in Agent Chat draft rooted in that folder (without auto-sending or
 * attaching folder context, and without switching the repository tab).
 */
export async function startAgentChatInFolder(
  store: StoreApi<RepoState>,
  folderPath: string,
  options: { brokenSymlink?: boolean } = {},
): Promise<boolean> {
  if (options.brokenSymlink) {
    toast('error', 'Could not start agent chat', `"${folderPath}" is a broken symbolic link.`)
    return false
  }
  const lexical = validateChatFolderRelativePath(folderPath)
  if (!lexical.ok) {
    toast('error', 'Could not start agent chat', lexical.error)
    return false
  }
  const repoPath = store.getState().path
  const absolute = joinPath(repoPath, lexical.relative)
  if (!isSameOrSubpath(absolute, repoPath) || samePath(absolute, repoPath)) {
    toast('error', 'Could not start agent chat', `Folder "${folderPath}" is outside the repository.`)
    return false
  }
  if (api.chat?.validateFolder) {
    try {
      const check = await api.chat.validateFolder(repoPath, absolute)
      if (!check.valid) {
        toast('error', 'Could not start agent chat', check.error || `Folder "${lexical.relative}" is not a valid directory.`)
        return false
      }
    } catch (cause) {
      toast('error', 'Could not start agent chat', errorMessage(cause))
      return false
    }
  }
  store.getState().startAgentChatInFolder(lexical.relative)
  return true
}

/** Hand off one or all conflicted files to Agent chat with a pre-filled verification prompt. */
export function handoffConflictsToAgent(store: StoreApi<RepoState>, paths?: readonly string[]): void {
  const state = store.getState()
  const targets =
    paths && paths.length > 0
      ? [...paths]
      : (state.status?.files.filter((file) => file.conflicted).map((file) => file.path) ?? [])
  if (targets.length === 0) return

  state.addChatContext(targets.map((path) => ({ kind: 'file', path })))
  const opName = state.operation?.type ?? 'merge'
  const fileList = targets.map((p) => `- ${p}`).join('\n')
  const prompt = [
    `Resolve the ${opName} conflict${targets.length === 1 ? '' : 's'} in:`,
    fileList,
    '',
    'Inspect the surrounding callers and types, combine both sides cleanly without leaving any conflict markers, stage the resolved files, and run relevant typechecks/tests to verify.',
  ].join('\n')
  state.prefillChatDraft(prompt)
}

/** Choose a sensible base branch to compare `branch` against, when one exists. */
function defaultBaseFor(state: RepoState, branch: Branch): string | undefined {
  return defaultBranchName(state, { exclude: branch.name })
}

/** Choose a sensible base branch to compare `tag` against, when one points at another commit. */
function defaultBaseForTag(state: RepoState, tag: Tag): string | undefined {
  const preferred = defaultBranchName(state)
  const branch = preferred ? state.branches.find((item) => item.name === preferred) : undefined
  if (branch && branch.name !== tag.name && branch.sha !== tag.sha) return branch.name
  const current = state.branches.find((item) => item.isLocal && item.isCurrent)
  if (current && current.name !== tag.name && current.sha !== tag.sha) return current.name
  return undefined
}

/** Open a new Agent chat session and auto-send an explanation request for `sha`. */
export function explainCommit(store: StoreApi<RepoState>, sha: Sha, summary?: string): void {
  const state = store.getState()
  const resolvedSummary = summary ?? state.commits.find((commit) => commit.sha === sha)?.summary ?? state.graphResults?.find((commit) => commit.sha === sha)?.summary
  const commitContext: AgentGitContext = {
    kind: 'commit',
    sha,
    ...(resolvedSummary ? { summary: resolvedSummary } : {}),
  }
  const ref = resolvedSummary ? `commit \`${shortSha(sha)}\` ("${resolvedSummary}")` : `commit \`${shortSha(sha)}\``
  const text = `Explain ${ref}. Summarize what changed, why it was made, and highlight any notable details or risks.`
  state.startAgentChat({ text, context: [commitContext], autoSend: true, promptFeature: 'explainChanges' })
}

/** Open a new Agent chat session and auto-send an explanation request for `branch`. */
export function explainBranchChanges(store: StoreApi<RepoState>, branch: Branch): void {
  const state = store.getState()
  const base = defaultBaseFor(state, branch)
  const branchContext: AgentGitContext = {
    kind: 'branch',
    name: branch.name,
    ...(branch.sha ? { sha: branch.sha } : {}),
    ...(branch.isRemote ? { isRemote: true } : {}),
  }
  const text = base
    ? `Explain the changes on branch \`${branch.name}\` compared to \`${base}\`. Summarize the purpose of the branch, key commits, and notable changes.`
    : `Explain the recent changes on branch \`${branch.name}\`. Summarize the purpose of the branch, key commits, and notable changes.`
  state.startAgentChat({ text, context: [branchContext], autoSend: true, promptFeature: 'explainChanges' })
}

/** Open a new Agent chat session and auto-send an explanation request for `tag`. */
export function explainTagChanges(store: StoreApi<RepoState>, tag: Tag): void {
  const state = store.getState()
  const base = defaultBaseForTag(state, tag)
  const tagContext: AgentGitContext = {
    kind: 'tag',
    name: tag.name,
    ...(tag.sha ? { sha: tag.sha } : {}),
    ...(tag.annotated ? { annotated: true } : {}),
    ...(tag.message ? { message: tag.message } : {}),
  }
  const text = base
    ? `Explain the changes at tag \`${tag.name}\` compared to \`${base}\`. Summarize the purpose of the release or changes, key commits, and notable changes.`
    : `Explain the changes at tag \`${tag.name}\`. Summarize the tagged commit, recent changes, and any notable details.`
  state.startAgentChat({ text, context: [tagContext], autoSend: true, promptFeature: 'explainChanges' })
}

/** Open a new Agent chat session and auto-send an explanation request for pending working tree changes. */
export function explainPendingChanges(store: StoreApi<RepoState>): void {
  const state = store.getState()
  const currentWorktree = state.worktrees.find((wt) => !wt.isBare && samePath(wt.path, state.path))
  const head = state.status?.head
  const branch = currentWorktree?.branch ?? (head && (head.type === 'branch' || head.type === 'unborn') ? head.name : undefined)
  const sha = currentWorktree?.sha ?? (head && (head.type === 'branch' || head.type === 'detached') ? head.sha : undefined)
  const worktreeContext: AgentGitContext = {
    kind: 'worktree',
    path: state.path,
    name: currentWorktree?.name ?? state.info?.name ?? baseName(state.path),
    ...(branch ? { branch } : {}),
    ...(sha ? { sha } : {}),
    ...(currentWorktree ? { isMain: currentWorktree.isMain } : state.info ? { isMain: !state.info.isLinkedWorktree } : {}),
  }
  const scope = branch ? `on \`${branch}\`` : 'in this checkout'
  const text = `Explain the pending uncommitted changes ${scope}. Summarize what changed across staged and unstaged files (including any untracked files), the likely intent, and any notable details or potential issues.`
  state.startAgentChat({ text, context: [worktreeContext], autoSend: true, promptFeature: 'explainChanges' })
}

function resolveRepoMetadata(state: RepoState): {
  workspace: NonNullable<AgentDiffContext['workspace']>
  branch?: string
  headSha?: string
} {
  const matchingWorkspaceGroup = useApp
    .getState()
    .workspaces.find((ws) => ws.repoPaths.some((repoPath) => samePath(repoPath, state.path)))
  const workspace: NonNullable<AgentDiffContext['workspace']> = {
    name: state.info?.name ?? baseName(state.path),
    path: state.path,
    ...(state.info?.isLinkedWorktree
      ? { isLinkedWorktree: true, ...(state.info.mainWorktreePath ? { mainWorktreePath: state.info.mainWorktreePath } : {}) }
      : {}),
    ...(matchingWorkspaceGroup ? { workspaceGroup: matchingWorkspaceGroup.name } : {}),
  }
  const head = state.status?.head
  const branch = head && (head.type === 'branch' || head.type === 'unborn') ? head.name : undefined
  const headSha = head && (head.type === 'branch' || head.type === 'detached') ? head.sha : undefined
  return { workspace, branch, headSha }
}

function toDiffSource(state: RepoState, target: DiffTarget): AgentDiffSource {
  switch (target.kind) {
    case 'unstaged':
    case 'staged':
    case 'worktree':
      return { kind: target.kind }
    case 'commit': {
      const summary = state.commits.find((commit) => commit.sha === target.sha)?.summary ?? state.graphResults?.find((commit) => commit.sha === target.sha)?.summary
      return {
        kind: 'commit',
        sha: target.sha,
        ...(summary ? { summary } : {}),
        ...(target.parent !== undefined ? { parent: target.parent } : {}),
      }
    }
    case 'range':
      return { kind: 'range', from: target.from, to: target.to, ...(target.title ? { title: target.title } : {}) }
    case 'againstWorktree':
      return { kind: 'againstWorktree', sha: target.sha }
    case 'stash': {
      const stash = state.stashes.find((item) => item.index === target.index)
      return {
        kind: 'stash',
        index: target.index,
        ...(stash?.sha ? { sha: stash.sha } : {}),
        ...(stash?.baseSha ? { baseSha: stash.baseSha } : {}),
        ...(stash?.branch ? { branch: stash.branch } : {}),
        ...(stash?.message ? { message: stash.message } : {}),
      }
    }
  }
}

/** Attach highlighted lines and surrounding context from a diff view to the agent chat. */
export function addDiffSelectionToChat(
  store: StoreApi<RepoState>,
  { file, target, selection }: { file: FileDiff; target: DiffTarget; selection: DiffChatSelection },
): void {
  const state = store.getState()
  const { workspace, branch, headSha } = resolveRepoMetadata(state)
  const item: AgentDiffContext = {
    kind: 'diff',
    path: file.path,
    ...(file.oldPath && file.oldPath !== file.path ? { originalPath: file.oldPath } : {}),
    status: file.status,
    source: toDiffSource(state, target),
    side: selection.side,
    ...(selection.oldStartLine !== undefined ? { oldStartLine: selection.oldStartLine } : {}),
    ...(selection.oldEndLine !== undefined ? { oldEndLine: selection.oldEndLine } : {}),
    ...(selection.newStartLine !== undefined ? { newStartLine: selection.newStartLine } : {}),
    ...(selection.newEndLine !== undefined ? { newEndLine: selection.newEndLine } : {}),
    ...(selection.startColumn !== undefined && selection.endColumn !== undefined
      ? { startColumn: selection.startColumn, endColumn: selection.endColumn }
      : {}),
    selectedText: selection.selectedText,
    ...(selection.surroundingDiff ? { surroundingDiff: selection.surroundingDiff } : {}),
    ...(selection.section ? { section: selection.section } : {}),
    workspace,
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
  }
  state.addChatContext(item)
}

/** Attach highlighted lines and surrounding conflict context from `MergeTool` to the agent chat. */
export function addConflictSelectionToChat(
  store: StoreApi<RepoState>,
  { path, labels, selection }: { path: string; labels: { ours: string; theirs: string }; selection: MergeChatSelection },
): void {
  const state = store.getState()
  const { workspace, branch, headSha } = resolveRepoMetadata(state)
  const op = state.operation
  const source: Extract<AgentDiffSource, { kind: 'conflict' }> =
    op?.type === 'rebase'
      ? {
          kind: 'conflict',
          operation: 'rebase',
          pane: selection.pane,
          oursLabel: labels.ours,
          theirsLabel: labels.theirs,
          ...(op.stoppedSha ? { theirsSha: op.stoppedSha } : {}),
          ontoSha: op.onto,
          origHeadSha: op.origHead,
          ...(op.branch ? { rebasedBranch: op.branch } : {}),
          step: op.step,
          total: op.total,
          ...(op.lastAction ? { lastAction: op.lastAction } : {}),
        }
      : op
        ? {
            kind: 'conflict',
            operation: op.type,
            pane: selection.pane,
            oursLabel: labels.ours,
            theirsLabel: labels.theirs,
            ...(op.heads[0] ? { theirsSha: op.heads[0] } : {}),
            ...(op.origHead ? { origHeadSha: op.origHead } : {}),
          }
        : {
            kind: 'conflict',
            operation: 'stash',
            pane: selection.pane,
            oursLabel: labels.ours,
            theirsLabel: labels.theirs,
          }

  const item: AgentDiffContext = {
    kind: 'diff',
    path,
    status: 'unmerged',
    source,
    side: selection.pane,
    newStartLine: selection.startLine,
    newEndLine: selection.endLine,
    ...(selection.startColumn !== undefined && selection.endColumn !== undefined
      ? { startColumn: selection.startColumn, endColumn: selection.endColumn }
      : {}),
    selectedText: selection.selectedText,
    ...(selection.surroundingDiff ? { surroundingDiff: selection.surroundingDiff } : {}),
    workspace,
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
  }
  state.addChatContext(item)
}

const CODE_SURROUNDING_RADIUS = 12

/** Attach highlighted lines or sub-line selection from `CodeView`/`CodeEditor` to the agent chat. */
export function addCodeSelectionToChat(
  store: StoreApi<RepoState>,
  {
    path,
    rev,
    lines,
    selection,
  }: {
    path: string
    rev?: string
    lines: readonly string[]
    selection: {
      startLine: number
      endLine: number
      startColumn?: number
      endColumn?: number
      selectedText: string
    }
  },
): void {
  const state = store.getState()
  const { workspace, branch, headSha } = resolveRepoMetadata(state)
  let surroundingDiff: string | undefined
  if (lines.length > 0) {
    const clampedStart = Math.max(1, Math.min(selection.startLine, lines.length))
    const clampedEnd = Math.max(clampedStart, Math.min(selection.endLine, lines.length))
    const winStart = Math.max(1, clampedStart - CODE_SURROUNDING_RADIUS)
    const winEnd = Math.min(lines.length, clampedEnd + CODE_SURROUNDING_RADIUS)
    const width = Math.max(2, String(winEnd).length)
    const contextLines: string[] = []
    for (let lineNo = winStart; lineNo <= winEnd; lineNo++) {
      const marker = lineNo >= clampedStart && lineNo <= clampedEnd ? '>' : ' '
      contextLines.push(`${marker} ${String(lineNo).padStart(width)} | ${lines[lineNo - 1] ?? ''}`)
    }
    surroundingDiff = contextLines.join('\n')
  }

  const item: AgentDiffContext = {
    kind: 'diff',
    path,
    source: rev ? { kind: 'commit', sha: rev } : { kind: 'worktree' },
    side: 'new',
    newStartLine: selection.startLine,
    newEndLine: selection.endLine,
    ...(selection.startColumn !== undefined && selection.endColumn !== undefined
      ? { startColumn: selection.startColumn, endColumn: selection.endColumn }
      : {}),
    selectedText: selection.selectedText,
    ...(surroundingDiff ? { surroundingDiff } : {}),
    workspace,
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
  }
  state.addChatContext(item)
}

/** Attach highlighted text from a built-in terminal to the agent chat and open the chat panel. */
export function addTerminalSelectionToChat(
  store: StoreApi<RepoState>,
  { title, cwd, selectedText }: { title: string; cwd?: string; selectedText: string },
): void {
  const normalized = selectedText.replace(/\r\n/g, '\n').replace(/\s+$/, '')
  if (!normalized.trim()) return
  const lineCount = normalized.split('\n').length
  const state = store.getState()
  state.addChatContext({
    kind: 'terminal',
    title: title || 'Terminal',
    cwd: cwd ?? state.path,
    selectedText: normalized,
    lineCount,
  })
}

/** Attach a GitHub issue to the agent chat and open the chat panel. */
export function addIssueToChat(
  store: StoreApi<RepoState>,
  { issue, repoSlug }: { issue: Issue; repoSlug?: string },
): void {
  const slug = repoSlug?.trim() || undefined
  const labels = issue.labels.map((label) => label.trim()).filter(Boolean)
  const assignees = issue.assignees.map((assignee) => assignee.trim()).filter(Boolean)
  store.getState().addChatContext({
    kind: 'issue',
    number: issue.number,
    title: issue.title,
    ...(slug ? { repoSlug: slug } : {}),
    state: issue.state,
    ...(issue.stateReason !== null ? { stateReason: issue.stateReason } : {}),
    ...(issue.author ? { author: issue.author } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(assignees.length > 0 ? { assignees } : {}),
    ...(issue.url ? { url: issue.url } : {}),
  })
}
