/**
 * Gitflow: work on feature, release and hotfix branches off two long-lived
 * ones, `develop` for what is being made and `main` for what is in production.
 *
 * The configuration is git-flow's own, the `gitflow.*` keys, so that the
 * command-line tools and opengit agree on the names. Each step is plain git,
 * and a finish that stops on a conflict is picked up where it stopped by
 * finishing again once the conflict is resolved.
 */
import type { FinishGitflowOptions, GitflowConfig, GitflowKind, GitflowOutcome } from '../types'
import { DEFAULT_GITFLOW, gitflowBaseOf, gitflowKindOf, gitflowNameOf } from '../gitflow'
import type { Repo } from './repo'

// The names and defaults are pure, for the interface too.
export { DEFAULT_GITFLOW, gitflowBaseOf, gitflowKindOf, gitflowNameOf } from '../gitflow'

/** Where git-flow keeps each setting. */
export const GITFLOW_KEYS: Record<keyof GitflowConfig, string> = {
  main: 'gitflow.branch.master',
  develop: 'gitflow.branch.develop',
  feature: 'gitflow.prefix.feature',
  release: 'gitflow.prefix.release',
  hotfix: 'gitflow.prefix.hotfix',
  versionTag: 'gitflow.prefix.versiontag',
}

/** The configuration, with what is not set as git-flow's default. Null until Gitflow is initialised in the repository. */
export async function gitflowConfig(repo: Repo): Promise<GitflowConfig | null> {
  if (!(await setting(repo, GITFLOW_KEYS.develop))) return null
  const config = { ...DEFAULT_GITFLOW }
  for (const field of Object.keys(GITFLOW_KEYS) as (keyof GitflowConfig)[]) {
    const value = await setting(repo, GITFLOW_KEYS[field])
    // A prefix set to nothing is a prefix of nothing; a branch set to nothing is not one.
    if (value !== null && (value !== '' || field === 'versionTag')) config[field] = value
  }
  return config
}

async function setting(repo: Repo, key: string): Promise<string | null> {
  const result = await repo.run(['config', '--get', '--null', key], { allowFailure: true })
  return result.exitCode === 0 ? result.stdout.replace(/\0$/, '') : null
}

/**
 * Record the configuration in the repository, and create `develop` where there
 * is none: from the remote's `develop` when it has one, otherwise from `main`.
 * `main` has to exist: it is what is in production.
 */
export async function initGitflow(repo: Repo, config: GitflowConfig): Promise<void> {
  await repo.mutate(async () => {
    for (const field of Object.keys(GITFLOW_KEYS) as (keyof GitflowConfig)[]) {
      await repo.run(['config', '--local', GITFLOW_KEYS[field], config[field]])
    }
    if (await refExists(repo, `refs/heads/${config.develop}`)) return
    const base = (await refExists(repo, `refs/remotes/origin/${config.develop}`)) ? `origin/${config.develop}` : config.main
    if (base === config.main && !(await refExists(repo, `refs/heads/${config.main}`))) {
      throw new Error(`There is no local branch "${config.main}" to start from. Create it, or name another in the preferences.`)
    }
    await repo.run(['branch', config.develop, base])
  })
}

async function refExists(repo: Repo, ref: string): Promise<boolean> {
  return (await repo.run(['rev-parse', '--verify', '--quiet', '--end-of-options', ref], { allowFailure: true })).exitCode === 0
}

/**
 * Create a Gitflow branch of `kind` with the given name, at the tip of the
 * branch its kind starts from, without checking it out. The full name comes
 * back. A name that would make the same branch as the one it starts from is refused.
 */
export async function startGitflowBranch(repo: Repo, config: GitflowConfig, kind: GitflowKind, name: string): Promise<string> {
  return repo.mutate(async () => {
    const branch = `${config[kind]}${name}`
    if (await refExists(repo, `refs/heads/${branch}`)) throw new Error(`The branch "${branch}" already exists.`)
    const base = gitflowBaseOf(config, kind)
    if (!(await refExists(repo, `refs/heads/${base}`))) throw new Error(`There is no local branch "${base}" to start from.`)
    await repo.run(['branch', branch, base])
    return branch
  })
}

/** Whether `commit` is in the history of `ref`, as `git merge-base --is-ancestor` tells. */
async function contained(repo: Repo, commit: string, ref: string): Promise<boolean> {
  return (await repo.run(['merge-base', '--is-ancestor', '--', commit, ref], { allowFailure: true })).exitCode === 0
}

async function unmerged(repo: Repo): Promise<string[]> {
  const result = await repo.run(['diff', '--name-only', '--diff-filter=U', '-z'])
  return result.stdout.split('\0').filter(Boolean)
}

/**
 * Finish a Gitflow branch: bring its work where it belongs. A feature is
 * merged into `develop`. A release or a hotfix is merged into `main` and
 * `develop`, and tagged on `main` with its name and the tag prefix.
 *
 * With `rebase`, a feature is first replayed on `develop`, as a straight line.
 * With `delete`, the branch is deleted at the end. The work ends on the last
 * branch merged into.
 *
 * Every step is skipped that is already done, so that a finish which stopped on
 * a conflict is completed by finishing again once the conflict is resolved and
 * the merge committed. On a conflict nothing more is done: the merge is left as
 * git left it, and what conflicted comes back.
 */
export async function finishGitflowBranch(repo: Repo, config: GitflowConfig, branch: string, options: FinishGitflowOptions = {}): Promise<GitflowOutcome> {
  const kind = gitflowKindOf(config, branch)
  if (!kind) throw new Error(`"${branch}" is not a Gitflow branch.`)
  return repo.mutate(async () => {
    if (!(await refExists(repo, `refs/heads/${branch}`))) throw new Error(`There is no local branch "${branch}" to finish.`)
    if ((await unmerged(repo)).length > 0) throw new Error('Conflicts are still unresolved from what was started before. Resolve them and finish it before finishing again.')
    const done: string[] = []
    const conflicts = async (where: string): Promise<GitflowOutcome> => ({
      status: 'conflicts',
      conflicted: await unmerged(repo),
      detail: `The merge into ${where} stopped on conflicts.`,
      done,
    })

    if (kind === 'feature' && options.rebase && !(await contained(repo, config.develop, branch))) {
      // Only while nothing of the branch is in develop yet: replaying it later would undo the merge.
      if (!(await contained(repo, branch, config.develop))) {
        await repo.run(['checkout', '--quiet', branch], { allowFailure: true })
        const result = await repo.run(['rebase', '--quiet', config.develop], { allowFailure: true })
        if (result.exitCode !== 0) {
          if ((await unmerged(repo)).length > 0) return conflicts(`${config.develop}, while replaying ${branch} on it`)
          await repo.run(['rebase', '--abort'], { allowFailure: true })
          throw new Error(result.stderr.trim() || `Could not replay ${branch} on ${config.develop}.`)
        }
        done.push(`Replayed ${branch} on ${config.develop}`)
      }
    }

    const targets = kind === 'feature' ? [config.develop] : [config.main, config.develop]
    for (const target of targets) {
      if (!(await refExists(repo, `refs/heads/${target}`))) throw new Error(`There is no local branch "${target}" to merge into.`)
      if (await contained(repo, branch, target)) continue
      const checkout = await repo.run(['checkout', '--quiet', target], { allowFailure: true })
      if (checkout.exitCode !== 0) throw new Error(checkout.stderr.trim() || `Could not switch to ${target}.`)
      const merge = await repo.run(['merge', '--no-ff', '--no-edit', branch], { allowFailure: true })
      if (merge.exitCode !== 0) {
        if ((await unmerged(repo)).length > 0) return conflicts(target)
        // Nothing to merge and no conflict, e.g. a message hook refused: leave nothing of it behind.
        await repo.run(['merge', '--abort'], { allowFailure: true })
        throw new Error(merge.stderr.trim() || merge.stdout.trim() || `Could not merge ${branch} into ${target}.`)
      }
      done.push(`Merged ${branch} into ${target}`)
    }

    if (kind !== 'feature') {
      const name = gitflowNameOf(config, branch)
      const tag = `${config.versionTag}${name}`
      if (await refExists(repo, `refs/tags/${tag}`)) {
        // The tag is where the finish ends, so it is only right once it is on the merge.
        if (!(await contained(repo, branch, config.main))) throw new Error(`The tag "${tag}" already exists.`)
        done.push(`The tag ${tag} was already there`)
      } else {
        await repo.run(['tag', '--annotate', '--message', options.tagMessage?.trim() || name, tag, config.main])
        done.push(`Tagged ${config.main} as ${tag}`)
      }
    }

    if (options.delete !== false) {
      await repo.run(['branch', '--delete', '--force', branch])
      done.push(`Deleted ${branch}`)
    }
    return { status: 'clean', conflicted: [], done }
  })
}
