/**
 * Environment variables set inside opengit-managed terminals for live agent
 * status notes and lossless hook event spooling.
 *
 * Tests that execute agent hooks, extensions, plugins, or child app instances
 * must isolate these variables so running the test suite inside a live managed
 * CLI agent terminal can never append synthetic events to the parent terminal's
 * real status files.
 */
export const AGENT_STATUS_ENV_VARS = [
  'OPENGIT_AGENT_NOTE',
  'OPENGIT_AGENT_HOOK',
  'OPENGIT_AGENT_SPOOL',
  'OPENGIT_AGENT_HARNESS',
] as const

export type AgentStatusEnvVar = (typeof AGENT_STATUS_ENV_VARS)[number]

export type SavedAgentStatusEnv = Record<AgentStatusEnvVar, string | undefined>

/** Capture the current values of all agent-status environment variables. */
export function snapshotAgentStatusEnv(env: NodeJS.ProcessEnv = process.env): SavedAgentStatusEnv {
  return {
    OPENGIT_AGENT_NOTE: env.OPENGIT_AGENT_NOTE,
    OPENGIT_AGENT_HOOK: env.OPENGIT_AGENT_HOOK,
    OPENGIT_AGENT_SPOOL: env.OPENGIT_AGENT_SPOOL,
    OPENGIT_AGENT_HARNESS: env.OPENGIT_AGENT_HARNESS,
  }
}

/** Delete all agent-status environment variables from `env` in place. */
export function clearAgentStatusEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of AGENT_STATUS_ENV_VARS) {
    delete env[name]
  }
}

/** Restore previously captured agent-status environment variables onto `env`. */
export function restoreAgentStatusEnv(saved: SavedAgentStatusEnv, env: NodeJS.ProcessEnv = process.env): void {
  for (const name of AGENT_STATUS_ENV_VARS) {
    const value = saved[name]
    if (value === undefined) delete env[name]
    else env[name] = value
  }
}

/**
 * Snapshot and clear all agent-status environment variables on `env`,
 * returning a cleanup callback that restores their original values.
 */
export function isolateAgentStatusEnv(env: NodeJS.ProcessEnv = process.env): () => void {
  const saved = snapshotAgentStatusEnv(env)
  clearAgentStatusEnv(env)
  return () => restoreAgentStatusEnv(saved, env)
}

/** Return a shallow copy of `env` with all agent-status variables removed. */
export function withoutAgentStatusEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = { ...env }
  clearAgentStatusEnv(copy)
  return copy
}
