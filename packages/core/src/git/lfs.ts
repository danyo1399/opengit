import { runGit, type Repo } from './repo'

/** True when `git lfs` is installed and usable. */
export async function isLfsInstalled(): Promise<boolean> {
  // Without git-lfs git exits 1 with "'lfs' is not a git command".
  return (await runGit(['lfs', 'version'], { allowFailure: true, timeoutMs: 15_000 })).exitCode === 0
}

/** True when the repository uses the LFS clean/smudge filter. */
export async function isLfsRepo(repo: Repo): Promise<boolean> {
  const filters = await Promise.all(
    ['filter.lfs.clean', 'filter.lfs.smudge'].map((key) => repo.run(['config', '--null', '--get', key], { allowFailure: true })),
  )
  // An empty value is no filter: git prints it as a lone NUL.
  return filters.every((filter) => filter.exitCode === 0 && filter.stdout !== '\0')
}

/** Install LFS hooks and filters for this repository only. */
export async function installLfs(repo: Repo): Promise<void> {
  await repo.mutate(() => repo.run(['lfs', 'install', '--local']))
}

export async function lfsFetch(repo: Repo): Promise<void> {
  await repo.mutate(() => repo.run(['lfs', 'fetch']))
}

/** Replace LFS pointer files with their content. */
export async function lfsPull(repo: Repo): Promise<void> {
  await repo.mutate(() => repo.run(['lfs', 'pull']))
}

/** Upload LFS objects referenced by outgoing commits. */
export async function lfsPush(repo: Repo): Promise<void> {
  await repo.mutate(() => repo.run(['lfs', 'push']))
}
