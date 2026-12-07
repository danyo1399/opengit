/** Path helpers that work on both separator styles without Node. */

/** Join two path segments, using the separator the parent already uses. */
export function joinPath(parent: string, child: string): string {
  const separator = parent.includes('\\') && !parent.includes('/') ? '\\' : '/'
  return `${parent.replace(/[\\/]+$/, '')}${separator}${child.replace(/^[\\/]+/, '')}`
}

/**
 * A path with its `.` and `..` segments resolved, as a link or an image in a
 * document gives them: `docs/../README.md` is `README.md`. A `..` that would
 * leave the root stays, so that nothing is made to look as if it were inside.
 */
export function normalisePath(file: string): string {
  const segments: string[] = []
  for (const segment of file.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..' && segments.length > 0 && segments.at(-1) !== '..') segments.pop()
    else segments.push(segment)
  }
  return segments.join('/')
}

/** The last segment of a path. */
export function lastSegment(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? ''
}

/** `owner/repo` for a repository URL, without the `.git` suffix. */
export function repositoryName(url: string): string {
  const trimmed = url.trim().replace(/[?#].*$/, '').replace(/\.git$/i, '')
  return lastSegment(trimmed) || 'repository'
}

/** A path as a shell reads it, escaped as a terminal window escapes a file dropped on it. */
export function shellPath(file: string, windows: boolean): string {
  if (windows) return /[\s&()^%!"]/.test(file) ? `"${file}"` : file
  return file.replace(/[^A-Za-z0-9_\-.,:+/@%=]/g, '\\$&')
}

/** Canonical string key for a path, ignoring trailing separators and separator style. */
export function pathKey(file: string): string {
  return file.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

/** Whether two paths point at the same location, ignoring trailing separators and separator style. */
export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

/** Whether `candidate` equals `root` or lies strictly underneath `root`. */
export function isSameOrSubpath(candidate: string, root: string): boolean {
  const a = pathKey(candidate)
  const b = pathKey(root)
  if (a === b) return true
  if (b === '/') return a.startsWith('/')
  return a.startsWith(`${b}/`)
}
