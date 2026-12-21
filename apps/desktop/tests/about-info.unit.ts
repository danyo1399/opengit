import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  detectInstallKind,
  detectLinuxDesktop,
  detectShellName,
  formatArchDisplay,
  formatCpuDisplay,
  formatOsDisplay,
  parseOsReleasePrettyName,
} from '../src/main/systemInfo'
import {
  OPENGIT_BUG_REPORT_TEMPLATE,
  OPENGIT_GITHUB_URL,
  buildAboutSections,
  buildBugReportUrl,
  formatAboutClipboardText,
  formatMemory,
  sanitizeHomePath,
} from '../src/shared/aboutInfo'
import type { AppInfo, GitStatus } from '../src/shared/types'

function sampleInfo(overrides: Partial<AppInfo> = {}): AppInfo {
  const git = overrides.git ?? 'git version 2.54.0'
  const gitPath = overrides.gitPath ?? '/usr/bin/git'
  const gitStatus: GitStatus = overrides.gitStatus ?? {
    status: 'ok',
    path: gitPath,
    version: git,
    parsedVersion: { major: 2, minor: 54, patch: 0 },
    minVersion: '2.31.0',
  }
  return {
    version: '0.1.0 (e7a016f)',
    electron: '45.5.0',
    node: '24.22.3',
    chrome: '156.0.8078.109',
    v8: '13.6.0',
    git,
    gitPath,
    gitStatus,
    platform: 'darwin',
    installKind: 'macOS App',
    locale: 'en-US',
    packaged: true,
    homeDir: '/Users/alice',
    system: {
      os: 'macOS 15.4.1 (Darwin 24.4.0)',
      arch: 'arm64',
      cpu: 'Apple M3 Max (16 cores)',
      memoryBytes: 64 * 1024 ** 3,
      shell: 'zsh',
    },
    ...overrides,
  }
}

describe('systemInfo helpers', () => {
  it('detects install kinds across platforms and packaging formats', () => {
    expect(
      detectInstallKind({
        isPackaged: false,
        platform: 'darwin',
        env: {},
        execPath: '/Applications/opengit.app/Contents/MacOS/opengit',
        fileExists: () => false,
      }),
    ).toBe('Development')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'darwin',
        env: {},
        execPath: '/Applications/opengit.app/Contents/MacOS/opengit',
        fileExists: () => false,
      }),
    ).toBe('macOS App')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'win32',
        env: {},
        execPath: 'C:\\Program Files\\opengit\\opengit.exe',
        fileExists: (filePath) => filePath === 'C:\\Program Files\\opengit\\Uninstall opengit.exe',
      }),
    ).toBe('Windows Installer (NSIS)')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'win32',
        env: {},
        execPath: 'D:\\Tools\\opengit\\opengit.exe',
        fileExists: () => false,
      }),
    ).toBe('Windows Portable')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'linux',
        env: { FLATPAK_ID: 'ai.opengit.desktop' },
        execPath: '/app/bin/opengit',
        fileExists: () => false,
      }),
    ).toBe('Flatpak')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'linux',
        env: {},
        execPath: '/app/bin/opengit',
        fileExists: (filePath) => filePath === '/.flatpak-info',
      }),
    ).toBe('Flatpak')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'linux',
        env: { APPIMAGE: '/home/ada/opengit.AppImage' },
        execPath: '/tmp/.mount_opengit/opengit',
        fileExists: () => false,
      }),
    ).toBe('AppImage')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'linux',
        env: { SNAP: '/snap/opengit/1' },
        execPath: '/snap/opengit/1/opengit',
        fileExists: () => false,
      }),
    ).toBe('Snap')

    expect(
      detectInstallKind({
        isPackaged: true,
        platform: 'linux',
        env: {},
        execPath: '/opt/opengit/opengit',
        fileExists: () => false,
      }),
    ).toBe('Linux Package')
  })

  it('parses /etc/os-release pretty name and fallbacks', () => {
    expect(parseOsReleasePrettyName('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.2 LTS"\nVERSION_ID="24.04"\n')).toBe('Ubuntu 24.04.2 LTS')
    expect(parseOsReleasePrettyName("PRETTY_NAME='Fedora Linux 41 (Workstation Edition)'\n")).toBe('Fedora Linux 41 (Workstation Edition)')
    expect(parseOsReleasePrettyName('PRETTY_NAME="Custom \\"Linux\\" \\\\ Edition"\n')).toBe('Custom "Linux" \\ Edition')
    expect(parseOsReleasePrettyName('NAME="Alpine Linux"\nVERSION_ID=3.20\n')).toBe('Alpine Linux 3.20')
    expect(parseOsReleasePrettyName('# empty\n')).toBeUndefined()
  })

  it('formats OS display strings for macOS, Windows, and Linux', () => {
    expect(formatOsDisplay({ platform: 'darwin', osRelease: '24.4.0', systemVersion: '15.4.1' })).toBe('macOS 15.4.1 (Darwin 24.4.0)')
    expect(formatOsDisplay({ platform: 'darwin', osRelease: '24.4.0' })).toBe('macOS (Darwin 24.4.0)')

    expect(formatOsDisplay({ platform: 'win32', osRelease: '10.0.22631', osVersion: 'Windows 11 Pro' })).toBe('Windows 11 Pro (10.0.22631)')
    expect(formatOsDisplay({ platform: 'win32', osRelease: '10.0.22631', osVersion: 'Windows 11 (10.0.22631)' })).toBe('Windows 11 (10.0.22631)')
    expect(formatOsDisplay({ platform: 'win32', osRelease: '10.0.22631', systemVersion: '10.0.22631' })).toBe('Windows 10.0.22631')

    expect(formatOsDisplay({ platform: 'linux', osRelease: '6.8.0-45-generic', linuxPrettyName: 'Ubuntu 24.04.2 LTS' })).toBe(
      'Ubuntu 24.04.2 LTS (Linux 6.8.0-45-generic)',
    )
    expect(formatOsDisplay({ platform: 'linux', osRelease: '6.8.0-45-generic' })).toBe('Linux 6.8.0-45-generic')
  })

  it('formats architecture and CPU display strings', () => {
    expect(formatArchDisplay('arm64', false)).toBe('arm64')
    expect(formatArchDisplay('x64', true)).toBe('x64 (Rosetta)')

    expect(formatCpuDisplay([{ model: 'Apple   M3   Max ' }, { model: 'Apple M3 Max' }])).toBe('Apple M3 Max (2 cores)')
    expect(formatCpuDisplay([{ model: 'Intel(R) Core(TM) i9' }])).toBe('Intel(R) Core(TM) i9 (1 core)')
    expect(formatCpuDisplay([{}, {}])).toBe('2 cores')
    expect(formatCpuDisplay([])).toBe('Unknown')
  })

  it('extracts shell basename without exposing full home paths', () => {
    expect(detectShellName('darwin', { SHELL: '/bin/zsh' })).toBe('zsh')
    expect(detectShellName('linux', { SHELL: '/home/alice/.local/bin/fish' })).toBe('fish')
    expect(detectShellName('win32', { COMSPEC: 'C:\\WINDOWS\\system32\\cmd.exe' })).toBe('cmd.exe')
    expect(detectShellName('darwin', {})).toBeUndefined()
  })

  it('detects Linux desktop environments and display servers only on non-mac/non-windows platforms', () => {
    expect(detectLinuxDesktop('linux', { XDG_CURRENT_DESKTOP: 'GNOME', XDG_SESSION_TYPE: 'wayland' })).toBe('GNOME (wayland)')
    expect(detectLinuxDesktop('linux', { XDG_CURRENT_DESKTOP: 'KDE', WAYLAND_DISPLAY: 'wayland-0' })).toBe('KDE (wayland)')
    expect(detectLinuxDesktop('linux', { DISPLAY: ':0' })).toBe('x11')
    expect(detectLinuxDesktop('linux', {})).toBeUndefined()
    expect(detectLinuxDesktop('darwin', { XDG_CURRENT_DESKTOP: 'GNOME', XDG_SESSION_TYPE: 'wayland' })).toBeUndefined()
    expect(detectLinuxDesktop('win32', { XDG_CURRENT_DESKTOP: 'GNOME', XDG_SESSION_TYPE: 'wayland' })).toBeUndefined()
  })
})

describe('aboutInfo formatting and bug report helpers', () => {
  it('formats memory sizes cleanly', () => {
    expect(formatMemory(64 * 1024 ** 3)).toBe('64 GB')
    expect(formatMemory(15.5 * 1024 ** 3)).toBe('15.5 GB')
    expect(formatMemory(512 * 1024 ** 2)).toBe('512 MB')
    expect(formatMemory(0)).toBe('Unknown')
    expect(formatMemory(Number.NaN)).toBe('Unknown')
  })

  it('sanitizes home directories while respecting path boundaries', () => {
    expect(sanitizeHomePath('/Users/alice/bin/git', '/Users/alice')).toBe('~/bin/git')
    expect(sanitizeHomePath('/Users/alice/', '/Users/alice/')).toBe('~/')
    expect(sanitizeHomePath('/Users/alice', '/Users/alice')).toBe('~')
    expect(sanitizeHomePath('/Users/alice2/bin/git', '/Users/alice')).toBe('/Users/alice2/bin/git')
    expect(sanitizeHomePath('/usr/bin/git', '/Users/alice')).toBe('/usr/bin/git')
    expect(sanitizeHomePath('C:\\Users\\Alice\\AppData\\git.exe', 'C:\\Users\\alice')).toBe('~\\AppData\\git.exe')
    expect(sanitizeHomePath('C:\\Users\\Alice2\\git.exe', 'C:\\Users\\Alice')).toBe('C:\\Users\\Alice2\\git.exe')
  })

  it('builds structured sections and omits optional fields when absent', () => {
    const sections = buildAboutSections(
      sampleInfo({
        v8: '',
        locale: '',
        gitPath: '/Users/alice/homebrew/bin/git',
        system: {
          os: 'Ubuntu 24.04.2 LTS (Linux 6.8.0)',
          arch: 'x64',
          cpu: 'AMD Ryzen 9 (16 cores)',
          memoryBytes: 32 * 1024 ** 3,
        },
      }),
    )

    expect(sections.application.map((row) => row.label)).toEqual(['Version', 'Install', 'Git', 'Electron', 'Chromium', 'Node'])
    expect(sections.application.find((row) => row.label === 'Git')).toEqual({
      label: 'Git',
      value: 'git version 2.54.0 (/Users/alice/homebrew/bin/git)',
      copyValue: 'git version 2.54.0 (~/homebrew/bin/git)',
    })
    expect(sections.system.map((row) => row.label)).toEqual(['OS', 'Architecture', 'CPU', 'Memory'])
  })

  it('formats Markdown clipboard text with anonymized home paths and appearance context', () => {
    const info = sampleInfo({ gitPath: '/Users/alice/bin/git' })
    const text = formatAboutClipboardText(info, { theme: 'dark', zoom: 110 })

    expect(text).toBe(
      [
        '### Application',
        '- **Version:** 0.1.0 (e7a016f)',
        '- **Install:** macOS App',
        '- **Git:** git version 2.54.0 (~/bin/git)',
        '- **Electron:** 45.5.0',
        '- **Chromium:** 156.0.8078.109',
        '- **Node:** 24.22.3',
        '- **V8:** 13.6.0',
        '- **Locale:** en-US',
        '- **Appearance:** Dark · 110%',
        '',
        '### System',
        '- **OS:** macOS 15.4.1 (Darwin 24.4.0)',
        '- **Architecture:** arm64',
        '- **CPU:** Apple M3 Max (16 cores)',
        '- **Memory:** 64 GB',
        '- **Shell:** zsh',
      ].join('\n'),
    )
  })

  it('builds a pre-filled GitHub bug report URL matching the clipboard output', () => {
    const info = sampleInfo()
    const context = { theme: 'light' as const, zoom: 100 }
    const url = new URL(buildBugReportUrl(info, context))

    expect(`${url.origin}${url.pathname}`).toBe(`${OPENGIT_GITHUB_URL}/issues/new`)
    expect(url.searchParams.get('template')).toBe(OPENGIT_BUG_REPORT_TEMPLATE)
    expect(url.searchParams.get('system-info')).toBe(formatAboutClipboardText(info, context))
  })

  it('formats Git row clearly when Git is missing, invalid, unsupported, or errors', () => {
    const missing = buildAboutSections(
      sampleInfo({
        git: '',
        gitPath: '',
        gitStatus: { status: 'missing', path: '', version: '', minVersion: '2.31.0' },
      }),
    )
    expect(missing.application.find((row) => row.label === 'Git')).toEqual({
      label: 'Git',
      value: 'Not found',
      copyValue: 'Not found',
    })

    const invalidCustom = buildAboutSections(
      sampleInfo({
        git: '',
        gitPath: '',
        gitStatus: {
          status: 'invalid-custom-path',
          path: '',
          configuredPath: '/Users/alice/bad/git',
          version: '',
          minVersion: '2.31.0',
        },
      }),
    )
    expect(invalidCustom.application.find((row) => row.label === 'Git')).toEqual({
      label: 'Git',
      value: 'Not found (/Users/alice/bad/git)',
      copyValue: 'Not found (~/bad/git)',
    })

    const unsupported = buildAboutSections(
      sampleInfo({
        git: 'git version 2.25.1',
        gitPath: '/Users/alice/old/git',
        gitStatus: {
          status: 'unsupported-version',
          path: '/Users/alice/old/git',
          version: 'git version 2.25.1',
          parsedVersion: { major: 2, minor: 25, patch: 1 },
          minVersion: '2.31.0',
        },
      }),
    )
    expect(unsupported.application.find((row) => row.label === 'Git')).toEqual({
      label: 'Git',
      value: 'git version 2.25.1 (/Users/alice/old/git) (unsupported; requires >= 2.31.0)',
      copyValue: 'git version 2.25.1 (~/old/git) (unsupported; requires >= 2.31.0)',
    })

    const errored = buildAboutSections(
      sampleInfo({
        git: '',
        gitPath: '/Users/alice/broken/git',
        gitStatus: { status: 'error', path: '/Users/alice/broken/git', version: '', minVersion: '2.31.0' },
      }),
    )
    expect(errored.application.find((row) => row.label === 'Git')).toEqual({
      label: 'Git',
      value: 'Error (/Users/alice/broken/git)',
      copyValue: 'Error (~/broken/git)',
    })
  })
})

describe('GitHub bug report issue template', () => {
  it('requires system and application info from About opengit', () => {
    const templatePath = path.resolve(import.meta.dirname, '../../../.github/ISSUE_TEMPLATE/bug_report.yml')
    const content = readFileSync(templatePath, 'utf8')
    expect(content).toContain('id: system-info')
    expect(content).toContain('About opengit')
    expect(content).toContain('Copy to clipboard')
    expect(content).toMatch(/id:\s*system-info[\s\S]*?validations:\s*\n\s*required:\s*true/)
  })
})
