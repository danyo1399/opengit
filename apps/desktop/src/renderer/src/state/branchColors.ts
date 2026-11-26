import { useMemo } from 'react'
import { assignBranchColors, colorIndexFor, type Branch } from '@opengit/core'
import { useRepo } from './repoStore'

/**
 * Stable colours for branches. A local branch and its remote twin share a
 * colour, and a branch keeps its colour across reloads.
 */
export function useBranchColors(): (branch: Pick<Branch, 'name' | 'shortName' | 'isRemote'>) => number {
  const branches = useRepo((state) => state.branches)
  return useMemo(() => {
    const colors = assignBranchColors(branches.filter((branch) => branch.isLocal).map((branch) => branch.name))
    return (branch) => (branch.isRemote ? (colors[branch.shortName] ?? colorIndexFor(branch.shortName)) : (colors[branch.name] ?? colorIndexFor(branch.name)))
  }, [branches])
}
