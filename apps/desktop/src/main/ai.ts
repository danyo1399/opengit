/**
 * AI assistance: drafts commit messages, explains changes and suggests merge
 * resolutions. It talks to an OpenAI-compatible or Anthropic endpoint the
 * user configures. With no provider configured, commit messages come from a
 * local heuristic instead.
 */
import * as core from '@opengit/core/git'
import type { AiSettings, AppSettings } from '../shared/types'
import type { AiApi } from '../shared/api'

/** Longest change fed to the model, in characters. */
const MAX_DIFF_CHARS = 12_000
const TIMEOUT_MS = 90_000
/**
 * The cap Anthropic's Messages API requires on an answer. It is high, as the
 * answers are short and the cap only stops one that runs away; every current
 * Claude model can write this much.
 */
const ANTHROPIC_MAX_TOKENS = 8192

export interface AiContext {
  loadSettings: () => Promise<AppSettings>
  saveSettings: (settings: AppSettings) => Promise<void>
}

async function openRepository(repoPath: string): Promise<core.Repo> {
  const repo = await core.openRepo(repoPath)
  if (!repo) throw new Error(`Not a git repository: ${repoPath}`)
  return repo
}

/** A trimmed summary of what a commit did, or of the staged changes when no commit is given. */
async function changeSummary(repo: core.Repo, sha?: string): Promise<string> {
  // `git show` handles the first commit too, where `<sha>^` does not exist.
  const base = sha ? ['show', '--format=', '--no-color', sha] : ['diff', '--cached', '--no-color']
  const [names, stat, patch] = await Promise.all([
    repo.text([...base, '--name-status']),
    repo.text([...base, '--stat']),
    repo.text([...base, '--unified=1']),
  ])
  return `${names}\n\n${stat}\n\n${patch}`.slice(0, MAX_DIFF_CHARS)
}

/** File name and change kind of each staged change, e.g. `A\tsrc/app.ts`. */
async function stagedNameStatus(repo: core.Repo): Promise<{ status: string; path: string }[]> {
  const output = await repo.text(['diff', '--cached', '--name-status'])
  return output
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length >= 2)
    .map((parts) => ({ status: parts[0][0], path: parts[parts.length - 1] }))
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

async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300)
    throw new Error(`The AI endpoint answered ${response.status} ${response.statusText}. ${detail}`.trim())
  }
  return response.json()
}

/**
 * Ask the configured model, with `system` as its instructions. An answer is
 * trimmed of the whitespace around it, as one that is a message should be;
 * one that is a whole file (`whole`) is given back as it came.
 */
async function complete(ai: AiSettings, system: string, prompt: string, whole = false): Promise<string> {
  if (ai.provider === 'none') throw new Error('AI is turned off. Choose a provider in Preferences.')
  if (!ai.model.trim()) throw new Error('Choose a model in Preferences.')
  if (!ai.baseUrl.trim()) throw new Error('Enter the endpoint URL in Preferences.')
  const baseUrl = ai.baseUrl.trim().replace(/\/+$/, '')
  const headers: Record<string, string> = { 'content-type': 'application/json' }

  let text: string
  if (ai.provider === 'anthropic') {
    // The key in both headers the service has documented for its Messages API: `x-api-key`, its long-standing
    // form, and `Authorization: Bearer`, the form its reference shows today, so that an endpoint built to either knows it.
    if (ai.apiKey) {
      headers['x-api-key'] = ai.apiKey
      headers.authorization = `Bearer ${ai.apiKey}`
    }
    headers['anthropic-version'] = '2023-06-01'
    const data = (await fetchJson(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: ai.model, max_tokens: ANTHROPIC_MAX_TOKENS, system, messages: [{ role: 'user', content: prompt }] }),
    })) as { content?: { type: string; text?: string }[] }
    text = (data.content ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('')
  } else {
    if (ai.apiKey) headers.authorization = `Bearer ${ai.apiKey}`
    const data = (await fetchJson(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        // No `max_tokens`: a model that reasons spends that budget on its reasoning before it answers, a small one
        // leaves no answer, and some models refuse the field outright. The server's own limit for the model applies.
        model: ai.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
      }),
    })) as { choices?: { finish_reason?: string | null; message?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null } }[] }
    const choice = data.choices?.[0]
    text = choice?.message?.content ?? ''
    // A server can still cap an answer itself, as Ollama does by default; a model that reasons first can spend all of it doing so.
    if (!text.trim() && choice?.finish_reason === 'length') {
      throw new Error(
        // Servers name the reasoning differently: `reasoning_content` (DeepSeek, llama.cpp), `reasoning` (vLLM, Ollama, LM Studio).
        (choice.message?.reasoning_content ?? choice.message?.reasoning)?.trim()
          ? "The model reached the server's output limit while reasoning and never answered. Raise the limit on the server, or turn the model's reasoning down."
          : "The model reached the server's output limit without answering. Raise the limit on the server.",
      )
    }
  }
  if (!text.trim()) throw new Error('The model returned an empty answer.')
  return whole ? text : text.trim()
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

const COMMIT_SYSTEM =
  'You write git commit messages. Reply with the commit message only: a summary line of at most 72 characters in conventional-commit form (type: subject), followed, when useful, by a blank line and a short body. No markdown, no quotes, no commentary.'
const EXPLAIN_SYSTEM =
  'You explain git commits to a developer. Reply in short markdown: one sentence on what the change does, then up to five bullets on the notable parts of the diff. No preamble.'
const RESOLVE_SYSTEM =
  'You resolve git merge conflicts. Reply with the complete resolved file content only: no markdown fences, no markers, no commentary. Keep both sides when they change different things and follow the style of the surrounding code.'

export function createAiApi(context: AiContext): AiApi {
  const aiOf = async (): Promise<AiSettings> => (await context.loadSettings()).ai

  const withProvider = async <T>(fallback: () => Promise<T>, ask: (ai: AiSettings) => Promise<T>): Promise<T> => {
    const ai = await aiOf()
    return ai.provider === 'none' ? fallback() : ask(ai)
  }

  /** Draft a commit message for staged changes, or for a commit when `sha` is given. */
  async function commitMessage(repoPath: string, sha?: string): Promise<string> {
    const repo = await openRepository(repoPath)
    if (sha) {
      const change = await changeSummary(repo, sha)
      return complete(await aiOf(), COMMIT_SYSTEM, `Write a commit message for this change:\n\n${change}`)
    }
    return withProvider(
      async () => suggestCommitMessage(await stagedNameStatus(repo)),
      async (ai) => complete(ai, COMMIT_SYSTEM, `Write a commit message for these staged changes:\n\n${await changeSummary(repo)}`),
    )
  }

  /** A short description of the uncommitted changes, staged or not. */
  async function stashMessage(repoPath: string): Promise<string> {
    const repo = await openRepository(repoPath)
    return withProvider(
      async () => {
        const staged = await stagedNameStatus(repo)
        return suggestStashMessage(staged.length > 0 ? staged : await workingNameStatus(repo))
      },
      async (ai) => complete(ai, COMMIT_SYSTEM, `Write a short message describing the current uncommitted changes:\n\n${await changeSummary(repo)}`),
    )
  }

  return {
    async status() {
      const ai = await aiOf()
      return { configured: ai.provider !== 'none', provider: ai.provider, model: ai.model }
    },

    async updateSettings(ai) {
      const settings = await context.loadSettings()
      await context.saveSettings({ ...settings, ai })
    },

    async test() {
      try {
        const ai = await aiOf()
        // Asked as the features are asked, so that a model that reasons before it answers is tried as they will find it.
        const answer = await complete(ai, 'Reply with the single word: OK', 'Hello')
        return { ok: true, message: `Connected to ${ai.model}: ${answer.slice(0, 60)}` }
      } catch (error) {
        let message = error instanceof Error ? error.message : String(error)
        // A request that never reached the endpoint fails as "fetch failed"; its cause says why, as a host that does not resolve.
        const cause = error instanceof Error ? error.cause : undefined
        if (message === 'fetch failed' && cause instanceof Error) message = `The AI endpoint could not be reached: ${cause.message}`
        return { ok: false, message }
      }
    },

    commitMessage,

    async explainCommit(repoPath, sha) {
      const change = await changeSummary(await openRepository(repoPath), sha)
      return complete(await aiOf(), EXPLAIN_SYSTEM, `Explain this commit:\n\n${change}`)
    },

    stashMessage,

    async pullRequestDescription(repoPath, base, head) {
      const repo = await openRepository(repoPath)
      const [log, change] = await Promise.all([
        repo.text(['log', '--oneline', `${base}..${head}`]).catch(() => ''),
        changeSummary(repo, head).catch(() => ''),
      ])
      const ai = await aiOf()
      return complete(
        ai,
        'You write pull request descriptions. Reply in markdown with a "## Summary" section of up to five bullets and a "## Testing" section suggesting how to verify the change. No title, no commentary.',
        `Commits:\n${log}\n\nLatest change:\n${change}`,
      )
    },

    async resolveConflict(repoPath, path) {
      const repo = await openRepository(repoPath)
      const stages = await core.getMergeStages(repo, path)
      if (stages.binary) throw new Error('This is a binary file; it cannot be merged as text.')
      const ai = await aiOf()
      // The whole file as the model wrote it, which is not a message to be trimmed about.
      const resolved = await complete(ai, RESOLVE_SYSTEM, `File: ${path}\nResolve this conflict. Return the whole file.\n\n${stages.result}`, true)
      return matchEndOf(unfence(resolved), stages.result)
    },
  }
}

/** File name and change kind of each uncommitted change. */
/** File name and change kind of each change in the working tree, as a commit or a stash would hold it. */
async function workingNameStatus(repo: core.Repo): Promise<{ status: string; path: string }[]> {
  // Read untrimmed: porcelain v2 starts each record with its kind, and holds both paths of a rename on one line.
  return changedFilesFromStatus((await repo.run(['status', '--porcelain=v2', '--untracked-files=all'])).stdout)
}
