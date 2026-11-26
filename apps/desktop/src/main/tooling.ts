import { execFile, spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENTS } from '../shared/agents'
import type { AgentInfo, EditorInfo, TerminalInfo } from '../shared/types'

/**
 * GUI apps inherit a minimal PATH. These directories cover the usual install
 * locations of the tools opengit looks for.
 */
const COMMON_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.local/bin'),
  path.join(os.homedir(), 'bin'),
  path.join(os.homedir(), '.local/share/mise/shims'),
  path.join(os.homedir(), '.asdf/shims'),
  '/snap/bin',
  '/usr/bin',
  '/bin',
]

let searchPathPromise: Promise<string> | null = null

function augmentPath(base: string): string {
  const dirs = [...base.split(path.delimiter), ...COMMON_BIN_DIRS].filter(Boolean)
  return [...new Set(dirs)].join(path.delimiter)
}

/** Ask the login shell for its PATH, as a user's terminal would see it. */
function resolveShellPath(): Promise<string> {
  const shell = process.env.SHELL ?? '/bin/sh'
  return new Promise((resolve) => {
    execFile(
      shell,
      ['-ilc', 'printf "%s" "$PATH"'],
      { timeout: 4000, encoding: 'utf8', windowsHide: true },
      (error, stdout) => {
        const last = stdout.trim().split('\n').pop() ?? ''
        resolve(!error && last.includes(path.delimiter) ? last : '')
      },
    ).stdin?.end()
  })
}

/** PATH used to locate git, gh, terminals and editors. Resolved once. */
export function getSearchPath(): Promise<string> {
  if (!searchPathPromise) {
    searchPathPromise = resolveShellPath()
      .then(augmentPath)
      .catch(() => augmentPath(process.env.PATH ?? ''))
  }
  return searchPathPromise
}

/** Absolute path of an executable, or null when it is not installed. */
export async function findExecutable(name: string): Promise<string | null> {
  if (path.isAbsolute(name)) return (await isExecutable(name)) ? name : null
  for (const dir of (await getSearchPath()).split(path.delimiter)) {
    for (const candidate of process.platform === 'win32' ? [name, `${name}.exe`, `${name}.cmd`] : [name]) {
      const file = path.join(dir, candidate)
      if (await isExecutable(file)) return file
    }
  }
  return null
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function exists(file: string): Promise<boolean> {
  return fs
    .access(file)
    .then(() => true)
    .catch(() => false)
}

/** Start a program without keeping it attached to opengit. */
export function runDetached(command: string, args: string[], cwd: string): void {
  // Windows wrappers such as `code.cmd` only run through a shell.
  const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
  const child = spawn(command, shell ? args.map((arg) => `"${arg.replaceAll('"', '\\"')}"`) : args, {
    cwd,
    detached: true,
    stdio: 'ignore',
    shell,
  })
  child.on('error', () => undefined)
  child.unref()
}

/** The coding agents that can be started in the terminal, and which of them are installed. */
export async function listAgents(): Promise<AgentInfo[]> {
  return Promise.all(
    AGENTS.map(async (agent) => ({ id: agent.id, name: agent.name, available: (await findExecutable(agent.command)) !== null })),
  )
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

export interface GitInfo {
  path: string
  version: string
}

/** Locate the git executable to use, preferring an explicit setting over what is on PATH. */
export async function detectGit(preferred: string): Promise<GitInfo> {
  process.env.PATH = await getSearchPath()
  const found = preferred
    ? ((await findExecutable(preferred)) ?? (await findExecutable('git')))
    : await findExecutable('git')
  const bin = found ?? 'git'
  return { path: bin, version: await gitVersion(bin) }
}

function gitVersion(bin: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true }, (error, stdout) =>
      resolve(error ? '' : stdout.trim()),
    ).stdin?.end()
  })
}

// ---------------------------------------------------------------------------
// Terminals
// ---------------------------------------------------------------------------

const MAC_TERMINALS: { id: string; name: string; app: string }[] = [
  { id: 'terminal', name: 'Terminal', app: 'Terminal' },
  { id: 'iterm', name: 'iTerm2', app: 'iTerm' },
  { id: 'warp', name: 'Warp', app: 'Warp' },
  { id: 'ghostty', name: 'Ghostty', app: 'Ghostty' },
]

const LINUX_TERMINALS: { id: string; name: string; command: string; args: (cwd: string) => string[] }[] = [
  { id: 'gnome-terminal', name: 'GNOME Terminal', command: 'gnome-terminal', args: (cwd) => ['--working-directory', cwd] },
  { id: 'konsole', name: 'Konsole', command: 'konsole', args: (cwd) => ['--workdir', cwd] },
  { id: 'xfce4-terminal', name: 'Xfce Terminal', command: 'xfce4-terminal', args: (cwd) => ['--working-directory', cwd] },
  { id: 'xterm', name: 'xterm', command: 'xterm', args: () => [] },
]

async function macAppExists(app: string): Promise<boolean> {
  const candidates = [
    `/Applications/${app}.app`,
    path.join(os.homedir(), 'Applications', `${app}.app`),
    `/System/Applications/Utilities/${app}.app`,
  ]
  for (const candidate of candidates) {
    if (await exists(candidate)) return true
  }
  return false
}

export async function listTerminals(): Promise<TerminalInfo[]> {
  const terminals: TerminalInfo[] = [{ id: '', name: 'System default', available: true }]
  if (process.platform === 'darwin') {
    for (const terminal of MAC_TERMINALS) {
      terminals.push({ id: terminal.id, name: terminal.name, available: await macAppExists(terminal.app) })
    }
  } else if (process.platform === 'win32') {
    terminals.push({ id: 'powershell', name: 'PowerShell', available: true })
    terminals.push({ id: 'cmd', name: 'Command Prompt', available: true })
  } else {
    for (const terminal of LINUX_TERMINALS) {
      terminals.push({ id: terminal.id, name: terminal.name, available: (await findExecutable(terminal.command)) !== null })
    }
  }
  return terminals
}

/** Open a terminal emulator with `cwd` as its working directory. */
export async function openTerminal(cwd: string, terminalId: string): Promise<void> {
  if (process.platform === 'darwin') {
    const app = MAC_TERMINALS.find((terminal) => terminal.id === terminalId)?.app ?? 'Terminal'
    if (app === 'Terminal' || app === 'Warp' || app === 'Ghostty') {
      runDetached('open', ['-a', app, cwd], cwd)
      return
    }
    // iTerm2 needs a script to open a window in a directory.
    const script = `tell application "${app}"
  activate
  create window with default profile
  tell first session of current window
    write text "cd " & quoted form of "${cwd.replaceAll('"', '\\"')}"
  end tell
end tell`
    runDetached('osascript', ['-e', script], cwd)
    return
  }
  if (process.platform === 'win32') {
    if (terminalId === 'powershell') {
      const powershell = (await findExecutable('pwsh.exe')) ?? 'powershell.exe'
      runDetached(powershell, ['-NoExit', '-Command', 'Set-Location', cwd], cwd)
    } else {
      runDetached('cmd.exe', ['/k', `cd /d "${cwd}"`], cwd)
    }
    return
  }
  const linux = LINUX_TERMINALS.find((terminal) => terminal.id === terminalId) ?? LINUX_TERMINALS[0]
  const command = (await findExecutable(linux.command)) ?? 'xterm'
  runDetached(command, linux.args(cwd), cwd)
}

// ---------------------------------------------------------------------------
// Editors
// ---------------------------------------------------------------------------

interface EditorDef {
  id: string
  name: string
  command: string
  /** Arguments that open `file` at `line`, or the directory when `file` is undefined. */
  args: (file: string | undefined, line: number | undefined) => string[]
}

const EDITORS: EditorDef[] = [
  { id: 'vscode', name: 'Visual Studio Code', command: 'code', args: fileArgs('-g', ':1') },
  { id: 'cursor', name: 'Cursor', command: 'cursor', args: fileArgs('-g', ':1') },
  { id: 'windsurf', name: 'Windsurf', command: 'windsurf', args: fileArgs('-g', ':1') },
  { id: 'zed', name: 'Zed', command: 'zed', args: fileArgs('', '') },
  { id: 'sublime', name: 'Sublime Text', command: 'subl', args: fileArgs('', '') },
  { id: 'webstorm', name: 'WebStorm', command: 'webstorm', args: lineArgs },
  { id: 'idea', name: 'IntelliJ IDEA', command: 'idea', args: lineArgs },
]

/** Jump flag is `-g` for VS Code style editors; JetBrains editors take `--line`. */
function fileArgs(flag: string, columnSuffix: string): EditorDef['args'] {
  return (file, line) => {
    if (!file) return ['.']
    if (!line) return [file]
    return [...(flag ? [flag] : []), `${file}:${line}${columnSuffix}`]
  }
}

function lineArgs(file: string | undefined, line: number | undefined): string[] {
  return file ? (line ? ['--line', String(line), file] : [file]) : ['.']
}

export async function listEditors(): Promise<EditorInfo[]> {
  const editors: EditorInfo[] = [{ id: '', name: 'System default', available: true }]
  for (const editor of EDITORS) {
    editors.push({ id: editor.id, name: editor.name, available: (await findExecutable(editor.command)) !== null })
  }
  return editors
}

/** Open a file (optionally at a line), or the repository root, in an editor. */
export async function openInEditor(cwd: string, filePath: string | undefined, editorId: string, line?: number): Promise<void> {
  const editor = EDITORS.find((candidate) => candidate.id === editorId)
  if (!editor) throw new Error(`Unknown editor: ${editorId}`)
  const command = await findExecutable(editor.command)
  if (!command) throw new Error(`${editor.name} was not found on PATH`)
  const file = filePath ? path.resolve(cwd, filePath) : undefined
  runDetached(command, editor.args(file, line), cwd)
}
