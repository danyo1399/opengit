import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { describeCallError } from '../src/shared/activity'
import {
  formatSanitizedExternalUrl,
  isAllowedExternalUrl,
  parseAllowedExternalUrl,
  sanitizeErrorTextForExternalUrl,
  sanitizeExternalUrlForLog,
} from '../src/shared/externalLinks'
import { createExternalLinkOpener, type ExternalLinkOpenerDeps, type SpawnFn } from '../src/main/externalLinks'
import { sanitizeRpcArgs } from '../src/main/rpc'

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
}

function makeFakeChild() {
  const emitter = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> }
  emitter.unref = vi.fn()
  return emitter
}

function makeOpener(overrides: ExternalLinkOpenerDeps = {}) {
  const log = makeLogger()
  const shellOpenExternal = overrides.shellOpenExternal ?? vi.fn(async () => undefined)
  const execFile = overrides.execFile ?? vi.fn(async () => ({ stdout: '', stderr: '' }))
  const spawn = overrides.spawn ?? (vi.fn(() => makeFakeChild()) as unknown as SpawnFn)
  const appendFile = overrides.appendFile ?? vi.fn(async () => undefined)
  const opener = createExternalLinkOpener({
    platform: 'darwin',
    env: {},
    shellOpenExternal,
    execFile,
    spawn,
    appendFile,
    log,
    now: () => 1000,
    macOpenTimeoutMs: 5000,
    linuxStartupMs: 20,
    ...overrides,
  })
  return { opener, log, shellOpenExternal, execFile, spawn, appendFile }
}

describe('shared externalLinks validation & sanitization', () => {
  it('accepts valid http/https URLs and returns canonical URL objects', () => {
    expect(parseAllowedExternalUrl('https://example.com').href).toBe('https://example.com/')
    expect(parseAllowedExternalUrl('HTTPS://Example.COM:443/docs?a=1#top').href).toBe(
      'https://example.com/docs?a=1#top',
    )
    expect(parseAllowedExternalUrl('  http://127.0.0.1:8787/path  ').href).toBe('http://127.0.0.1:8787/path')
    expect(isAllowedExternalUrl('https://github.com/danyo1399/opengit/issues/202')).toBe(true)
  })

  it('rejects disallowed protocols, control characters, and malformed URLs', () => {
    const disallowed = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///Users/alice/report.html',
      'mailto:dev@example.com',
      'irc://irc.example.com/room',
      'ircs://irc.example.com/room',
      'xmpp:user@example.com',
      'blob:https://example.com/123',
      'about:blank',
      'ftp://example.com/file.txt',
      'https://example.com/a\nb',
      'https://example.com/a\rb',
      'https://example.com/a\0b',
      'https://example.com/\tpath',
      'https://example.com/a\x7fb',
      'not-a-url',
      '',
      '   ',
    ]
    for (const candidate of disallowed) {
      expect(() => parseAllowedExternalUrl(candidate), candidate).toThrow()
      expect(isAllowedExternalUrl(candidate), candidate).toBe(false)
    }
    expect(() => parseAllowedExternalUrl(null)).toThrow('Invalid external URL')
    expect(() => parseAllowedExternalUrl(123)).toThrow('Invalid external URL')
  })

  it('sanitizes URLs for logging without query strings, fragments, userinfo, or oversized pathnames', () => {
    const longPath = '/oauth/' + 'a'.repeat(120)
    const raw = `https://alice:top-secret-pass@auth.example.com${longPath}?code=OAUTH_SECRET_TOKEN&state=STATE_999#frag_token`
    const sanitized = sanitizeExternalUrlForLog(raw)
    expect(sanitized.origin).toBe('https://auth.example.com')
    expect(sanitized.pathname.length).toBeLessThanOrEqual(96)
    expect(sanitized.pathname.endsWith('…')).toBe(true)
    expect(sanitized.hasQuery).toBe(true)
    expect(sanitized.hasFragment).toBe(true)

    const serialized = JSON.stringify(sanitized)
    expect(serialized).not.toContain('OAUTH_SECRET_TOKEN')
    expect(serialized).not.toContain('STATE_999')
    expect(serialized).not.toContain('frag_token')
    expect(serialized).not.toContain('alice')
    expect(serialized).not.toContain('top-secret-pass')

    expect(formatSanitizedExternalUrl(raw)).toMatch(/^https:\/\/auth\.example\.com\/oauth\/a+…$/)
    expect(formatSanitizedExternalUrl(raw)).not.toContain('OAUTH_SECRET_TOKEN')
  })

  it('scrubs query tokens and userinfo echoed in error messages without re-encoding truncated ellipsis', () => {
    const raw = 'https://user:secret@mcp.example.com/authorize?token=SUPER_SECRET&next=/app#hash123'
    const parsed = parseAllowedExternalUrl(raw)
    const scrubbed = sanitizeErrorTextForExternalUrl(`Failed to open ${raw} (canonical: ${parsed.href})`, parsed, raw)
    expect(scrubbed).toContain('https://mcp.example.com/authorize')
    expect(scrubbed).not.toContain('SUPER_SECRET')
    expect(scrubbed).not.toContain('secret')
    expect(scrubbed).not.toContain('hash123')
    expect(scrubbed).not.toContain('token=')

    // Long pathnames truncated with "…" must not be re-parsed and percent-encoded to %E2%80%A6.
    const longUrl = `https://oauth.example.com/oauth/${'a'.repeat(120)}?code=SECRET_LONG_TOKEN`
    const parsedLong = parseAllowedExternalUrl(longUrl)
    const scrubbedLong = sanitizeErrorTextForExternalUrl(`Launch failed for ${longUrl}`, parsedLong, longUrl)
    expect(scrubbedLong).toContain('…')
    expect(scrubbedLong).not.toContain('%E2%80%A6')
    expect(scrubbedLong).not.toContain('SECRET_LONG_TOKEN')
  })

  it('strips all control characters when sanitizing URL pathnames for logging', () => {
    const fakeUrl = {
      protocol: 'https:',
      origin: 'https://example.com',
      pathname: '/a\u0001b\u0002c\u007fd',
      search: '',
      hash: '',
    }
    Object.setPrototypeOf(fakeUrl, URL.prototype)
    expect(sanitizeExternalUrlForLog(fakeUrl).pathname).toBe('/abcd')
  })

  it('sanitizes app.openExternal arguments in rpc debug logging and activity error descriptions', () => {
    const oauthUrl = 'https://user:pw@oauth.example.com/authorize?code=SECRET_CODE&state=ABC#frag'
    const rpcArgs = sanitizeRpcArgs('app.openExternal', [oauthUrl])
    expect(rpcArgs).toEqual([
      {
        origin: 'https://oauth.example.com',
        pathname: '/authorize',
        hasQuery: true,
        hasFragment: true,
      },
    ])
    expect(JSON.stringify(rpcArgs)).not.toContain('SECRET_CODE')
    expect(JSON.stringify(rpcArgs)).not.toContain('pw')
    expect(JSON.stringify(rpcArgs)).not.toContain('frag')

    // Non-openExternal RPC args pass through untouched.
    expect(sanitizeRpcArgs('git.status', ['/repo'])).toEqual(['/repo'])

    // Failed activity log entries must also omit query/fragment/userinfo.
    const activity = describeCallError('app.openExternal', [oauthUrl])
    expect(activity.detail).toBe('https://oauth.example.com/authorize')
    expect(activity.detail).not.toContain('SECRET_CODE')
    expect(activity.detail).not.toContain('pw')
  })
})

describe('createExternalLinkOpener', () => {
  it('writes canonicalized parsed.href to OPENGIT_OPENED_LINKS without invoking Electron or OS openers', async () => {
    const { opener, log, shellOpenExternal, execFile, spawn, appendFile } = makeOpener({
      env: { OPENGIT_OPENED_LINKS: '/tmp/opened-links.txt' },
    })

    await opener.openExternal('HTTPS://Example.COM/docs?token=SECRET_123#frag')

    expect(appendFile).toHaveBeenCalledTimes(1)
    expect(appendFile).toHaveBeenCalledWith('/tmp/opened-links.txt', 'https://example.com/docs?token=SECRET_123#frag\n')
    expect(shellOpenExternal).not.toHaveBeenCalled()
    expect(execFile).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(log.info).toHaveBeenCalledWith(
      'opened external link',
      expect.objectContaining({
        origin: 'https://example.com',
        pathname: '/docs',
        hasQuery: true,
        hasFragment: true,
        platform: 'darwin',
        strategy: 'test-hook',
      }),
    )
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('SECRET_123')
  })

  it('still rejects disallowed schemes and control chars even when OPENGIT_OPENED_LINKS is set', async () => {
    const { opener, appendFile, shellOpenExternal } = makeOpener({
      env: { OPENGIT_OPENED_LINKS: '/tmp/opened-links.txt' },
    })

    await expect(opener.openExternal('javascript:alert(1)')).rejects.toThrow('Refusing to open a link with protocol "javascript:"')
    await expect(opener.openExternal('mailto:dev@example.com')).rejects.toThrow('Refusing to open a link with protocol "mailto:"')
    await expect(opener.openExternal('https://example.com/\r\ninjected')).rejects.toThrow('control characters')
    expect(appendFile).not.toHaveBeenCalled()
    expect(shellOpenExternal).not.toHaveBeenCalled()
  })

  it('macOS: passes { activate: true } and enforces the single-invocation invariant when shell.openExternal resolves', async () => {
    const { opener, log, shellOpenExternal, execFile, spawn } = makeOpener({ platform: 'darwin' })

    await opener.openExternal('https://github.com/danyo1399/opengit/issues/202')

    expect(shellOpenExternal).toHaveBeenCalledTimes(1)
    expect(shellOpenExternal).toHaveBeenCalledWith('https://github.com/danyo1399/opengit/issues/202', { activate: true })
    // Single-launch invariant: native fallback MUST NOT run after shell.openExternal resolves.
    expect(execFile).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(log.info).toHaveBeenCalledWith(
      'opened external link',
      expect.objectContaining({
        origin: 'https://github.com',
        pathname: '/danyo1399/opengit/issues/202',
        hasQuery: false,
        platform: 'darwin',
        strategy: 'electron-shell',
      }),
    )
  })

  it('macOS: falls back to /usr/bin/open with canonical URL only when shell.openExternal rejects', async () => {
    const shellOpenExternal = vi.fn(async () => {
      throw new Error('NSWorkspace failed for https://user:secret@example.com/auth?code=TOPSECRET#h')
    })
    const { opener, log, execFile } = makeOpener({
      platform: 'darwin',
      shellOpenExternal,
      macOpenTimeoutMs: 7500,
    })

    await opener.openExternal('https://user:secret@example.com/auth?code=TOPSECRET#h')

    expect(shellOpenExternal).toHaveBeenCalledTimes(1)
    expect(execFile).toHaveBeenCalledTimes(1)
    expect(execFile).toHaveBeenCalledWith(
      '/usr/bin/open',
      ['https://user:secret@example.com/auth?code=TOPSECRET#h'],
      { timeout: 7500 },
    )
    expect(log.warn).toHaveBeenCalledWith(
      'electron shell.openExternal failed',
      expect.objectContaining({ strategy: 'electron-shell', platform: 'darwin' }),
    )
    expect(log.info).toHaveBeenCalledWith(
      'opened external link via native fallback',
      expect.objectContaining({ strategy: 'native-fallback', platform: 'darwin' }),
    )
    // Verify neither warn nor info logs leaked credentials, query tokens, or fragments.
    const allLogs = JSON.stringify([...log.warn.mock.calls, ...log.info.mock.calls])
    expect(allLogs).not.toContain('TOPSECRET')
    expect(allLogs).not.toContain('secret')
    expect(allLogs).not.toContain('#h')
  })

  it('macOS: rejects with a sanitized combined error when both shell.openExternal and /usr/bin/open fail', async () => {
    const url = 'https://oauth.example.com/login?token=LEAK_ME_NOT#secret'
    const shellOpenExternal = vi.fn(async () => {
      throw new Error(`NSWorkspace error on ${url}`)
    })
    const execFile = vi.fn(async () => {
      const err = new Error(`Command failed: /usr/bin/open ${url}`) as Error & { code?: number; stderr?: string }
      err.code = 1
      err.stderr = `LSOpenURLsWithRole() failed for ${url} with error -10814`
      throw err
    })
    const { opener, log } = makeOpener({ platform: 'darwin', shellOpenExternal, execFile })

    let thrown: Error | null = null
    try {
      await opener.openExternal(url)
    } catch (error) {
      thrown = error as Error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown!.message).toContain('Could not open URL in browser')
    expect(thrown!.message).toContain('-10814')
    expect(thrown!.message).not.toContain('LEAK_ME_NOT')
    expect(thrown!.message).not.toContain('#secret')
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('LEAK_ME_NOT')
  })

  it('Windows: uses shell.openExternal strictly with no cmd.exe fallback even on rejection', async () => {
    const shellOpenExternal = vi.fn(async () => undefined)
    const { opener, execFile, spawn } = makeOpener({ platform: 'win32', shellOpenExternal })
    const trickyUrl = 'https://example.com/search?q=a&b=1|calc^%PATH%'

    await opener.openExternal(trickyUrl)
    expect(shellOpenExternal).toHaveBeenCalledTimes(1)
    expect(shellOpenExternal).toHaveBeenCalledWith(new URL(trickyUrl).href)
    expect(execFile).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()

    shellOpenExternal.mockRejectedValueOnce(new Error(`ShellExecuteExW failed for ${trickyUrl}`))
    await expect(opener.openExternal(trickyUrl)).rejects.toThrow('ShellExecuteExW failed for https://example.com/search')
    expect(execFile).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('Linux: enforces single-invocation invariant on resolve and uses detached xdg-open fallback on rejection', async () => {
    const { opener, shellOpenExternal, spawn, execFile } = makeOpener({ platform: 'linux' })

    // Primary resolves -> xdg-open is NOT spawned.
    await opener.openExternal('https://example.com/docs')
    expect(shellOpenExternal).toHaveBeenCalledTimes(1)
    expect(shellOpenExternal).toHaveBeenCalledWith('https://example.com/docs')
    expect(spawn).not.toHaveBeenCalled()
    expect(execFile).not.toHaveBeenCalled()

    // Primary rejects -> detached xdg-open that stays alive unrefs and resolves after bounded startup window.
    const longLivedChild = makeFakeChild()
    const linuxSpawn = vi.fn(() => longLivedChild) as unknown as SpawnFn
    const failingShell = vi.fn(async () => {
      throw new Error('gio open failed')
    })
    const { opener: fallbackOpener } = makeOpener({
      platform: 'linux',
      shellOpenExternal: failingShell,
      spawn: linuxSpawn,
      linuxStartupMs: 15,
    })

    await fallbackOpener.openExternal('https://example.com/docs')
    expect(linuxSpawn).toHaveBeenCalledWith('xdg-open', ['https://example.com/docs'], {
      detached: true,
      stdio: 'ignore',
    })
    expect(longLivedChild.unref).toHaveBeenCalledTimes(1)
    // Late spawn errors emitted after startupMs must be swallowed cleanly rather than crashing Node.
    expect(() => longLivedChild.emit('error', new Error('late async spawn failure'))).not.toThrow()

    // Primary rejects and xdg-open exits quickly with non-zero code -> rejects cleanly.
    const fastFailChild = makeFakeChild()
    const failSpawn = vi.fn(() => {
      queueMicrotask(() => fastFailChild.emit('exit', 4, null))
      return fastFailChild
    }) as unknown as SpawnFn
    const { opener: failOpener } = makeOpener({
      platform: 'linux',
      shellOpenExternal: failingShell,
      spawn: failSpawn,
      linuxStartupMs: 100,
    })
    await expect(failOpener.openExternal('https://example.com/docs')).rejects.toThrow('xdg-open exited with code 4')

    // Primary rejects and xdg-open emits ENOENT -> rejects cleanly.
    const missingChild = makeFakeChild()
    const enoentSpawn = vi.fn(() => {
      queueMicrotask(() => missingChild.emit('error', new Error('spawn xdg-open ENOENT')))
      return missingChild
    }) as unknown as SpawnFn
    const { opener: enoentOpener } = makeOpener({
      platform: 'linux',
      shellOpenExternal: failingShell,
      spawn: enoentSpawn,
      linuxStartupMs: 100,
    })
    await expect(enoentOpener.openExternal('https://example.com/docs')).rejects.toThrow('spawn xdg-open ENOENT')
  })
})
