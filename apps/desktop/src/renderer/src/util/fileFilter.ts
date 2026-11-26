/**
 * Whether a changed file is shown under the commit panel's filter: every word
 * of the filter occurs in the file's path, or in the path it was moved from,
 * ignoring case. An empty filter shows everything.
 */
export function matchesFileFilter(file: { path: string; originalPath?: string }, filter: string): boolean {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const paths = `${file.path}\n${file.originalPath ?? ''}`.toLowerCase()
  return words.every((word) => paths.includes(word))
}
