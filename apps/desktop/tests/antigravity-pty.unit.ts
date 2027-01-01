import { describe, expect, it } from 'vitest'
import {
  createAntigravityPtyReadinessDetector,
  detectAntigravityPtySignals,
  isAntigravityStartupLoadingScreen,
} from '../src/shared/antigravityPty'

const raw167Screen =
  '\x1b[2J\x1b[1;1HAntigravity CLI 1.6.7\r\n' +
  '│ Auto is now the default agent mode\r\n' +
  '│ Press Shift+Tab to switch agent modes, or change Agent Mode in /config.\r\n' +
  '│ esc to dismiss\r\n\r\n› $'

describe('shared Antigravity PTY readiness', () => {
  it('recognizes the observed 1.6.7 mode banner and prompt across raw ANSI chunks without bare-prompt matching', () => {
    const detector = createAntigravityPtyReadinessDetector({ allowBarePrompt: false })
    const first = detector.feed(raw167Screen.slice(0, 37))
    const second = detector.feed(raw167Screen.slice(37))
    expect([...first, ...second].some((signal) => signal.type === 'ready')).toBe(true)
    expect(isAntigravityStartupLoadingScreen(detector.getWindow(), { allowBarePrompt: false })).toBe(false)
  })

  it('rejects a bare shell-like prompt for managed terminals while retaining direct-PTY compatibility', () => {
    expect(detectAntigravityPtySignals('› ', { allowBarePrompt: false }).some((signal) => signal.type === 'ready')).toBe(false)
    expect(detectAntigravityPtySignals('› ').some((signal) => signal.type === 'ready')).toBe(true)
  })

  it('does not promote loading, authentication, busy, or approval screens', () => {
    for (const sample of [
      'Starting language server...',
      'Signing in with OAuth...\nUnlocking keyring...',
      'Thinking... (esc to cancel)\n? for shortcuts',
      '│ Grant requested permission? │\n│ tool:update_steps │\n│ ❯ Allow once │\n  Auto mode\n  ? for shortcuts',
    ]) {
      expect(detectAntigravityPtySignals(sample, { allowBarePrompt: false }).some((signal) => signal.type === 'ready')).toBe(false)
    }
  })
})
