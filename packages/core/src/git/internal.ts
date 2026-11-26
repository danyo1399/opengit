export function notImplemented(what: string): never {
  throw new Error(`[opengit] not implemented: ${what}`)
}
