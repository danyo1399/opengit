import type { ProgressCallback, Sha } from '../types'
import { remoteFailure } from './remote'
import type { Repo } from './repo'
import { trackProgress } from './repo'

/** The index as a tree object, so it can be put back later; null while there are unmerged entries. */
export async function writeIndexTree(repo: Repo): Promise<Sha | null> {
  const result = await repo.run(['write-tree'], { allowFailure: true })
  if (result.exitCode === 0) return result.stdout.trim()
  return null
}

/** Replace the index with a tree's content, leaving the working tree untouched. */
export async function readTreeIntoIndex(repo: Repo, tree: Sha): Promise<void> {
  await repo.run(['read-tree', tree])
}

/** Delete a tag on a remote. */
export async function deleteRemoteTag(repo: Repo, name: string, remote: string, onProgress?: ProgressCallback): Promise<void> {
  try {
    await repo.run(['push', '--progress', remote, `:refs/tags/${name}`], { onStderr: trackProgress(onProgress) })
  } catch (error) {
    throw remoteFailure(error)
  }
}

/** Put a commit back on top of the stash list, as `git stash store` does. */
export async function storeStash(repo: Repo, sha: Sha, message: string): Promise<void> {
  await repo.mutate(() => repo.run(['stash', 'store', '-m', message, sha]))
}

/**
 * Add a repository as a submodule at `path`: `.gitmodules` gets the entry, the
 * repository is cloned there and checked out at its tip, and both are staged.
 */
export async function addSubmodule(repo: Repo, url: string, submodulePath: string, onProgress?: ProgressCallback): Promise<void> {
  try {
    await repo.mutate(() => repo.run(['submodule', 'add', '--progress', '--', url, submodulePath], { onStderr: trackProgress(onProgress) }))
  } catch (error) {
    throw remoteFailure(error)
  }
}

/** Check out a submodule's recorded commit, fetching it first when needed. */
export async function updateSubmodule(repo: Repo, path: string, onProgress?: ProgressCallback): Promise<void> {
  try {
    await repo.run(['submodule', 'update', '--init', '--recursive', '--progress', '--', path], { onStderr: trackProgress(onProgress) })
  } catch (error) {
    throw remoteFailure(error)
  }
}
