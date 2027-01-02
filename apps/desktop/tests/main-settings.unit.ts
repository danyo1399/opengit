import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let activeDir = ''

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [],
  },
  nativeTheme: {
    themeSource: 'dark',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (text: string) => Buffer.from(text, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8'),
  },
}))

vi.mock('../src/main/profiles', () => ({
  activeProfileDataDir: () => activeDir,
}))

vi.mock('../src/main/activity', () => ({
  recordActivityError: vi.fn(),
}))

vi.mock('../src/main/log', () => ({
  logger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

describe('main/settings persistence isolation and write serialization', () => {
  const tempDirs: string[] = []

  beforeEach(async () => {
    vi.resetModules()
    activeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-main-settings-'))
    tempDirs.push(activeDir)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('does not poison the settings cache when fs.writeFile fails and preserves prior values on subsequent saves', async () => {
    const { loadSettings, updateSettings } = await import('../src/main/settings')

    const initial = await updateSettings({
      userContext: { name: 'Ada', timezone: 'UTC', aboutMe: 'Original profile bio' },
    })
    expect(initial.userContext).toEqual({
      name: 'Ada',
      timezone: 'UTC',
      aboutMe: 'Original profile bio',
    })

    const realWriteFile = fs.writeFile.bind(fs)
    let failNext = true
    vi.spyOn(fs, 'writeFile').mockImplementation(((...args: Parameters<typeof fs.writeFile>) => {
      if (failNext) {
        failNext = false
        return Promise.reject(Object.assign(new Error('simulated EACCES'), { code: 'EACCES' }))
      }
      return realWriteFile(...args)
    }) as typeof fs.writeFile)

    await expect(
      updateSettings({ userContext: { aboutMe: 'Failed draft that must not leak' } }),
    ).rejects.toThrow('simulated EACCES')

    expect((await loadSettings()).userContext).toEqual({
      name: 'Ada',
      timezone: 'UTC',
      aboutMe: 'Original profile bio',
    })

    // Subsequent unrelated write must persist cleanly without inheriting the failed update.
    const afterUnrelated = await updateSettings({ wordDiff: false })
    expect(afterUnrelated.wordDiff).toBe(false)
    expect(afterUnrelated.userContext).toEqual({
      name: 'Ada',
      timezone: 'UTC',
      aboutMe: 'Original profile bio',
    })

    const onDisk = JSON.parse(await fs.readFile(path.join(activeDir, 'settings.json'), 'utf8')) as {
      wordDiff: boolean
      userContext: { name: string; timezone: string; aboutMe: string }
    }
    expect(onDisk.wordDiff).toBe(false)
    expect(onDisk.userContext).toEqual({
      name: 'Ada',
      timezone: 'UTC',
      aboutMe: 'Original profile bio',
    })
  })

  it('serializes overlapping updateSettings calls so concurrent patches do not drop each other', async () => {
    const { loadSettings, updateSettings } = await import('../src/main/settings')
    await loadSettings()

    const realWriteFile = fs.writeFile.bind(fs)
    let releaseFirstWrite!: () => void
    let firstWriteStarted!: () => void
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })
    const firstWriteBegan = new Promise<void>((resolve) => {
      firstWriteStarted = resolve
    })
    let writeCalls = 0
    vi.spyOn(fs, 'writeFile').mockImplementation((async (...args: Parameters<typeof fs.writeFile>) => {
      const callIndex = ++writeCalls
      if (callIndex === 1) {
        firstWriteStarted()
        await firstWriteGate
      }
      return realWriteFile(...args)
    }) as typeof fs.writeFile)

    const p1 = updateSettings({ userContext: { aboutMe: 'First concurrent patch' } })
    await firstWriteBegan
    // Second and third updates overlap while the first write is still in flight.
    const p2 = updateSettings({ wordDiff: false, userContext: { name: 'Grace' } })
    const p3 = updateSettings({ bots: { resumeCompactIdleMs: 15 * 60_000 } })

    // Only the first write should have reached fs.writeFile so far.
    await Promise.resolve()
    expect(writeCalls).toBe(1)

    releaseFirstWrite()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(writeCalls).toBe(3)
    expect(r1.userContext.aboutMe).toBe('First concurrent patch')
    expect(r2.userContext.aboutMe).toBe('First concurrent patch')
    expect(r2.userContext.name).toBe('Grace')
    expect(r2.wordDiff).toBe(false)
    expect(r3.userContext.aboutMe).toBe('First concurrent patch')
    expect(r3.userContext.name).toBe('Grace')
    expect(r3.wordDiff).toBe(false)
    expect(r3.bots.resumeCompactIdleMs).toBe(15 * 60_000)

    const cached = await loadSettings()
    expect(cached).toEqual(r3)

    const onDisk = JSON.parse(await fs.readFile(path.join(activeDir, 'settings.json'), 'utf8')) as {
      wordDiff: boolean
      bots: { resumeCompactIdleMs: number }
      userContext: { name: string; aboutMe: string }
    }
    expect(onDisk.wordDiff).toBe(false)
    expect(onDisk.bots.resumeCompactIdleMs).toBe(15 * 60_000)
    expect(onDisk.userContext.name).toBe('Grace')
    expect(onDisk.userContext.aboutMe).toBe('First concurrent patch')
  })

  it('continues processing queued writes after an earlier concurrent write fails', async () => {
    const { loadSettings, updateSettings } = await import('../src/main/settings')
    await updateSettings({ userContext: { name: 'Ada', timezone: 'UTC', aboutMe: 'Initial' } })

    const realWriteFile = fs.writeFile.bind(fs)
    let failFirst = true
    vi.spyOn(fs, 'writeFile').mockImplementation((async (...args: Parameters<typeof fs.writeFile>) => {
      if (failFirst) {
        failFirst = false
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      }
      return realWriteFile(...args)
    }) as typeof fs.writeFile)

    const p1 = updateSettings({ userContext: { aboutMe: 'Rejected update' } })
    const p2 = updateSettings({ wordDiff: false })

    await expect(p1).rejects.toThrow('disk full')
    const result2 = await p2
    expect(result2.wordDiff).toBe(false)
    expect(result2.userContext.aboutMe).toBe('Initial')
    expect((await loadSettings()).userContext.aboutMe).toBe('Initial')
  })

  it('loads legacy settings.json lacking notificationCategories with defaults and persists category updates', async () => {
    await fs.writeFile(
      path.join(activeDir, 'settings.json'),
      `${JSON.stringify({ theme: 'light', systemNotifications: true }, null, 2)}\n`,
      'utf8',
    )

    const { loadSettings, updateSettings } = await import('../src/main/settings')
    const loaded = await loadSettings()
    expect(loaded.systemNotifications).toBe(true)
    expect(loaded.notificationCategories).toEqual({
      userInitiated: true,
      botNotifications: true,
      cardReminders: true,
      routineSuccess: false,
      automatedCompletions: false,
    })

    const patched = await updateSettings({
      notificationCategories: { routineSuccess: true, botNotifications: false },
    })
    expect(patched.notificationCategories).toEqual({
      userInitiated: true,
      botNotifications: false,
      cardReminders: true,
      routineSuccess: true,
      automatedCompletions: false,
    })

    // Reload from disk in a fresh module instance with corrupt partial field mixed in.
    const rawDisk = JSON.parse(await fs.readFile(path.join(activeDir, 'settings.json'), 'utf8')) as Record<string, unknown>
    expect(rawDisk.notificationCategories).toEqual({
      userInitiated: true,
      botNotifications: false,
      cardReminders: true,
      routineSuccess: true,
      automatedCompletions: false,
    })
    rawDisk.notificationCategories = {
      userInitiated: 'corrupt',
      botNotifications: false,
      routineSuccess: true,
      automatedCompletions: null,
    }
    await fs.writeFile(path.join(activeDir, 'settings.json'), `${JSON.stringify(rawDisk, null, 2)}\n`, 'utf8')

    vi.resetModules()
    const reloadedModule = await import('../src/main/settings')
    const reloaded = await reloadedModule.loadSettings()
    expect(reloaded.notificationCategories).toEqual({
      userInitiated: true,
      botNotifications: false,
      cardReminders: true,
      routineSuccess: true,
      automatedCompletions: false,
    })
  })

  it('defaults legacy bots settings lacking messageMaxHops to 5 and persists 0 and large safe integers across reload', async () => {
    await fs.writeFile(
      path.join(activeDir, 'settings.json'),
      `${JSON.stringify(
        {
          bots: {
            resumeCompactIdleMs: 30 * 60_000,
            resumeCompactMinTokens: 80_000,
            proactiveIdleCompact: false,
            recordAiExchanges: true,
            recordAiMetrics: true,
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )

    const { loadSettings, updateSettings } = await import('../src/main/settings')
    const loaded = await loadSettings()
    expect(loaded.bots.messageMaxHops).toBe(5)
    expect(loaded.bots.resumeCompactIdleMs).toBe(30 * 60_000)

    const unlimited = await updateSettings({ bots: { messageMaxHops: 0 } })
    expect(unlimited.bots.messageMaxHops).toBe(0)
    expect(unlimited.bots.resumeCompactIdleMs).toBe(30 * 60_000)

    vi.resetModules()
    const reloadedUnlimited = await (await import('../src/main/settings')).loadSettings()
    expect(reloadedUnlimited.bots.messageMaxHops).toBe(0)

    const largeSaved = await (await import('../src/main/settings')).updateSettings({
      bots: { messageMaxHops: Number.MAX_SAFE_INTEGER },
    })
    expect(largeSaved.bots.messageMaxHops).toBe(Number.MAX_SAFE_INTEGER)

    vi.resetModules()
    const reloadedLarge = await (await import('../src/main/settings')).loadSettings()
    expect(reloadedLarge.bots.messageMaxHops).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('defaults legacy or invalid bots settings messageCollapseMaxLines to 30 and persists 0 and custom values across reload (#242)', async () => {
    await fs.writeFile(
      path.join(activeDir, 'settings.json'),
      `${JSON.stringify(
        {
          bots: {
            resumeCompactIdleMs: 30 * 60_000,
            resumeCompactMinTokens: 80_000,
            proactiveIdleCompact: false,
            recordAiExchanges: true,
            recordAiMetrics: true,
            messageMaxHops: 5,
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )

    const { loadSettings, updateSettings } = await import('../src/main/settings')
    const loaded = await loadSettings()
    expect(loaded.bots.messageCollapseMaxLines).toBe(30)

    const custom = await updateSettings({ bots: { messageCollapseMaxLines: 12 } })
    expect(custom.bots.messageCollapseMaxLines).toBe(12)

    vi.resetModules()
    const reloadedCustom = await (await import('../src/main/settings')).loadSettings()
    expect(reloadedCustom.bots.messageCollapseMaxLines).toBe(12)

    const unlimited = await (await import('../src/main/settings')).updateSettings({
      bots: { messageCollapseMaxLines: 0 },
    })
    expect(unlimited.bots.messageCollapseMaxLines).toBe(0)

    vi.resetModules()
    const reloadedUnlimited = await (await import('../src/main/settings')).loadSettings()
    expect(reloadedUnlimited.bots.messageCollapseMaxLines).toBe(0)

    // Corrupted/invalid persisted value normalizes safely to default 30
    await fs.writeFile(
      path.join(activeDir, 'settings.json'),
      `${JSON.stringify({ bots: { messageCollapseMaxLines: -4 } }, null, 2)}\n`,
      'utf8',
    )
    vi.resetModules()
    const reloadedInvalid = await (await import('../src/main/settings')).loadSettings()
    expect(reloadedInvalid.bots.messageCollapseMaxLines).toBe(30)
  })

  it('persists initialized empty knownBuiltinModels: [] across disk reload and serializes mutateSettings with updateSettings', async () => {
    const { loadSettings, mutateSettings } = await import('../src/main/settings')

    // Pre-feature profile starts with knownBuiltinModels === undefined.
    const initial = await loadSettings()
    expect(initial.ai.knownBuiltinModels).toBeUndefined()

    // Initializing empty baseline via mutateSettings persists [] to settings.json.
    const mutated = await mutateSettings((current) => ({
      ...current,
      ai: { ...current.ai, knownBuiltinModels: [] },
    }))
    expect(mutated.changed).toBe(true)
    expect(mutated.settings.ai.knownBuiltinModels).toEqual([])

    // Reloading fresh from disk preserves [] (never coerces back to undefined).
    vi.resetModules()
    const reloaded = await (await import('../src/main/settings')).loadSettings()
    expect(reloaded.ai.knownBuiltinModels).toEqual([])

    // Concurrent updateSettings and mutateSettings serialize cleanly without dropping either write.
    const settingsMod = await import('../src/main/settings')
    await Promise.all([
      settingsMod.updateSettings({ ai: { disabledModels: ['anthropic/claude-user-disabled'] } }),
      settingsMod.mutateSettings((current) => ({
        ...current,
        ai: {
          ...current.ai,
          knownBuiltinModels: ['anthropic/claude-1', 'anthropic/claude-new'],
          disabledModels: [...(current.ai.disabledModels ?? []), 'anthropic/claude-new'],
        },
      })),
    ])

    const afterConcurrent = await settingsMod.loadSettings()
    expect(afterConcurrent.ai.knownBuiltinModels).toEqual(['anthropic/claude-1', 'anthropic/claude-new'])
    expect(afterConcurrent.ai.disabledModels).toEqual(['anthropic/claude-user-disabled', 'anthropic/claude-new'])
  })
})
