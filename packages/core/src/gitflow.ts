/**
 * Gitflow's names, and what they say about a branch: pure, so that the
 * interface can tell a feature from any other branch without the engine.
 * The configuration is git-flow's own, the `gitflow.*` keys.
 */
import type { GitflowConfig, GitflowKind } from './types'

/** git-flow's own names, for a repository where nothing else is set. */
export const DEFAULT_GITFLOW: GitflowConfig = {
  main: 'main',
  develop: 'develop',
  feature: 'feature/',
  release: 'release/',
  hotfix: 'hotfix/',
  versionTag: '',
}

const KINDS: readonly GitflowKind[] = ['feature', 'release', 'hotfix']

/** The kind of Gitflow branch a name is, by its prefix; null for any other branch. */
export function gitflowKindOf(config: GitflowConfig, branch: string): GitflowKind | null {
  return KINDS.find((kind) => config[kind] !== '' && branch.startsWith(config[kind]) && branch !== config[kind]) ?? null
}

/** What a Gitflow branch is named in its kind: the part after its prefix. */
export function gitflowNameOf(config: GitflowConfig, branch: string): string {
  const kind = gitflowKindOf(config, branch)
  return kind ? branch.slice(config[kind].length) : branch
}

/** The branch a kind starts from: what is being made, or what is in production for a hotfix. */
export const gitflowBaseOf = (config: GitflowConfig, kind: GitflowKind): string => (kind === 'hotfix' ? config.main : config.develop)

