import { statSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitCommandRecord } from '@opengit/core/git'
import {
  dayOf,
  DEFAULT_MAX_DIR_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  filesToPrune,
  formatLine,
  logFileName,
  parseLogLevel,
  redact,
  RollingLog,
  shapeOf,
  summarize,
  type LogLevel,
} from '../src/main/logFile'
import { formatGitCommandLog, GitLogThrottler, isHighFrequencyReadOnlyGitCommand } from '../src/main/gitLog'

const dirs: string[] = []
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'opengit-log-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('redact', () => {
  it('takes credentials out of addresses, headers and query strings', () => {
    expect(redact('https://dan:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/a/b.git')).toBe('https://[redacted]@github.com/a/b.git')
    expect(redact('Authorization: Bearer abc.def.ghi')).not.toContain('abc.def.ghi')
    expect(redact('GET https://api.trello.com/1/members/me?key=abc123&token=secret456')).toBe('GET https://api.trello.com/1/members/me?key=[redacted]&token=[redacted]')
    expect(redact('protocol=https\nhost=x\nusername=me\npassword=hunter2')).toContain('password=[redacted]')
  })

  it('takes out well-known token shapes wherever they are', () => {
    expect(redact('token is glpat-abcdefghijklmnopqrst here')).toBe('token is [redacted] here')
    expect(redact('sk-ant-api03-abcdefghijklmnopqrstuvwxyz')).toBe('[redacted]')
  })

  it('leaves ordinary text alone', () => {
    expect(redact('git push origin feature/sk-1 --force-with-lease')).toBe('git push origin feature/sk-1 --force-with-lease')
    expect(redact('Basic configuration applied')).toBe('Basic configuration applied')
    expect(redact('sent Basic ZGFuOmh1bnRlcjI=')).toBe('sent Basic [redacted]')
  })
})

describe('summarize', () => {
  it('hides the values of secret fields but keeps flags and counts', () => {
    expect(summarize({ host: 'github.com', token: 'abc', apiKey: 'xyz', hasToken: true, tokenCount: 3 })).toEqual({
      host: 'github.com',
      token: '[redacted]',
      apiKey: '[redacted]',
      hasToken: true,
      tokenCount: 3,
    })
  })

  it('cuts long text and long lists, and stops at depth', () => {
    const value = summarize({ text: 'x'.repeat(1500), list: Array.from({ length: 30 }, (_, i) => i), deep: { a: { b: { c: { d: { e: 1 } } } } } }) as Record<string, unknown>
    expect(value.text).toMatch(/…\[\+500 chars\]$/)
    expect((value.list as unknown[]).at(-1)).toBe('…[+5 items]')
    expect(JSON.stringify(value.deep)).toContain('[object]')
  })

  it('spells out errors with their own fields, stack and cause', () => {
    class GitError extends Error {
      override name = 'GitError'
      toJSON() {
        return { name: this.name, message: this.message, args: ['push'], stderr: 'rejected' }
      }
    }
    const error = new Error('outer', { cause: new GitError('push failed') })
    const value = summarize(error) as Record<string, unknown>
    expect(value.message).toBe('outer')
    expect(value.stack).toContain('outer')
    expect(value.cause).toMatchObject({ name: 'GitError', args: ['push'], stderr: 'rejected' })
  })

  it('survives circular structures', () => {
    const a: Record<string, unknown> = { name: 'a' }
    a.self = a
    expect(summarize(a)).toEqual({ name: 'a', self: '[circular]' })
  })
})

describe('formatLine', () => {
  it('writes one line with the level, scope and context as JSON', () => {
    const line = formatLine(new Date(2026, 10, 29, 9, 5, 7, 12), 'warn', 'git', 'push failed\nsecond line', { exit: 1 })
    expect(line).toMatch(/^2026-11-29T09:05:07\.012[+-]\d\d:\d\d WARN  \[git\] push failed\\nsecond line \{"exit":1\}\n$/)
    expect(line.split('\n')).toHaveLength(2)
  })
})

describe('shapeOf and parseLogLevel', () => {
  it('describes a value without its content', () => {
    expect(shapeOf([1, 2])).toBe('array(2)')
    expect(shapeOf('abc')).toBe('string(3)')
    expect(shapeOf({ a: 1, b: 2 })).toBe('{a,b}')
    expect(shapeOf(undefined)).toBe('undefined')
  })

  it('reads a level, falling back on anything else', () => {
    expect(parseLogLevel('WARN', 'debug')).toBe('warn')
    expect(parseLogLevel('loud', 'debug')).toBe('debug')
    expect(parseLogLevel(undefined, 'info')).toBe('info')
  })
})

describe('filesToPrune', () => {
  const today = new Date(2026, 10, 29, 12)
  const options = { prefix: 'opengit', today, retentionDays: 7, maxTotalBytes: 1000 }

  it('removes the files of every profile from before the last seven days', () => {
    const files = ['opengit-2026-11-22.log', 'opengit-2026-11-23.log', 'opengit-2026-11-23.1.log', 'opengit.work-2026-11-01.log', 'opengit-2026-11-29.log', 'notes.txt'].map((name) => ({ name, size: 1 }))
    expect(filesToPrune(files, options).sort()).toEqual(['opengit-2026-11-22.log', 'opengit.work-2026-11-01.log'])
  })

  it('removes the oldest of its own past the size allowed, never the one being written', () => {
    const files = [
      { name: 'opengit-2026-11-27.log', size: 600 },
      { name: 'opengit-2026-11-28.log', size: 600 },
      { name: 'opengit-2026-11-29.log', size: 600 },
      { name: 'opengit.work-2026-11-27.log', size: 5000 },
    ]
    expect(filesToPrune(files, { ...options, keep: 'opengit-2026-11-29.log' })).toEqual(['opengit-2026-11-27.log', 'opengit-2026-11-28.log'])
  })
})

describe('RollingLog', () => {
  it('writes to a file of the day, and a new one when the day changes', () => {
    const dir = scratch()
    let now = new Date(2026, 10, 28, 23, 59)
    const log = new RollingLog({ dir, prefix: 'opengit', now: () => now })
    log.write('first\n')
    log.flushSync()
    now = new Date(2026, 10, 29, 0, 1)
    log.write('second\n')
    log.close()
    expect(readFileSync(join(dir, 'opengit-2026-11-28.log'), 'utf8')).toBe('first\n')
    expect(readFileSync(join(dir, 'opengit-2026-11-29.log'), 'utf8')).toBe('second\n')
  })

  it('starts a new part when a file is full, and carries on in the last part after a restart', () => {
    const dir = scratch()
    const now = () => new Date(2026, 10, 29, 10)
    const log = new RollingLog({ dir, prefix: 'opengit', maxFileBytes: 10, now })
    for (const line of ['aaaaaa\n', 'bbbbbb\n', 'cccccc\n']) {
      log.write(line)
      log.flushSync()
    }
    log.close()
    expect(readdirSync(dir).sort()).toEqual([logFileName('opengit', '2026-11-29', 0), logFileName('opengit', '2026-11-29', 1), logFileName('opengit', '2026-11-29', 2)].sort())
    const again = new RollingLog({ dir, prefix: 'opengit', maxFileBytes: 100, now })
    again.write('dddd\n')
    again.close()
    expect(readFileSync(join(dir, 'opengit-2026-11-29.2.log'), 'utf8')).toBe('cccccc\ndddd\n')
  })

  it('removes the files past their week when it opens a file', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'opengit-2026-11-01.log'), 'old\n')
    writeFileSync(join(dir, 'opengit-2026-11-25.log'), 'recent\n')
    const log = new RollingLog({ dir, prefix: 'opengit', now: () => new Date(2026, 10, 29) })
    log.write('today\n')
    log.close()
    expect(readdirSync(dir).sort()).toEqual(['opengit-2026-11-25.log', 'opengit-2026-11-29.log'])
  })

  it('writes on its own after a moment', async () => {
    const dir = scratch()
    const log = new RollingLog({ dir, prefix: 'opengit', flushMs: 5, now: () => new Date(2026, 10, 29) })
    log.write('later\n')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readFileSync(join(dir, 'opengit-2026-11-29.log'), 'utf8')).toBe('later\n')
    log.close()
    expect(dayOf(new Date(2026, 0, 5))).toBe('2026-01-05')
  })

  it('uses 100 MB default total and directory size caps', () => {
    expect(DEFAULT_MAX_TOTAL_BYTES).toBe(100 * 1024 * 1024)
    expect(DEFAULT_MAX_DIR_BYTES).toBe(100 * 1024 * 1024)
  })

  it('prunes on rotation so directory size never exceeds maxTotalBytes', () => {
    const dir = scratch()
    const now = () => new Date(2026, 10, 29, 10)
    const log = new RollingLog({ dir, prefix: 'opengit', maxFileBytes: 50, maxTotalBytes: 120, now })
    const line = `${'x'.repeat(40)}\n`
    for (let i = 0; i < 10; i++) {
      log.write(line)
      log.flushSync()
      const totalBytes = readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0)
      expect(totalBytes).toBeLessThanOrEqual(120)
    }
    log.close()
  })
})

describe('filesToPrune caps', () => {
  const today = new Date(2026, 10, 29, 12)

  it('prunes oldest files beyond maxFiles while preserving keep', () => {
    const files = [
      { name: 'opengit-2026-11-26.log', size: 10 },
      { name: 'opengit-2026-11-27.log', size: 10 },
      { name: 'opengit-2026-11-28.log', size: 10 },
      { name: 'opengit-2026-11-29.log', size: 10 },
      { name: 'opengit.work-2026-11-29.log', size: 10 },
    ]
    expect(
      filesToPrune(files, {
        prefix: 'opengit',
        today,
        retentionDays: 7,
        maxTotalBytes: 1000,
        maxFiles: 2,
        keep: 'opengit-2026-11-29.log',
      }).sort(),
    ).toEqual(['opengit-2026-11-26.log', 'opengit-2026-11-27.log'])
  })

  it('prunes oldest files across profiles past maxDirBytes while protecting active files', () => {
    const files = [
      { name: 'opengit-2026-11-28.log', size: 400 },
      { name: 'opengit.work-2026-11-28.log', size: 400 },
      { name: 'opengit.work-2026-11-29.log', size: 400 },
      { name: 'opengit.work-2026-11-29.1.log', size: 400 },
      { name: 'opengit-2026-11-29.log', size: 400 },
    ]
    expect(
      filesToPrune(files, {
        prefix: 'opengit',
        today,
        retentionDays: 7,
        maxTotalBytes: 2000,
        maxDirBytes: 900,
        keep: 'opengit-2026-11-29.log',
      }).sort(),
    ).toEqual(['opengit-2026-11-28.log', 'opengit.work-2026-11-28.log', 'opengit.work-2026-11-29.log'])
  })
})

function makeRecord(overrides: Partial<GitCommandRecord> = {}): GitCommandRecord {
  return {
    cwd: '/repo',
    args: ['status', '--porcelain=v2'],
    exitCode: 0,
    signal: null,
    durationMs: 12,
    allowFailure: false,
    stdoutBytes: 256,
    stderr: '',
    stdoutHead: '',
    inputBytes: 0,
    error: '',
    ...overrides,
  }
}

describe('isHighFrequencyReadOnlyGitCommand', () => {
  it('matches high-frequency read-only subcommands and leading global flags', () => {
    expect(isHighFrequencyReadOnlyGitCommand(['rev-parse', 'HEAD'])).toBe(true)
    expect(isHighFrequencyReadOnlyGitCommand(['symbolic-ref', '-q', 'HEAD'])).toBe(true)
    expect(isHighFrequencyReadOnlyGitCommand(['status', '--porcelain=v2', '-z'])).toBe(true)
    expect(isHighFrequencyReadOnlyGitCommand(['rev-list', '--count', 'main..HEAD'])).toBe(true)
    expect(isHighFrequencyReadOnlyGitCommand(['merge-base', '--is-ancestor', 'a', 'b'])).toBe(true)
    expect(isHighFrequencyReadOnlyGitCommand(['log', '-g', '-n', '5'])).toBe(true)
    expect(isHighFrequencyReadOnlyGitCommand(['log', '--walk-reflogs', 'HEAD'])).toBe(true)
    expect(isHighFrequencyReadOnlyGitCommand(['-c', 'core.quotepath=false', '-C', '/repo', '--no-optional-locks', 'status'])).toBe(true)
  })

  it('excludes non-matching commands and pathspecs after --', () => {
    expect(isHighFrequencyReadOnlyGitCommand(['log', '-n', '20'])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand(['log', '--', '-g'])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand(['log', '--end-of-options', '-g'])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand(['diff', '--stat'])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand(['commit', '-m', 'msg'])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand(['fetch', 'origin'])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand(['push', 'origin', 'main'])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand([])).toBe(false)
    expect(isHighFrequencyReadOnlyGitCommand(['--', 'status'])).toBe(false)
  })
})

describe('formatGitCommandLog', () => {
  it('logs only command and exit code at DEBUG for high-frequency read-only commands', () => {
    const ok = formatGitCommandLog(makeRecord({ args: ['status', '--porcelain=v2'], stdoutHead: 'secret stdout', stderr: 'hint', stdoutBytes: 999 }))
    expect(ok.level).toBe('debug')
    expect(ok.highFrequency).toBe(true)
    expect(ok.context).toEqual({ exit: 0 })

    const allowedFail = formatGitCommandLog(
      makeRecord({ args: ['symbolic-ref', '-q', 'HEAD'], exitCode: 1, allowFailure: true, stdoutHead: 'some out', stderr: 'not a symbolic ref' }),
    )
    expect(allowedFail.level).toBe('debug')
    expect(allowedFail.highFrequency).toBe(true)
    expect(allowedFail.context).toEqual({ exit: 1 })
  })

  it('keeps full argv, metadata, stderr, and stdoutHead at WARN for unexpected failures', () => {
    const formatted = formatGitCommandLog(
      makeRecord({
        args: ['rev-parse', '--verify', 'missing'],
        exitCode: 128,
        allowFailure: false,
        durationMs: 42,
        stdoutBytes: 120,
        stderr: 'fatal: Needed a single revision',
        stdoutHead: 'partial output before failure',
      }),
    )
    expect(formatted.level).toBe('warn')
    expect(formatted.message).toBe('git rev-parse --verify missing (failed)')
    expect(formatted.context).toEqual({
      cwd: '/repo',
      exit: 128,
      durationMs: 42,
      stdoutBytes: 120,
      stderr: 'fatal: Needed a single revision',
      stdoutHead: 'partial output before failure',
    })
  })

  it('keeps full context at DEBUG for non-high-frequency commands', () => {
    const formatted = formatGitCommandLog(
      makeRecord({
        args: ['fetch', 'origin'],
        exitCode: 1,
        allowFailure: true,
        durationMs: 310,
        stdoutBytes: 88,
        stderr: 'remote: temporary error',
        stdoutHead: 'fetch stdout',
      }),
    )
    expect(formatted.level).toBe('debug')
    expect(formatted.highFrequency).toBe(false)
    expect(formatted.context).toEqual({
      cwd: '/repo',
      exit: 1,
      durationMs: 310,
      stdoutBytes: 88,
      stderr: 'remote: temporary error',
      stdoutHead: 'fetch stdout',
    })
  })
})

describe('GitLogThrottler', () => {
  type Emitted = { level: LogLevel; message: string; context: Record<string, unknown> }

  it('emits first call, suppresses repeats within window, and summarizes on sweep', () => {
    let nowMs = 1_000
    const emitted: Emitted[] = []
    const throttler = new GitLogThrottler({
      emit: (level, message, context) => emitted.push({ level, message, context }),
      windowMs: 30_000,
      sweepIntervalMs: 0,
      now: () => nowMs,
    })

    for (let i = 0; i < 5; i++) {
      throttler.log(makeRecord({ args: ['rev-parse', 'HEAD'], exitCode: 0 }))
      nowMs += 2_000
    }
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toEqual({ level: 'debug', message: 'git rev-parse HEAD', context: { exit: 0 } })

    nowMs = 31_000
    throttler.sweep()
    expect(emitted).toHaveLength(2)
    expect(emitted[1]).toEqual({
      level: 'debug',
      message: 'git rev-parse HEAD (4 identical calls in last 30s)',
      context: { exit: 0 },
    })
  })

  it('summarizes continuous polling across multiple windows and accounts for every call', () => {
    let nowMs = 0
    const emitted: Emitted[] = []
    const throttler = new GitLogThrottler({
      emit: (level, message, context) => emitted.push({ level, message, context }),
      windowMs: 10_000,
      sweepIntervalMs: 0,
      now: () => nowMs,
    })

    // 10 calls at t = 0, 2s, 4s, ..., 18s (first emitted immediately; 4 suppressed in window 1; rollover at t=10s emits 5; 4 suppressed in window 2)
    for (let i = 0; i < 10; i++) {
      nowMs = i * 2_000
      throttler.log(makeRecord({ args: ['status', '-z'] }))
    }
    nowMs = 20_000
    throttler.flushAll()

    expect(emitted.map((e) => e.message)).toEqual([
      'git status -z',
      'git status -z (5 identical calls in last 10s)',
      'git status -z (4 identical calls in last 10s)',
    ])
  })

  it('flushes overdue summary and emits a fresh line after an idle gap', () => {
    let nowMs = 0
    const emitted: Emitted[] = []
    const throttler = new GitLogThrottler({
      emit: (level, message, context) => emitted.push({ level, message, context }),
      windowMs: 10_000,
      sweepIntervalMs: 0,
      now: () => nowMs,
    })

    throttler.log(makeRecord({ args: ['rev-parse', 'HEAD'] }))
    nowMs = 2_000
    throttler.log(makeRecord({ args: ['rev-parse', 'HEAD'] }))
    nowMs = 5_000
    throttler.log(makeRecord({ args: ['rev-parse', 'HEAD'] }))
    // Idle gap >= 10s
    nowMs = 30_000
    throttler.log(makeRecord({ args: ['rev-parse', 'HEAD'] }))

    expect(emitted.map((e) => e.message)).toEqual([
      'git rev-parse HEAD',
      'git rev-parse HEAD (2 identical calls in last 5s)',
      'git rev-parse HEAD',
    ])
  })

  it('scopes deduplication appropriately by command type, cwd, and exit code', () => {
    const emitted: Emitted[] = []
    const throttler = new GitLogThrottler({
      emit: (level, message, context) => emitted.push({ level, message, context }),
      windowMs: 30_000,
      sweepIntervalMs: 0,
      now: () => 1_000,
    })

    // High-frequency collapses across cwd when command+exit match
    throttler.log(makeRecord({ cwd: '/repo-a', args: ['status'], exitCode: 0 }))
    throttler.log(makeRecord({ cwd: '/repo-b', args: ['status'], exitCode: 0 }))
    // Different exit code does NOT collapse
    throttler.log(makeRecord({ cwd: '/repo-a', args: ['status'], exitCode: 1, allowFailure: true }))
    // Non-high-frequency does NOT collapse across cwd
    throttler.log(makeRecord({ cwd: '/repo-a', args: ['fetch', 'origin'], exitCode: 0 }))
    throttler.log(makeRecord({ cwd: '/repo-b', args: ['fetch', 'origin'], exitCode: 0 }))

    expect(emitted).toHaveLength(4)
  })

  it('never throttles unexpected WARN failures even when repeating rapidly', () => {
    const emitted: Emitted[] = []
    const throttler = new GitLogThrottler({
      emit: (level, message, context) => emitted.push({ level, message, context }),
      windowMs: 30_000,
      sweepIntervalMs: 0,
      now: () => 1_000,
    })

    for (let i = 0; i < 3; i++) {
      throttler.log(
        makeRecord({
          args: ['rev-parse', '--verify', 'HEAD'],
          exitCode: 128,
          allowFailure: false,
          stderr: 'fatal: bad ref',
          stdoutHead: 'head out',
        }),
      )
    }

    expect(emitted).toHaveLength(3)
    for (const entry of emitted) {
      expect(entry.level).toBe('warn')
      expect(entry.context.stdoutHead).toBe('head out')
      expect(entry.context.stderr).toBe('fatal: bad ref')
    }
  })

  it('evicts oldest key past maxKeys and flushes its suppressed count', () => {
    let nowMs = 0
    const emitted: Emitted[] = []
    const throttler = new GitLogThrottler({
      emit: (level, message, context) => emitted.push({ level, message, context }),
      windowMs: 30_000,
      maxKeys: 2,
      sweepIntervalMs: 0,
      now: () => nowMs,
    })

    throttler.log(makeRecord({ args: ['rev-parse', 'ref-1'] }))
    nowMs = 2_000
    throttler.log(makeRecord({ args: ['rev-parse', 'ref-1'] }))
    throttler.log(makeRecord({ args: ['rev-parse', 'ref-2'] }))
    nowMs = 3_000
    throttler.log(makeRecord({ args: ['rev-parse', 'ref-3'] }))

    expect(emitted.map((e) => e.message)).toEqual([
      'git rev-parse ref-1',
      'git rev-parse ref-2',
      'git rev-parse ref-3',
      'git rev-parse ref-1 (1 identical call in last 2s)',
    ])
  })

  it('keeps one hour of heavy polling well under 20 MB', () => {
    let nowMs = 0
    let bytes = 0
    const throttler = new GitLogThrottler({
      emit: (level, message, context) => {
        bytes += Buffer.byteLength(formatLine(new Date(nowMs), level, 'git', message, context))
      },
      windowMs: 30_000,
      sweepIntervalMs: 0,
      now: () => nowMs,
    })

    const commands = [
      ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'],
      ['rev-parse', '--verify', '--quiet', '--end-of-options', 'HEAD^{commit}'],
      ['symbolic-ref', '-q', 'HEAD'],
      ['rev-list', '--count', '--end-of-options', 'origin/main..HEAD'],
      ['merge-base', '--is-ancestor', '--end-of-options', 'abc1234', 'origin/main'],
      ['log', '-g', '-n', '50', '--format=%H%x00%gs', '--end-of-options', 'HEAD'],
      ['rev-parse', '--path-format=absolute', '--git-dir', '--is-bare-repository', '--git-common-dir', '--show-toplevel'],
      ['rev-list', '--left-right', '--count', 'HEAD...origin/main'],
      ['symbolic-ref', '-q', '--short', 'HEAD'],
      ['rev-parse', '--verify', '--quiet', 'refs/stash'],
    ]

    const totalCalls = 120_000
    const hourMs = 3_600_000
    for (let i = 0; i < totalCalls; i++) {
      nowMs = Math.floor((i * hourMs) / totalCalls)
      throttler.log(
        makeRecord({
          cwd: `/repo-${i % 4}`,
          args: commands[i % commands.length],
          exitCode: 0,
          stdoutHead: 'x'.repeat(2000),
          stdoutBytes: 2000,
        }),
      )
    }
    nowMs = hourMs
    throttler.flushAll()

    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThan(20 * 1024 * 1024)
  })
})
