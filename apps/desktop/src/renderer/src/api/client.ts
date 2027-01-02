import { useEffect, useRef } from 'react'
import type { IpcError } from '@shared/ipc'
import type { AppEvents } from '@shared/types'
import type { OpenGitApi } from '@shared/api'
import type { OpenGitBridge } from '@shared/bridge'

/** An error raised by the main process, carrying its structured details. */
export class ApiError extends Error {
  override name = 'ApiError'
  /** The original error class name, e.g. `GitError`. */
  readonly kind: string
  readonly details: unknown

  constructor(error: IpcError) {
    super(error.message)
    this.kind = error.name
    this.details = error.details
  }
}

/** The first meaningful line of a git or application error, for display. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const firstLine = error.message.split('\n').find((line) => line.trim() !== '')
    return (firstLine ?? error.message).replace(/^(fatal|error):\s*/i, '').trim()
  }
  if (error instanceof Error) return error.message
  return String(error)
}

function createClient(bridge: OpenGitBridge): OpenGitApi {
  const invoke = async <T>(method: string, args: unknown[]): Promise<T> => {
    const result = await bridge.invoke<T>(method, args)
    if (!result.ok) throw new ApiError(result.error)
    return result.value
  }
  const domain = (name: string): unknown =>
    new Proxy(
      {},
      {
        get: (_target, method) => (...args: unknown[]) => invoke(`${name}.${String(method)}`, args),
      },
    )
  return {
    app: domain('app'),
    repo: domain('repo'),
    git: domain('git'),
    github: domain('github'),
    gitlab: domain('gitlab'),
    azure: domain('azure'),
    bitbucket: domain('bitbucket'),
    jira: domain('jira'),
    trello: domain('trello'),
    ai: domain('ai'),
    terminal: domain('terminal'),
    chat: domain('chat'),
    bots: domain('bots'),
    mcp: domain('mcp'),
    prompts: domain('prompts'),
    secrets: domain('secrets'),
    liveServer: domain('liveServer'),
    remoteWeb: domain('remoteWeb'),
    events: domain('events'),
    cliAgents: domain('cliAgents'),
    cliAgentTemplates: domain('cliAgentTemplates'),
    botTemplates: domain('botTemplates'),
    database: domain('database'),
    queues: domain('queues'),
    jobs: domain('jobs'),
    workflows: domain('workflows'),
    notifications: domain('notifications'),
  } as OpenGitApi
}

/** Typed access to the main process. */
export const api: OpenGitApi = createClient(window.opengit)

/** Subscribe to a main-process event for the lifetime of a component. */
export function useAppEvent<K extends keyof AppEvents>(
  event: K,
  listener: (payload: AppEvents[K]) => void,
): void {
  const latest = useRef(listener)
  useEffect(() => {
    latest.current = listener
  }, [listener])
  useEffect(() => window.opengit.on(event, (payload) => latest.current(payload)), [event])
}
