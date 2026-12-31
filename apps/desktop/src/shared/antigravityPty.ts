/**
 * Shared pure ANSI-aware PTY normalization and Antigravity CLI approval prompt
 * detection helpers.
 *
 * Used by both managed CLI agent status detection (`cliAgents.ts`) and
 * CLI-backed bot PTY signal detection (`cliBotBackend.ts`). Must stay free of
 * Node and DOM APIs.
 */

export const MAX_PTY_SIGNAL_WINDOW_CHARS = 4_096
export const MAX_ANSI_CARRY_CHARS = 256
const MAX_RECENT_SCREEN_LINES = 20
const MAX_LINES_AFTER_APPROVAL_PROMPT = 12
const MAX_TOOL_SCAN_LINES = 8

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()*+\-./%#][0-~]|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CSI_VERTICAL_MOVE_RE = /\x1b\[(?:\d*(?:;\d*)?[Hf]|\d*[EB])/g
// eslint-disable-next-line no-control-regex
const CSI_CURSOR_FORWARD_RE = /\x1b\[\d*C/g
// eslint-disable-next-line no-control-regex
const CSI_CLEAR_SCREEN_RE = /\x1b\[(?:2|3)J|\x1b\[(?:1;1|;)?H\x1b\[0?J/g
// eslint-disable-next-line no-control-regex
const NON_PRINTABLE_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g

const APPROVAL_PROMPT_LINE_RE =
  /^[ \t│┃|╭╮╰╯┌┐└┘├┤─═?*•⚠\uFE0F!❯>›[\]()\-]*Grant\s+requested\s+permission\?(?:\s|$|[│┃|/:()\-])/i
const APPROVAL_TOOL_INLINE_RE = /\b(tool:[A-Za-z0-9_.:/@-]{1,80})/i
const APPROVAL_TOOL_LABELED_RE = /^[ \t│┃|•\-]*tool\s*:\s*([A-Za-z0-9_.:/@-]{1,80})/i
const APPROVAL_EXIT_LINE_RE =
  /^[ \t│┃|✓✔✗✘•●]*(?:permission\s+(?:granted|approved|allowed|denied|rejected|cancell?ed)|approved\s+permission|denied\s+permission|request\s+(?:approved|denied|cancell?ed)|cancell?ed\s+by\s+user|working\s+on:|running\s+tool|executing\s+tool)\b/i
const APPROVAL_MENU_REDRAW_LINE_RE =
  /^[ \t│┃|╭╮╰╯┌┐└┘├┤─═]*$|^[ \t│┃|]*(?:[❯>›•*][ \t]+)?(?:(?:\d+[.)][ \t]+)?(?:allow\b|always\s+allow\b|approve\b|proceed\b|deny\b|decline\b|don't\s+allow\b|reject\b|cancel\b|skip\b|yes\b|no\b|once\b)|tool\s*:\s*[A-Za-z0-9_.:/@-]+|↑\/↓|use\s+arrow\s+keys|enter\s+to\s+(?:select|confirm)|esc\s+to\s+(?:cancel|deny|reject)|\?\s+for\s+shortcuts|auto\s+mode\b)/i
const BARE_IDLE_PROMPT_LINE_RE = /^\s*[│┃|]?\s*[❯>›]\s*[│┃|]?\s*$/
const ANTIGRAVITY_READY_BANNER_RE = /\bAntigravity\b[^\n]*\bready\b/i

/** Strip ANSI escape sequences from `raw`. */
export function stripAnsiSequences(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '')
}

/**
 * Split any trailing incomplete ANSI escape sequence (bare ESC, split CSI, split OSC, or
 * split 3-byte charset escape) so chunk boundaries never leak partial escape bytes into
 * PTY signal detection. Bounded to `MAX_ANSI_CARRY_CHARS` so malformed streams cannot stall.
 */
export function splitTrailingIncompleteAnsi(raw: string): { complete: string; carry: string } {
  let i = 0
  while (i < raw.length) {
    const pos = raw.indexOf('\x1b', i)
    if (pos < 0) break
    const next = raw[pos + 1]
    if (next === undefined) {
      return { complete: raw.slice(0, pos), carry: raw.slice(pos) }
    }
    if (next === '[') {
      let j = pos + 2
      while (j < raw.length) {
        const code = raw.charCodeAt(j)
        if (code >= 0x20 && code <= 0x3f) {
          j++
          continue
        }
        break
      }
      if (j >= raw.length) {
        if (raw.length - pos <= MAX_ANSI_CARRY_CHARS) {
          return { complete: raw.slice(0, pos), carry: raw.slice(pos) }
        }
        return { complete: raw, carry: '' }
      }
      const finalCode = raw.charCodeAt(j)
      if (finalCode >= 0x40 && finalCode <= 0x7e) {
        i = j + 1
      } else {
        i = pos + 2
      }
      continue
    }
    if (next === ']') {
      let j = pos + 2
      let closed = false
      while (j < raw.length) {
        const ch = raw[j]
        if (ch === '\x07') {
          i = j + 1
          closed = true
          break
        }
        if (ch === '\x1b') {
          if (j + 1 >= raw.length) {
            if (raw.length - pos <= MAX_ANSI_CARRY_CHARS) {
              return { complete: raw.slice(0, pos), carry: raw.slice(pos) }
            }
            return { complete: raw, carry: '' }
          }
          if (raw[j + 1] === '\\') {
            i = j + 2
            closed = true
            break
          }
        }
        j++
      }
      if (!closed) {
        if (raw.length - pos <= MAX_ANSI_CARRY_CHARS) {
          return { complete: raw.slice(0, pos), carry: raw.slice(pos) }
        }
        return { complete: raw, carry: '' }
      }
      continue
    }
    if ('()*+-./%#'.includes(next)) {
      if (pos + 2 >= raw.length) {
        return { complete: raw.slice(0, pos), carry: raw.slice(pos) }
      }
      i = pos + 3
      continue
    }
    i = pos + 2
  }
  return { complete: raw, carry: '' }
}

/**
 * Normalize a PTY output chunk for TUI signal detection while preserving multi-row
 * layout across CSI cursor moves, resetting on full-screen clear (`\x1b[2J` / `\x1b[H\x1b[J`),
 * and carrying incomplete escape sequences across chunk boundaries.
 */
export function normalizePtyChunkForSignals(
  chunk: string,
  prevCarry = '',
): { normalized: string; carry: string; clearedScreen: boolean } {
  const combined = prevCarry ? `${prevCarry}${chunk}` : chunk
  const { complete, carry } = splitTrailingIncompleteAnsi(combined)
  if (!complete) {
    return { normalized: '', carry, clearedScreen: false }
  }
  let text = complete
  let clearedScreen = false
  let lastClearEnd = -1
  CSI_CLEAR_SCREEN_RE.lastIndex = 0
  let clearMatch: RegExpExecArray | null
  while ((clearMatch = CSI_CLEAR_SCREEN_RE.exec(text)) !== null) {
    lastClearEnd = clearMatch.index + clearMatch[0].length
  }
  if (lastClearEnd >= 0) {
    clearedScreen = true
    text = text.slice(lastClearEnd)
  }
  const normalized = text
    .replace(CSI_VERTICAL_MOVE_RE, '\n')
    .replace(CSI_CURSOR_FORWARD_RE, ' ')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(NON_PRINTABLE_CTRL_RE, '')
  return { normalized, carry, clearedScreen }
}

export interface AntigravityApprovalPromptMatch {
  /** Optional tool label extracted from the approval prompt (e.g. `tool:update_steps`). */
  tool: string | null
  /** User-facing status detail (`Needs your permission` or `Needs your permission: <tool>`). */
  detail: string
}

export type AntigravityApprovalTransition =
  | { type: 'enter'; tool: string | null; detail: string }
  | { type: 'update'; tool: string | null; detail: string }
  | { type: 'exit' }

export interface AntigravityApprovalPromptDetector {
  /** Feed a raw PTY chunk and emit enter/update/exit transitions with redraw deduplication. */
  feed(chunk: string): AntigravityApprovalTransition | null
  /** Currently active approval prompt match, or `null` when none is on screen. */
  current(): AntigravityApprovalPromptMatch | null
  /** Clear active state and buffered tail (e.g. when a subsequent hook arrives). */
  reset(options?: { preserveAnsiCarry?: boolean }): void
}

/** Format the user-facing waiting detail for an Antigravity approval prompt. */
export function formatAntigravityApprovalDetail(tool: string | null): string {
  const clean = tool?.trim()
  return clean ? `Needs your permission: ${clean}` : 'Needs your permission'
}

function extractToolLabel(lines: readonly string[]): string | null {
  for (const line of lines) {
    const inline = APPROVAL_TOOL_INLINE_RE.exec(line)
    if (inline?.[1]) {
      return inline[1].replace(/^tool:/i, 'tool:')
    }
  }
  for (const line of lines) {
    const labeled = APPROVAL_TOOL_LABELED_RE.exec(line)
    if (labeled?.[1]) {
      return `tool:${labeled[1]}`
    }
  }
  return null
}

function isApprovalExitLine(line: string): boolean {
  return (
    BARE_IDLE_PROMPT_LINE_RE.test(line) ||
    ANTIGRAVITY_READY_BANNER_RE.test(line) ||
    APPROVAL_EXIT_LINE_RE.test(line)
  )
}

function isApprovalMenuRedrawChunk(normalized: string): boolean {
  const lines = normalized
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  if (lines.length === 0) return false
  for (const line of lines) {
    if (isApprovalExitLine(line)) return false
    if (!APPROVAL_MENU_REDRAW_LINE_RE.test(line)) return false
  }
  return true
}

/**
 * Inspect a normalized (ANSI-stripped) PTY tail window for an active Antigravity CLI
 * `Grant requested permission?` dialog. Returns `null` for normal prompts, loading/auth
 * screens, resolved/dismissed prompts, or historical scrollback.
 */
export function detectAntigravityApprovalPrompt(normalizedWindow: string): AntigravityApprovalPromptMatch | null {
  if (!normalizedWindow) return null
  const nonEmptyLines = normalizedWindow
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)

  if (nonEmptyLines.length === 0) return null
  const recentLines = nonEmptyLines.slice(-MAX_RECENT_SCREEN_LINES)

  let promptIdx = -1
  for (let i = recentLines.length - 1; i >= 0; i--) {
    if (APPROVAL_PROMPT_LINE_RE.test(recentLines[i])) {
      promptIdx = i
      break
    }
  }
  if (promptIdx < 0) return null

  const afterLines = recentLines.slice(promptIdx + 1)
  let nonMenuAfterLines = 0
  for (const line of afterLines) {
    if (isApprovalExitLine(line)) {
      return null
    }
    if (!APPROVAL_MENU_REDRAW_LINE_RE.test(line)) {
      nonMenuAfterLines += 1
      if (nonMenuAfterLines > MAX_LINES_AFTER_APPROVAL_PROMPT) return null
    }
  }

  const scanEnd = Math.min(recentLines.length, promptIdx + 1 + MAX_TOOL_SCAN_LINES)
  const tool = extractToolLabel(recentLines.slice(promptIdx, scanEnd))
  return {
    tool,
    detail: formatAntigravityApprovalDetail(tool),
  }
}

/**
 * Create a stateful bounded-tail detector for Antigravity CLI approval prompts.
 * Handles chunk splits, ANSI cursor moves, screen clears, and TUI redraws while
 * deduplicating repeated emissions of the same prompt.
 */
export function createAntigravityApprovalPromptDetector(options?: {
  maxWindowChars?: number
}): AntigravityApprovalPromptDetector {
  const maxWindowChars = Math.max(512, options?.maxWindowChars ?? MAX_PTY_SIGNAL_WINDOW_CHARS)
  let ansiCarry = ''
  let tail = ''
  let activeMatch: AntigravityApprovalPromptMatch | null = null

  return {
    feed(chunk: string): AntigravityApprovalTransition | null {
      if (!chunk) return null
      const { normalized, carry, clearedScreen } = normalizePtyChunkForSignals(chunk, ansiCarry)
      ansiCarry = carry
      if (!clearedScreen && !normalized) {
        return null
      }

      // While an approval dialog is already active and the screen was not cleared,
      // repeated menu-only cursor redraws (e.g. arrowing across Allow/Deny choices)
      // must keep the approval prompt active without pushing the header out of the
      // bounded line window.
      if (activeMatch && !clearedScreen && normalized && isApprovalMenuRedrawChunk(normalized)) {
        if (!activeMatch.tool) {
          const chunkLines = normalized
            .replace(/\r\n?/g, '\n')
            .split('\n')
            .map((line) => line.trimEnd())
            .filter((line) => line.trim().length > 0)
          const refinedTool = extractToolLabel(chunkLines)
          if (refinedTool) {
            const detail = formatAntigravityApprovalDetail(refinedTool)
            activeMatch = { tool: refinedTool, detail }
            return { type: 'update', tool: refinedTool, detail }
          }
        }
        return null
      }

      if (clearedScreen) {
        tail = normalized.slice(-maxWindowChars)
      } else if (normalized) {
        const next = tail ? `${tail}${normalized}` : normalized
        tail = next.length > maxWindowChars ? next.slice(next.length - maxWindowChars) : next
      }

      const match = detectAntigravityApprovalPrompt(tail)
      if (match) {
        if (!activeMatch) {
          activeMatch = match
          return { type: 'enter', tool: match.tool, detail: match.detail }
        }
        if (match.detail !== activeMatch.detail) {
          activeMatch = match
          return { type: 'update', tool: match.tool, detail: match.detail }
        }
        return null
      }

      if (activeMatch) {
        activeMatch = null
        // Clear buffered tail on exit so earlier prompt text cannot re-match on subsequent unrelated chunks.
        tail = ''
        return { type: 'exit' }
      }
      return null
    },

    current(): AntigravityApprovalPromptMatch | null {
      return activeMatch ? { ...activeMatch } : null
    },

    reset(resetOptions?: { preserveAnsiCarry?: boolean }): void {
      activeMatch = null
      tail = ''
      if (!resetOptions?.preserveAnsiCarry) {
        ansiCarry = ''
      }
    },
  }
}
