/**
 * Deep links: `opengit://` addresses of a repository, and of a commit, a
 * branch or a tag in it. Pure, so that making and reading them can be checked
 * on their own. The main process takes links from the system and hands them
 * to the interface, which finds the repository or offers to clone it.
 */

export const LINK_SCHEME = 'opengit'

/** A link's target: a repository by one of its remote addresses, and something in it. */
export interface RepoLink {
  url: string
  commit?: string
  branch?: string
  tag?: string
}

/**
 * A remote address as it tells repositories apart, whatever way it was
 * written: `git@github.com:user/repo.git`, `ssh://git@github.com/user/repo`
 * and `https://github.com/user/repo/` are all `github.com/user/repo`.
 */
export function normalizeRemote(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^[^/@]+@/, '')
    // `host:path` is `host/path`, and so is a drive's `C:/path`.
    .replace(/^([^/:]+):\/?/, '$1/')
    .replace(/\.git\/?$/, '')
    .replace(/\/+$/, '')
}

/** The link to something in a repository reached at `url`. */
export function repoLink(url: string, target: Omit<RepoLink, 'url'> = {}): string {
  const query = new URLSearchParams({ url })
  for (const key of ['commit', 'branch', 'tag'] as const) {
    if (target[key]) query.set(key, target[key])
  }
  return `${LINK_SCHEME}://repo?${query}`
}

/** What a link addresses, or null when it is not one of opengit's links. */
export function parseLink(text: string): RepoLink | null {
  const trimmed = text.trim()
  if (!trimmed.toLowerCase().startsWith(`${LINK_SCHEME}://`)) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.host !== 'repo') return null
  const address = url.searchParams.get('url')
  // Without a well-formed address there is no repository to open: a half of an escaped
  // character reads back as a replacement for it.
  if (!address?.trim() || address.includes('\ufffd')) return null
  const link: RepoLink = { url: address.trim() }
  const commit = url.searchParams.get('commit')?.trim()
  const branch = url.searchParams.get('branch')?.trim()
  const tag = url.searchParams.get('tag')?.trim()
  if (commit) link.commit = commit
  if (branch) link.branch = branch
  if (tag) link.tag = tag
  return link
}

/** Whether a repository reached at one of `addresses` is the one a link names. */
export function linkNamesRepo(link: RepoLink, addresses: readonly (string | undefined)[]): boolean {
  const wanted = normalizeRemote(link.url)
  return addresses.some((address) => address !== undefined && address.trim() !== '' && normalizeRemote(address) === wanted)
}
