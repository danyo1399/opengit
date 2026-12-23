import type { Head, RefSnapshot, Sha } from '../types'
import type { Repo } from './repo'

/** The refs an undo concerns: branches, remote-tracking refs, tags and the stash. */
const REF_NAMESPACES = ['refs/heads', 'refs/remotes', 'refs/tags', 'refs/stash']

/** Capture where every ref points, so an operation can be undone. */
export async function snapshotRefs(repo: Repo): Promise<RefSnapshot> {
  return { head: await readHead(repo), refs: await readRefs(repo), timestamp: Date.now() }
}

/**
 * Put every ref back where the snapshot had it: refs that moved are moved
 * back and refs created since are deleted. With `restoreHead`, a branch that
 * is checked out and has moved is reset softly to its old tip.
 */
export async function restoreRefs(repo: Repo, snapshot: RefSnapshot, options: { restoreHead?: boolean } = {}): Promise<void> {
  await repo.mutate(async () => {
    const current = await readRefs(repo)
    const commands: string[] = []
    // The stash is a reflog rather than a plain ref: restoring its old tip would duplicate
    // entries, and deleting a newer one would destroy work saved after the snapshot. The UI
    // undoes stash actions individually, so it is never touched here.
    const restorable = (ref: string) => ref !== 'refs/stash'
    for (const [ref, sha] of Object.entries(snapshot.refs)) {
      if (restorable(ref) && current[ref] !== sha) commands.push(`update ${ref} ${sha}${current[ref] === undefined ? '' : ` ${current[ref]}`}`)
    }
    // Created since the snapshot. A checked-out branch among them becomes unborn again,
    // with its changes left staged, because HEAD keeps pointing at it.
    for (const ref of Object.keys(current)) {
      if (restorable(ref) && snapshot.refs[ref] === undefined) commands.push(`delete ${ref} ${current[ref]}`)
    }
    // The checked-out branch is updated like any other ref, which is what `git reset --soft`
    // does: HEAD moves, index and working tree do not. A detached HEAD is a ref of its own.
    const head = snapshot.head
    if (options.restoreHead && head.type === 'detached' && (await repo.run(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })).exitCode !== 0) {
      const now = (await repo.text(['rev-parse', 'HEAD'])).trim()
      if (now !== head.sha) commands.push(`update HEAD ${head.sha} ${now}`)
    }
    if (commands.length === 0) return

    // One transaction: every ref moves back or none does. `option no-deref` keeps a
    // symbolic ref such as refs/remotes/origin/HEAD from passing its update on
    // to the branch it points at.
    const updates = commands.map((command) => (command.startsWith('update HEAD ') ? command : `option no-deref\n${command}`))
    await repo.run(['update-ref', '-m', 'undo: restore refs', '--stdin'], {
      input: `start\n${updates.join('\n')}\nprepare\ncommit\n`,
    })
  })
}

/**
 * Capture tracked working tree changes as a commit object, without touching
 * the working tree, index or stash. Null when nothing is modified.
 */
export async function createWorktreeBackup(repo: Repo): Promise<Sha | null> {
  return repo.mutate(async () => (await repo.text(['stash', 'create'])) || null)
}

export interface ApplyWorktreeBackupOptions {
  /** `all` restores both staged index changes and working tree changes; `worktree` restores working tree changes only. */
  mode?: 'all' | 'worktree'
  /** Optional exact paths to restore, leaving changes outside this list untouched. */
  paths?: readonly string[]
}

/** Apply a backup commit's changes onto the working tree (and index when `mode` is `'all'`). */
export async function applyWorktreeBackup(repo: Repo, sha: Sha, options: ApplyWorktreeBackupOptions = {}): Promise<void> {
  const mode = options.mode ?? 'all'
  const paths = options.paths?.filter((p) => p !== '')
  if (mode === 'all' && (!paths || paths.length === 0)) {
    // --index puts staged changes back as staged, the way the backup recorded them.
    await repo.mutate(() => repo.run(['stash', 'apply', '--index', sha]))
    return
  }

  await repo.mutate(async () => {
    const pathArgs = paths && paths.length > 0 ? ['--', ...paths.map((p) => `:(literal)${p}`)] : []
    const diffBase = ['diff', '--binary', '--no-ext-diff', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/']
    if (mode === 'all') {
      const indexDiff = (await repo.run([...diffBase, `${sha}^1`, `${sha}^2`, ...pathArgs], { encoding: 'buffer' })).stdout as unknown as Buffer
      if (indexDiff.length > 0) {
        await repo.run(['apply', '--index', '--whitespace=nowarn', '-'], { input: indexDiff })
      }
    }
    const worktreeDiff = (await repo.run([...diffBase, `${sha}^2`, sha, ...pathArgs], { encoding: 'buffer' })).stdout as unknown as Buffer
    if (worktreeDiff.length > 0) {
      await repo.run(['apply', '--whitespace=nowarn', '-'], { input: worktreeDiff })
    }
  })
}

async function readRefs(repo: Repo): Promise<Record<string, Sha>> {
  const out = await repo.run(['for-each-ref', '--format=%(refname) %(objectname)', ...REF_NAMESPACES])
  const refs: Record<string, Sha> = {}
  for (const line of out.stdout.split('\n')) {
    // Ref names cannot contain spaces, so the first one separates name from sha.
    const space = line.indexOf(' ')
    if (space > 0) refs[line.slice(0, space)] = line.slice(space + 1)
  }
  return refs
}

async function readHead(repo: Repo): Promise<Head> {
  const ref = await repo.run(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
  const sha = await repo.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })
  if (ref.exitCode !== 0) return { type: 'detached', sha: await repo.text(['rev-parse', 'HEAD']) }
  const name = ref.stdout.trim().replace(/^refs\/heads\//, '')
  return sha.exitCode === 0 ? { type: 'branch', name, sha: sha.stdout.trim() } : { type: 'unborn', name }
}
