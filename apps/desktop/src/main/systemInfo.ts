import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SystemInfo } from '../shared/types'

const WINDOWS_UNINSTALLER_FILENAME = 'Uninstall opengit.exe'

let cachedLinuxPrettyName: Promise<string | undefined> | null = null

export interface InstallKindInput {
  isPackaged: boolean
  isLocalBuild?: boolean
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  execPath: string
  fileExists: (filePath: string) => boolean
}

/** Identify how this copy of opengit was packaged or launched. */
export function detectInstallKind(input: InstallKindInput): string {
  if (!input.isPackaged) return 'Development'
  if (input.platform === 'darwin') return input.isLocalBuild ? 'macOS App (Local)' : 'macOS App'
  if (input.platform === 'win32') {
    const uninstaller = path.win32.join(path.win32.dirname(input.execPath), WINDOWS_UNINSTALLER_FILENAME)
    return input.fileExists(uninstaller) ? 'Windows Installer (NSIS)' : 'Windows Portable'
  }
  if (Boolean(input.env.FLATPAK_ID) || input.fileExists('/.flatpak-info')) return 'Flatpak'
  if (Boolean(input.env.APPIMAGE)) return 'AppImage'
  if (Boolean(input.env.SNAP)) return 'Snap'
  return 'Linux Package'
}

function unquoteOsReleaseValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const quote = trimmed[0]
    if ((quote === '"' || quote === "'") && trimmed[trimmed.length - 1] === quote) {
      const inner = trimmed.slice(1, -1)
      return quote === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner
    }
  }
  return trimmed
}

/** Extract a distribution display name from `/etc/os-release` contents. */
export function parseOsReleasePrettyName(content: string): string | undefined {
  let prettyName = ''
  let name = ''
  let versionId = ''

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = unquoteOsReleaseValue(trimmed.slice(eq + 1))
    if (key === 'PRETTY_NAME' && value) prettyName = value
    else if (key === 'NAME' && value) name = value
    else if (key === 'VERSION_ID' && value) versionId = value
  }

  if (prettyName) return prettyName
  const combined = [name, versionId].filter(Boolean).join(' ').trim()
  return combined || undefined
}

export interface FormatOsInput {
  platform: NodeJS.Platform
  osRelease: string
  osVersion?: string
  systemVersion?: string
  linuxPrettyName?: string
}

/** Format a human-readable OS name and kernel/build version. */
export function formatOsDisplay(input: FormatOsInput): string {
  const release = input.osRelease.trim()
  const osVersion = input.osVersion?.trim() ?? ''
  const systemVersion = input.systemVersion?.trim() ?? ''

  if (input.platform === 'darwin') {
    if (systemVersion) return release ? `macOS ${systemVersion} (Darwin ${release})` : `macOS ${systemVersion}`
    return release ? `macOS (Darwin ${release})` : 'macOS'
  }

  if (input.platform === 'win32') {
    if (/^windows\b/i.test(osVersion)) {
      if (!release || osVersion.includes(release)) return osVersion
      return `${osVersion} (${release})`
    }
    return ['Windows', systemVersion || release].filter(Boolean).join(' ').trim()
  }

  if (input.linuxPrettyName?.trim()) {
    const pretty = input.linuxPrettyName.trim()
    return release ? `${pretty} (Linux ${release})` : pretty
  }
  return release ? `Linux ${release}` : 'Linux'
}

/** Format the CPU architecture, noting Rosetta translation when active. */
export function formatArchDisplay(arch: string, runningUnderRosetta: boolean): string {
  return runningUnderRosetta ? `${arch} (Rosetta)` : arch
}

/** Format CPU model and logical core count from `os.cpus()`. */
export function formatCpuDisplay(cpus: readonly { model?: string }[]): string {
  const count = cpus.length
  const model = (cpus[0]?.model ?? '').replace(/\s+/g, ' ').trim()
  const coresLabel = `${count} ${count === 1 ? 'core' : 'cores'}`
  if (model && count > 0) return `${model} (${coresLabel})`
  if (model) return model
  if (count > 0) return coresLabel
  return 'Unknown'
}

/** Return only the basename of the default shell executable so user paths are never exposed. */
export function detectShellName(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  const raw = platform === 'win32' ? env.COMSPEC : env.SHELL
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const base = (platform === 'win32' ? path.win32.basename(trimmed) : path.posix.basename(trimmed)).trim()
  return base || undefined
}

/** Detect the desktop environment and display server on Linux/BSD systems. */
export function detectLinuxDesktop(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform === 'darwin' || platform === 'win32') return undefined
  const desktop = env.XDG_CURRENT_DESKTOP?.trim() || ''
  const session = env.XDG_SESSION_TYPE?.trim() || (env.WAYLAND_DISPLAY ? 'wayland' : env.DISPLAY ? 'x11' : '')
  if (desktop && session) return `${desktop} (${session})`
  return desktop || session || undefined
}

async function readLinuxPrettyName(): Promise<string | undefined> {
  if (!cachedLinuxPrettyName) {
    cachedLinuxPrettyName = (async () => {
      for (const filePath of ['/etc/os-release', '/usr/lib/os-release']) {
        try {
          const content = await fs.readFile(filePath, 'utf8')
          const parsed = parseOsReleasePrettyName(content)
          if (parsed) return parsed
        } catch {
          // Try the fallback os-release location or fall back to kernel version.
        }
      }
      return undefined
    })()
  }
  return cachedLinuxPrettyName
}

export interface CollectSystemInfoOptions {
  runningUnderRosetta?: boolean
  systemVersion?: string
}

/** Collect host OS, architecture, CPU, memory, and shell/desktop info for diagnostics. */
export async function collectSystemInfo(options: CollectSystemInfoOptions = {}): Promise<SystemInfo> {
  const platform = process.platform
  const linuxPrettyName = platform !== 'darwin' && platform !== 'win32' ? await readLinuxPrettyName() : undefined
  const osVersion = typeof os.version === 'function' ? os.version() : ''
  const shell = detectShellName(platform, process.env)
  const desktop = detectLinuxDesktop(platform, process.env)

  return {
    os: formatOsDisplay({
      platform,
      osRelease: os.release(),
      osVersion,
      systemVersion: options.systemVersion,
      linuxPrettyName,
    }),
    arch: formatArchDisplay(process.arch, Boolean(options.runningUnderRosetta)),
    cpu: formatCpuDisplay(os.cpus()),
    memoryBytes: os.totalmem(),
    ...(shell ? { shell } : {}),
    ...(desktop ? { desktop } : {}),
  }
}
