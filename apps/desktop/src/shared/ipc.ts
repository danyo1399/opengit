/** Shape of every value crossing the `opengit:invoke` channel. */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError }

export interface IpcError {
  name: string
  message: string
  /** Structured details, e.g. the git command and its stderr. */
  details?: unknown
}

export function serializeError(error: unknown): IpcError {
  if (error instanceof Error) {
    const json = (error as Error & { toJSON?: () => unknown }).toJSON?.()
    const details = json && typeof json === 'object' ? json : undefined
    return { name: error.name, message: error.message, details }
  }
  return { name: 'Error', message: typeof error === 'string' ? error : JSON.stringify(error) }
}
