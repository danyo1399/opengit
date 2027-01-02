/**
 * AI assistance: drafts commit messages, explains changes, writes pull request
 * descriptions and suggests merge resolutions. Delegates all model requests to
 * the app's unified `AiBackend`. With no provider configured, commit and stash
 * messages come from a local heuristic instead.
 */
import { Buffer } from 'node:buffer'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import * as core from '@opengit/core/git'
import { parseConflicts, resolveConflicts, type ConflictChoice, type ConflictParse } from '@opengit/core'
import { cleanSessionTitle, taskSlug } from '../shared/agents'
import { generateWorkspaceName } from '../shared/agentNames'
import { applyAiPromptOverrides } from '../shared/aiPrompts'
import type { AgentSessionMeta, AiApi } from '../shared/api'
import { boundAiSummary, buildIssueSummaryRequest } from '../shared/issueAssign'
import { isAiConfigured } from '../shared/settings'
import type { AiConfidence, AiConflictProposal, AiCustomModel, AiHunkProposal, AiModelRef, AiProviderConfig, AiSettings, AppSettings } from '../shared/types'
import type { AiBackend } from './aiBackend'
import { attachDiff3Bases, computeDiff3Blocks, formatBaseContext, formatOperationContext, gatherMergeContext } from './mergeAi'

/** Longest change fed to the model, in characters. */
const MAX_DIFF_CHARS = 12_000
const MAX_UNTRACKED_FILES = 20
const MAX_UNTRACKED_FILE_BYTES = 4_000
const TIMEOUT_MS = 90_000
const TASK_TIMEOUT_MS = 180_000
const FETCH_MODELS_TIMEOUT_MS = 15_000

export interface AiContext {
  backend: AiBackend
  loadSettings: () => Promise<AppSettings>
  saveSettings: (settings: AppSettings) => Promise<void>
  /** Optional serialized updater backed by the main settings write queue + change broadcast. */
  updateAiSettings?: (ai: AiSettings) => Promise<AppSettings>
}

async function openRepository(repoPath: string): Promise<core.Repo> {
  const repo = await core.openRepo(repoPath)
  if (!repo) throw new Error(`Not a git repository: ${repoPath}`)
  return repo
}

/** A trimmed summary of a diff or show command, or `''` when there are no changes. */
async function diffSummary(repo: core.Repo, base: string[]): Promise<string> {
  const [names, stat, patch] = await Promise.all([
    repo.text([...base, '--name-status']),
    repo.text([...base, '--stat']),
    repo.text([...base, '--unified=1']),
  ])
  return [names, stat, patch].filter(Boolean).join('\n\n').trim()
}

/** A trimmed summary of what a commit did, or of the staged changes when no commit is given. */
async function changeSummary(repo: core.Repo, sha?: string): Promise<string> {
  // `git show` handles the first commit too, where `<sha>^` does not exist.
  const base = sha
    ? ['show', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', sha]
    : ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv']
  return (await diffSummary(repo, base)).slice(0, MAX_DIFF_CHARS)
}

function parseNameStatus(output: string): { status: string; path: string }[] {
  return output
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length >= 2)
    .map((parts) => ({ status: parts[0][0], path: parts[parts.length - 1] }))
}

/** File name and change kind of each staged change, e.g. `A\tsrc/app.ts`. */
async function stagedNameStatus(repo: core.Repo): Promise<{ status: string; path: string }[]> {
  return parseNameStatus(await repo.text(['diff', '--cached', '--name-status']))
}

/** File name and change kind of each change in a commit. */
async function commitNameStatus(repo: core.Repo, sha: string): Promise<{ status: string; path: string }[]> {
  return parseNameStatus(await repo.text(['show', '--format=', '--name-status', sha]))
}

/** Read a bounded UTF-8 preview of a regular file, detecting NUL bytes as binary. */
async function readTextPreview(
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; truncated: boolean } | 'binary' | null> {
  try {
    const stat = await fs.lstat(filePath)
    if (!stat.isFile()) return null
    const bytesToRead = Math.min(stat.size, maxBytes)
    if (bytesToRead === 0) return { content: '', truncated: false }
    const handle = await fs.open(filePath, 'r')
    try {
      const buffer = Buffer.allocUnsafe(bytesToRead)
      let bytesRead = 0
      while (bytesRead < bytesToRead) {
        const read = await handle.read(buffer, bytesRead, bytesToRead - bytesRead, bytesRead)
        if (read.bytesRead === 0) break
        bytesRead += read.bytesRead
      }
      const slice = buffer.subarray(0, bytesRead)
      if (slice.includes(0)) return 'binary'
      return { content: slice.toString('utf8'), truncated: stat.size > bytesRead }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** Bounded summary of untracked non-ignored files in the working tree. */
async function untrackedSummary(repo: core.Repo, maxChars: number): Promise<string> {
  const out = (await repo.run(['ls-files', '--others', '--exclude-standard', '-z'])).stdout
  const files = out.split('\0').filter(Boolean)
  if (files.length === 0) return ''

  const names = files.map((file) => `A\t${file}`).join('\n')
  const sections: string[] = []
  let totalLength = names.length

  for (const file of files.slice(0, MAX_UNTRACKED_FILES)) {
    const remaining = maxChars - totalLength - 2
    if (remaining <= 0) break
    const preview = await readTextPreview(path.join(repo.rootDir, file), Math.min(MAX_UNTRACKED_FILE_BYTES, remaining))
    if (!preview) continue
    let section: string
    if (preview === 'binary') {
      section = `Untracked binary file: ${file}`
    } else if (preview.content === '') {
      section = `Untracked empty file: ${file}`
    } else {
      section = `Untracked file: ${file}\n${preview.content}${preview.truncated ? '\n…' : ''}`
    }
    sections.push(section)
    totalLength += section.length + 2
  }

  return [names, ...sections].filter(Boolean).join('\n\n').slice(0, maxChars)
}

/** Bounded summary of unstaged tracked diffs and untracked files in the working tree. */
async function pendingSummary(repo: core.Repo, includeUntracked = true): Promise<string> {
  const [unstaged, untracked] = await Promise.all([
    diffSummary(repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv']),
    includeUntracked ? untrackedSummary(repo, MAX_DIFF_CHARS) : Promise.resolve(''),
  ])
  return [unstaged, untracked].filter(Boolean).join('\n\n').slice(0, MAX_DIFF_CHARS)
}

const KIND: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Changed type of' }

/**
 * The changes `git status --porcelain=v2` lists, each with the letter a commit
 * or stash would record for it: an untracked file is an addition, a change that
 * is staged counts as staged even when it has been edited further since, and an
 * unmerged path counts as modified.
 */
export function changedFilesFromStatus(output: string): { status: string; path: string }[] {
  const files: { status: string; path: string }[] = []
  for (const line of output.split('\n')) {
    if (line.startsWith('? ')) {
      files.push({ status: 'A', path: line.slice(2) })
      continue
    }
    // `1` is an ordinary change, `2` a rename or copy, `u` an unmerged path; `!` is an ignored file.
    const kind = line.charAt(0)
    if (kind !== '1' && kind !== '2' && kind !== 'u') continue
    // An unchanged side is a dot: `.M` is modified in the working tree only, `M.` staged only.
    const [index = '.', worktree = '.'] = line.slice(2, 4)
    // Before the path come the kind, the two status letters, submodule flags, three modes and two
    // object ids (three for an unmerged path). The path is the rest, spaces in it included; a rename
    // is known by the name it is given, which comes before a tab and its old name.
    const path = line.split(' ').slice(kind === 'u' ? 10 : 8).join(' ').split('\t')[0]
    if (path) files.push({ status: kind === 'u' ? 'M' : index !== '.' ? index : worktree, path })
  }
  return files
}

/**
 * A conventional-commit style message worked out from the files alone. It is
 * only a starting point, but it is available offline and without a key.
 */
export function suggestCommitMessage(files: readonly { status: string; path: string }[]): string {
  if (files.length === 0) return ''
  const base = (file: { path: string }) => file.path.slice(file.path.lastIndexOf('/') + 1)
  const lower = files.map((file) => file.path.toLowerCase())
  const only = (status: string) => files.every((file) => file.status === status)
  const allMatching = (pattern: RegExp) => lower.every((path) => pattern.test(path))

  let type = 'feat'
  if (allMatching(/(^|\/)[^/]*\.(test|spec)\.[jt]sx?$|^tests?\//)) type = 'test'
  else if (allMatching(/\.md$|^docs?\//)) type = 'docs'
  else if (allMatching(/(^|\/)(package(-lock)?\.json|tsconfig.*\.json|\.?eslint.*|\.?prettier.*|\.editorconfig|\.gitignore|dockerfile|makefile)$/)) type = 'chore'
  else if (allMatching(/\.(css|scss|less|html)$/)) type = 'style'
  else if (only('D')) type = 'chore'
  else if (only('A')) type = 'feat'
  else if (only('M')) type = 'fix'

  const verb = only('A') ? 'add' : only('D') ? 'remove' : only('R') ? 'rename' : 'update'
  const names = [...new Set(files.map(base))].slice(0, 3)
  const more = files.length > names.length ? ` and ${files.length - names.length} more` : ''
  const subject = `${type}: ${verb} ${names.join(', ')}${more}`.slice(0, 72)

  const body = files
    .slice(0, 10)
    .map((file) => `- ${KIND[file.status] ?? 'Changed'} ${file.path}`)
    .join('\n')
  return body ? `${subject}\n\n${body}` : subject
}

/**
 * A starting point for the message of a stash, from the files it holds. It is
 * one line, the subject: a stash's message is a label, and the field it is
 * typed into holds no line breaks.
 */
export function suggestStashMessage(files: readonly { status: string; path: string }[]): string {
  if (files.length === 0) return ''
  // A stash is work in progress rather than a finished change, so it says so instead of the type.
  return suggestCommitMessage(files).split('\n')[0].replace(/^[a-z]+(?:\([^)]*\))?: /, 'WIP: ')
}

/**
 * Strip the markdown fence a model tends to add around file contents. What
 * was fenced comes back ending in the line ending that ended its last line,
 * as a closing fence starts on a line of its own.
 */
export function unfence(text: string): string {
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```\s*$/.exec(text)
  return fenced ? `${fenced[1]}\n` : text
}

/**
 * A resolved file ends as the file being resolved ends: with a final line
 * ending where that has one, without one where it has none. A model's answer
 * cannot always say which, as a fence has the first and a trimmed reply the
 * second, so the file says it.
 */
export function matchEndOf(text: string, original: string): string {
  return original.endsWith('\n') ? (text.endsWith('\n') ? text : `${text}\n`) : text.replace(/\n+$/, '')
}

const READ_ONLY_TOOLS_NOTE =
  'You have read-only codebase and git inspection tools (read, grep, find, ls, git) rooted in the repository. Use them whenever you need surrounding file context, callers, types, imports, tests, or commit history; if the provided context is already sufficient, answer directly.'
const COMMIT_SYSTEM =
  'You write git commit messages. Reply with the commit message only: a summary line of at most 72 characters in conventional-commit form (type: subject), followed, when useful, by a blank line and a short body. No markdown, no quotes, no commentary.'
const STASH_SYSTEM =
  'You write git stash messages. Reply with a single concise one-line stash message (at most 72 characters) describing the uncommitted work in progress. No markdown, no quotes, no commentary.'
const EXPLAIN_SYSTEM =
  `You explain git commits to a developer. Reply in short markdown: one sentence on what the change does, then up to five bullets on the notable parts of the diff. No preamble. ${READ_ONLY_TOOLS_NOTE}`
const EXPLAIN_BRANCH_SYSTEM =
  `You explain a git branch's changes to a developer. Reply in short markdown: one sentence summarising the purpose of the branch, then up to six bullets on the notable changes. No preamble. ${READ_ONLY_TOOLS_NOTE}`
const PR_DESCRIPTION_SYSTEM =
  `You write pull request descriptions. Reply in markdown with a "## Summary" section of up to five bullets and a "## Testing" section suggesting how to verify the change. No title, no commentary. ${READ_ONLY_TOOLS_NOTE}`
const RESOLVE_SYSTEM =
  `You resolve git merge conflicts. ${READ_ONLY_TOOLS_NOTE} Reply with the complete resolved file content only: no markdown fences, no markers, no commentary. Keep both sides when they change different things and follow the style of the surrounding code.`
const RESOLVE_STRUCTURED_SYSTEM =
  `You resolve git merge conflicts. ${READ_ONLY_TOOLS_NOTE} Reply with valid JSON only (no markdown fences, no prose outside JSON): {"summary":"one-sentence summary","hunks":[{"index":0,"confidence":"high"|"medium"|"low","explanation":"concise reason for this merge","resolution":"exact replacement lines for this conflict block without conflict markers"}]}. Include one entry per conflict index requested. Keep both sides when they change different things and preserve indentation and style. When BASE (common ancestor) content is provided, compare each side against it to identify intentional edits and deletions: never resurrect code that BASE shows one side removed and the other left unchanged. Honor the semantics in the Operation & Git Context section, e.g. during a rebase OURS is the target branch and THEIRS is the commit being replayed, and during a revert the goal is to undo the reverted commit while preserving unrelated OURS work.`
const TRUNCATED_CONFLICT_ERROR =
  "The model's response was cut off before finishing. Try resolving one conflict at a time or raising the model's output token limit."
function normalizeConfidence(value: unknown): AiConfidence {
  return value === 'high' || value === 'low' ? value : 'medium'
}

function resolutionLines(value: unknown): string[] | null {
  if (typeof value === 'string') {
    const normalized = value.replace(/\r\n?/g, '\n').replace(/\n$/, '')
    return normalized === '' ? [] : normalized.split('\n')
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value
  }
  return null
}

/**
 * Parse a structured JSON conflict proposal from the model, or fall back to
 * treating the raw answer as a plain resolved file when the model did not emit JSON.
 */
export function parseConflictProposal(
  raw: string,
  parse: ConflictParse,
  originalResult: string,
  targetIndex?: number,
): AiConflictProposal {
  const trimmed = unfence(raw).trim()
  const jsonText = trimmed.startsWith('{') ? trimmed : (trimmed.match(/\{[\s\S]*\}/)?.[0] ?? '')
  let parsed: Record<string, unknown> | null = null
  if (jsonText) {
    try {
      const value = JSON.parse(jsonText) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
    } catch {
      parsed = null
    }
  }

  if (parsed && Array.isArray(parsed.hunks) && parse.conflicts.length > 0) {
    const hunksByIndex = new Map<number, AiHunkProposal>()
    for (const item of parsed.hunks) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const index = typeof record.index === 'number' ? Math.trunc(record.index) : -1
      if (index < 0 || index >= parse.conflicts.length) continue
      if (targetIndex !== undefined && index !== targetIndex) continue
      const lines = resolutionLines(record.resolution)
      if (!lines) continue
      hunksByIndex.set(index, {
        index,
        lines,
        explanation: typeof record.explanation === 'string' ? record.explanation.trim() : '',
        confidence: normalizeConfidence(record.confidence),
      })
    }

    if (hunksByIndex.size > 0) {
      const hunks = [...hunksByIndex.values()].sort((a, b) => a.index - b.index)
      const choices: ConflictChoice[] = parse.conflicts.map((block, index) => {
        const proposed = hunksByIndex.get(index)
        return proposed ? { lines: proposed.lines } : { lines: parse.lines.slice(block.start, block.end + 1) }
      })
      const resolvedText = matchEndOf(resolveConflicts(parse, choices), originalResult)
      const summary = typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : undefined
      return { hunks, resolvedText, ...(summary ? { summary } : {}) }
    }
  }

  return {
    hunks: [],
    resolvedText: matchEndOf(unfence(raw), originalResult),
  }
}

function conflictPromptSnippet(parse: ConflictParse, targetIndex: number): string {
  const block = parse.conflicts[targetIndex]
  if (!block) return ''
  const contextBefore = Math.max(0, block.start - 30)
  const contextAfter = Math.min(parse.lines.length, block.end + 31)
  return parse.lines.slice(contextBefore, contextAfter).join('\n')
}

export const SESSION_META_SYSTEM =
  'You name coding agent sessions and git branches. Reply with JSON only: {"sessionName":"...","branchName":"..."} (omit branchName or sessionName if not requested). sessionName must be a concise 2-6 word title in plain text (at most 50 characters, no quotes or markdown). branchName must be a valid lowercase git branch slug (2-5 words, letters/digits/hyphens with at most one "/" prefix like feat/ or fix/, at most 48 characters).'

export const ISSUE_SUMMARY_SYSTEM =
  'You summarize software issues into a concise task brief for a coding agent. Cover what to build or fix, acceptance criteria, and likely affected areas when discernible from the issue. Write concise plain markdown (at most 1500 characters). Reply with the task brief only: no preamble, no sign-off, and do not include the issue URL (the application adds the link separately).'

/** Normalize a candidate string into a safe, git-valid lowercase branch name, or '' if unusable. */
export function sanitizeBranchName(raw: string): string {
  const cleaned = raw
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/\.lock(?:$|\/)/g, '-')
    .replace(/[^a-z0-9/-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/-+/g, '-')
  const segments = cleaned
    .split('/')
    .map((segment) => segment.replace(/^-+|-+$/g, '').replace(/^\.+|\.+$/g, ''))
    .filter(Boolean)
    .slice(0, 2)
  const joined = segments.join('/').slice(0, 48).replace(/[-/]+$/g, '')
  if (!joined || joined === 'head' || joined.includes('..') || joined.includes('@{')) return ''
  return joined
}

/** Return `candidate` or `<candidate>-2`, `<candidate>-3`, ... avoiding case-insensitive collisions with `existing`. */
export function uniqueBranchName(candidate: string, existing: readonly string[]): string {
  const taken = new Set(existing.map((item) => item.toLowerCase()))
  const stem = candidate || 'agent'
  if (!taken.has(stem.toLowerCase())) return stem
  for (let attempt = 2; ; attempt++) {
    const next = `${stem}-${attempt}`
    if (!taken.has(next.toLowerCase())) return next
  }
}

/** Deterministic offline fallback for session name and optional branch name. */
export function fallbackSessionMeta(
  prompt: string,
  attachmentNames: readonly string[],
  existingBranches: readonly string[],
  needBranch: boolean,
): AgentSessionMeta {
  const trimmedPrompt = prompt.trim()
  const attachmentLabel =
    attachmentNames.length > 0
      ? `Inspect ${attachmentNames[0]}${attachmentNames.length > 1 ? ` +${attachmentNames.length - 1}` : ''}`
      : ''
  const sessionName = cleanSessionTitle(trimmedPrompt) || cleanSessionTitle(attachmentLabel)
  if (!needBranch) return { sessionName }
  if (!trimmedPrompt && attachmentNames.length === 0) {
    return { sessionName, branchName: generateWorkspaceName(existingBranches) }
  }
  const branchStem = sanitizeBranchName(taskSlug(cleanSessionTitle(trimmedPrompt) || attachmentNames[0] || '')) || 'task'
  return { sessionName, branchName: uniqueBranchName(branchStem, existingBranches) }
}

/**
 * The models endpoint path for a provider's wire format. OpenAI-compatible
 * endpoints serve it at `{baseUrl}/models`; Anthropic at `{baseUrl}/v1/models`
 * (unless the base URL already ends in `/v1`).
 */
export function modelsEndpointUrl(baseUrl: string, api: AiProviderConfig['api']): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  const anthropic = api === 'anthropic-messages'
  if (anthropic && /\/v1$/.test(base)) return `${base}/models`
  return anthropic ? `${base}/v1/models` : `${base}/models`
}

/** Normalize one entry of a models listing into a custom model, or null when it carries no usable id. */
export function parseFetchedModel(entry: unknown): AiCustomModel | null {
  if (!entry || typeof entry !== 'object') return null
  const item = entry as Record<string, unknown>
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (!id) return null
  const displayName = typeof item.display_name === 'string' ? item.display_name.trim() : typeof item.name === 'string' ? item.name.trim() : ''
  return { id, ...(displayName && displayName !== id ? { name: displayName } : {}), images: true }
}

/** Parse the JSON returned by the AI model, falling back cleanly per field when malformed. */
export function parseAgentSessionMeta(
  raw: string,
  fallback: AgentSessionMeta,
  existingBranches: readonly string[],
  needBranch: boolean,
  needSessionName = true,
): AgentSessionMeta {
  const unfenced = unfence(raw).trim()
  const jsonText = unfenced.startsWith('{') ? unfenced : (unfenced.match(/\{[\s\S]*\}/)?.[0] ?? '')
  let parsed: Record<string, unknown> | null = null
  if (jsonText) {
    try {
      const value = JSON.parse(jsonText) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
    } catch {
      parsed = null
    }
  }
  const aiSessionName =
    needSessionName && typeof parsed?.sessionName === 'string' ? cleanSessionTitle(parsed.sessionName, 60) : ''
  const sessionName = needSessionName ? aiSessionName || fallback.sessionName : ''
  if (!needBranch) return { sessionName }
  const aiBranch = typeof parsed?.branchName === 'string' ? sanitizeBranchName(parsed.branchName) : ''
  const branchName = aiBranch ? uniqueBranchName(aiBranch, existingBranches) : fallback.branchName
  return { sessionName, branchName }
}

export function createAiApi(context: AiContext): AiApi {
  const aiOf = async (): Promise<AiSettings> => (await context.loadSettings()).ai

  const ask = async (system: string, prompt: string, whole = false, model?: AiModelRef): Promise<string> => {
    const result = await context.backend.complete({ system, prompt, model, timeoutMs: TIMEOUT_MS })
    return whole ? result.text : result.text.trim()
  }

  const askWithRepo = async (
    repo: core.Repo,
    system: string,
    prompt: string,
    options?: { whole?: boolean; timeoutMs?: number },
  ): Promise<string> => {
    const result = await context.backend.runReadOnlyTask({
      cwd: repo.rootDir,
      system,
      prompt,
      timeoutMs: options?.timeoutMs ?? TASK_TIMEOUT_MS,
    })
    return options?.whole ? result.text : result.text.trim()
  }

  const withProvider = async <T>(fallback: () => Promise<T>, run: (ai: AiSettings) => Promise<T>): Promise<T> => {
    const ai = await aiOf()
    return isAiConfigured(ai) ? run(ai) : fallback()
  }

  /** Draft a commit message for staged changes (falling back to all pending changes), or for a commit when `sha` is given. */
  async function commitMessage(repoPath: string, sha?: string): Promise<string> {
    const repo = await openRepository(repoPath)
    if (sha) {
      return withProvider(
        async () => suggestCommitMessage(await commitNameStatus(repo, sha)),
        async (ai) => {
          const change = await changeSummary(repo, sha)
          return change
            ? ask(applyAiPromptOverrides(COMMIT_SYSTEM, ai.promptOverrides, 'commitMessage'), `Write a commit message for this change:\n\n${change}`)
            : ''
        },
      )
    }
    return withProvider(
      async () => {
        const staged = await stagedNameStatus(repo)
        return suggestCommitMessage(staged.length > 0 ? staged : await workingNameStatus(repo))
      },
      async (ai) => {
        const system = applyAiPromptOverrides(COMMIT_SYSTEM, ai.promptOverrides, 'commitMessage')
        const staged = await changeSummary(repo)
        if (staged) return ask(system, `Write a commit message for these staged changes:\n\n${staged}`)
        const pending = await pendingSummary(repo)
        if (!pending) return ''
        return ask(system, `Write a commit message for these uncommitted changes:\n\n${pending}`)
      },
    )
  }

  /** A short description of the uncommitted changes, staged or not. */
  async function stashMessage(repoPath: string, options?: { includeUntracked?: boolean }): Promise<string> {
    const includeUntracked = options?.includeUntracked ?? true
    const repo = await openRepository(repoPath)
    return withProvider(
      async () => {
        const staged = await stagedNameStatus(repo)
        return suggestStashMessage(staged.length > 0 ? staged : await workingNameStatus(repo, includeUntracked))
      },
      async (ai) => {
        const [staged, pending] = await Promise.all([changeSummary(repo), pendingSummary(repo, includeUntracked)])
        const combined = [staged, pending].filter(Boolean).join('\n\n').slice(0, MAX_DIFF_CHARS)
        if (!combined) return ''
        return ask(
          applyAiPromptOverrides(STASH_SYSTEM, ai.promptOverrides, 'stashMessage'),
          `Write a short message describing the current uncommitted changes:\n\n${combined}`,
        )
      },
    )
  }

  return {
    async status() {
      const ai = await aiOf()
      if (!isAiConfigured(ai)) return { configured: false, model: null }
      const resolved = await context.backend.resolveModel()
      return {
        configured: resolved !== null,
        model: resolved ? { provider: resolved.provider, id: resolved.id } : null,
      }
    },

    listCatalogProviders: () => context.backend.listCatalogProviders(),

    getCatalogRefreshStatus: async () =>
      (await context.backend.getCatalogRefreshStatus?.()) ?? {
        state: 'idle',
        refreshing: false,
        lastAttemptAt: null,
        lastSuccessAt: null,
        hasCachedCatalog: false,
        message: null,
        error: null,
      },

    refreshModelCatalog: async () =>
      (await context.backend.refreshModelCatalog?.({ force: true })) ?? {
        state: 'idle',
        refreshing: false,
        lastAttemptAt: null,
        lastSuccessAt: null,
        hasCachedCatalog: false,
        message: null,
        error: null,
      },

    listModels: () => context.backend.listAvailableModels(),

    listManageableModels: () =>
      context.backend.listManageableModels
        ? context.backend.listManageableModels()
        : context.backend.listAvailableModels(),

    async fetchModels(provider) {
      const baseUrl = provider.baseUrl?.trim()
      if (!baseUrl) throw new Error('This provider has no base URL to ask for its model list.')
      // Built with Headers so case-insensitive keys: a custom header replaces a derived
      // one (and vice versa) instead of joining into a single comma-merged duplicate.
      const headers = new Headers()
      headers.set('accept', 'application/json')
      for (const [key, value] of Object.entries(provider.headers ?? {})) headers.set(key, value)
      const apiKey = provider.apiKey.trim()
      if (apiKey) {
        if (provider.api === 'anthropic-messages') {
          if (!headers.has('x-api-key')) headers.set('x-api-key', apiKey)
        } else if (!headers.has('authorization')) {
          headers.set('authorization', `Bearer ${apiKey}`)
        }
      }
      if (provider.api === 'anthropic-messages' && !headers.has('anthropic-version')) {
        headers.set('anthropic-version', '2023-06-01')
      }
      let response: Response
      try {
        response = await fetch(modelsEndpointUrl(baseUrl, provider.api), {
          headers,
          signal: AbortSignal.timeout(FETCH_MODELS_TIMEOUT_MS),
        })
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined
        const detail = cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error)
        throw new Error(`The AI endpoint could not be reached: ${detail}`)
      }
      if (!response.ok) {
        throw new Error(`The endpoint answered ${response.status} ${response.statusText || ''}`.trim() + ` when listing models.`)
      }
      let parsed: unknown
      try {
        parsed = await response.json()
      } catch {
        throw new Error('The endpoint did not return a model list as JSON.')
      }
      const data = parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data) ? (parsed as { data: unknown[] }).data : []
      const models = data.map(parseFetchedModel).filter((model): model is AiCustomModel => model !== null)
      // De-duplicate by id, keeping the first occurrence.
      const seen = new Set<string>()
      return models.filter((model) => (seen.has(model.id) ? false : (seen.add(model.id), true)))
    },

    async updateSettings(ai) {
      if (context.updateAiSettings) {
        const saved = await context.updateAiSettings(ai)
        await context.backend.syncSettings(saved.ai)
        return
      }
      const settings = await context.loadSettings()
      await context.saveSettings({ ...settings, ai })
      await context.backend.syncSettings(ai)
    },

    async test(model) {
      try {
        const result = await context.backend.complete({
          system: 'Reply with the single word: OK',
          prompt: 'Hello',
          model,
          timeoutMs: TIMEOUT_MS,
        })
        return { ok: true, message: `Connected to ${result.model.name}: ${result.text.trim().slice(0, 60)}` }
      } catch (error) {
        let message = error instanceof Error ? error.message : String(error)
        const cause = error instanceof Error ? error.cause : undefined
        if (message === 'fetch failed' && cause instanceof Error) message = `The AI endpoint could not be reached: ${cause.message}`
        return { ok: false, message }
      }
    },

    commitMessage,

    async explainCommit(repoPath, sha) {
      const [repo, ai] = await Promise.all([openRepository(repoPath), aiOf()])
      const change = await changeSummary(repo, sha)
      return askWithRepo(
        repo,
        applyAiPromptOverrides(EXPLAIN_SYSTEM, ai.promptOverrides, 'explainChanges'),
        `Explain this commit:\n\n${change}`,
      )
    },

    async explainBranch(repoPath, branch, base) {
      const [repo, ai] = await Promise.all([openRepository(repoPath), aiOf()])
      const system = applyAiPromptOverrides(EXPLAIN_BRANCH_SYSTEM, ai.promptOverrides, 'explainChanges')
      const [branchSha, baseSha] = await Promise.all([
        repo.text(['rev-parse', '--verify', `${branch}^{commit}`]).catch(() => ''),
        base && base !== branch ? repo.text(['merge-base', base, branch]).catch(() => '') : Promise.resolve(''),
      ])
      if (base && baseSha && branchSha && baseSha !== branchSha) {
        const range = `${baseSha}..${branch}`
        const [log, names, stat, patch] = await Promise.all([
          repo.text(['log', '--oneline', '-n', '30', range]).catch(() => ''),
          repo.text(['diff', '--no-color', '--name-status', baseSha, branch]).catch(() => ''),
          repo.text(['diff', '--no-color', '--stat', baseSha, branch]).catch(() => ''),
          repo.text(['diff', '--no-color', '--unified=1', baseSha, branch]).catch(() => ''),
        ])
        const diff = `${names}\n\n${stat}\n\n${patch}`.slice(0, MAX_DIFF_CHARS)
        return askWithRepo(
          repo,
          system,
          `Explain the changes on branch "${branch}" compared to "${base}":\n\nCommits:\n${log}\n\nDiff:\n${diff}`,
        )
      }
      const [log, change] = await Promise.all([
        repo.text(['log', '--oneline', '-n', '10', branch]).catch(() => ''),
        changeSummary(repo, branch).catch(() => ''),
      ])
      return askWithRepo(
        repo,
        system,
        `Explain the recent changes on branch "${branch}":\n\nRecent commits:\n${log}\n\nLatest commit diff:\n${change}`,
      )
    },

    stashMessage,

    async pullRequestDescription(repoPath, base, head) {
      const [repo, ai] = await Promise.all([openRepository(repoPath), aiOf()])
      const mergeBase = (await repo.text(['merge-base', base, head]).catch(() => '')).trim()
      const diffFrom = mergeBase || base
      const [log, rangeDiff] = await Promise.all([
        repo.text(['log', '--oneline', `${base}..${head}`]).catch(() => ''),
        diffSummary(repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', diffFrom, head]).catch(() => ''),
      ])
      const diff = (rangeDiff || (await changeSummary(repo, head).catch(() => ''))).slice(0, MAX_DIFF_CHARS)
      return askWithRepo(
        repo,
        applyAiPromptOverrides(PR_DESCRIPTION_SYSTEM, ai.promptOverrides, 'pullRequest'),
        `Commits:\n${log}\n\nDiff (${diffFrom}..${head}):\n${diff}`,
      )
    },

    async resolveConflict(repoPath, path) {
      const [repo, ai] = await Promise.all([openRepository(repoPath), aiOf()])
      const stages = await core.getMergeStages(repo, path)
      if (stages.binary) throw new Error('This is a binary file; it cannot be merged as text.')
      const result = await context.backend.runReadOnlyTask({
        cwd: repo.rootDir,
        system: applyAiPromptOverrides(RESOLVE_SYSTEM, ai.promptOverrides, 'conflictResolution'),
        prompt: `File: ${path}\nResolve this conflict. Return the whole file.\n\n${stages.result}`,
        temperature: 0,
        timeoutMs: TASK_TIMEOUT_MS,
      })
      if (result.truncated) throw new Error(TRUNCATED_CONFLICT_ERROR)
      return matchEndOf(unfence(result.text), stages.result)
    },

    async analyzeConflict(repoPath, path, options) {
      const [repo, ai] = await Promise.all([openRepository(repoPath), aiOf()])
      const stages = await core.getMergeStages(repo, path)
      if (stages.binary) throw new Error('This is a binary file; it cannot be merged as text.')
      const parse = parseConflicts(stages.result)
      const targetIndex = options?.conflictIndex
      const snippet = targetIndex !== undefined ? conflictPromptSnippet(parse, targetIndex) : stages.result
      const scopeNote =
        targetIndex !== undefined
          ? `Resolve this conflict (focus on conflict index ${targetIndex}, 0-based).`
          : `Resolve this conflict (${parse.conflicts.length} conflict ${parse.conflicts.length === 1 ? 'block' : 'blocks'}, 0-based indices 0..${Math.max(0, parse.conflicts.length - 1)}).`

      const needsDiff3 =
        parse.conflicts.some((block) => block.base === null) && stages.base !== null && stages.ours !== null && stages.theirs !== null
      const targetIndices = targetIndex !== undefined ? [targetIndex] : parse.conflicts.map((_, index) => index)
      const [diff3Blocks, mergeContext] = await Promise.all([
        needsDiff3 ? computeDiff3Blocks(repo, stages.base!, stages.ours!, stages.theirs!) : Promise.resolve([]),
        gatherMergeContext(repo, path),
      ])
      const enriched = attachDiff3Bases(parse.conflicts, diff3Blocks)
      const baseNote = formatBaseContext(enriched, targetIndices, stages.base)
      const prompt = [`File: ${path}`, formatOperationContext(mergeContext), scopeNote, snippet, baseNote].filter(Boolean).join('\n\n')

      const result = await context.backend.runReadOnlyTask({
        cwd: repo.rootDir,
        system: applyAiPromptOverrides(RESOLVE_STRUCTURED_SYSTEM, ai.promptOverrides, 'conflictResolution'),
        prompt,
        temperature: 0,
        timeoutMs: TASK_TIMEOUT_MS,
      })
      if (result.truncated) throw new Error(TRUNCATED_CONFLICT_ERROR)
      return parseConflictProposal(result.text, parse, stages.result, targetIndex)
    },

    async agentSessionMeta(input) {
      const attachments = input.attachmentNames ?? []
      const existing = input.existingBranches ?? []
      const needSessionName = input.needSessionName !== false
      if (!needSessionName && !input.needBranch) return { sessionName: '' }
      const rawFallback = fallbackSessionMeta(input.prompt, attachments, existing, input.needBranch)
      const fallback = needSessionName ? rawFallback : { ...rawFallback, sessionName: '' }
      if (!input.prompt.trim() && attachments.length === 0) return fallback
      return withProvider(
        async () => fallback,
        async () => {
          try {
            const instruction =
              input.needBranch && needSessionName
                ? 'Generate both sessionName and branchName.'
                : input.needBranch
                  ? 'Generate branchName only (omit sessionName).'
                  : 'Generate sessionName only (omit branchName).'
            const parts = [
              instruction,
              input.prompt.trim() ? `Prompt:\n${input.prompt.trim().slice(0, 2000)}` : '',
              attachments.length > 0 ? `Attached files: ${attachments.join(', ')}` : '',
            ].filter(Boolean)
            const result = await context.backend.complete({
              system: SESSION_META_SYSTEM,
              prompt: parts.join('\n\n'),
              reasoningEffort: 'off',
              timeoutMs: 15_000,
            })
            return parseAgentSessionMeta(result.text, fallback, existing, input.needBranch, needSessionName)
          } catch {
            return fallback
          }
        },
      )
    },

    async summarizeIssue(input) {
      const ai = await aiOf()
      if (!isAiConfigured(ai)) return { status: 'unconfigured' }
      const resolved = await context.backend.resolveModel()
      if (!resolved) return { status: 'unconfigured' }
      try {
        const result = await context.backend.complete({
          system: ISSUE_SUMMARY_SYSTEM,
          prompt: buildIssueSummaryRequest(input),
          timeoutMs: TIMEOUT_MS,
        })
        const summary = boundAiSummary(result.text)
        if (!summary) return { status: 'failed', reason: 'Empty summary returned by AI.' }
        return { status: 'ok', summary }
      } catch (error) {
        return { status: 'failed', reason: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

/** File name and change kind of each change in the working tree, as a commit or a stash would hold it. */
async function workingNameStatus(repo: core.Repo, includeUntracked = true): Promise<{ status: string; path: string }[]> {
  // Read untrimmed: porcelain v2 starts each record with its kind, and holds both paths of a rename on one line.
  return changedFilesFromStatus(
    (await repo.run(['status', '--porcelain=v2', includeUntracked ? '--untracked-files=all' : '--untracked-files=no'])).stdout,
  )
}
