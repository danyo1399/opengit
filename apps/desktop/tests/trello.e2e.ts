import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const servers: Server[] = []

afterEach(async () => {
  await app?.close()
  app = null
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }),
  )
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const ada = { username: 'ada', fullName: 'Ada Lovelace', avatarUrl: '' }
const linus = { username: 'linus', fullName: 'Linus T', avatarUrl: '' }
const BOARD = { id: '5a93bce5c091cc0ec2e0d060', name: 'Ops', closed: false, shortLink: 'ops1' }
const OTHER_BOARD = { id: '5a93bce5c091cc0ec2e0d070', name: 'Elsewhere', closed: false, shortLink: 'else1' }
const LISTS = [
  { id: '5a93bce5c091cc0ec2e0d061', name: 'To Do', closed: false },
  { id: '5a93bce5c091cc0ec2e0d062', name: 'Doing', closed: false },
  { id: '5a93bce5c091cc0ec2e0d063', name: 'Done', closed: true },
]
const theCard = (id: string, name: string, shortUrl: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  name,
  desc: '',
  closed: false,
  dateLastActivity: ago(50),
  idBoard: BOARD.id,
  idList: LISTS[0].id,
  idMembers: ['5a93bce5c091cc0ec2e0d07f'],
  labels: [] as { id: string; idBoard: string; name: string; color: string }[],
  badges: {},
  url: `${shortUrl}/1-${name.toLowerCase().replace(/\s+/g, '-')}`,
  shortUrl,
  ...extra,
})

/**
 * A stand-in for the API of Trello, on this machine. It answers as the
 * service's definition of its cards says, keeps what is done to a card, and
 * refuses any request that does not carry the key and the token. It records
 * each request's method, path and query.
 */
async function standIn(): Promise<{ url: string; asked: () => string[] }> {
  const asked: string[] = []
  const cards = new Map<string, Record<string, unknown>>(
    [
      theCard('5a93bce5c091cc0ec2e0d072', 'Nothing works', 'https://trello.com/c/AbCdEfG', { desc: 'It does not.\n\n- reproduce it', labels: [{ id: 'l1', idBoard: BOARD.id, name: 'bug', color: 'red' }] }),
      theCard('5a93bce5c091cc0ec2e0d073', 'Long since archived', 'https://trello.com/c/ZzZzZz9', { closed: true }),
      { ...theCard('5a93bce5c091cc0ec2e0d074', 'Fix the login screen', 'https://trello.com/c/LoGiNx1'), idBoard: OTHER_BOARD.id },
    ].map((card) => [card.id as string, card]),
  )
  const comments = new Map<string, Record<string, unknown>[]>([
    ['5a93bce5c091cc0ec2e0d072', [
      { id: 'a1', type: 'commentCard', date: ago(3000), data: { text: 'Can you share the log?' }, memberCreator: linus },
      { id: 'a2', type: 'updateCard:idList', date: ago(2900), data: {}, memberCreator: linus },
      { id: 'a3', type: 'commentCard', date: ago(2000), data: { text: 'Same here.' }, memberCreator: ada },
    ]],
  ])
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://stand-in')
    const query = url.searchParams
    asked.push(`${request.method} ${url.pathname}?${query}`)
    const answer = (status: number, data: unknown): void => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(data))
    }
    if (query.get('key') !== 'a-key' || query.get('token') !== 'a-token') return answer(401, { message: 'invalid token', error: 'ERROR' })
    const path = url.pathname.replace(/^\/1/, '')
    const parts = path.split('/').filter(Boolean)
    const card = cards.get(parts[1] ?? '')
    // A card as read with its board, its list and who is on it.
    const whole = (): Record<string, unknown> => {
      const found = { ...(card ?? {}) }
      const list = LISTS.find((item) => item.id === found.idList)
      return { ...found, board: found.idBoard === OTHER_BOARD.id ? OTHER_BOARD : BOARD, list: list ? { ...list } : {}, members: [linus, ada] }
    }
    if (request.method === 'GET') {
      if (path === '/members/me/cards') return answer(200, [...cards.values()].filter((found) => query.get('filter') !== 'open' || !found.closed))
      if (path === '/search') {
        const words = (query.get('query') ?? '').toLowerCase().split(/\s+/).filter(Boolean)
        return answer(200, { cards: [...cards.values()].filter((found) => words.every((word) => String(found.name).toLowerCase().includes(word))) })
      }
      if (path === '/members/me/boards') return answer(200, [BOARD, OTHER_BOARD])
      if (parts[0] === 'boards' && parts[2] === 'lists') return answer(200, LISTS.filter((list) => query.get('filter') !== 'open' || !list.closed))
      if (parts[0] === 'cards' && card) {
        if (parts[2] === 'actions') return answer(200, (comments.get(card.id as string) ?? []).filter((action) => action.type === 'commentCard'))
        return answer(200, whole())
      }
    }
    if (request.method === 'POST') {
      if (parts[0] === 'cards' && card && parts[2] === 'actions' && parts[3] === 'comments') {
        const made = { id: `c${Date.now()}`, type: 'commentCard', date: ago(0), data: { text: query.get('text') }, memberCreator: ada }
        comments.set(card.id as string, [...(comments.get(card.id as string) ?? []), made])
        return answer(200, made)
      }
      if (path === '/cards') {
        const made = theCard('5a93bce5c091cc0ec2e0d075', query.get('name') ?? '', 'https://trello.com/c/NnNnNn1', { desc: query.get('desc'), idList: query.get('idList') })
        cards.set(made.id as string, made)
        return answer(200, made)
      }
    }
    if (request.method === 'PUT' && parts[0] === 'cards' && card) {
      if (query.has('closed')) card.closed = query.get('closed') === 'true'
      if (query.has('idList')) card.idList = query.get('idList')
      return answer(200, card)
    }
    return answer(404, { message: 'Not found', error: 'ERROR' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/1`, asked: () => asked }
}

/** A repository on no known host: Trello's section stands on its own there. */
async function repository(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://git.example.com/acme/widget.git'])
  })
}
/** The app, with the key and the token in its environment and told where the API is. */
const launch = (fixture: Fixture, api: { url: string }, token = 'a-token'): Promise<LaunchedApp> =>
  launchApp({ openPath: fixture.dir, env: { TRELLO_API_URL: api.url, TRELLO_API_KEY: 'a-key', TRELLO_TOKEN: token } })
const section = (page: Page, title: string) => page.locator(`[data-section="${title}"]`)

describe('Trello cards, through the REST API', () => {
  test('a section of its own lists the open cards assigned to the user, searches by a filter, and one opens in the app with what it says and the comments under it, is archived and brought back, moved to another list, and another is made new', async () => {
    const api = await standIn()
    const fixture = await repository()
    app = await launch(fixture, api)
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'tracker:trello')

    // The open cards the user is on, by their short links; the archived one is not among them.
    const own = page.getByTestId('trello-AbCdEfG')
    await own.waitFor()
    expect(await own.innerText()).toContain('Nothing works')
    expect(await page.getByTestId('trello-ZzZzZz9').count()).toBe(0)
    expect(await page.getByTestId('trello-summary').innerText()).toBe('Assigned to you')
    expect(await page.locator('[data-section="issues"]').count()).toBe(0)

    // The filter is a search, as Trello's own takes it.
    const filter = page.getByTestId('trello-filter')
    await filter.fill('login')
    await expect.poll(() => page.getByTestId('trello-summary').innerText()).toBe('login')
    expect(await page.getByTestId('trello-LoGiNx1').count()).toBe(1)
    expect(await page.getByTestId('trello-AbCdEfG').count()).toBe(0)
    await filter.fill('')

    // Opened where the graph was: by its short link, with its text and the comments under it, and who is on it.
    await own.waitFor()
    await own.click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('AbCdEfG')
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Open')
    expect(await view.locator('.og-markdown').first().locator('li').innerText()).toBe('reproduce it')
    expect(await view.innerText()).toContain('Linus T')
    const comments = view.getByTestId('issue-comment')
    expect(await comments.count()).toBe(2)
    expect(await comments.first().innerText()).toContain('Can you share the log?')

    // A comment added, and read back with the rest.
    await page.getByLabel('Write a comment').fill('Same here.')
    await page.getByTestId('issue-comment-send').click()
    await waitFor(() => page.getByTestId('issue-comment').count(), (count) => count === 3, 'the comment to be listed')

    // Archived, which Trello calls closing a card, and brought back.
    await page.getByRole('button', { name: 'Close issue' }).click()
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Closed')
    await page.getByRole('button', { name: 'Reopen issue' }).click()
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Open')

    // Moved to another list of its board: those still open, and not the one it is in.
    const moveTo = page.getByTestId('issue-move-to')
    await moveTo.waitFor()
    expect(await moveTo.locator('option').allInnerTexts()).toEqual(['Move to…', 'Doing'])
    await moveTo.selectOption('Doing')
    await page.getByText('Card AbCdEfG moved to Doing').waitFor()
    await expect.poll(() => page.getByTestId('issue-move-to').locator('option').allInnerTexts()).toEqual(['Move to…', 'To Do'])

    // And one made new, in a board's first open list, shown as it stands.
    await page.getByTestId('close-view').click()
    await page.getByTestId('trello-AbCdEfG').waitFor()
    await page.getByRole('button', { name: 'Create card' }).click()
    const form = page.getByRole('dialog')
    await form.getByLabel('Board', { exact: true }).fill('Ops')
    await form.getByLabel('Name', { exact: true }).fill('Add a dark theme')
    await form.getByLabel('Description').fill('Preferably **blue**.')
    await form.getByRole('button', { name: 'Create card' }).click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('NnNnNn1')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Add a dark theme')

    // Every request carried the key and the token, as the service's guide has them; and each was asked as its definition says.
    const asked = api.asked()
    expect(asked.length).toBeGreaterThan(5)
    expect(asked.filter((request) => !request.includes('key=a-key') && !request.includes('token=a-token'))).toEqual([])
    expect(asked).toContain('GET /1/members/me/cards?filter=open&key=a-key&token=a-token')
    expect(asked).toContain('GET /1/search?query=login&modelTypes=cards&cards_limit=50&card_board=true&card_list=true&key=a-key&token=a-token')
    expect(asked).toContain('GET /1/cards/5a93bce5c091cc0ec2e0d072/actions?filter=commentCard&key=a-key&token=a-token')
    expect(asked).toContain('POST /1/cards/5a93bce5c091cc0ec2e0d072/actions/comments?text=Same+here.&key=a-key&token=a-token')
    expect(asked).toContain('PUT /1/cards/5a93bce5c091cc0ec2e0d072?closed=true&key=a-key&token=a-token')
    expect(asked).toContain('PUT /1/cards/5a93bce5c091cc0ec2e0d072?idList=5a93bce5c091cc0ec2e0d062&key=a-key&token=a-token')
    expect(asked).toContain('GET /1/boards/5a93bce5c091cc0ec2e0d060/lists?filter=open&fields=name&key=a-key&token=a-token')
    expect(asked).toContain('POST /1/cards?name=Add+a+dark+theme&desc=Preferably+**blue**.&idList=5a93bce5c091cc0ec2e0d061&pos=bottom&key=a-key&token=a-token')
  })

  test('no section is listed where the key and the token are not given, and the service’s word is shown where it refuses them', async () => {
    const none = await repository()
    app = await launchApp({ openPath: none.dir })
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'pull-requests')
    await expect.poll(() => section(app!.page, 'pull requests').innerText(), { timeout: 15_000 }).toContain('Available for repositories')
    await new Promise((resolve) => setTimeout(resolve, 750))
    expect(await app.page.locator('[data-section="trello"]').count()).toBe(0)
    await app.close()
    app = null

    const api = await standIn()
    const refused = await repository()
    app = await launch(refused, api, 'not-the-token')
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'tracker:trello')
    await expect.poll(() => section(app!.page, 'trello').innerText(), { timeout: 15_000 }).toContain('It refused what was given: invalid token')
  })
})
