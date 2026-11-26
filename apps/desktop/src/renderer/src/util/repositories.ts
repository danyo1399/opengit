/** Choosing a GitHub repository to clone. */
import type { GitHubRepository } from '@shared/types'

export type CloneProtocol = 'https' | 'ssh'

/** The address to clone `repo` from over `protocol`; HTTPS where it has no SSH address. Pure. */
export function cloneUrlOf(repo: GitHubRepository, protocol: CloneProtocol): string {
  return protocol === 'ssh' && repo.sshUrl ? repo.sshUrl : repo.httpsUrl
}

/** The repositories whose name, owner or description holds every word of `query`, in the order given. Pure. */
export function filterRepositories(repositories: readonly GitHubRepository[], query: string): GitHubRepository[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return [...repositories]
  return repositories.filter((repo) => {
    const text = `${repo.fullName} ${repo.description}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

const PROTOCOL_KEY = 'opengit.clone.protocol'

/** Whether the user last chose to clone over SSH or HTTPS; HTTPS when unknown. */
export function savedCloneProtocol(): CloneProtocol {
  try {
    return localStorage.getItem(PROTOCOL_KEY) === 'ssh' ? 'ssh' : 'https'
  } catch {
    return 'https'
  }
}

/** Remember the protocol chosen, for the next clone. */
export function saveCloneProtocol(protocol: CloneProtocol): void {
  try {
    localStorage.setItem(PROTOCOL_KEY, protocol)
  } catch {
    // Remembering it is a convenience only.
  }
}
