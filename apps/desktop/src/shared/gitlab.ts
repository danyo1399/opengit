/**
 * What is known about GitLab without asking it, shared by the main process
 * and the interface: how a repository on it is named for `glab`, GitLab's own
 * command-line tool, and how GitLab's own search syntax comes apart into the
 * options `glab` takes.
 */
import { githubSlug } from './github'

/**
 * The repository a GitLab remote URL names, in the form `glab --repo` takes
 * for one anywhere on GitLab: its full address, `https://gitlab.com/group/repo`,
 * from the HTTPS, SSH or git form of it. Null where it names no host and path.
 */
export function gitlabRepo(url: string): string | null {
  const address = url.trim()
  if (!address || /^[a-z]:[\\/]/i.test(address) || /^(?:\.\.?[\\/]|[\\/])/.test(address)) return null
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(address)?.[1].toLowerCase()
  if (scheme && !['http', 'https', 'ssh', 'git'].includes(scheme)) return null
  const match = /^(?:https?:\/\/|ssh:\/\/|git:\/\/)?(?:[\w.-]+@)?([\w.-]+)(?::\d+)?[:/]([\w./-]+?)(?:\.git)?\/?$/i.exec(address)
  if (!match) return null
  const [, host, repo] = match
  // A group and a repository at the least; and GitHub is not GitLab, whatever server it is on.
  if (repo.startsWith('/') || !repo.includes('/') || githubSlug(address) !== null || /^(?:www\.)?github\.com$/.test(host.toLowerCase())) return null
  return `https://${host.toLowerCase()}/${repo}`
}

/** The GitLab server a remote URL names, from its full address; gitlab.com or one of its own. */
export function gitlabHostOf(repo: string): string {
  return /^https:\/\/([^/]+)\//.exec(repo)?.[1].toLowerCase() ?? ''
}

/** The address of a repository's own pages on GitLab: `https://gitlab.com/group/repo/-/merge_requests`. */
export function gitlabPage(repo: string, page: 'merge_requests' | 'issues'): string {
  return `${repo}/-/${page}`
}

/** Which merge requests, or issues, to list at all. */
export type MergeRequestState = 'opened' | 'closed' | 'merged' | 'all'

export interface GitLabQuery {
  /** Which to list at all; the rest narrows within them. */
  state: MergeRequestState
  /** The options `glab` takes for the rest of the filter, each followed by its value: `--label`, `bug`, … */
  args: string[]
  /** The bare words left, searched for in titles and descriptions. */
  search: string
  /** What was asked for that the tool has no option for, named as GitLab names it. */
  unsupported: string[]
}

interface Attribute {
  /** As GitLab's filter bar names it, however it is spelled: `_` and `-` for spaces. */
  names: string[]
  /** Shown by its words, for when it cannot be asked for. */
  title: string
  /** The option `glab` lists by it, for merge requests and for issues; with the option for "is not" where there is one. */
  mr?: [string, string?]
  issue?: [string, string?]
}

const ATTRIBUTES: Attribute[] = [
  { names: ['label', 'labels'], title: 'Label', mr: ['--label', '--not-label'], issue: ['--label', '--not-label'] },
  { names: ['assignee', 'assignees'], title: 'Assignee', mr: ['--assignee'], issue: ['--assignee', '--not-assignee'] },
  { names: ['author'], title: 'Author', mr: ['--author'], issue: ['--author', '--not-author'] },
  { names: ['reviewer', 'reviewers'], title: 'Reviewer', mr: ['--reviewer'] },
  { names: ['milestone'], title: 'Milestone', mr: ['--milestone'], issue: ['--milestone'] },
  { names: ['draft', 'wip', 'work in progress'], title: 'Draft', mr: ['--draft', '--not-draft'] },
  { names: ['confidential'], title: 'Confidential', issue: ['--confidential'] },
  { names: ['source branch', 'source_branch', 'source-branch', 'source'], title: 'Source branch', mr: ['--source-branch'] },
  { names: ['target branch', 'target_branch', 'target-branch', 'target'], title: 'Target branch', mr: ['--target-branch'] },
  { names: ['created after', 'created_after', 'created-after'], title: 'Created after', mr: ['--created-after'], issue: ['--created-after'] },
  { names: ['created before', 'created_before', 'created-before'], title: 'Created before', mr: ['--created-before'], issue: ['--created-before'] },
  { names: ['updated after', 'updated_after', 'updated-after'], title: 'Updated after', mr: ['--updated-after'], issue: ['--updated-after'] },
  { names: ['updated before', 'updated_before', 'updated-before'], title: 'Updated before', mr: ['--updated-before'], issue: ['--updated-before'] },
]
/** Asked for by state: which to list at all, and not an option. */
const STATE_NAMES = ['state', 'status']
/** The rest of what GitLab's lists filter by, by the words of its filter bar. */
const OTHER_NAMES: Record<string, string> = {
  epic: 'Epic',
  parent: 'Parent',
  iteration: 'Iteration',
  weight: 'Weight',
  type: 'Type',
  'due date': 'Due date',
  'closed date': 'Closed date',
  release: 'Release',
  health: 'Health',
  subscribed: 'Subscribed',
  'my reaction': 'My reaction',
  contact: 'Contact',
  organization: 'Organization',
  'search in': 'Search in',
}

const nameKey = (name: string): string => name.trim().toLowerCase().replace(/[_-]+/g, ' ')
const isYes = (value: string): boolean => /^(?:yes|true|on)$/i.test(value)
/** The state asked for by a value of the filter bar. */
const stateOf = (value: string, kind: 'mr' | 'issue'): MergeRequestState => {
  if (isNo(value) || /^closed$/i.test(value)) return 'closed'
  if (/^merged$/i.test(value)) return kind === 'mr' ? 'merged' : 'closed'
  return /^(?:all|any)$/i.test(value) ? 'all' : 'opened'
}
const isNo = (value: string): boolean => /^(?:no|false|off)$/i.test(value)
/** The value without its quotes, and a label without the `~` GitLab's bar puts before one. */
const plain = (quoted: string | undefined, bare: string | undefined): string => (quoted ?? bare ?? '').replace(/^~/, '')

/** One token of a filter, where it starts in the text. */
type Token =
  | { kind: 'attribute'; at: number; end: number; name: string; negative: boolean; value: string }
  | { kind: 'word'; at: number; end: number; text: string }

/**
 * Read one token at `at`: an attribute with its operator and value, in either
 * spelling; or one word of the search text.
 */
function tokenAt(filter: string, at: number): Token {
  const attribute = /^([\w][\w -]*?)[\t ]*(!=|=)[\t ]*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/.exec(filter.slice(at))
  if (attribute) {
    const [whole, name, operator, double, single, bare] = attribute
    return { kind: 'attribute', at, end: at + whole.length, name: nameKey(name), negative: operator === '!=', value: plain(double ?? single, bare) }
  }
  // The older spelling: `label:bug`, `assignee:"Ada Lovelace"`, `label:~"needs review"`, and a dash in front for "is not".
  const compact = /^(-?)([\w-]+):~?(?:"([^"]*)"|'([^']*)'|([^\s"']+))/.exec(filter.slice(at))
  if (compact) {
    const [whole, dash, name, double, single, bare] = compact
    return { kind: 'attribute', at, end: at + whole.length, name: nameKey(name), negative: dash === '-', value: plain(double ?? single, bare) }
  }
  const word = /^"[^"]*"|'[^']*'|\S+/.exec(filter.slice(at))
  const text = word?.[0] ?? ''
  return { kind: 'word', at, end: at + text.length, text: text.replace(/^["']|["']$/g, '') }
}

/**
 * What a filter typed into a GitLab panel comes to, written in GitLab's own
 * syntax for its lists. An attribute, an operator and a value, as
 * `Label = bug`, `Assignee = @me` or `Status = merged`, with `!=` where it is
 * not one of; the older `label:bug` and `-label:bug` say the same. Bare words
 * are searched for in titles and descriptions. The state asked for says which
 * to list at all; each other attribute becomes the option `glab` takes.
 *
 * What GitLab's lists filter by but the tool has no option for is named in
 * `unsupported`, to be said so in the panel rather than dropped without a word.
 */
export function mergeRequestQuery(
  filter: string,
  kind: 'mr' | 'issue',
  options?: { defaultState?: MergeRequestState },
): GitLabQuery {
  const query: GitLabQuery = { state: options?.defaultState ?? 'opened', args: [], search: '', unsupported: [] }
  const words: string[] = []
  const cannot = (title: string): void => {
    if (!query.unsupported.includes(title)) query.unsupported.push(title)
  }
  for (let at = 0; at < filter.length; ) {
    if (/\s/.test(filter[at])) {
      at++
      continue
    }
    const token = tokenAt(filter, at)
    at = token.end
    if (token.kind === 'word') {
      words.push(token.text)
      continue
    }
    const { name, negative, value } = token
    if (STATE_NAMES.includes(name)) {
      // "Is not" a state comes to what is left of it: not closed, merged or everything is the open ones.
      query.state = negative ? (/^(?:opened|open)$/i.test(value) ? 'closed' : 'opened') : stateOf(value, kind)
      continue
    }
    const attribute = ATTRIBUTES.find((item) => item.names.includes(name))
    if (!attribute) {
      if (name in OTHER_NAMES) cannot(OTHER_NAMES[name])
      else {
        // Nothing GitLab's lists know: text to search for, as it was typed.
        words.push(filter.slice(token.at, token.end))
      }
      continue
    }
    const options = kind === 'mr' ? attribute.mr : attribute.issue
    if (!options) {
      cannot(attribute.title)
      continue
    }
    if (attribute.title === 'Draft') {
      // Yes and no are an option each; "is not" turns one into the other.
      const yes = isYes(value) !== negative
      const no = isNo(value) !== negative
      const option = yes ? options[0] : no ? options[1] : undefined
      if (option) query.args.push(option)
      else cannot('Draft')
      continue
    }
    if (attribute.title === 'Confidential') {
      // A flag on its own, for the confidential ones; the others cannot be asked for.
      if (!negative && (isYes(value) || value === '')) query.args.push(options[0])
      else cannot('Confidential')
      continue
    }
    if (negative) {
      if (options[1]) query.args.push(options[1], value)
      else cannot(attribute.title)
      continue
    }
    query.args.push(options[0], value)
  }
  query.search = words.join(' ')
  return query
}

/** How the tool is told which to list at all: by a flag each, and by none for those still open. */
export function mergeRequestStateArgs(state: MergeRequestState, kind: 'mr' | 'issue'): string[] {
  if (state === 'all') return ['--all']
  if (state === 'closed') return ['--closed']
  return kind === 'mr' && state === 'merged' ? ['--merged'] : []
}

/** How many are listed before the panel points to GitLab for the rest. */
export const MERGE_REQUEST_LIMIT = 50

/** The arguments that list a repository's merge requests, or its issues, as asked of `glab`. */
export function mergeRequestListArgs(repo: string, kind: 'mr' | 'issue', query: GitLabQuery): string[] {
  return [kind, 'list', '--repo', repo, '--output', 'json', '--per-page', String(MERGE_REQUEST_LIMIT), ...mergeRequestStateArgs(query.state, kind), ...(query.search ? ['--search', query.search] : []), ...query.args]
}
