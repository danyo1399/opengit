/**
 * Shared pure ANSI-aware PTY normalization and Antigravity CLI approval prompt
 * detection helpers.
 *
 * Used by managed CLI agent startup/status detection and CLI-backed bot PTY
 * signal detection. Must stay free of Node and DOM APIs.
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

/** Normalized Antigravity PTY signals shared by managed terminals and CLI-backed bots. */
export type AntigravityPtySignal = {
  type:
    | 'ready'
    | 'compaction_start'
    | 'compaction_succeeded'
    | 'compaction_failed'
    | 'compaction_cancelled'
    | 'server_restart_notice'
  detail?: string
}

export interface AntigravityPtySignalDetectionOptions {
  /** Bare shell-like prompts are not sufficient for shell-wrapped managed terminals. */
  allowBarePrompt?: boolean
}

const PTY_PROMPT_LINE_RE = /^\s*[│┃|]?\s*[❯>›](?:\s|[│┃|]|$)/
const PTY_BARE_PROMPT_LINE_RE = /^\s*[│┃|]?\s*[❯>›]\s*[│┃|]?\s*$/
const PTY_BUSY_CUE_RE = /\b(?:esc\s+to\s+(?:cancel|interrupt|stop)|ctrl\+c\s+to\s+(?:cancel|interrupt|stop))\b/i
const PTY_READY_SHORTCUTS_CUE_RE = /\?\s+for\s+shortcuts\b/i
const PTY_READY_MODE_CUE_RE =
  /\bauto\s+mode\b|\bauto\s+is\s+now\s+the\s+default\s+agent\s+mode\b|\bdefault\s+agent\s+mode\b/i
const PTY_STARTUP_LOADING_LINE_RE =
  /(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷]\s*\S|\b(?:starting|connecting\s+to|waiting\s+for|initializing|bootstrapping|warming\s+up)\s+(?:the\s+)?(?:language\s+server|antigravity|workspace|session|plugins?|hooks?|models?|experiments?|mcp|tools?)\b|\b(?:authenticating|signing\s+in|logging\s+in|waiting\s+for\s+(?:auth(?:entication)?|login|oauth|sign[- ]?in)|refreshing\s+(?:oauth|auth|credentials?|tokens?)|verifying\s+(?:auth|credentials?)|unlocking\s+keyring|oauth\s+(?:login|auth|flow))\b|^\s*(?:[│┃|]?\s*[❯>›]?\s*)?(?:loading|initializing|starting\s+up|connecting|authenticating|signing\s+in|logging\s+in|preparing|restoring\s+(?:session|conversation)|fetching\s+(?:models?|config))\b)/i

export function isAntigravityLoadingLine(line: string): boolean {
  return PTY_STARTUP_LOADING_LINE_RE.test(line)
}

/** True when the trailing lines indicate startup/loading/authentication/busy output. */
export function isAntigravityStartupLoadingScreen(
  normalizedWindow: string,
  options?: AntigravityPtySignalDetectionOptions,
): boolean {
  if (!normalizedWindow) return false
  if (detectAntigravityPtySignals(normalizedWindow, options).some((signal) => signal.type === 'ready')) {
    return false
  }
  const nonEmptyLines = normalizedWindow
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (nonEmptyLines.length === 0) return false
  const tailLines = nonEmptyLines.slice(-4)
  return tailLines.some((line) => isAntigravityLoadingLine(line) || PTY_BUSY_CUE_RE.test(line))
}

/** Detect interactive readiness and compaction/restart signals in an ANSI-stripped PTY window. */
export function detectAntigravityPtySignals(
  ansiStrippedChunk: string,
  options?: AntigravityPtySignalDetectionOptions,
): AntigravityPtySignal[] {
  const signals: AntigravityPtySignal[] = []
  if (!ansiStrippedChunk) return signals
  const text = stripAnsiSequences(ansiStrippedChunk).replace(/\r\n?/g, '\n')

  if (/(?:^|\n)\s*compacting\s+(?:the\s+)?(?:conversation|context)\b/i.test(text)) {
    signals.push({ type: 'compaction_start' })
  }
  if (
    /(?:^|\n)\s*(?:conversation|context)\s+compacted\b/i.test(text) ||
    /(?:^|\n)\s*compacted\s+(?:the\s+)?(?:conversation|context)\b/i.test(text) ||
    /(?:^|\n)\s*compaction\s+complet(?:ed|e)\b/i.test(text)
  ) {
    signals.push({ type: 'compaction_succeeded' })
  }
  if (
    /(?:^|\n)\s*compaction\s+cancell?ed\b/i.test(text) ||
    /(?:^|\n)\s*cancell?ed\s+compaction\b/i.test(text)
  ) {
    signals.push({ type: 'compaction_cancelled' })
  }
  const failMatch = text.match(
    /(?:^|\n)\s*(compaction\s+failed(?::\s*[^\n]+)?|failed\s+to\s+compact(?::\s*[^\n]+)?|nothing\s+to\s+compact[^\n]*|cannot\s+compact[^\n]*|error\s+compacting[^\n]*)/i,
  )
  if (failMatch) {
    signals.push({ type: 'compaction_failed', detail: (failMatch[1] ?? failMatch[0]).trim() })
  }
  if (/stopped\s+due\s+to\s+(?:a\s+)?server\s+restart/i.test(text)) {
    signals.push({ type: 'server_restart_notice', detail: 'Stopped due to server restart' })
  }

  const nonEmptyLines = text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  if (nonEmptyLines.length === 0) return signals

  const recentLines = nonEmptyLines.slice(-MAX_RECENT_SCREEN_LINES)
  const tailLines = recentLines.slice(-8)
  const tailText = tailLines.join('\n')
  const hasBusyCue = PTY_BUSY_CUE_RE.test(tailText)
  const hasApprovalPrompt = detectAntigravityApprovalPrompt(text) !== null

  if (!hasBusyCue && !hasApprovalPrompt) {
    const lastLine = recentLines[recentLines.length - 1]
    let readyMatched = false

    if (options?.allowBarePrompt !== false && PTY_BARE_PROMPT_LINE_RE.test(lastLine)) {
      readyMatched = true
    }

    if (!readyMatched) {
      let lastPromptIdx = -1
      for (let i = recentLines.length - 1; i >= 0; i--) {
        const line = recentLines[i]
        if (PTY_PROMPT_LINE_RE.test(line) && !isAntigravityLoadingLine(line)) {
          lastPromptIdx = i
          break
        }
      }
      if (lastPromptIdx >= 0) {
        const linesAfterPrompt = recentLines.slice(lastPromptIdx + 1)
        const hasLoadingAfterPrompt = linesAfterPrompt.some((line) => isAntigravityLoadingLine(line))
        if (!hasLoadingAfterPrompt) {
          const frameStart = Math.max(0, lastPromptIdx - 4)
          const frameLines = recentLines.slice(frameStart)
          const nonPromptFrameText = frameLines
            .filter((_, idx) => frameStart + idx !== lastPromptIdx)
            .join('\n')
          const fullFrameText = frameLines.join('\n')
          if (
            PTY_READY_SHORTCUTS_CUE_RE.test(fullFrameText) ||
            PTY_READY_MODE_CUE_RE.test(nonPromptFrameText)
          ) {
            readyMatched = true
          }
        }
      }
    }

    if (!readyMatched) {
      const recentText = recentLines.join('\n')
      if (
        /\bAntigravity\b[^\n]*\bready\b/i.test(recentText) &&
        !tailLines.slice(-2).some((line) => isAntigravityLoadingLine(line))
      ) {
        readyMatched = true
      }
    }

    if (readyMatched) signals.push({ type: 'ready' })
  }
  return signals
}

export interface AntigravityPtyReadinessDetector {
  feed(chunk: string): AntigravityPtySignal[]
  getWindow(): string
  reset(): void
}

/** Stateful ANSI/chunk/normalization wrapper shared by managed Antigravity launches. */
export function createAntigravityPtyReadinessDetector(options?: {
  allowBarePrompt?: boolean
  maxWindowChars?: number
}): AntigravityPtyReadinessDetector {
  const maxWindowChars = Math.max(512, options?.maxWindowChars ?? MAX_PTY_SIGNAL_WINDOW_CHARS)
  let ansiCarry = ''
  let window = ''
  return {
    feed(chunk: string): AntigravityPtySignal[] {
      if (!chunk) return []
      const normalized = normalizePtyChunkForSignals(chunk, ansiCarry)
      ansiCarry = normalized.carry
      if (normalized.clearedScreen) {
        window = normalized.normalized.slice(-maxWindowChars)
      } else if (normalized.normalized) {
        window = `${window}${normalized.normalized}`.slice(-maxWindowChars)
      }
      if (!normalized.normalized && !normalized.clearedScreen) return []
      return detectAntigravityPtySignals(window, { allowBarePrompt: options?.allowBarePrompt })
    },
    getWindow(): string {
      return window
    },
    reset(): void {
      ansiCarry = ''
      window = ''
    },
  }
}
