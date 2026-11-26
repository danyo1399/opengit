import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { onTestFinished } from 'vitest'
import { openRepo, type Repo } from '../src/git/repo'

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

const root = path.join(os.tmpdir(), 'opengit-core-tests')
let counter = 0

/**
 * Create an empty repository in a temp directory with an identity and no
 * global/system git configuration. It is removed when the test finishes.
 */
export async function createTempRepo(options: { init?: boolean; bare?: boolean } = {}): Promise<TestRepo> {
  await fs.mkdir(root, { recursive: true })
  const dir = await fs.mkdtemp(path.join(root, `repo-${process.pid}-${counter++}-`))
  const configDir = await fs.mkdtemp(path.join(root, `cfg-${process.pid}-${counter++}-`))
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: path.join(configDir, 'gitconfig'),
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

  const run = (args: string[], cwd = dir, extraEnv: Record<string, string> = {}): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(
        'git',
        args,
        { cwd, env: { ...process.env, ...env, ...extraEnv }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) reject(new Error(`git ${args.join(' ')} failed:\n${stderr || stdout}`))
          else resolve(stdout)
        },
      ).stdin?.end()
    })

  if (options.init !== false) {
    await run(['init', '-q', '-b', 'main', ...(options.bare ? ['--bare'] : [])])
  }

  const testRepo: TestRepo = {
    dir,
    repo: (await openRepo(dir, { env }))!,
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
      return (await run(['rev-parse', 'HEAD'])).trim()
    },
    open: async (target) => (await openRepo(target, { env }))!,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true })
      await fs.rm(configDir, { recursive: true, force: true })
    },
  }

  onTestFinished(() => testRepo.cleanup())
  return testRepo
}

/** Split `stdout` on NUL, dropping the trailing empty element. */
export function splitNul(stdout: string): string[] {
  return (stdout.endsWith('\0') ? stdout.slice(0, -1) : stdout).split('\0')
}
