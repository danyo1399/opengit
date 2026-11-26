import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { dayOf, filesToPrune, formatLine, logFileName, parseLogLevel, redact, RollingLog, shapeOf, summarize } from '../src/main/logFile'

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
})
