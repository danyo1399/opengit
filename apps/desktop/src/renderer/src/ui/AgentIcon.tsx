import type { ReactNode } from 'react'
import { AGENTS, findAgentByName } from '@shared/agents'
import { cx } from '@renderer/util/cx'

/** Identifiers of known coding agent harnesses defined in `@shared/agents`. */
export type KnownAgentId = 'claude' | 'cursor' | 'codex' | 'antigravity' | 'pi' | 'opencode' | 'copilot'

/** Resolved icon identifier for a known harness or a custom/unknown agent command. */
export type AgentIconId = KnownAgentId | 'custom'

export interface AgentIconProps {
  /** Known agent id (`AGENTS[i].id`), when available. */
  agentId?: string
  /** Display name or command basename shown in the accessible label and hover tooltip. */
  agentName?: string
  className?: string
  /** Whether to attach `data-tip` for `TooltipHost` (default `true`). */
  showTip?: boolean
}

const KNOWN_AGENT_GLYPHS: Record<KnownAgentId, ReactNode> = {
  claude: (
    <>
      <path
        d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4 3.4 12.6"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
      />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    </>
  ),
  cursor: (
    <>
      <path d="M8 1.6 13.6 4.8v6.4L8 14.4 2.4 11.2V4.8Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M8 8v6.4L13.6 11.2V4.8Z" fill="currentColor" fillOpacity="0.45" />
      <path d="M2.4 4.8 8 8l5.6-3.2M8 8v6.4" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
    </>
  ),
  codex: (
    <>
      {[0, 60, 120, 180, 240, 300].map((angle) => (
        <path
          key={angle}
          d="M6.22 6.97 10.55 4.47 A2.2 2.2 0 0 1 12.33 8.44"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
          transform={`rotate(${angle} 8 8)`}
        />
      ))}
    </>
  ),
  antigravity: (
    <path
      d="M3 13.2 7.3 3.1a.76.76 0 0 1 1.4 0L13 13.2M5.2 9.4c1.7-1.1 3.9-1.1 5.6 0"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  pi: (
    <path
      d="M2.6 4.7h10.8M5.6 4.7v7.5c0 .7-.4 1.2-1 1.4M10.4 4.7v6.8c0 1.2.6 1.8 1.5 1.8.5 0 .9-.2 1.2-.5"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  opencode: (
    <>
      <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1.6" stroke="currentColor" strokeWidth="1.6" />
      <rect x="5.4" y="6.6" width="5.2" height="4.2" rx="0.5" fill="currentColor" />
    </>
  ),
  copilot: (
    <>
      <path d="M2.6 8.6V7.4c0-2.5 2.2-4.2 5.4-4.2s5.4 1.7 5.4 4.2v1.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <rect x="2" y="6.4" width="12" height="5.6" rx="2.4" stroke="currentColor" strokeWidth="1.35" />
      <path d="M6.1 8.4v1.7M9.9 8.4v1.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M5.2 13.2h5.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </>
  ),
}

const CUSTOM_AGENT_GLYPH = (
  <>
    <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.8" stroke="currentColor" strokeWidth="1.35" />
    <path d="M4.6 6.4 6.8 8.2 4.6 10M8.2 10h3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </>
)

/** Every known harness icon identifier covered by `KNOWN_AGENT_GLYPHS`. */
export const KNOWN_AGENT_ICON_IDS: readonly KnownAgentId[] = Object.keys(KNOWN_AGENT_GLYPHS) as KnownAgentId[]

const KNOWN_AGENT_ID_SET = new Set<string>(KNOWN_AGENT_ICON_IDS)

/** Type guard verifying whether `id` matches a dedicated known harness glyph. */
export function isKnownAgentId(id: string | undefined): id is KnownAgentId {
  return typeof id === 'string' && KNOWN_AGENT_ID_SET.has(id)
}

/**
 * Resolve which harness icon to display for a session.
 * Prefers a known `agentId`, falls back to matching `agentName` via `findAgentByName`,
 * and otherwise returns `'custom'`.
 */
export function resolveAgentIconId(agentId?: string, agentName?: string): AgentIconId {
  if (isKnownAgentId(agentId)) return agentId
  if (agentName) {
    const matched = findAgentByName(agentName)
    if (matched && isKnownAgentId(matched.id)) return matched.id
  }
  return 'custom'
}

/** Monochrome inline SVG badge representing a coding agent harness, with hover tooltip support. */
export function AgentIcon({ agentId, agentName, className, showTip = true }: AgentIconProps) {
  const resolvedId = resolveAgentIconId(agentId, agentName)
  const canonicalName = resolvedId !== 'custom' ? AGENTS.find((agent) => agent.id === resolvedId)?.name : undefined
  const displayName = agentName?.trim() || canonicalName || 'Agent'

  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      className={cx('og-agent-icon', className)}
      role="img"
      aria-label={displayName}
      data-testid="agent-harness-icon"
      data-agent-id={resolvedId}
      data-tip={showTip ? displayName : undefined}
    >
      {resolvedId === 'custom' ? CUSTOM_AGENT_GLYPH : KNOWN_AGENT_GLYPHS[resolvedId]}
    </svg>
  )
}
