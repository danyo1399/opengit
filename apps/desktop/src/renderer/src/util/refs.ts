/** Client-side checks for ref names; git remains the final authority. */

const FORBIDDEN = /[\x00-\x20\x7f~^:?*[\\]/

/** Why `name` is not a valid branch or tag name, or undefined when it looks valid. */
export function refNameError(name: string): string | undefined {
  if (!name.trim()) return 'Enter a name.'
  if (name.startsWith('-')) return 'A name cannot start with a dash.'
  if (name.endsWith('.') || name.endsWith('.lock')) return 'A name cannot end with "." or ".lock".'
  if (name.endsWith('/')) return 'A name cannot end with "/".'
  if (name.includes('//')) return 'A name cannot contain "//".'
  if (name.includes('..') || /(^|\/)\.(\/|$)/.test(name)) return 'A name cannot contain ".." or "/." segments.'
  if (name.includes('@{')) return 'A name cannot contain "@{".'
  const forbidden = FORBIDDEN.exec(name)
  if (forbidden) return `A name cannot contain "${forbidden[0] === ' ' ? 'space' : forbidden[0]}".`
  return undefined
}

/** Whether `name` collides with one of the existing ref short names. */
export function refNameTaken(name: string, existing: readonly string[]): string | undefined {
  return existing.some((item) => item.toLowerCase() === name.toLowerCase()) ? `"${name}" already exists.` : undefined
}

/** A ref name as it is typed: each space becomes a dash, which a name can hold. */
export function spacesToDashes(name: string): string {
  return name.replaceAll(' ', '-')
}
