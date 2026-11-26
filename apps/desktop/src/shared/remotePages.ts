/**
 * Pages of a repository on the service its remote is on, from the remote's
 * address alone: GitHub, GitLab, Bitbucket Cloud and Azure DevOps.
 */
import { azureRepo } from './azure'
import { bitbucketRepo, bitbucketSlug } from './bitbucket'
import { githubPage, githubSlug } from './github'
import { gitlabRepo } from './gitlab'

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
