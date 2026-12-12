import path from 'node:path'
import type { Branch, Head, Ref, Remote, Stash, Submodule, Tag } from '../types'
import type { Repo } from './repo'
import { revParse } from './log'

// `git for-each-ref` fields are separated with NUL so that no name can be
// mistaken for a separator.
const NUL = '%00'

/**
 * Rows of a NUL-separated listing such as `git for-each-ref --format`, each
 * split into its `width` fields.
 */
function records(out: string, width: number): string[][] {
  // for-each-ref ends every entry with a newline, after the last field's NUL.
  const tokens = out.replace(/\0\r?\n/g, '\0').split('\0')
  const rows: string[][] = []
  for (let i = 0; i + width <= tokens.length; i += width) rows.push(tokens.slice(i, i + width))
  return rows
}

/** Where HEAD points: a branch, a detached commit, or an unborn branch. */
export async function getHead(repo: Repo): Promise<Head> {
  const symbolic = await repo.run(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
  if (symbolic.exitCode !== 0) {
    // Nothing is checked out but a commit.
    return { type: 'detached', sha: await repo.text(['rev-parse', '--verify', 'HEAD']) }
  }
  const name = symbolic.stdout.trim().replace(/^refs\/heads\//, '')
  const sha = await revParse(repo, 'HEAD')
  // The branch is named but has no commit yet.
  return sha === null ? { type: 'unborn', name } : { type: 'branch', name, sha }
}

/** All local branches, remote-tracking branches and tags. */
export async function getRefs(repo: Repo): Promise<Ref[]> {
  const out = await repo.run([
    'for-each-ref',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
    '--sort=refname',
    `--format=%(refname)${NUL}%(objectname)${NUL}%(*objectname)${NUL}%(symref)${NUL}`,
  ])
  // Annotated tags are peeled to the commit they point at.
  return records(out.stdout, 4).map(([name, sha, peeled, symref]) => toRef(name, peeled || sha, symref || undefined))
}

/** The display name, remote and branch of a remote-tracking ref such as `refs/remotes/origin/main`. */
function remoteParts(name: string): { name: string; remote: string; branch: string } {
  const fullName = name.slice('refs/remotes/'.length)
  const slash = fullName.indexOf('/')
  return slash < 0
    ? { name: fullName, remote: fullName, branch: '' }
    : { name: fullName, remote: fullName.slice(0, slash), branch: fullName.slice(slash + 1) }
}

/** The `Ref` for a full ref name; the prefix of the name says what kind it is. */
function toRef(name: string, sha: string, symref?: string): Ref {
  const symbolic = symref ? { symref } : {}
  if (name.startsWith('refs/remotes/')) {
    const parts = remoteParts(name)
    return { name, shortName: parts.name, type: 'remote', sha, remote: parts.remote, remoteBranch: parts.branch, ...symbolic }
  }
  const local = name.startsWith('refs/heads/')
  return { name, shortName: name.slice((local ? 'refs/heads/' : 'refs/tags/').length), type: local ? 'head' : 'tag', sha, ...symbolic }
}

/** The pointer a remote keeps to its default branch, e.g. `refs/remotes/origin/HEAD`. */
const REMOTE_HEAD = /^refs\/remotes\/[^/]+\/HEAD$/

/**
 * Local branches followed by remote-tracking branches. Local branches carry
 * their upstream and ahead/behind counts.
 */
export async function listBranches(repo: Repo): Promise<Branch[]> {
  const out = await repo.run([
    'for-each-ref',
    'refs/heads',
    'refs/remotes',
    '--sort=refname',
    `--format=%(refname)${NUL}%(objectname)${NUL}%(HEAD)${NUL}%(upstream)${NUL}%(upstream:track,nobracket)${NUL}`,
  ])
  const branches: Branch[] = []
  for (const [name, sha, current, upstream, track] of records(out.stdout, 5)) {
    const isRemote = name.startsWith('refs/remotes/')
    // A remote's `HEAD` only points at its default branch: it is a pointer, not a branch.
    if (isRemote && REMOTE_HEAD.test(name)) continue
    // `refname:short` calls `origin/HEAD` just `origin`, so names are cut from the full ref name.
    const fullName = name.slice((isRemote ? 'refs/remotes/' : 'refs/heads/').length)
    const branch: Branch = {
      name: fullName,
      shortName: isRemote ? fullName.slice(fullName.indexOf('/') + 1) : fullName,
      sha,
      isLocal: !isRemote,
      isRemote,
      // A detached HEAD is not on any branch.
      isCurrent: current === '*',
      ...parseTrack(track),
    }
    if (isRemote) branch.remote = fullName.slice(0, fullName.indexOf('/'))
    if (upstream !== '') {
      const remote = upstream.startsWith('refs/remotes/') ? remoteParts(upstream) : undefined
      // A local branch can be the upstream of another.
      const upstreamName = remote?.name ?? upstream.replace(/^refs\/heads\//, '')
      branch.upstream = upstreamName
      if (remote) branch.upstreamRemote = remote.remote
      branch.upstreamBranch = remote?.branch ?? upstreamName
    }
    branches.push(branch)
  }
  return branches
}

/** `ahead N`, `behind N`, `ahead N, behind M` or `gone`, as `%(upstream:track,nobracket)` prints them. */
function parseTrack(track: string): Pick<Branch, 'ahead' | 'behind' | 'gone'> {
  const ahead = /ahead (\d+)/.exec(track)
  const behind = /behind (\d+)/.exec(track)
  return { ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0, gone: track === 'gone' }
}

/** Tags sorted by name; annotated tags are peeled to the commit they point at. */
export async function listTags(repo: Repo): Promise<Tag[]> {
  const out = await repo.run([
    'for-each-ref',
    'refs/tags',
    '--sort=refname',
    `--format=%(refname)${NUL}%(objecttype)${NUL}%(objectname)${NUL}%(*objectname)${NUL}%(taggername)${NUL}%(taggeremail)${NUL}%(taggerdate:unix)${NUL}%(contents)${NUL}`,
  ])
  const tags: Tag[] = []
  for (const [name, type, refSha, peeled, taggerName, taggerEmail, time, contents] of records(out.stdout, 8)) {
    const annotated = type === 'tag'
    const tag: Tag = { name: name.slice('refs/tags/'.length), sha: annotated ? peeled : refSha, refSha, annotated }
    if (annotated) {
      // For a lightweight tag the fields below describe the commit, not the tag.
      const message = contents.trim()
      if (message !== '') tag.message = message
      if (taggerName !== '' || taggerEmail !== '') tag.tagger = { name: taggerName, email: taggerEmail.replace(/^<|>$/g, '') }
      if (time !== '') tag.date = Number(time) * 1000
    }
    tags.push(tag)
  }
  return tags
}

/** Configured remotes; `origin` is the default when it exists. */
export async function listRemotes(repo: Repo): Promise<Remote[]> {
  const names = (await repo.run(['remote'])).stdout.split('\n').filter((name) => name.trim() !== '').map((name) => name.trim())
  const remotes: Remote[] = await Promise.all(
    names.map(async (name): Promise<Remote> => {
      // Both commands fail only when the remote was removed meanwhile.
      const [fetch, push] = await Promise.all([
        repo.run(['remote', 'get-url', name], { allowFailure: true }),
        repo.run(['remote', 'get-url', '--push', name], { allowFailure: true }),
      ])
      const remote: Remote = { name, isDefault: false }
      const fetchUrl = fetch.exitCode === 0 ? fetch.stdout.trim() : ''
      // Without a push URL of its own, pushing uses the fetch URL.
      const pushUrl = push.exitCode === 0 ? push.stdout.trim() : ''
      if (fetchUrl !== '') remote.fetchUrl = fetchUrl
      if (pushUrl !== '' && pushUrl !== fetchUrl) remote.pushUrl = pushUrl
      return remote
    }),
  )

  const origin = remotes.find((remote) => remote.name === 'origin')
  if (origin) origin.isDefault = true
  else if (remotes.length === 1) remotes[0].isDefault = true
  else {
    const upstream = await repo.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowFailure: true })
    if (upstream.exitCode === 0) {
      const remote = remotes.find((item) => item.name === upstream.stdout.trim().split('/')[0])
      if (remote) remote.isDefault = true
    }
  }
  return remotes
}

/** Stash entries, newest first. */
export async function listStashes(repo: Repo): Promise<Stash[]> {
  const out = await repo.run(['stash', 'list', '-z', '--format=%H%x01%gs%x01%P%x01%ct'])
  const stashes: Stash[] = []
  for (const record of out.stdout.split('\0')) {
    if (record === '') continue
    const [sha = '', subject = '', parents = '', time = ''] = record.split('\x01')
    const shas = parents.split(' ').filter((parent) => parent !== '')
    stashes.push({
      index: stashes.length,
      sha,
      ...describeStash(subject),
      // A stash with untracked files has their commit as a third parent.
      baseSha: shas[0] ?? '',
      date: Number(time) * 1000,
      untracked: shas.length >= 3,
    })
  }
  return stashes
}

/**
 * The branch and the message of a stash, from its reflog subject: git writes
 * `WIP on <branch>: <sha> <subject>` or `On <branch>: <message>` for a custom
 * message. Anything else is kept as the message of a stash on an unknown branch.
 */
function describeStash(subject: string): { branch: string; message: string } {
  // A branch name has no colon, so the first one ends it however many the subject has.
  const match = /^(WIP on|On) (.*?): (.*)$/.exec(subject)
  if (!match) return { branch: '', message: subject }
  // Git abbreviates the sha to at least seven digits.
  return { branch: match[2], message: match[1] === 'WIP on' ? match[3].replace(/^[0-9a-f]{7,64} /, '') : match[3] }
}

interface Gitmodule {
  name: string
  path: string
  url?: string
  branch?: string
}

/** The `submodule.<name>.path`, `.url` and `.branch` entries of a `.gitmodules` file, in file order. */
async function readGitmodules(repo: Repo, file: string): Promise<Gitmodule[]> {
  const out = await repo.run(['config', '--file', file, '-z', '--get-regexp', '^submodule\\..*\\.(path|url|branch)$'], {
    allowFailure: true,
  })
  const modules = new Map<string, Gitmodule>()
  for (const record of out.stdout.split('\0')) {
    if (record === '') continue
    // `-z` separates the key from the value with a newline instead of a space.
    const newline = record.indexOf('\n')
    if (newline < 0) continue
    const key = record.slice(0, newline)
    const value = record.slice(newline + 1)
    // A name may itself contain dots, so the last dot starts the field.
    const dot = key.lastIndexOf('.')
    const name = key.slice('submodule.'.length, dot)
    const field = key.slice(dot + 1)
    const module = modules.get(name) ?? { name, path: '' }
    if (field === 'path') module.path = value
    else if (field === 'url') module.url = value
    else module.branch = value
    modules.set(name, module)
  }
  return [...modules.values()].filter((module) => module.path !== '')
}

interface SubmoduleState {
  /** ` ` when the recorded commit is checked out, `+` when another one is, `-` when not initialised. */
  marker: ' ' | '+' | '-'
  /** Commit checked out, or the recorded one when the submodule is not initialised. */
  sha: string
}

/**
 * States of `git submodule status`, by path. A line reads
 * `<marker><sha> <path> (<describe>)`; the describe part is optional, so only
 * a path known from `.gitmodules` shows where the path ends.
 */
function parseSubmoduleStatus(out: string, paths: readonly string[]): Map<string, SubmoduleState> {
  // Longest first, so that `a (b)` wins over `a` when both are declared.
  const declared = [...paths].sort((a, b) => b.length - a.length)
  const states = new Map<string, SubmoduleState>()
  for (const line of out.split('\n')) {
    const match = /^([-+ ])([0-9a-f]{40,64}) (.*)$/.exec(line)
    if (!match) continue
    const path = declared.find((candidate) => match[3] === candidate || match[3].startsWith(`${candidate} (`))
    if (path) states.set(path, { marker: match[1] as SubmoduleState['marker'], sha: match[2] })
  }
  return states
}

/** Whether the working tree of an initialised submodule differs from its commit, and how far it is from its upstream. */
async function inspectSubmodule(repo: Repo, dir: string): Promise<{ modified: boolean; untracked: boolean; ahead: number; behind: number }> {
  // A second `-C` changes the directory the command runs in.
  const [status, counts] = await Promise.all([
    repo.run(['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { allowFailure: true }),
    // Left is the upstream only, right the checked-out branch only. A detached HEAD has no upstream.
    repo.run(['-C', dir, 'rev-list', '--left-right', '--count', '@{u}...HEAD'], { allowFailure: true }),
  ])
  const lines = status.stdout.split('\n').filter((line) => line !== '')
  const [behind = '0', ahead = '0'] = counts.exitCode === 0 ? counts.stdout.trim().split('\t') : []
  return {
    modified: lines.some((line) => !line.startsWith('??')),
    untracked: lines.some((line) => line.startsWith('??')),
    ahead: Number(ahead),
    behind: Number(behind),
  }
}

/** Submodules declared in `.gitmodules`, with their working tree state. */
export async function listSubmodules(repo: Repo): Promise<Submodule[]> {
  const file = path.join(repo.rootDir, '.gitmodules')
  if (!(await repo.exists(file))) return []
  const modules = await readGitmodules(repo, file)
  const status = await repo.run(['submodule', 'status'], { allowFailure: true })
  const states = parseSubmoduleStatus(status.stdout, modules.map((module) => module.path))
  return Promise.all(
    modules.map(async (module): Promise<Submodule> => {
      const state = states.get(module.path)
      // Not in the index at all, or listed as not initialised.
      const initialized = state !== undefined && state.marker !== '-'
      const submodule: Submodule = {
        name: module.name,
        path: module.path,
        // The empty id when the submodule is declared but not in the index.
        sha: state?.sha ?? '',
        initialized,
        // Another commit than the recorded one is checked out.
        modified: state?.marker === '+',
        untracked: false,
        ahead: 0,
        behind: 0,
      }
      if (module.url !== undefined) submodule.url = module.url
      if (module.branch !== undefined) submodule.branch = module.branch
      if (initialized) {
        const inside = await inspectSubmodule(repo, path.join(repo.rootDir, module.path))
        submodule.modified ||= inside.modified
        submodule.untracked = inside.untracked
        submodule.ahead = inside.ahead
        submodule.behind = inside.behind
      }
      return submodule
    }),
  )
}
