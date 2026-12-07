/**
 * Pure helpers for sending an issue or tracker item (GitHub, GitLab, Azure DevOps,
 * Jira, Trello) to a coding agent session to triage and refine it.
 * This module must stay free of Node and DOM APIs.
 */
import { slug } from './slug'
import type { Issue, IssueDetails } from './types'

export type IssueProviderKind = 'github' | 'gitlab' | 'azure' | 'jira' | 'trello'

export interface IssueTriageContext {
  issue: Pick<Issue, 'number' | 'key' | 'id' | 'title' | 'url' | 'state' | 'labels'>
  provider: IssueProviderKind
  /** Repository slug (e.g. `owner/repo` on GitHub/GitLab, or Azure slug) when applicable. */
  repoSlug?: string
  /** Full issue details when already loaded (e.g. from IssueView). */
  details?: Pick<IssueDetails, 'body' | 'comments'>
}

/** Concise identifier shown to the user and agent for an issue or tracker work item. */
export function issueRefLabel(issue: Pick<Issue, 'number' | 'key' | 'id'>): string {
  const key = issue.key?.trim()
  if (key) return key
  if (issue.number > 0) return `#${issue.number}`
  const id = issue.id?.trim()
  return id || 'issue'
}

/** Deterministic default session display name for triaging `issue`. */
export function triageSessionName(issue: Pick<Issue, 'number' | 'key' | 'id'>): string {
  return `Triage ${issueRefLabel(issue)}`
}

/** Clean branch name offered for triaging `issue` in a dedicated worktree. */
export function triageBranchForIssue(issue: Pick<Issue, 'number' | 'key' | 'id'>): string {
  const key = issue.key?.trim()
  if (key) {
    const keySlug = slug(key)
    return keySlug ? `triage-${keySlug}` : 'triage-issue'
  }
  if (issue.number > 0) return `triage-issue-${issue.number}`
  const id = issue.id?.trim()
  if (id) {
    const idSlug = slug(id).slice(0, 24).replace(/-+$/, '')
    return idSlug ? `triage-${idSlug}` : 'triage-issue'
  }
  return 'triage-issue'
}

/** Return `base` if not present in `taken` (case-insensitive), otherwise `${base}-2`, `${base}-3`, etc. */
export function uniqueBranchName(base: string, taken: readonly string[]): string {
  const existing = new Set(taken.map((item) => item.toLowerCase()))
  if (!existing.has(base.toLowerCase())) return base
  for (let attempt = 2; ; attempt++) {
    const candidate = `${base}-${attempt}`
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
}

/** Human-readable provider name for UI badges and prompts. */
export function providerDisplayName(provider: IssueProviderKind): string {
  switch (provider) {
    case 'github':
      return 'GitHub'
    case 'gitlab':
      return 'GitLab'
    case 'azure':
      return 'Azure DevOps'
    case 'jira':
      return 'Jira'
    case 'trello':
      return 'Trello'
  }
}

/** Noun for one item from `provider` (`issue`, `work item`, or `card`). */
export function providerItemWord(provider: IssueProviderKind): string {
  if (provider === 'jira' || provider === 'azure') return 'work item'
  if (provider === 'trello') return 'card'
  return 'issue'
}

/** CLI / API instructions telling the agent how to read, comment on, and update the issue. */
export function providerCliGuidance(
  provider: IssueProviderKind,
  issue: Pick<Issue, 'number' | 'key' | 'id' | 'url'>,
  repoSlug?: string,
): string {
  const trimmedSlug = repoSlug?.trim() || ''
  switch (provider) {
    case 'github': {
      const ref = issue.number > 0 ? String(issue.number) : issueRefLabel(issue)
      const repoFlag = trimmedSlug ? ` --repo ${trimmedSlug}` : ''
      return `Use the \`gh\` CLI (\`gh issue view ${ref}${repoFlag}\`, \`gh issue comment ${ref}${repoFlag}\`, \`gh issue edit ${ref}${repoFlag}\`, \`gh label list${repoFlag}\`) to read the latest state, post triage comments, and update the issue title, body, or labels.`
    }
    case 'jira': {
      const key = issue.key?.trim() || issueRefLabel(issue)
      return `Use Atlassian's \`acli\` CLI (\`acli jira workitem view ${key}\`, \`acli jira workitem comment create --key ${key} --body ...\`, \`acli jira workitem edit --key ${key} ...\`) to read the latest work item details, add triage comments, and update the work item.`
    }
    case 'gitlab': {
      const ref = issue.number > 0 ? String(issue.number) : issueRefLabel(issue)
      const repoFlag = trimmedSlug ? ` -R ${trimmedSlug}` : ''
      return `Use the \`glab\` CLI (\`glab issue view ${ref}${repoFlag}\`, \`glab issue note ${ref}${repoFlag}\`, \`glab issue update ${ref}${repoFlag}\`) to read the latest state, post triage comments, and update the issue.`
    }
    case 'azure': {
      const id = issue.number > 0 ? String(issue.number) : issueRefLabel(issue)
      return `Use the Azure CLI (\`az boards work-item show --id ${id}\`, \`az boards work-item update --id ${id} ...\`) to inspect and update the work item and add triage comments.`
    }
    case 'trello': {
      const cardId = issue.id?.trim() || issue.key?.trim() || issueRefLabel(issue)
      const urlNote = issue.url ? `, ${issue.url}` : ''
      return `Use the Trello REST API with \`$TRELLO_API_KEY\` and \`$TRELLO_TOKEN\` (card ${cardId}${urlNote}) to read the latest card details, add comments, and update the card description or labels.`
    }
  }
}

/** Compose the default editable prompt for triaging and refining an issue with an agent. */
export function buildIssueTriagePrompt(ctx: IssueTriageContext): string {
  const ref = issueRefLabel(ctx.issue)
  const itemWord = providerItemWord(ctx.provider)
  const lines: string[] = [
    `Triage and refine this ${providerDisplayName(ctx.provider)} ${itemWord} (${ref}): ${ctx.issue.title}`,
  ]
  if (ctx.issue.url) lines.push(`URL: ${ctx.issue.url}`)
  if (ctx.issue.labels.length > 0) lines.push(`Labels: ${ctx.issue.labels.join(', ')}`)
  if (ctx.details && ctx.details.comments.length > 0) {
    lines.push(`Existing comments: ${ctx.details.comments.length}`)
  }

  lines.push(
    '',
    'Goals:',
    '- Inspect the codebase (read-only first) to understand the context, verify validity or reproduction, and identify affected files, architecture, edge cases, and testing needs.',
    `- Refine the ${itemWord} into a clear, actionable specification (scope, implementation notes, edge cases, acceptance criteria, and any open questions).`,
    `- Post a triage summary comment and update the ${itemWord} (title, description, labels) as appropriate.`,
    '',
    'Tooling:',
    `- ${providerCliGuidance(ctx.provider, ctx.issue, ctx.repoSlug)}`,
  )
  return lines.join('\n')
}

/** Inline notice shown in the dialog when the provider is authenticated only via Preferences. */
export function preferencesAuthHint(provider: IssueProviderKind, usesPreferencesToken: boolean): string | undefined {
  if (!usesPreferencesToken) return undefined
  switch (provider) {
    case 'github':
      return 'GitHub is signed in via Preferences. To post comments or edit this issue from the terminal, the agent also needs gh CLI authentication (gh auth login) or a GitHub MCP server.'
    case 'jira':
      return 'Jira is signed in via Preferences. To post comments or edit this work item from the terminal, the agent also needs acli CLI authentication (acli jira auth login) or a Jira MCP server.'
    case 'azure':
      return 'Azure DevOps is signed in via Preferences. To post comments or edit this work item from the terminal, the agent also needs az CLI authentication (az login) or an Azure DevOps MCP server.'
    default:
      return undefined
  }
}
