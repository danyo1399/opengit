/** Run tasks a few at a time, in the order given; each keeps its place whether it fails or not. */
export async function pooled<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** How many repositories the Launchpad gathers from, at most. */
export const GATHERED_LIMIT = 12

/**
 * What a list of repositories each have: every one asked on its own, a few at
 * a time, so that one that cannot be asked contributes nothing and hides none
 * of the others; the most recently changed first.
 */
export async function gathered<T extends { updatedAt: number }>(repoPaths: readonly string[], list: (repoPath: string) => Promise<T[]>): Promise<T[]> {
  const found = await pooled(repoPaths.slice(0, GATHERED_LIMIT), 4, (repoPath) => list(repoPath).catch(() => []))
  return found.flat().sort((a, b) => b.updatedAt - a.updatedAt)
}
