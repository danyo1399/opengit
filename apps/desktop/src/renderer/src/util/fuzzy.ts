/**
 * Case-insensitive fuzzy matching for the fuzzy finder: a subsequence match
 * whose score prefers consecutive characters and word beginnings.
 */

const WORD_BREAK = /[\s/._-]/

/** Positions of `query`'s characters in `text`, in order, or null when it is not a subsequence. */
export function fuzzyMatch(query: string, text: string): number[] | null {
  const needle = query.toLowerCase()
  const haystack = text.toLowerCase()
  const matches: number[] = []
  let from = 0
  for (const character of needle) {
    const index = haystack.indexOf(character, from)
    if (index < 0) return null
    matches.push(index)
    from = index + 1
  }
  return matches
}

/** Higher is a better match. `matches` must come from `fuzzyMatch` for this text. */
export function fuzzyScore(text: string, matches: readonly number[]): number {
  let points = 0
  let streak = 0
  let previous = -2
  for (const index of matches) {
    streak = index === previous + 1 ? streak + 1 : 0
    const wordStart = index === 0 || WORD_BREAK.test(text[index - 1])
    points += 1 + streak * 2 + (wordStart ? 3 : 0)
    previous = index
  }
  // Prefer shorter labels: a short exact name beats a long line that contains it.
  return points - Math.max(0, text.length - matches.length) / 25
}
