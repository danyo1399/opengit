import { describe, expect, it } from 'vitest'
import { CARD_LIMIT, cardPage, isCardId, searchPath } from '../src/shared/trello'
import { cardsOf, commentsOf, refusal, toIssue, toIssueDetails, type TrelloCard } from '../src/main/trello'

const ada = { username: 'ada', fullName: 'Ada Lovelace', avatarUrl: 'https://trello.com/members/ada/avatar/30.png' }
const linus = { username: 'linus', fullName: 'Linus T' }
const card = (extra: Record<string, unknown> = {}): TrelloCard =>
  ({
  id: '5a93bce5c091cc0ec2e0d072',
  name: 'Nothing works',
  desc: 'It does not.\n\n- [ ] reproduce',
  closed: false,
  dateLastActivity: '2026-11-20T10:00:00.000Z',
  idBoard: '5a93bce5c091cc0ec2e0d060',
  idList: '5a93bce5c091cc0ec2e0d061',
  idMembers: ['5a93bce5c091cc0ec2e0d07f'],
  labels: [{ id: 'l1', idBoard: '5a93bce5c091cc0ec2e0d060', name: 'bug', color: 'red' }, { id: 'l2', idBoard: '5a93bce5c091cc0ec2e0d060', name: null, color: 'green' }],
  badges: {},
  url: 'https://trello.com/c/AbCdEfG/3-nothing-works',
    shortUrl: 'https://trello.com/c/AbCdEfG',
    ...extra,
  }) as TrelloCard

describe('what is asked of the API', () => {
  it('searches cards by what a filter asks, with each card’s board and list, a limited number', () => {
    expect(searchPath('login')).toBe(`/search?query=login&modelTypes=cards&cards_limit=${CARD_LIMIT}&card_board=true&card_list=true`)
    expect(searchPath('is:open label:bug')).toContain('query=is%3Aopen+label%3Abug')
    expect(CARD_LIMIT).toBe(50)
  })

  it('knows an id of a card by its form, and names a card by its short link', () => {
    expect(isCardId('5a93bce5c091cc0ec2e0d072')).toBe(true)
    expect(isCardId('5a93bce5c091cc0ec2e0d07')).toBe(false)
    expect(isCardId('AbCdEfG')).toBe(false)
    expect(isCardId('TEAM-7')).toBe(false)
    expect(cardPage(card())).toBe('https://trello.com/c/AbCdEfG')
    expect(cardPage({ url: 'https://trello.com/c/AbCdEfG/3-nothing-works' })).toBe('https://trello.com/c/AbCdEfG/3-nothing-works')
    expect(cardPage({})).toBe('')
  })
})

describe('what the API answers', () => {
  it('reads a card as an issue, by the service’s definition of one', () => {
    expect(toIssue(card())).toEqual({
      number: 0,
      key: 'AbCdEfG',
      id: '5a93bce5c091cc0ec2e0d072',
      title: 'Nothing works',
      state: 'open',
      stateReason: null,
      author: 'unknown',
      authorAvatarUrl: '',
      url: 'https://trello.com/c/AbCdEfG',
      createdAt: 0,
      updatedAt: Date.parse('2026-11-20T10:00:00.000Z'),
      labels: ['bug'],
      labelColors: { bug: 'f87168' },
      assignees: [],
    })
    // Archived, which the service calls closed; and with its members, where they are asked for.
    expect(toIssue(card({ closed: true }))).toMatchObject({ state: 'closed', stateReason: 'completed' })
    const withMembers = toIssue(card({ members: [ada, linus] }))
    expect(withMembers.assignees).toEqual(['Ada Lovelace', 'Linus T'])
    expect(withMembers.assigneeAvatars).toEqual({ 'Ada Lovelace': 'https://trello.com/members/ada/avatar/30.png' })
    expect(toIssueDetails(card({ list: { name: 'Doing' } }), []).statusName).toBe('Doing')
  })

  it('reads the comments among a card’s actions, each by who made it and when', () => {
    const actions = [
      { id: 'a1', type: 'commentCard', date: '2026-11-02T10:00:00.000Z', data: { text: 'Can you share the log?', card: { name: 'Nothing works' } }, memberCreator: linus },
      { id: 'a2', type: 'updateCard:idList', date: '2026-11-02T10:05:00.000Z', data: { listAfter: { name: 'Doing' } }, memberCreator: linus },
      { id: 'a3', type: 'commentCard', date: '2026-11-03T10:00:00.000Z', data: { text: 'Same here.' }, memberCreator: ada },
    ]
    const page = 'https://trello.com/c/AbCdEfG'
    expect(commentsOf(actions, page)).toEqual([
      { author: 'Linus T', createdAt: Date.parse('2026-11-02T10:00:00.000Z'), body: 'Can you share the log?', url: `${page}#action-a1` },
      { author: 'Ada Lovelace', createdAt: Date.parse('2026-11-03T10:00:00.000Z'), body: 'Same here.', url: `${page}#action-a3` },
    ])
    expect(commentsOf('not a list', page)).toEqual([])
    expect(toIssueDetails(card(), actions)).toMatchObject({ body: 'It does not.\n\n- [ ] reproduce', comments: [{ body: 'Can you share the log?' }, { body: 'Same here.' }] })
  })

  it('finds the cards in a search however it answers: an object of cards, or a list, as its definition says', () => {
    expect(cardsOf({ cards: [card(), card({ id: '5a93bce5c091cc0ec2e0d073', name: 'Fix the login screen' })], boards: [], options: {} }).map((found) => found.name)).toEqual([
      'Nothing works',
      'Fix the login screen',
    ])
    expect(cardsOf([card(), { id: 7 }, null, { type: 'member' }])).toHaveLength(1)
    expect(cardsOf(null)).toEqual([])
    expect(cardsOf('nope')).toEqual([])
  })

  it('says why the API refused: the key or the token, or its own word', () => {
    const refused = refusal(401, { message: 'invalid token', error: 'ERROR' }, 'Unauthorized')
    expect(refused).toContain('Trello: set TRELLO_API_KEY and TRELLO_TOKEN in the environment opengit starts with')
    expect(refused).toContain('It refused what was given: invalid token')
    expect(refusal(403, null, 'Forbidden')).toContain('It refused what was given: Forbidden')
    expect(refusal(404, { message: 'Card not found' }, 'Not Found')).toBe('Trello answered 404: Card not found')
    expect(refusal(500, null, 'Internal Server Error')).toBe('Trello answered 500: Internal Server Error')
  })
})
