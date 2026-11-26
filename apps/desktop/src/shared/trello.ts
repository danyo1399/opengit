/**
 * Trello through its REST API, as its own definition of it has things: a key
 * and a token on every request, a card by its id (24 characters of hex), the
 * cards a member is on by a filter, a comment as an action of type
 * `commentCard`, and a search by words.
 */
export const CARD_LIMIT = 50

/** The id of a card, as the service forms ids. */
export const isCardId = (id: string): boolean => /^[0-9a-f]{24}$/.test(id.trim())

/** The path asked of the API for a search over cards: what a filter asks for, each card with its board and list. */
export function searchPath(filter: string): string {
  const params = new URLSearchParams({ query: filter, modelTypes: 'cards', cards_limit: String(CARD_LIMIT), card_board: 'true', card_list: 'true' })
  return `/search?${params}`
}

/** The card's own address on the service, by its short link where it has one; its address otherwise. */
export const cardPage = (card: { shortUrl?: string; url?: string }): string => card.shortUrl || card.url || ''
