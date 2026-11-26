/**
 * `text` as a name that a folder or a branch can have: small letters, digits
 * and dashes, with accents let go. Anything else becomes a dash; nothing is
 * left at either end. Empty when nothing of `text` could be used.
 */
export function slug(text: string): string {
  return text
    .normalize('NFKD')
    // The accents, split off by the normal form, go first: left in, each would leave a dash behind.
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}
