import { execFile } from 'node:child_process'
import { promises as fs, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { onTestFinished } from 'vitest'
import { openRepo, Repo } from '../src/git/repo'

export interface TestRepo {
  /** Working tree root (the git directory itself for bare repos). */
  dir: string
  repo: Repo
  /** Environment that keeps git away from the developer's own configuration. */
  env: Record<string, string>
  write(relative: string, content: string): Promise<string>
  read(relative: string): Promise<string>
  exists(relative: string): Promise<boolean>
  remove(relative: string): Promise<void>
  mkdir(relative: string): Promise<string>
  /** Run git directly, bypassing the engine. */
  git(args: string[], cwd?: string): Promise<string>
  /** Stage everything and commit; returns the new sha. */
  commit(message: string, date?: string): Promise<string>
  /** Open another directory as a repo with the same isolated environment. */
  open(dir: string): Promise<Repo>
  cleanup(): Promise<void>
}

export interface RepoTemplate<T = void> {
  template: TestRepo
  data: T
  clone(autoCleanup?: boolean): Promise<TestRepo>
  cleanup(): Promise<void>
}

const rawRoot = path.join(os.tmpdir(), 'opengit-core-tests')
let canonicalRootPromise: Promise<string> | null = null
let emptyTemplatePromise: Promise<string> | null = null
let emptyBareTemplatePromise: Promise<string> | null = null
let counter = 0

function ensureRoot(): Promise<string> {
  if (!canonicalRootPromise) {
    canonicalRootPromise = fs.mkdir(rawRoot, { recursive: true }).then(() => fs.realpath(rawRoot))
  }
  return canonicalRootPromise
}

function runGitCommand(args: string[], cwd: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args.join(' ')} failed:\n${stderr || stdout}`))
        else resolve(stdout)
      },
    ).stdin?.end()
  })
}

function makeEnv(gitconfig: string): Record<string, string> {
  return {
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Ada Author',
    GIT_AUTHOR_EMAIL: 'ada@example.com',
    GIT_COMMITTER_NAME: 'Cal Committer',
    GIT_COMMITTER_EMAIL: 'cal@example.com',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
}

function ensureEmptyTemplate(bare: boolean): Promise<string> {
  const cached = bare ? emptyBareTemplatePromise : emptyTemplatePromise
  if (cached) return cached
  const created = (async () => {
    const root = await ensureRoot()
    const tplDir = await fs.mkdtemp(path.join(root, bare ? `tpl-bare-${process.pid}-` : `tpl-${process.pid}-`))
    const env = makeEnv(path.join(root, `tpl-cfg-${process.pid}-${bare ? 'bare' : 'work'}`))
    await runGitCommand(['init', '-q', '-b', 'main', ...(bare ? ['--bare'] : [])], tplDir, env)
    process.once('exit', () => {
      try {
        rmSync(tplDir, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    })
    return tplDir
  })()
  if (bare) emptyBareTemplatePromise = created
  else emptyTemplatePromise = created
  return created
}

async function readHeadSha(dir: string, bare: boolean): Promise<string | null> {
  const gitDir = bare ? dir : path.join(dir, '.git')
  try {
    const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
    if (/^[0-9a-f]{40}$/i.test(head)) return head
    if (head.startsWith('ref: ')) {
      const refPath = head.slice(5).trim()
      const sha = (await fs.readFile(path.join(gitDir, refPath), 'utf8')).trim()
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha
    }
  } catch {
    /* fallback to git rev-parse */
  }
  return null
}

function buildTestRepo(options: {
  dir: string
  gitconfig: string
  bare: boolean
  initialized: boolean
  autoCleanup: boolean
}): TestRepo {
  const { dir, gitconfig, bare, initialized, autoCleanup } = options
  const env = makeEnv(gitconfig)
  const run = (args: string[], cwd = dir, extraEnv: Record<string, string> = {}): Promise<string> =>
    runGitCommand(args, cwd, { ...env, ...extraEnv })

  const gitDir = bare ? dir : path.join(dir, '.git')
  const repo = initialized
    ? new Repo({ rootDir: dir, gitDir, commonDir: gitDir, isBare: bare, isLinkedWorktree: false, env })
    : (null as unknown as Repo)

  const testRepo: TestRepo = {
    dir,
    repo,
    env,
    async write(relative, content) {
      const file = path.join(dir, relative)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, content)
      return file
    },
    read(relative) {
      return fs.readFile(path.join(dir, relative), 'utf8')
    },
    async exists(relative) {
      return fs
        .access(path.join(dir, relative))
        .then(() => true)
        .catch(() => false)
    },
    remove(relative) {
      return fs.rm(path.join(dir, relative), { recursive: true, force: true })
    },
    async mkdir(relative) {
      const file = path.join(dir, relative)
      await fs.mkdir(file, { recursive: true })
      return file
    },
    git: (args, cwd) => run(args, cwd),
    async commit(message, date) {
      await run(['add', '-A'])
      const dates: Record<string, string> = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}
      await run(['commit', '-q', '-m', message], dir, dates)
      return (await readHeadSha(dir, bare)) ?? (await run(['rev-parse', 'HEAD'])).trim()
    },
    open: async (target) => (await openRepo(target, { env }))!,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true })
      await fs.rm(gitconfig, { force: true })
    },
  }

  if (autoCleanup) onTestFinished(() => testRepo.cleanup())
  return testRepo
}

/**
 * Create an empty repository in a temp directory with an identity and no
 * global/system git configuration. It is removed when the test finishes
 * unless `autoCleanup: false` is passed (for `beforeAll` shared fixtures).
 */
export async function createTempRepo(options: { init?: boolean; bare?: boolean; autoCleanup?: boolean } = {}): Promise<TestRepo> {
  const root = await ensureRoot()
  const bare = Boolean(options.bare)
  const initialized = options.init !== false
  const id = `${process.pid}-${counter++}`
  const dir = path.join(root, `repo-${id}`)
  const gitconfig = path.join(root, `gitconfig-${id}`)
  if (initialized) {
    const tpl = await ensureEmptyTemplate(bare)
    await fs.cp(tpl, dir, { recursive: true, verbatimSymlinks: true })
  } else {
    await fs.mkdir(dir, { recursive: true })
  }
  return buildTestRepo({ dir, gitconfig, bare, initialized, autoCleanup: options.autoCleanup !== false })
}

/**
 * Build a repository template once (typically in `beforeAll`) and clone it
 * cleanly via `fs.cp` into an isolated temp directory per test.
 */
export async function createRepoTemplate<T = void>(
  setup: (repo: TestRepo) => Promise<T> | T,
  options: { bare?: boolean; init?: boolean } = {},
): Promise<RepoTemplate<T>> {
  const bare = Boolean(options.bare)
  const template = await createTempRepo({ bare, init: options.init, autoCleanup: false })
  const data = await setup(template)
  return {
    template,
    data,
    async clone(autoCleanup = true) {
      const root = await ensureRoot()
      const id = `${process.pid}-${counter++}`
      const dir = path.join(root, `repo-${id}`)
      const gitconfig = path.join(root, `gitconfig-${id}`)
      await fs.cp(template.dir, dir, { recursive: true, verbatimSymlinks: true })
      const repo = buildTestRepo({ dir, gitconfig, bare, initialized: true, autoCleanup })
      if (!bare) {
        // fs.cp allocates new inodes/timestamps, so refresh the index stat cache once.
        await repo.git(['update-index', '-q', '--refresh']).catch(() => undefined)
      }
      return repo
    },
    cleanup: () => template.cleanup(),
  }
}

/** Split `stdout` on NUL, dropping the trailing empty element. */
export function splitNul(stdout: string): string[] {
  return (stdout.endsWith('\0') ? stdout.slice(0, -1) : stdout).split('\0')
}
