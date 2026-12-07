import { describe, expect, it } from 'vitest'
import { bitbucketRepo, bitbucketSlug, pullRequestListPath, pullRequestQuery } from '../src/shared/bitbucket'
import { gitFailure, parseCredential, refusal, toPullRequest } from '../src/main/bitbucket'

const SIGN_IN =
  'Sign in to Bitbucket: store an API token for https://bitbucket.org where git keeps credentials, as for pushing over HTTPS (`git credential approve` does), with the scope read:pullrequest:bitbucket.'

describe('bitbucketRepo', () => {
  it('names a repository by its workspace and slug, from each of the forms it is cloned by', () => {
    const cloud = { workspace: 'acme', slug: 'widget' }
    expect(bitbucketRepo('https://bitbucket.org/acme/widget.git')).toEqual(cloud)
    expect(bitbucketRepo('https://ada@example.com@bitbucket.org/acme/widget')).toEqual(cloud)
    expect(bitbucketRepo('git@bitbucket.org:acme/widget.git')).toEqual(cloud)
    expect(bitbucketRepo('ssh://git@bitbucket.org/acme/widget.git')).toEqual(cloud)
    expect(bitbucketSlug(cloud)).toBe('bitbucket.org/acme/widget')
  })

  it('names none for another service, for Bitbucket Server, or where there is more or less than a workspace and a slug', () => {
    expect(bitbucketRepo('https://github.com/octocat/demo.git')).toBeNull()
    expect(bitbucketRepo('https://gitlab.com/acme/widget.git')).toBeNull()
    // A server of Bitbucket’s own is another API.
    expect(bitbucketRepo('https://bitbucket.example.com/scm/proj/widget.git')).toBeNull()
    expect(bitbucketRepo('https://bitbucket.org/acme/widget/extra')).toBeNull()
    expect(bitbucketRepo('https://bitbucket.org/acme')).toBeNull()
    expect(bitbucketRepo('')).toBeNull()
  })
})

describe('pullRequestQuery', () => {
  const query = (filter: string) => pullRequestQuery(filter, '{ada}')

  it('asks for the open ones alone when nothing is typed', () => {
    expect(query('')).toEqual({ q: '', state: 'OPEN' })
  })

  it('writes a comparison as the API’s query language does, with the spaces wherever they were typed', () => {
    expect(query('state = "MERGED"')).toEqual({ q: 'state = "MERGED"', state: 'ALL' })
    expect(query('state: merged')).toEqual({ q: 'state = "MERGED"', state: 'ALL' })
    expect(query('State = open')).toEqual({ q: 'state = "OPEN"', state: 'ALL' })
    // A state named, every state is listed and the filter says which; any other comparison leaves the open ones.
    expect(query('destination.branch.name = main')).toEqual({ q: 'destination.branch.name = "main"', state: 'OPEN' })
    expect(query('source.branch.name != feature/x')).toEqual({ q: 'source.branch.name != "feature/x"', state: 'OPEN' })
    expect(query('title ~ "needs review"')).toEqual({ q: 'title ~ "needs review"', state: 'OPEN' })
    expect(query('updated_on >= 2026-11-01 draft = true')).toEqual({ q: 'updated_on >= "2026-11-01" AND draft = true', state: 'OPEN' })
  })

  it('names the signed-in user by their id, as querying by name is withdrawn', () => {
    expect(query('author=me')).toEqual({ q: 'author.uuid = "{ada}"', state: 'OPEN' })
    expect(query('reviewer:me login')).toEqual({ q: 'reviewers.uuid = "{ada}" AND title ~ "login"', state: 'OPEN' })
    // Anyone else, by the name they go by.
    expect(query('author = "Linus T"')).toEqual({ q: 'author.display_name = "Linus T"', state: 'OPEN' })
  })

  it('looks for other words in the title, and for a term on a field the service does not define as typed, so the query is not refused', () => {
    expect(query('login fails')).toEqual({ q: 'title ~ "login" AND title ~ "fails"', state: 'OPEN' })
    expect(query('fix "the" thing')).toEqual({ q: 'title ~ "fix" AND title ~ "the" AND title ~ "thing"', state: 'OPEN' })
    expect(query('epic = 42')).toEqual({ q: 'title ~ "epic" AND title ~ "42"', state: 'OPEN' })
    // A URL stays as it was typed.
    expect(query('https://example.com/a?b=1')).toEqual({ q: 'title ~ "https://example.com/a?b=1"', state: 'OPEN' })
  })

  it('ends in the path asked of the API: a page of fifty, the states as the list takes them, and the query as it is written', () => {
    const repo = bitbucketRepo('https://bitbucket.org/acme/widget')!
    expect(pullRequestListPath(repo, { q: '', state: 'OPEN' })).toBe('/repositories/acme/widget/pullrequests?state=OPEN&pagelen=50')
    expect(pullRequestListPath(repo, { q: 'state = "MERGED"', state: 'ALL' })).toBe(
      '/repositories/acme/widget/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&q=state+%3D+%22MERGED%22&pagelen=50',
    )
  })
})

describe('what the API answers', () => {
  const ada = { type: 'user', uuid: '{ada}', display_name: 'Ada Lovelace', links: { avatar: { href: 'https://bitbucket.org/account/ada/avatar/32/' } } }
  const linus = { type: 'user', uuid: '{linus}', display_name: 'Linus T' }
  const end = (name: string, hash: string) => ({ branch: { name }, commit: { hash }, repository: { full_name: 'acme/widget' } })
  const request = {
    type: 'pullrequest',
    id: 108,
    title: 'Answer the question',
    description: 'It answers.',
    summary: { raw: 'Summary.', markup: 'markdown', html: '<p>Summary.</p>' },
    state: 'OPEN',
    author: linus,
    source: end('feature/answer', '1'.repeat(40)),
    destination: end('main', '2'.repeat(40)),
    created_on: '2026-11-01T10:00:00.000000+00:00',
    updated_on: '2026-11-02T10:00:00.000000+00:00',
    draft: false,
    participants: [
      { user: ada, role: 'REVIEWER', approved: false, state: null },
      { user: { uuid: '{guy}' }, role: 'PARTICIPANT', approved: false, state: null },
    ],
    links: { html: { href: 'https://bitbucket.org/acme/widget/pull-requests/108' } },
  }

  it('reads a pull request as the app shows one, by the service’s own definition of one', () => {
    expect(toPullRequest(request, '{ada}')).toEqual({
      number: 108,
      title: 'Answer the question',
      body: 'It answers.',
      state: 'open',
      draft: false,
      author: 'Linus T',
      authorAvatarUrl: '',
      head: { label: 'feature/answer', ref: 'feature/answer', sha: '1'.repeat(40), repo: 'acme/widget' },
      base: { label: 'main', ref: 'main', sha: '2'.repeat(40), repo: 'acme/widget' },
      url: 'https://bitbucket.org/acme/widget/pull-requests/108',
      createdAt: Date.parse('2026-11-01T10:00:00.000000+00:00'),
      updatedAt: Date.parse('2026-11-02T10:00:00.000000+00:00'),
      isAuthor: false,
      isReviewer: true,
      reviewDecision: 'REVIEW_REQUIRED',
      mergeable: 'UNKNOWN',
      checks: 'NONE',
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      collaborators: [{ login: 'Ada Lovelace', avatarUrl: 'https://bitbucket.org/account/ada/avatar/32/' }],
      hasReviewers: true,
    })
  })

  it('tells a merged or a declined one, a draft, its author, and how its review stands', () => {
    expect(toPullRequest({ ...request, state: 'MERGED' }, '{ada}').state).toBe('merged')
    expect(toPullRequest({ ...request, state: 'DECLINED' }, '{ada}').state).toBe('closed')
    expect(toPullRequest({ ...request, draft: true }, '{ada}').draft).toBe(true)
    expect(toPullRequest(request, '{linus}').isAuthor).toBe(true)
    // Without a description, what it says is in its summary.
    expect(toPullRequest({ ...request, description: undefined }, '{ada}').body).toBe('Summary.')
    const reviewer = (state: string | null, approved: boolean) => ({ user: ada, role: 'REVIEWER', approved, state })
    expect(toPullRequest({ ...request, participants: [reviewer('approved', true)] }, '{ada}')).toMatchObject({ isReviewer: false, reviewDecision: 'APPROVED' })
    expect(toPullRequest({ ...request, participants: [reviewer('changes_requested', false)] }, '{ada}')).toMatchObject({ isReviewer: false, reviewDecision: 'CHANGES_REQUESTED' })
  })

  it('reads the credential git gave, and why it could not, from each way it has of saying so', () => {
    expect(parseCredential('protocol=https\nhost=bitbucket.org\nusername=ada@example.com\npassword=a-token\n')).toEqual({ username: 'ada@example.com', password: 'a-token' })
    expect(parseCredential('')).toEqual({ username: '', password: '' })
    expect(gitFailure('fatal: unable to get password from user\n')).toBe(SIGN_IN)
    expect(gitFailure("fatal: could not read Username for 'https://bitbucket.org': terminal prompts disabled\n")).toBe(SIGN_IN)
    expect(gitFailure('fatal: Cannot prompt because user interactivity has been disabled.\nfatal: unable to get password from user\n')).toBe(SIGN_IN)
    expect(gitFailure('fatal: not a git repository\n')).toBe('fatal: not a git repository')
    expect(gitFailure('')).toBe('git could not give a credential.')
  })

  it('says why the API refused: nobody signed in, a token without the scope, or the service’s own word', () => {
    expect(refusal(401, { type: 'error', error: { message: 'Invalid credentials' } }, 'Unauthorized')).toBe(SIGN_IN)
    expect(refusal(403, null, 'Forbidden')).toBe(
      'Bitbucket refused: the API token has not the scope this needs, read:pullrequest:bitbucket, or write:pullrequest:bitbucket to open one.',
    )
    expect(refusal(404, { type: 'error', error: { message: 'Repository not found' } }, 'Not Found')).toBe('Bitbucket answered 404: Repository not found')
    expect(refusal(500, null, 'Internal Server Error')).toBe('Bitbucket answered 500: Internal Server Error')
  })
})
