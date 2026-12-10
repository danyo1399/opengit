/**
 * Pages of a repository on the service its remote is on, from the remote's
 * address alone: GitHub, GitLab, Bitbucket Cloud and Azure DevOps.
 */
import { azureRepo } from './azure'
import { bitbucketRepo, bitbucketSlug } from './bitbucket'
import { githubPage, githubSlug } from './github'
import { gitlabRepo } from './gitlab'

/** Encode a branch path for a URL, keeping slashes between path segments intact. */
function encodeBranchPath(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/')
}

/**
 * The repository's home page on the hosting service its remote is on, or null
 * when the address does not name a web-hosted repository.
 */
export function repoPage(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed || /^[a-z]:[\\/]/i.test(trimmed) || /^(?:\.\.?[\\/]|[\\/])/.test(trimmed)) return null
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1].toLowerCase()
  if (scheme && !['http', 'https', 'ssh', 'git'].includes(scheme)) return null

  const github = githubSlug(trimmed)
  if (github) return githubPage(github, '').replace(/\/$/, '')

  const bitbucket = bitbucketRepo(trimmed)
  if (bitbucket) return `https://${bitbucketSlug(bitbucket)}`

  const azure = azureRepo(trimmed)
  if (azure) return `${azure.organization}/${encodeURIComponent(azure.project)}/_git/${encodeURIComponent(azure.repository)}`

  if (scheme === 'http' || scheme === 'https') {
    try {
      const parsed = new URL(trimmed)
      const pathname = parsed.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
      if (parsed.hostname && pathname.split('/').filter(Boolean).length >= 2) {
        return `${parsed.protocol}//${parsed.host}${pathname}`
      }
    } catch {
      return null
    }
    return null
  }

  return gitlabRepo(trimmed)
}

/**
 * The page of a commit on the service a remote is on, or null where the address names none.
 * Any other host is taken for a GitLab server, as `gitlabRepo` takes it.
 */
export function commitPage(remoteUrl: string, sha: string): string | null {
  const github = githubSlug(remoteUrl)
  if (github) return githubPage(github, `commit/${sha}`)
  // Bitbucket and Azure DevOps first: GitLab's reading of an address takes any host.
  const bitbucket = bitbucketRepo(remoteUrl)
  if (bitbucket) return `https://${bitbucketSlug(bitbucket)}/commits/${sha}`
  const azure = azureRepo(remoteUrl)
  if (azure) return `${azure.organization}/${encodeURIComponent(azure.project)}/_git/${encodeURIComponent(azure.repository)}/commit/${sha}`
  const gitlab = gitlabRepo(remoteUrl)
  if (gitlab) return `${gitlab}/-/commit/${sha}`
  return null
}

/**
 * The page of a branch on the service a remote is on, or null where the address names none.
 * `branch` is the branch's short name on the remote (e.g. `main` or `feature/login`, without `origin/`).
 */
export function branchPage(remoteUrl: string, branch: string): string | null {
  const github = githubSlug(remoteUrl)
  if (github) return githubPage(github, `tree/${encodeBranchPath(branch)}`)
  const bitbucket = bitbucketRepo(remoteUrl)
  if (bitbucket) return `https://${bitbucketSlug(bitbucket)}/branch/${encodeBranchPath(branch)}`
  const azure = azureRepo(remoteUrl)
  if (azure) return `${azure.organization}/${encodeURIComponent(azure.project)}/_git/${encodeURIComponent(azure.repository)}?version=GB${encodeURIComponent(branch)}`
  const gitlab = gitlabRepo(remoteUrl)
  if (gitlab) return `${gitlab}/-/tree/${encodeBranchPath(branch)}`
  return null
}

/**
 * The page of a tag on the service a remote is on, or null where the address names none.
 */
export function tagPage(remoteUrl: string, tag: string): string | null {
  const github = githubSlug(remoteUrl)
  if (github) return githubPage(github, `releases/tag/${encodeBranchPath(tag)}`)
  const bitbucket = bitbucketRepo(remoteUrl)
  if (bitbucket) return `https://${bitbucketSlug(bitbucket)}/src/${encodeBranchPath(tag)}`
  const azure = azureRepo(remoteUrl)
  if (azure) return `${azure.organization}/${encodeURIComponent(azure.project)}/_git/${encodeURIComponent(azure.repository)}?version=GT${encodeURIComponent(tag)}`
  const gitlab = gitlabRepo(remoteUrl)
  if (gitlab) return `${gitlab}/-/tags/${encodeURIComponent(tag)}`
  return null
}
