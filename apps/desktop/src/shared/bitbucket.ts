/**
 * Bitbucket Cloud, as its REST API names things. A repository is named by its
 * workspace and its slug, read from the address of its remote. Its pull
 * requests are filtered in the API's own query language: a field of the
 * object, an operator and a value (`state = "MERGED"`,
 * `destination.branch.name = "main"`, `title ~ "login"`), joined with AND.
 */
export interface BitbucketRepo {
  workspace: string
  slug: string
}

/** The Bitbucket Cloud repository an address names, by its workspace and slug; null where it names none. Bitbucket Server is another API. */
export function bitbucketRepo(url: string): BitbucketRepo | null {
  // https://[user@]bitbucket.org/workspace/slug.git, ssh://git@bitbucket.org/workspace/slug.git, or git@bitbucket.org:workspace/slug.git
  // The user before the host may be an e-mail, as an API token is signed in by.
  const match = /^(?:https?:\/\/|ssh:\/\/)?(?:[\w.@-]+@)?bitbucket\.org(?::\d+)?[:/]([^?#]+?)(?:\.git)?\/?$/i.exec(url.trim())
  if (!match) return null
  const [workspace, slug, extra] = match[1].split('/').filter(Boolean)
  return workspace && slug && !extra ? { workspace, slug } : null
}

/** How a repository is named under a list, and the start of its address on the service: `https://` before it is the repository's page. */
export const bitbucketSlug = (repo: BitbucketRepo): string => `bitbucket.org/${repo.workspace}/${repo.slug}`

const STATES = ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']

/** The fields of a pull request that its query language can be asked about, by the service's own definition of one. */
const FIELD =
  /^(?:title|state|description|reason|id|draft|created_on|updated_on|comment_count|task_count|(?:author|closed_by)\.(?:uuid|account_id|display_name)|(?:source|destination)\.(?:branch\.name|commit\.hash|repository\.(?:full_name|name|uuid))|reviewers\.(?:uuid|account_id|display_name)|participants\.(?:role|state|approved|user\.uuid))$/

/** A value as the query language writes it: quoted unless it already is, or is a number, `null`, `true` or `false`. */
function valueOf(value: string, field: string): string {
  const bare = value.trim()
  if (/^(?:"(?:[^"\\]|\\.)*"|null|true|false|-?\d+(?:\.\d+)?)$/.test(bare)) return bare
  // A state is written in capitals, however it is typed.
  return field === 'state' && STATES.includes(bare.toUpperCase()) ? `"${bare.toUpperCase()}"` : `"${bare.replace(/"/g, '\\"')}"`
}

export interface BitbucketQuery {
  /** The `q` parameter: the filter as the API's query language takes it; empty for none. */
  q: string
  /** The API lists the open ones only, unless every state is asked for: done where the filter names one, as the filter then says which. */
  state: 'OPEN' | 'ALL'
}

/**
 * A filter as typed, as the API takes it. A term is a comparison (`state = "MERGED"`,
 * `destination.branch.name: main`, `title ~ "login"`) or a word looked for in
 * the title; `author=me` and `reviewer=me` name the signed-in user. A term on
 * a field the service does not define would have the whole query refused, so
 * it is looked for in the title instead.
 */
export function pullRequestQuery(filter: string, me: string): BitbucketQuery {
  const terms: string[] = []
  const query: BitbucketQuery = { q: '', state: 'OPEN' }
  for (const term of termsOf(filter)) {
    // `author=me`, `reviewer=me`: the signed-in user, by their id. Any other value of one of them is a display name.
    const who = /^(author|reviewer|creator)=(.+)$/i.exec(term)
    if (who) {
      const whose = who[1].toLowerCase() === 'reviewer' ? 'reviewers' : 'author'
      terms.push(who[2].toLowerCase() === 'me' ? `${whose}.uuid = "${me}"` : `${whose}.display_name = ${valueOf(who[2], '')}`)
      continue
    }
    const comparison = /^([\w.]+)(!=|!~|>=|<=|~|=|>|<)(.+)$/.exec(term)
    // The service's fields are written in lower case, however they are typed.
    const field = comparison?.[1].toLowerCase() ?? ''
    if (comparison && FIELD.test(field)) {
      terms.push(`${field} ${comparison[2]} ${valueOf(comparison[3], field)}`)
      if (field === 'state' && comparison[2] === '=') query.state = 'ALL'
      continue
    }
    // An operator on its own is not a word to look for.
    // Quoted as it stands if it came so, and otherwise once.
    if (!/^[=!~<>]=?$/.test(term)) terms.push(`title ~ "${term.replace(/^"|"$/g, '').replace(/"/g, '\\"')}"`)
  }
  query.q = terms.join(' AND ')
  return query
}

/**
 * Terms as typed. A field the service defines, its operator and its value are
 * one term wherever the spaces fall (`state = "MERGED"`), a `:` between them
 * being an `=`; anything else stays the words as typed, so a URL or an
 * arithmetic sign in it is not taken for a comparison. What is double-quoted
 * is one term.
 */
function termsOf(filter: string): string[] {
  const joined = filter.replace(/(\b[\w.]+)\s*(:|!=|!~|>=|<=|~|=|>|<)\s*/g, (whole: string, field: string, operator: string) =>
    FIELD.test(field.toLowerCase()) || /^(author|reviewer|creator)$/i.test(field) ? `${field}${operator === ':' ? '=' : operator}` : whole,
  )
  const terms: string[] = []
  let current = ''
  for (let at = 0; at < joined.length; at++) {
    const char = joined[at]
    if (char === '"') {
      const end = joined.indexOf('"', at + 1)
      current += joined.slice(at, end < 0 ? joined.length : end + 1)
      at = end < 0 ? joined.length : end
    } else if (/\s/.test(char)) {
      if (current) terms.push(current)
      current = ''
    } else current += char
  }
  if (current) terms.push(current)
  return terms
}

/** The path asked of the API for a repository's pull requests. */
export function pullRequestListPath(repo: BitbucketRepo, query: BitbucketQuery): string {
  const params = new URLSearchParams()
  for (const state of query.state === 'OPEN' ? ['OPEN'] : STATES) params.append('state', state)
  if (query.q) params.append('q', query.q)
  // Ten on a page unless asked for more; a hundred at the most.
  params.append('pagelen', '50')
  return `/repositories/${encodeURIComponent(repo.workspace)}/${encodeURIComponent(repo.slug)}/pullrequests?${params}`
}
