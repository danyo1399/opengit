/**
 * Terminal emulator helpers shared between main and renderer processes.
 * This module must stay free of Node and DOM APIs.
 */
import type { CustomTerminalConfig } from './types'

export const CUSTOM_TERMINAL = 'custom'

/**
 * Split a command-line argument string into argv tokens, honoring single quotes,
 * double quotes (with `\"` and `\\`), and unquoted backslash escapes.
 */
export function splitCommandArgs(input: string): string[] {
  const args: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let hasToken = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inSingle) {
      if (ch === "'") inSingle = false
      else current += ch
      hasToken = true
      continue
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
      } else if (ch === '\\' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        current += input[++i]
      } else {
        current += ch
      }
      hasToken = true
      continue
    }
    if (ch === "'") {
      inSingle = true
      hasToken = true
    } else if (ch === '"') {
      inDouble = true
      hasToken = true
    } else if (ch === '\\' && i + 1 < input.length) {
      current += input[++i]
      hasToken = true
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
    } else {
      current += ch
      hasToken = true
    }
  }
  if (hasToken) args.push(current)
  return args
}

/**
 * Split `template` into argv tokens first, then substitute `{cwd}` and `{command}`
 * inside each token so paths containing spaces stay intact as single arguments.
 */
export function renderCustomTerminalArgs(template: string, vars: { cwd: string; command?: string }): string[] {
  return splitCommandArgs(template).map((token) => {
    let out = token.replaceAll('{cwd}', vars.cwd)
    if (vars.command !== undefined) out = out.replaceAll('{command}', vars.command)
    return out
  })
}

/** Display label for the custom terminal configuration. */
export function customTerminalLabel(config: CustomTerminalConfig): string {
  const raw = config.command.trim()
  if (!raw) return 'Custom terminal'
  const base = raw.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? raw
  const name = base.replace(/\.(app|exe)$/i, '') || base
  return `Custom (${name})`
}
