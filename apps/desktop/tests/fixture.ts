import { spawnSync } from 'node:child_process'
import { createReadStream, promises as fs } from 'node:fs'
import { createServer, type Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

export interface Fixture {
  /** Working tree root. */
  dir: string
  /** Private folder holding the repository and everything else the test creates. Removed afterwards. */
  root: string
  /** Environment that keeps git away from the developer's own configuration. */
  env: Record<string, string>
  /** A path inside the fixture's root. Creates nothing. */
  path(name: string): string
  write(relative: string, content: string): Promise<void>
  mkdir(relative: string): Promise<void>
  read(relative: string): Promise<string>
  exists(relative: string): Promise<boolean>
  remove(relative: string): Promise<void>
  /** Run git directly in the fixture, bypassing the app. `env` adds variables such as dates. */
  git(args: string[], env?: Record<string, string>): string
  /** Run git in another folder, such as a bare remote or a second clone, with the same isolated environment. */
  gitIn(cwd: string, args: string[]): string
  /** Stage everything and commit. Returns the new sha. `author` overrides the default author. */
  commit(message: string, date?: string, author?: readonly [name: string, email: string]): string
}

const root = path.join(os.tmpdir(), 'opengit-e2e')
const identity: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Ada Author',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Cal Committer',
  GIT_COMMITTER_EMAIL: 'cal@example.com',
}

/**
 * Create a throwaway repository with an identity and no global git
 * configuration, so tests never touch the developer's own setup. The
 * repository lives in `root/repo`; siblings such as a bare remote go in the
 * same root and are removed with it.
 */
export async function createFixture(setup?: (fixture: Fixture) => Promise<void> | void, options: { init?: boolean } = {}): Promise<Fixture> {
  await fs.mkdir(root, { recursive: true })
  const fixtureRoot = await fs.mkdtemp(path.join(root, 'fx-'))
  const dir = path.join(fixtureRoot, 'repo')
  await fs.mkdir(dir)
  const env: Record<string, string> = {
    ...process.env,
    ...identity,
    GIT_CONFIG_GLOBAL: path.join(fixtureRoot, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.GIT_CONFIG_SYSTEM
  delete env.GIT_CONFIG_PARAMETERS

  const run = (args: string[], cwd: string, extraEnv: Record<string, string> = {}): string => {
    const result = spawnSync('git', args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${result.stderr || result.stdout}`)
    return result.stdout
  }

  const fixture: Fixture = {
    dir,
    root: fixtureRoot,
    env,
    path: (name) => path.join(fixtureRoot, name),
    async write(relative, content) {
      const file = path.join(dir, relative)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, content)
    },
    async mkdir(relative) {
      await fs.mkdir(path.join(dir, relative), { recursive: true })
    },
    read(relative) {
      return fs.readFile(path.join(dir, relative), 'utf8')
    },
    exists(relative) {
      return fs
        .access(path.join(dir, relative))
        .then(() => true)
        .catch(() => false)
    },
    remove(relative) {
      return fs.rm(path.join(dir, relative), { recursive: true, force: true })
    },
    git: (args, extraEnv) => run(args, dir, extraEnv),
    gitIn: (cwd, args) => run(args, cwd),
    commit(message, date, author) {
      run(['add', '-A'], dir)
      // A fixed date keeps the history deterministic: the graph orders commits by date.
      const stamps: Record<string, string> = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}
      if (author) Object.assign(stamps, { GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1] })
      run(['commit', '-q', '-m', message], dir, stamps)
      return run(['rev-parse', 'HEAD'], dir).trim()
    },
  }

  if (options.init !== false) run(['init', '-q', '-b', 'main'], dir)
  await setup?.(fixture)
  disposers.push(() => fs.rm(fixtureRoot, { recursive: true, force: true }))
  return fixture
}

const disposers: (() => Promise<void>)[] = []

/**
 * A stand-in, on this machine, for the git server of the service a fixture's
 * remote is on. The remote keeps the service's address, so that the service is
 * still seen in it; the repository's git is told to reach that address through
 * this one, as through a proxy, and is answered from a local bare repository,
 * as a service answers over plain HTTP: holding the commit at each ref named.
 * The remote's address must then be `http://`, as only plain requests are
 * handed to a proxy as they are.
 */
export async function serveRemote(fixture: Fixture, ...refs: string[]): Promise<void> {
  const bare = fixture.path('remote.git')
  fixture.git(['init', '--bare', bare])
  fixture.git(['push', bare, ...refs.map((ref) => `HEAD:${ref}`)])
  // What is served over plain HTTP is written out first.
  fixture.git(['-C', bare, 'update-server-info'])
  const server: Server = createServer((request, response) => {
    // Asked for the service's address, as a proxy is: served from the repository's own files, by what follows its address.
    const file = /\.git\/(.+)$/.exec(new URL(request.url ?? '').pathname)?.[1]
    const target = file && !file.includes('..') ? path.join(bare, file) : null
    const missing = (): void => void response.writeHead(404).end()
    if (!target) {
      missing()
      return
    }
    // Not what a service's smart answer is marked as: git reads it as its plain one.
    void fs.stat(target).then(
      () => {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        createReadStream(target).pipe(response)
      },
      missing,
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  disposers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const port = (server.address() as AddressInfo).port
  fixture.git(['config', 'http.proxy', `http://127.0.0.1:${port}`])
}

/** Remove every fixture created by this test file. */
export async function cleanupFixtures(): Promise<void> {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()))
}
