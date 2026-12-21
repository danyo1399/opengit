import type { AppInfo } from './types'

export const OPENGIT_GITHUB_URL = 'https://github.com/danyo1399/opengit'
export const OPENGIT_RELEASES_URL = `${OPENGIT_GITHUB_URL}/releases/latest`
export const OPENGIT_BUG_REPORT_TEMPLATE = 'bug_report.yml'

export interface AboutRow {
  label: string
  value: string
  /** Optional sanitized text used when copying or pre-filling bug reports. */
  copyValue?: string
}

export interface AboutSections {
  application: AboutRow[]
  system: AboutRow[]
}

export interface AboutContext {
  theme?: 'dark' | 'light'
  zoom?: number
}

/** Format byte counts as MB or GB for display. */
export function formatMemory(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'Unknown'
  const gib = 1024 ** 3
  if (bytes < gib) return `${Math.round(bytes / 1024 ** 2)} MB`
  const gb = bytes / gib
  return Math.abs(gb - Math.round(gb)) < 0.05 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`
}

/** Replace a leading user home directory prefix with `~` while respecting path boundaries. */
export function sanitizeHomePath(value: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/[\\/]+$/, '')
  if (!trimmedHome || !value) return value

  const usesBackslash = trimmedHome.includes('\\')
  const normalizedValue = usesBackslash ? value.toLowerCase() : value
  const normalizedHome = usesBackslash ? trimmedHome.toLowerCase() : trimmedHome

  if (normalizedValue === normalizedHome) return '~'
  if (normalizedValue.startsWith(normalizedHome)) {
    const nextChar = value[trimmedHome.length]
    if (nextChar === '/' || nextChar === '\\') {
      return `~${value.slice(trimmedHome.length)}`
    }
  }
  return value
}

function formatAboutGit(info: AppInfo): { gitDisplay: string; gitCopy: string } {
  const gs = info.gitStatus
  if (gs.status === 'missing') {
    return { gitDisplay: 'Not found', gitCopy: 'Not found' }
  }
  if (gs.status === 'invalid-custom-path') {
    if (gs.configuredPath) {
      const sanitized = sanitizeHomePath(gs.configuredPath, info.homeDir)
      return { gitDisplay: `Not found (${gs.configuredPath})`, gitCopy: `Not found (${sanitized})` }
    }
    return { gitDisplay: 'Not found', gitCopy: 'Not found' }
  }
  if (gs.status === 'unsupported-version') {
    const base = info.gitPath ? `${info.git} (${info.gitPath})` : info.git
    const sanitizedPath = info.gitPath ? sanitizeHomePath(info.gitPath, info.homeDir) : ''
    const baseCopy = sanitizedPath ? `${info.git} (${sanitizedPath})` : info.git
    const suffix = ` (unsupported; requires >= ${gs.minVersion})`
    return { gitDisplay: `${base}${suffix}`, gitCopy: `${baseCopy}${suffix}` }
  }
  if (gs.status === 'error') {
    if (info.gitPath) {
      const sanitizedPath = sanitizeHomePath(info.gitPath, info.homeDir)
      return { gitDisplay: `Error (${info.gitPath})`, gitCopy: `Error (${sanitizedPath})` }
    }
    return { gitDisplay: 'Error', gitCopy: 'Error' }
  }
  if (!info.git && !info.gitPath) {
    return { gitDisplay: 'Not found', gitCopy: 'Not found' }
  }
  const gitDisplay = info.gitPath ? `${info.git} (${info.gitPath})` : info.git
  const sanitizedGitPath = info.gitPath ? sanitizeHomePath(info.gitPath, info.homeDir) : ''
  const gitCopy = sanitizedGitPath ? `${info.git} (${sanitizedGitPath})` : info.git
  return { gitDisplay, gitCopy }
}

/** Build structured Application and System rows for the About UI and clipboard export. */
export function buildAboutSections(info: AppInfo, context?: AboutContext): AboutSections {
  const { gitDisplay, gitCopy } = formatAboutGit(info)

  const appearanceParts: string[] = []
  if (context?.theme) {
    appearanceParts.push(context.theme === 'dark' ? 'Dark' : 'Light')
  }
  if (context?.zoom !== undefined) {
    appearanceParts.push(`${context.zoom}%`)
  }
  const appearance = appearanceParts.join(' · ')

  const application: AboutRow[] = [
    { label: 'Version', value: info.version },
    { label: 'Install', value: info.installKind },
    { label: 'Git', value: gitDisplay, copyValue: gitCopy },
    { label: 'Electron', value: info.electron },
    { label: 'Chromium', value: info.chrome },
    { label: 'Node', value: info.node },
  ]
  if (info.v8) application.push({ label: 'V8', value: info.v8 })
  if (info.locale) application.push({ label: 'Locale', value: info.locale })
  if (appearance) application.push({ label: 'Appearance', value: appearance })

  const system: AboutRow[] = [
    { label: 'OS', value: info.system.os },
    { label: 'Architecture', value: info.system.arch },
    { label: 'CPU', value: info.system.cpu },
    { label: 'Memory', value: formatMemory(info.system.memoryBytes) },
  ]
  if (info.system.shell) system.push({ label: 'Shell', value: info.system.shell })
  if (info.system.desktop) system.push({ label: 'Desktop', value: info.system.desktop })

  return { application, system }
}

/** Format Application and System rows as Markdown suitable for GitHub bug reports. */
export function formatAboutClipboardText(info: AppInfo, context?: AboutContext): string {
  const { application, system } = buildAboutSections(info, context)
  const formatGroup = (heading: string, rows: AboutRow[]) =>
    [`### ${heading}`, ...rows.map((row) => `- **${row.label}:** ${row.copyValue ?? row.value}`)].join('\n')

  return `${formatGroup('Application', application)}\n\n${formatGroup('System', system)}`
}

/** Build the pre-filled GitHub issue URL targeting the bug report form. */
export function buildBugReportUrl(info: AppInfo, context?: AboutContext): string {
  const url = new URL(`${OPENGIT_GITHUB_URL}/issues/new`)
  url.searchParams.set('template', OPENGIT_BUG_REPORT_TEMPLATE)
  url.searchParams.set('system-info', formatAboutClipboardText(info, context))
  return url.toString()
}
