/**
 * Trello through its REST API, with the user's own key and token for it, given
 * to the app in its environment and kept nowhere else. What the API answers is
 * what its own definition of itself says it does.
 */
import type { TrelloApi } from '../shared/api'
import { cardPage, isCardId, searchPath } from '../shared/trello'
import type { Issue, IssueAssigneeOption, IssueComment, IssueDetails, IssueLabelOption } from '../shared/types'

/** Where the API is answered: the service's own address, unless set otherwise, as the tests do for a stand-in. */
const API = process.env.TRELLO_API_URL ?? 'https://api.trello.com/1'

const NOT_SET =
  'Trello: set TRELLO_API_KEY and TRELLO_TOKEN in the environment opengit starts with: a key, and a token granted for it with read and write, as Trello’s authorization guide describes.'

/** A member as the API tells of one. */
interface TrelloMember {
  id?: string
  username?: string
  fullName?: string
  avatarUrl?: string
}

const TRELLO_LABEL_COLORS: Record<string, string> = {
  green: '4bce97',
  yellow: 'f5cd47',
  orange: 'fea362',
  red: 'f87168',
  purple: '9f8fef',
  blue: '579dff',
  sky: '6cc3e0',
  lime: '94c748',
  pink: 'e774bb',
  black: '8590a2',
}

function trelloLabelHex(color: string | null | undefined): string | undefined {
  if (!color) return undefined
  const base = color.trim().toLowerCase().replace(/_(?:dark|light)$/, '')
  return TRELLO_LABEL_COLORS[base]
}

function trelloMemberAvatar(avatarUrl: string | undefined): string {
  if (!avatarUrl || !/^https?:\/\//i.test(avatarUrl)) return ''
  return /\.(?:png|jpe?g|gif|webp)(?:\?.*)?$/i.test(avatarUrl) ? avatarUrl : `${avatarUrl.replace(/\/+$/, '')}/50.png`
}

/** A label as the API's definition has it; shown by its name, where it has one. */
interface TrelloLabel {
  id?: string
  idBoard?: string
  name?: string | null
  color?: string | null
}

/** A card as the API's definition has it, with its board and list where it was asked for with them. */
export interface TrelloCard {
  id: string
  name?: string
  desc?: string
  closed?: boolean
  dateLastActivity?: string
  idBoard?: string
  idList?: string
  labels?: TrelloLabel[] | null
  url?: string
  shortUrl?: string
  board?: { name?: string } | null
  list?: { name?: string } | null
  members?: TrelloMember[] | null
  badges?: { comments?: number } | null
}

/** A comment: an action of type `commentCard`, as the API lists a card's actions. */
interface TrelloAction {
  id?: string
  type?: string
  date?: string
  data?: { text?: string } | null
  memberCreator?: TrelloMember | null
}

const when = (time: string | undefined): number => (time ? Date.parse(time) : 0)

/** An issue as the app shows one. A card's name to the app is its short link, as Trello names it; its id is kept for what is asked of the API. */
export function toIssue(card: TrelloCard): Issue {
  const key = (cardPage(card).split('/').pop() ?? '') || card.id
  const labelColors: Record<string, string> = {}
  const labels: string[] = []
  for (const label of card.labels ?? []) {
    const name = label.name ?? ''
    if (!name) continue
    labels.push(name)
    const hex = trelloLabelHex(label.color)
    if (hex) labelColors[name] = hex
  }
  const assigneeAvatars: Record<string, string> = {}
  const assignees: string[] = []
  for (const member of card.members ?? []) {
    const name = member.fullName ?? member.username ?? ''
    if (!name) continue
    assignees.push(name)
    const avatar = trelloMemberAvatar(member.avatarUrl)
    if (avatar) assigneeAvatars[name] = avatar
  }
  return {
    number: 0,
    key,
    id: card.id,
    title: card.name ?? '',
    state: card.closed ? 'closed' : 'open',
    stateReason: card.closed ? 'completed' : null,
    // A card has no one author in its definition; who is on it is had where they are asked for.
    author: 'unknown',
    authorAvatarUrl: '',
    url: cardPage(card),
    createdAt: 0,
    updatedAt: when(card.dateLastActivity),
    labels,
    ...(Object.keys(labelColors).length > 0 ? { labelColors } : {}),
    assignees,
    ...(Object.keys(assigneeAvatars).length > 0 ? { assigneeAvatars } : {}),
    ...(typeof card.badges?.comments === 'number' ? { commentCount: card.badges.comments } : {}),
  }
}

/** The comments among a card's actions, as the app shows them. Pure. */
export function commentsOf(actions: unknown, page: string): IssueComment[] {
  const listed = Array.isArray(actions) ? actions : ((actions as { actions?: unknown } | null)?.actions ?? [])
  if (!Array.isArray(listed)) return []
  return (listed as TrelloAction[])
    .filter((action) => action.type === 'commentCard' && typeof action.data?.text === 'string')
    .map((action) => ({
      author: action.memberCreator?.fullName ?? action.memberCreator?.username ?? 'unknown',
      createdAt: when(action.date),
      body: action.data?.text ?? '',
      url: `${page}#action-${action.id ?? ''}`,
    }))
}

/** A card with what it says and what was said about it. */
export function toIssueDetails(card: TrelloCard, actions: unknown): IssueDetails {
  const statusName = card.list?.name?.trim() || undefined
  return {
    ...toIssue(card),
    body: card.desc ?? '',
    comments: commentsOf(actions, cardPage(card)),
    isAuthor: false,
    isAssignee: false,
    ...(statusName ? { statusName } : {}),
  }
}

/** The cards in what a search answered: in an object of `cards`, as the API answers, or in a list, as its definition says. Pure. */
export function cardsOf(search: unknown): TrelloCard[] {
  const found = Array.isArray(search) ? search : (search as { cards?: unknown } | null)?.cards
  return (Array.isArray(found) ? found : []).filter((card): card is TrelloCard => Boolean(card) && typeof (card as TrelloCard).id === 'string')
}

/** Why the API refused, as it tells it: `{ message }`. Pure. */
export function refusal(status: number, body: unknown, statusText: string): string {
  const message = (body as { message?: unknown } | null)?.message
  // The key or the token is not one the service knows, or does not allow what was asked.
  if (status === 401 || status === 403) return `${NOT_SET} It refused what was given: ${typeof message === 'string' ? message : statusText}`
  return `Trello answered ${status}: ${typeof message === 'string' ? message : statusText}`
}

/** Ask the API once, with the key and the token on every request as its guide has them. */
async function call(pathAndQuery: string, init: RequestInit = {}): Promise<unknown> {
  const url = new URL(API + pathAndQuery)
  url.searchParams.set('key', process.env.TRELLO_API_KEY ?? '')
  url.searchParams.set('token', process.env.TRELLO_TOKEN ?? '')
  let response: Response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
  } catch (error) {
    throw new Error(`Trello could not be reached: ${(error as Error).message}`)
  }
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new Error(refusal(response.status, body, response.statusText))
  return body
}

export function createTrelloApi(): TrelloApi {
  const card = async (id: string): Promise<string> => {
    if (!isCardId(id)) throw new Error(`"${id}" is not the id of a card.`)
    return id.trim()
  }
  /** The open lists of a card's board, by their ids and names; none where they cannot be had, as that is not what was asked for. */
  const lists = async (idBoard: string | undefined): Promise<{ id: string; name: string }[]> => {
    if (!idBoard) return []
    const found = (await call(`/boards/${idBoard}/lists?filter=open&fields=name`).catch(() => [])) as { id?: string; name?: string }[]
    return found.filter((list): list is { id: string; name: string } => typeof list.id === 'string' && typeof list.name === 'string')
  }
  /** A card with all it has, where it is, who is on it, and what was said about it. */
  const view = async (id: string): Promise<IssueDetails> => {
    const found = (await call(`/cards/${await card(id)}?fields=all&board=true&list=true&members=true`)) as TrelloCard
    // What was said about it; where that could not be read, said so, as the card still reads.
    const said = await call(`/cards/${found.id}/actions?filter=commentCard`).then(
      (actions: unknown): { actions: unknown; failure: string } => ({ actions, failure: '' }),
      (error: Error): { actions: unknown; failure: string } => ({ actions: null, failure: error.message }),
    )
    const details = toIssueDetails(found, said.actions)
    // The other lists of its board: where it may be moved to.
    const others = (await lists(found.idBoard)).filter((list) => list.id !== found.idList).map((list) => list.name)
    const full: IssueDetails = others.length > 0 ? { ...details, states: others } : details
    return said.failure ? { ...full, commentsUnavailable: said.failure } : full
  }

  return {
    /** Whether the key and the token are there. Whether they are the service's is learned by asking it. */
    async connection() {
      return process.env.TRELLO_API_KEY && process.env.TRELLO_TOKEN ? { ready: true, reason: '' } : { ready: false, reason: NOT_SET }
    },

    async listCards(filter) {
      // The open cards the member is on; or what a filter asks of the search, each with its board and list.
      const typed = filter.trim()
      const found = typed ? await call(searchPath(typed)) : await call(`/members/me/cards?filter=open`)
      return cardsOf(found).map(toIssue)
    },

    viewCard: view,

    async commentOnCard(id, body) {
      await call(`/cards/${await card(id)}/actions/comments?text=${encodeURIComponent(body)}`, { method: 'POST' })
      return view(id)
    },

    async setCardState(id, state) {
      // Trello's own terms: a card is archived, which the API calls closed.
      await call(`/cards/${await card(id)}?closed=${state === 'closed'}`, { method: 'PUT' })
      return view(id)
    },

    async moveCard(id, list) {
      const found = (await call(`/cards/${await card(id)}?fields=idBoard,idList`)) as TrelloCard
      const to = (await lists(found.idBoard)).find((item) => item.name === list)
      if (!to) throw new Error(`The board has no open list named "${list}".`)
      await call(`/cards/${found.id}?idList=${encodeURIComponent(to.id)}`, { method: 'PUT' })
      return view(id)
    },

    async createCard(input) {
      // A card is made in a list of a board: the board by its name, and its first open list.
      const boards = (await call('/members/me/boards?filter=open&fields=name')) as { id?: string; name?: string }[]
      const board = boards.find((item) => item.name?.toLowerCase() === input.board.trim().toLowerCase())
      if (!board?.id) throw new Error(`No open board of yours is named "${input.board}".`)
      const to = (await lists(board.id))[0]
      if (!to) throw new Error(`The board "${input.board}" has no open list to make a card in.`)
      const params = new URLSearchParams({ name: input.title, desc: input.body, idList: to.id, pos: 'bottom' })
      const made = (await call(`/cards?${params}`, { method: 'POST' })) as TrelloCard
      return view(made.id)
    },

    async updateCard(id, input) {
      const cardId = await card(id)
      if (input.title !== undefined && !input.title.trim()) {
        throw new Error('Card name cannot be empty.')
      }
      const params = new URLSearchParams()
      if (input.title !== undefined) params.set('name', input.title.trim())
      if (input.body !== undefined) params.set('desc', input.body)
      if (input.labels !== undefined || input.assignees !== undefined) {
        const found = (await call(`/cards/${cardId}?fields=idBoard`)) as TrelloCard
        const [boardLabels, boardMembers] = await Promise.all([
          input.labels !== undefined && found.idBoard
            ? (call(`/boards/${found.idBoard}/labels?limit=100`) as Promise<TrelloLabel[]>)
            : Promise.resolve([]),
          input.assignees !== undefined && found.idBoard
            ? (call(`/boards/${found.idBoard}/members?fields=id,username,fullName,avatarUrl`) as Promise<TrelloMember[]>)
            : Promise.resolve([]),
        ])
        if (input.labels !== undefined) {
          const wanted = new Set(input.labels.map((item) => item.trim().toLowerCase()).filter(Boolean))
          const labelIds = boardLabels
            .filter((item) => item.id && item.name && wanted.has(item.name.trim().toLowerCase()))
            .map((item) => item.id!)
          params.set('idLabels', labelIds.join(','))
        }
        if (input.assignees !== undefined) {
          const wanted = new Set(input.assignees.map((item) => item.trim().toLowerCase()).filter(Boolean))
          const memberIds = boardMembers
            .filter(
              (member) =>
                member.id &&
                (wanted.has(member.id.toLowerCase()) ||
                  (member.fullName && wanted.has(member.fullName.toLowerCase())) ||
                  (member.username && wanted.has(member.username.toLowerCase()))),
            )
            .map((member) => member.id!)
          params.set('idMembers', memberIds.join(','))
        }
      }
      if ([...params.keys()].length > 0) {
        await call(`/cards/${cardId}?${params}`, { method: 'PUT' })
      }
      return view(cardId)
    },

    async cardEditOptions(id) {
      const cardId = await card(id)
      const found = (await call(`/cards/${cardId}?fields=idBoard`)) as TrelloCard
      if (!found.idBoard) {
        return { labels: [], assignees: [], singleAssignee: false, allowCustomLabels: false, allowCustomAssignees: false }
      }
      const [boardLabels, boardMembers] = await Promise.all([
        call(`/boards/${found.idBoard}/labels?limit=100`).catch(() => []) as Promise<TrelloLabel[]>,
        call(`/boards/${found.idBoard}/members?fields=id,username,fullName,avatarUrl`).catch(() => []) as Promise<TrelloMember[]>,
      ])
      const labels: IssueLabelOption[] = (Array.isArray(boardLabels) ? boardLabels : [])
        .filter((item): item is TrelloLabel & { name: string } => typeof item?.name === 'string' && item.name.trim().length > 0)
        .map((item) => {
          const hex = trelloLabelHex(item.color)
          return { name: item.name.trim(), ...(hex ? { color: hex } : {}) }
        })
        .sort((a, b) => a.name.localeCompare(b.name))
      const assignees: IssueAssigneeOption[] = (Array.isArray(boardMembers) ? boardMembers : [])
        .filter((member): member is TrelloMember & { id: string } => typeof member?.id === 'string' && member.id.length > 0)
        .map((member) => {
          const label = member.fullName?.trim() || member.username?.trim() || member.id
          const secondary = member.username && member.username !== label ? `@${member.username}` : undefined
          const avatarUrl = trelloMemberAvatar(member.avatarUrl)
          return {
            id: member.id,
            label,
            ...(secondary ? { secondary } : {}),
            ...(avatarUrl ? { avatarUrl } : {}),
          }
        })
        .sort((a, b) => a.label.localeCompare(b.label))
      return {
        labels,
        assignees,
        singleAssignee: false,
        allowCustomLabels: false,
        allowCustomAssignees: false,
      }
    },
  }
}
