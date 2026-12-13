import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.1.0',
    getPath: () => '',
  },
  Menu: {
    buildFromTemplate: (template: unknown) => template,
    setApplicationMenu: vi.fn(),
  },
}))

import { appId, appName, DEFAULT_APP_ID, DEFAULT_APP_NAME, isLocalBuild } from '../src/main/appIdentity'
import { menuTemplate } from '../src/main/menu'
import { detectInstallKind } from '../src/main/systemInfo'
import { detectUpdateDisabledReason } from '../src/main/updater'
import { DEFAULT_PROFILE, windowTitle } from '../src/shared/profiles'

const repoRoot = resolve(import.meta.dirname, '..', '..', '..')

interface InstallLocalModule {
  DEFAULT_LOCAL_APP_NAME: string
  RELEASE_APP_NAME: string
  RELEASE_APP_ID: string
  deriveLocalAppIdentity: (nameInput: string, appIdOverride?: string) => { productName: string; appId: string }
  parseLocalBuildArgs: (
    argv: string[],
    options?: { homeDir?: string; defaultIconPath?: string },
  ) => {
    name: string
    appId: string | undefined
    destDir: string
    iconPath: string | undefined
    install: boolean
    open: boolean
    help: boolean
  }
  buildLocalElectronBuilderConfig: (options: {
    baseBuildConfig: Record<string, unknown>
    desktopDir: string
    productName: string
    appId: string
    iconPath: string
    outputDir?: string
  }) => Record<string, unknown>
  findBuiltMacApp: (outputRootDir: string, productName: string, arch?: string) => string | null
}

interface GenerateDevIconModule {
  DEV_ICON_TARGET_RGB: [number, number, number]
  SOURCE_ICON_RGB: [number, number, number]
  recolorIconPng: (sourceBuffer: Buffer, targetRgb?: [number, number, number]) => Buffer
}

const installLocalUrl = pathToFileURL(join(repoRoot, 'scripts', 'install-local.mjs')).href
const generateDevIconUrl = pathToFileURL(join(repoRoot, 'scripts', 'generate-dev-icon.mjs')).href

const installLocal = (await import(/* @vite-ignore */ installLocalUrl)) as InstallLocalModule
const generateDevIconMod = (await import(/* @vite-ignore */ generateDevIconUrl)) as GenerateDevIconModule

const originalEnv = {
  OPENGIT_APP_NAME: process.env.OPENGIT_APP_NAME,
  OPENGIT_APP_ID: process.env.OPENGIT_APP_ID,
  OPENGIT_LOCAL_BUILD: process.env.OPENGIT_LOCAL_BUILD,
}

const tempDirs: string[] = []

function makeTempDir(prefix = 'opengit-local-build-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function decodePngRgba(pngBuffer: Buffer): { width: number; height: number; pixels: Buffer } {
  let offset = 8
  let width = 0
  let height = 0
  const idats: Buffer[] = []
  while (offset + 12 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset)
    const type = pngBuffer.toString('ascii', offset + 4, offset + 8)
    const data = pngBuffer.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
    } else if (type === 'IDAT') {
      idats.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  const inflated = inflateSync(Buffer.concat(idats))
  const stride = width * 4
  const pixels = Buffer.alloc(height * stride)
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c
    const pa = Math.abs(p - a)
    const pb = Math.abs(p - b)
    const pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const src = y * (stride + 1) + 1
    const dst = y * stride
    for (let x = 0; x < stride; x++) {
      const v = inflated[src + x]
      const a = x >= 4 ? pixels[dst + x - 4] : 0
      const b = y > 0 ? pixels[dst - stride + x] : 0
      const c = x >= 4 && y > 0 ? pixels[dst - stride + x - 4] : 0
      pixels[dst + x] =
        (v + (filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 0xff
    }
  }
  return { width, height, pixels }
}

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('deriveLocalAppIdentity', () => {
  it('derives default opengit Dev identity and bundle ID', () => {
    expect(installLocal.deriveLocalAppIdentity(installLocal.DEFAULT_LOCAL_APP_NAME)).toEqual({
      productName: 'opengit Dev',
      appId: 'ai.opengit.desktop.dev',
    })
  })

  it('derives clean reverse-DNS bundle IDs for custom names and transliterates diacritics', () => {
    expect(installLocal.deriveLocalAppIdentity('opengit Canary')).toEqual({
      productName: 'opengit Canary',
      appId: 'ai.opengit.desktop.canary',
    })
    expect(installLocal.deriveLocalAppIdentity('My Git Build')).toEqual({
      productName: 'My Git Build',
      appId: 'ai.opengit.desktop.my-git-build',
    })
    expect(installLocal.deriveLocalAppIdentity('opengit Café')).toEqual({
      productName: 'opengit Café',
      appId: 'ai.opengit.desktop.cafe',
    })
  })

  it('rejects names colliding with the release app or containing invalid characters', () => {
    for (const invalid of ['', '   ', 'opengit', 'OPENGIT', 'foo/bar', 'foo\\bar', 'foo:bar', '.hidden', 'a..b', 'opengit Dev.app', 'x'.repeat(65)]) {
      expect(() => installLocal.deriveLocalAppIdentity(invalid), invalid).toThrow()
    }
  })

  it('accepts valid explicit --app-id overrides and rejects collisions or malformed IDs', () => {
    expect(installLocal.deriveLocalAppIdentity('opengit Dev', 'com.example.opengit.dev')).toEqual({
      productName: 'opengit Dev',
      appId: 'com.example.opengit.dev',
    })
    for (const badId of ['', 'ai.opengit.desktop', 'AI.OPENGIT.DESKTOP', 'not-reverse-dns', '-bad.id', 'bad..id']) {
      expect(() => installLocal.deriveLocalAppIdentity('opengit Dev', badId), badId).toThrow()
    }
  })
})

describe('parseLocalBuildArgs', () => {
  it('uses expected defaults for macOS local installation', () => {
    expect(installLocal.parseLocalBuildArgs([], { homeDir: '/Users/tester', defaultIconPath: '/repo/icon-dev.png' })).toEqual({
      name: 'opengit Dev',
      appId: undefined,
      destDir: '/Applications',
      iconPath: '/repo/icon-dev.png',
      install: true,
      open: false,
      help: false,
    })
  })

  it('parses flags including --name, --app-id, --user, --dest, --icon, --no-install, --build-only, --open, and --help', () => {
    expect(
      installLocal.parseLocalBuildArgs(
        ['--', '--name', 'opengit Canary', '--app-id=ai.opengit.desktop.canary', '--user', '--icon', '/tmp/ic.png', '--open'],
        { homeDir: '/Users/tester' },
      ),
    ).toEqual({
      name: 'opengit Canary',
      appId: 'ai.opengit.desktop.canary',
      destDir: '/Users/tester/Applications',
      iconPath: '/tmp/ic.png',
      install: true,
      open: true,
      help: false,
    })

    expect(installLocal.parseLocalBuildArgs(['--dest=/custom/Apps', '--build-only', '--help'])).toMatchObject({
      destDir: '/custom/Apps',
      install: false,
      help: true,
    })
    expect(installLocal.parseLocalBuildArgs(['--no-install']).install).toBe(false)
  })

  it('throws on unknown options or missing values', () => {
    expect(() => installLocal.parseLocalBuildArgs(['--bogus'])).toThrow()
    expect(() => installLocal.parseLocalBuildArgs(['--name'])).toThrow()
    expect(() => installLocal.parseLocalBuildArgs(['--name='])).toThrow()
    expect(() => installLocal.parseLocalBuildArgs(['--dest', '--open'])).toThrow()
  })
})

describe('buildLocalElectronBuilderConfig and findBuiltMacApp', () => {
  it('overrides identity, clears publish and protocols, resolves paths, and leaves base config unmutated', () => {
    const desktopPkg = JSON.parse(readFileSync(join(repoRoot, 'apps', 'desktop', 'package.json'), 'utf8')) as {
      build: Record<string, unknown>
    }
    const baseSnapshot = JSON.stringify(desktopPkg.build)
    const desktopDir = join(repoRoot, 'apps', 'desktop')
    const iconPath = join(desktopDir, 'build', 'icon-dev.png')

    const config = installLocal.buildLocalElectronBuilderConfig({
      baseBuildConfig: desktopPkg.build,
      desktopDir,
      productName: 'opengit Dev',
      appId: 'ai.opengit.desktop.dev',
      iconPath,
    }) as {
      appId: string
      productName: string
      publish: unknown
      protocols: unknown[]
      afterSign: string
      directories: { output: string }
      mac: { icon: string; entitlements: string; entitlementsInherit: string; extendInfo: { NSAppleEventsUsageDescription: string } }
    }

    expect(JSON.stringify(desktopPkg.build)).toBe(baseSnapshot)
    expect(config.appId).toBe('ai.opengit.desktop.dev')
    expect(config.productName).toBe('opengit Dev')
    expect(config.publish).toBeNull()
    expect(config.protocols).toEqual([])
    expect(config.directories.output).toBe('release-local')
    expect(config.afterSign).toBe(join(desktopDir, 'build', 'after-sign.cjs'))
    expect(config.mac.icon).toBe(iconPath)
    expect(config.mac.entitlements).toBe(join(desktopDir, 'build', 'entitlements.mac.plist'))
    expect(config.mac.entitlementsInherit).toBe(join(desktopDir, 'build', 'entitlements.mac.plist'))
    expect(config.mac.extendInfo.NSAppleEventsUsageDescription).toContain('opengit Dev')
  })

  it('locates built .app bundles under mac-<arch> or mac', () => {
    const root = makeTempDir()
    expect(installLocal.findBuiltMacApp(root, 'opengit Dev', 'arm64')).toBeNull()

    const fallbackApp = join(root, 'mac', 'opengit Dev.app')
    mkdirSync(fallbackApp, { recursive: true })
    expect(installLocal.findBuiltMacApp(root, 'opengit Dev', 'arm64')).toBe(fallbackApp)

    const archApp = join(root, 'mac-arm64', 'opengit Dev.app')
    mkdirSync(archApp, { recursive: true })
    expect(installLocal.findBuiltMacApp(root, 'opengit Dev', 'arm64')).toBe(archApp)
  })
})

describe('generate-dev-icon and icon-dev.png', () => {
  it('recolors the source icon to the distinct warm-orange palette while preserving transparency and white mark', () => {
    const sourcePath = join(repoRoot, 'apps', 'desktop', 'build', 'icon.png')
    const devPath = join(repoRoot, 'apps', 'desktop', 'build', 'icon-dev.png')
    expect(existsSync(devPath)).toBe(true)

    const generated = generateDevIconMod.recolorIconPng(readFileSync(sourcePath))
    const committed = readFileSync(devPath)
    expect(committed.equals(generated)).toBe(true)

    const { width, height, pixels } = decodePngRgba(committed)
    expect(width).toBe(1024)
    expect(height).toBe(1024)

    const pixelAt = (x: number, y: number): [number, number, number, number] => {
      const i = (y * width + x) * 4
      return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]]
    }

    expect(pixelAt(10, 10)).toEqual([0, 0, 0, 0])
    expect(pixelAt(340, 512)).toEqual([255, 255, 255, 255])
    expect(pixelAt(512, 150)).toEqual([...generateDevIconMod.DEV_ICON_TARGET_RGB, 255])
  })
})

describe('runtime local build identity and behaviors', () => {
  it('defaults appName, appId, and isLocalBuild cleanly and honors env overrides', () => {
    delete process.env.OPENGIT_APP_NAME
    delete process.env.OPENGIT_APP_ID
    delete process.env.OPENGIT_LOCAL_BUILD
    expect(appName()).toBe(DEFAULT_APP_NAME)
    expect(appId()).toBe(DEFAULT_APP_ID)
    expect(isLocalBuild()).toBe(false)

    process.env.OPENGIT_APP_NAME = 'opengit Dev'
    process.env.OPENGIT_APP_ID = 'ai.opengit.desktop.dev'
    process.env.OPENGIT_LOCAL_BUILD = '1'
    expect(appName()).toBe('opengit Dev')
    expect(appId()).toBe('ai.opengit.desktop.dev')
    expect(isLocalBuild()).toBe(true)
  })

  it('disables updater as dev in packaged local builds', () => {
    expect(detectUpdateDisabledReason({ isPackaged: true, isLocalBuild: true, env: {} })).toBe('dev')
    expect(detectUpdateDisabledReason({ isPackaged: true, env: { OPENGIT_LOCAL_BUILD: '1' } })).toBe('dev')
    expect(detectUpdateDisabledReason({ isPackaged: true, isLocalBuild: false, env: {} })).toBeUndefined()
  })

  it('reports local macOS install kind and custom About/window titles', () => {
    expect(
      detectInstallKind({
        isPackaged: true,
        isLocalBuild: true,
        platform: 'darwin',
        env: {},
        execPath: '/Applications/opengit Dev.app/Contents/MacOS/opengit Dev',
        fileExists: () => false,
      }),
    ).toBe('macOS App (Local)')

    expect(
      detectInstallKind({
        isPackaged: true,
        isLocalBuild: false,
        platform: 'darwin',
        env: {},
        execPath: '/Applications/opengit.app/Contents/MacOS/opengit',
        fileExists: () => false,
      }),
    ).toBe('macOS App')

    expect(windowTitle({ current: 'default', profiles: [DEFAULT_PROFILE] }, 'opengit Dev')).toBe('opengit Dev')
    expect(
      windowTitle(
        {
          current: 'work',
          profiles: [DEFAULT_PROFILE, { ...DEFAULT_PROFILE, id: 'work', name: 'Work' }],
        },
        'opengit Dev',
      ),
    ).toBe('opengit Dev — Work')

    const macMenu = menuTemplate(true, { appName: 'opengit Dev' })
    const appSubmenu = macMenu[0].submenu as { label?: string }[]
    expect(appSubmenu[0].label).toBe('About opengit Dev')
  })
})
