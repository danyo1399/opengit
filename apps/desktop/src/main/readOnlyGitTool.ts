/**
 * Read-only `git` tool for pi agent sessions.
 *
 * Allows codebase-exploring AI tasks to inspect git history, diffs, blame,
 * and revision contents via `@opengit/core/git` without exposing a shell
 * or permitting any mutating git operations.
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import * as core from '@opengit/core/git'

/** Strict allowlist of read-only git subcommands. */
export const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'log',
  'show',
  'diff',
  'status',
  'blame',
  'merge-base',
  'rev-parse',
  'rev-list',
  'ls-files',
  'ls-tree',
  'cat-file',
  'shortlog',
  'describe',
  'name-rev',
  'grep',
])

const DIFF_LIKE_SUBCOMMANDS: ReadonlySet<string> = new Set(['diff', 'show', 'log'])

const BLOCKED_EXACT_FLAGS: ReadonlySet<string> = new Set([
  '--output',
  '-o',
  '--ext-diff',
  '--textconv',
  '--paginate',
  '--exec-path',
  '--config-env',
  '--git-dir',
  '--work-tree',
])

const BLOCKED_PREFIX_FLAGS: readonly string[] = [
  '--output=',
  '--exec-path=',
  '--config-env=',
  '--git-dir=',
  '--work-tree=',
]

const GIT_TOOL_MAX_LINES = 500
const GIT_TOOL_MAX_BYTES = 32_768
const GIT_TOOL_TIMEOUT_MS = 20_000

export type GitArgValidation = { ok: true; args: string[] } | { ok: false; reason: string }

/**
 * Validate git arguments for read-only execution and prepend safety flags
 * (`--no-pager`, plus `--no-color`, `--no-ext-diff`, `--no-textconv` for diff/show/log).
 */
export function validateReadOnlyGitArgs(args: readonly string[]): GitArgValidation {
  if (!Array.isArray(args) || args.length === 0) {
    return { ok: false, reason: 'Provide a non-empty array of git arguments starting with a subcommand.' }
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      return { ok: false, reason: 'Git arguments must be strings without NUL bytes.' }
    }
  }

  const subcommand = args[0]!
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return {
      ok: false,
      reason: `Git subcommand "${subcommand}" is not allowed in read-only mode. Allowed subcommands: ${[...READ_ONLY_GIT_SUBCOMMANDS].join(', ')}.`,
    }
  }

  const rest = args.slice(1)
  for (const arg of rest) {
    if (arg === '--') break
    if (BLOCKED_EXACT_FLAGS.has(arg) || BLOCKED_PREFIX_FLAGS.some((prefix) => arg.startsWith(prefix))) {
      return { ok: false, reason: `Flag "${arg}" is not allowed in read-only mode.` }
    }
    if (arg.startsWith('-o') && arg.length > 2) {
      return { ok: false, reason: `Flag "${arg}" is not allowed in read-only mode.` }
    }
    if (subcommand === 'grep' && (arg === '-O' || arg.startsWith('-O') || arg === '--open-files-in-pager' || arg.startsWith('--open-files-in-pager='))) {
      return { ok: false, reason: `Flag "${arg}" is not allowed in read-only mode.` }
    }
  }

  const safeRest = DIFF_LIKE_SUBCOMMANDS.has(subcommand)
    ? ['--no-color', '--no-ext-diff', '--no-textconv', ...rest]
    : rest

  return {
    ok: true,
    args: ['--no-pager', subcommand, ...safeRest],
  }
}

export type TruncateHeadFn = (
  content: string,
  options?: { maxLines?: number; maxBytes?: number },
) => { content: string; truncated: boolean; firstLineExceedsLimit?: boolean }

const GIT_PARAMETERS = {
  type: 'object',
  properties: {
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Git arguments starting with a read-only subcommand (e.g. ["show", "HEAD"])',
    },
  },
  required: ['args'],
  additionalProperties: false,
} as unknown as ToolDefinition['parameters']

/** Create a read-only `git` tool definition bound to `cwd`. */
export function createReadOnlyGitTool(cwd: string, truncateHead: TruncateHeadFn): ToolDefinition {
  return {
    name: 'git',
    label: 'Git (read-only)',
    promptSnippet: 'Run read-only git inspection commands (log, show, diff, status, blame, etc.)',
    description:
      'Run read-only git inspection commands in the repository (log, show, diff, status, blame, merge-base, rev-parse, rev-list, ls-files, ls-tree, cat-file, shortlog, describe, name-rev, grep). Pass args as an array starting with the subcommand, e.g. ["show", "abc1234"], ["diff", "main..HEAD", "--", "src/foo.ts"], or ["log", "-n", "10", "--oneline", "--", "src/foo.ts"].',
    parameters: GIT_PARAMETERS,
    async execute(_toolCallId, params, signal) {
      const rawArgs = (params as { args?: unknown } | undefined)?.args
      const validation = validateReadOnlyGitArgs(Array.isArray(rawArgs) ? rawArgs : [])
      if (!validation.ok) {
        return {
          content: [{ type: 'text', text: `Blocked: ${validation.reason}` }],
          details: { blocked: true },
        }
      }
      if (signal?.aborted) {
        return {
          content: [{ type: 'text', text: 'Aborted.' }],
          details: { aborted: true },
        }
      }

      const repo = await core.openRepo(cwd)
      if (!repo) {
        return {
          content: [{ type: 'text', text: `Not a git repository: ${cwd}` }],
          details: { error: true },
        }
      }

      const result = await repo.run(validation.args, { allowFailure: true, timeoutMs: GIT_TOOL_TIMEOUT_MS })
      const stdout = result.stdout.trimEnd()
      const stderr = result.stderr.trimEnd()
      let output = stdout
      if (result.exitCode !== 0 && stderr) {
        output = output ? `${output}\n\n[stderr (exit ${result.exitCode})]\n${stderr}` : `git exited with code ${result.exitCode}:\n${stderr}`
      } else if (!output && stderr) {
        output = stderr
      }

      if (!output) {
        return {
          content: [{ type: 'text', text: result.exitCode === 0 ? '(no output)' : `git exited with code ${result.exitCode}` }],
          details: { exitCode: result.exitCode, truncated: false },
        }
      }

      const truncatedResult = truncateHead(output, { maxLines: GIT_TOOL_MAX_LINES, maxBytes: GIT_TOOL_MAX_BYTES })
      let body = truncatedResult.content
      if (truncatedResult.truncated && truncatedResult.firstLineExceedsLimit && !body) {
        body = output.slice(0, GIT_TOOL_MAX_BYTES)
      }
      const finalText = truncatedResult.truncated
        ? `${body}\n\n[truncated — refine with a pathspec, -n, or --stat]`
        : body

      return {
        content: [{ type: 'text', text: finalText }],
        details: { exitCode: result.exitCode, truncated: truncatedResult.truncated },
      }
    },
  }
}
