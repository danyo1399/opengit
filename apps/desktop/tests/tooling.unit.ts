import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_VERSION_CACHE_TTL_MS,
  appleScriptString,
  buildPosixLaunchScript,
  buildWindowsLaunchScript,
  clearAntigravityVersionCache,
  compareGitVersion,
  detectGit,
  isSupportedGitVersion,
  listAgents,
  listEditors,
  listTerminals,
  parseGitVersion,
  probeAntigravityVersion,
  resolveEditorLaunch,
  resolveTerminalLaunch,
  winBatchCommandLine,
  type AntigravityVersionProbeResult,
  type GitVersionProbeResult,
  type ToolingEnv,
} from '../src/main/tooling'
import { describeGitStatus, gitInstallGuidance } from '../src/shared/gitStatus'
import { renderCustomTerminalArgs, splitCommandArgs } from '../src/shared/terminals'

function fakeEnv(
  platform: NodeJS.Platform,
  options: {
    env?: NodeJS.ProcessEnv
    homeDir?: string
    searchPath?: string
    onSearchPath?: (options?: { refresh?: boolean }) => void
    files?: readonly string[]
    executables?: readonly string[]
    dirs?: readonly string[]
    dirEntries?: Record<string, string[]>
    execGitVersion?: (bin: string) => Promise<GitVersionProbeResult>
    execAntigravityVersion?: (bin: string) => Promise<AntigravityVersionProbeResult>
    statFile?: (filePath: string) => Promise<{ mtimeMs: number; size: number } | null>
    hasMacXcodeClt?: () => Promise<boolean>
  } = {},
): ToolingEnv {
  const files = new Set(options.files ?? [])
  const executables = new Set(options.executables ?? [])
  const dirs = new Set(options.dirs ?? [])
  const dirEntries = options.dirEntries ?? {}
  return {
    platform,
    env: options.env ?? {},
    homeDir: options.homeDir ?? (platform === 'win32' ? 'C:\\Users\\ada' : '/home/ada'),
    searchPath: async (opts) => {
      options.onSearchPath?.(opts)
      return options.searchPath ?? ''
    },
    isFile: async (p) => files.has(p) || executables.has(p),
    isExecutable: async (p) => executables.has(p),
    exists: async (p) => files.has(p) || executables.has(p) || dirs.has(p),
    readDir: async (p) => dirEntries[p] ?? [],
    ...(options.statFile ? { statFile: options.statFile } : {}),
    ...(options.execGitVersion ? { execGitVersion: options.execGitVersion } : {}),
    ...(options.execAntigravityVersion ? { execAntigravityVersion: options.execAntigravityVersion } : {}),
    ...(options.hasMacXcodeClt ? { hasMacXcodeClt: options.hasMacXcodeClt } : {}),
  }
}

describe('tooling IDE detection and launching', () => {
  describe('macOS (darwin)', () => {
    it('prefers a CLI binary on PATH when present', async () => {
      const env = fakeEnv('darwin', {
        homeDir: '/Users/ada',
        searchPath: '/opt/homebrew/bin:/usr/local/bin',
        executables: ['/opt/homebrew/bin/code'],
        dirs: ['/Applications/Visual Studio Code.app'],
      })
      expect(await resolveEditorLaunch('vscode', '/repo/demo', undefined, undefined, env)).toEqual({
        command: '/opt/homebrew/bin/code',
        args: ['/repo/demo'],
      })
    })

    it('detects macOS .app bundles and uses bundled CLI when available', async () => {
      const env = fakeEnv('darwin', {
        homeDir: '/Users/ada',
        dirs: ['/Applications/Visual Studio Code.app', '/Users/ada/Applications/Cursor.app'],
        executables: [
          '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
          '/Users/ada/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
        ],
      })
      expect(await resolveEditorLaunch('vscode', '/repo/demo', undefined, undefined, env)).toEqual({
        command: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
        args: ['/repo/demo'],
      })
      expect(await resolveEditorLaunch('cursor', '/repo/demo', 'src/index.ts', 12, env)).toEqual({
        command: '/Users/ada/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
        args: ['-g', '/repo/demo/src/index.ts:12:1'],
      })
    })

    it('falls back to `open -a` for .app bundles without bundled CLI (Xcode, Android Studio, JetBrains Toolbox)', async () => {
      const env = fakeEnv('darwin', {
        homeDir: '/Users/ada',
        dirs: [
          '/Applications/Xcode.app',
          '/Applications/Android Studio.app',
          '/Users/ada/Applications/JetBrains Toolbox/WebStorm.app',
        ],
      })
      expect(await resolveEditorLaunch('xcode', '/repo/ios', undefined, undefined, env)).toEqual({
        command: 'open',
        args: ['-a', '/Applications/Xcode.app', '/repo/ios'],
      })
      expect(await resolveEditorLaunch('android-studio', '/repo/app', undefined, undefined, env)).toEqual({
        command: 'open',
        args: ['-a', '/Applications/Android Studio.app', '/repo/app'],
      })
      expect(await resolveEditorLaunch('webstorm', '/repo/web', undefined, undefined, env)).toEqual({
        command: 'open',
        args: ['-a', '/Users/ada/Applications/JetBrains Toolbox/WebStorm.app', '/repo/web'],
      })
    })

    it('does not falsely detect Xcode from `/usr/bin/xed` alone and filters out Windows-only IDEs', async () => {
      const env = fakeEnv('darwin', {
        searchPath: '/usr/bin:/bin',
        executables: ['/usr/bin/xed'],
      })
      const editors = await listEditors(env)
      expect(editors.find((e) => e.id === 'xcode')?.available).toBe(false)
      expect(editors.find((e) => e.id === 'visual-studio')).toBeUndefined()
    })
  })

  describe('Windows (win32)', () => {
    it('detects .cmd/.bat/.exe commands on PATH and formats batch command lines safely', async () => {
      const env = fakeEnv('win32', {
        env: { LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
        searchPath: 'C:\\Windows\\System32;C:\\Users\\ada\\AppData\\Local\\Programs\\Microsoft VS Code\\bin',
        files: ['C:\\Users\\ada\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd'],
      })
      const launch = await resolveEditorLaunch('vscode', 'C:\\work\\my repo', undefined, undefined, env)
      expect(launch).toEqual({
        command: 'C:\\Users\\ada\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd',
        args: ['C:\\work\\my repo'],
      })
      expect(winBatchCommandLine('C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd', ['C:\\work\\my repo'])).toBe(
        '""C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd" "C:\\work\\my repo""',
      )
    })

    it('detects standard Windows install paths, newest versioned JetBrains installs, and Visual Studio', async () => {
      const env = fakeEnv('win32', {
        env: {
          LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local',
          ProgramFiles: 'C:\\Program Files',
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
        },
        files: [
          'C:\\Users\\ada\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin\\cursor.cmd',
          'C:\\Users\\ada\\AppData\\Local\\Programs\\WebStorm\\bin\\webstorm64.exe',
          'C:\\Program Files\\JetBrains\\IntelliJ IDEA 2024.1\\bin\\idea64.exe',
          'C:\\Program Files\\JetBrains\\IntelliJ IDEA 2025.2\\bin\\idea64.exe',
          'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\Common7\\IDE\\devenv.exe',
        ],
        dirEntries: {
          'C:\\Program Files\\JetBrains': ['IntelliJ IDEA 2024.1', 'IntelliJ IDEA 2025.2'],
        },
      })
      expect(await resolveEditorLaunch('cursor', 'C:\\repo', undefined, undefined, env)).toEqual({
        command: 'C:\\Users\\ada\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin\\cursor.cmd',
        args: ['C:\\repo'],
      })
      expect(await resolveEditorLaunch('webstorm', 'C:\\repo', 'src\\app.ts', 7, env)).toEqual({
        command: 'C:\\Users\\ada\\AppData\\Local\\Programs\\WebStorm\\bin\\webstorm64.exe',
        args: ['--line', '7', 'C:\\repo\\src\\app.ts'],
      })
      expect(await resolveEditorLaunch('idea', 'C:\\repo', undefined, undefined, env)).toEqual({
        command: 'C:\\Program Files\\JetBrains\\IntelliJ IDEA 2025.2\\bin\\idea64.exe',
        args: ['C:\\repo'],
      })
      expect(await resolveEditorLaunch('visual-studio', 'C:\\repo', undefined, undefined, env)).toEqual({
        command: 'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\Common7\\IDE\\devenv.exe',
        args: ['C:\\repo'],
      })

      const editors = await listEditors(env)
      expect(editors.find((e) => e.id === 'visual-studio')?.available).toBe(true)
      expect(editors.find((e) => e.id === 'xcode')).toBeUndefined()
    })
  })

  describe('Linux', () => {
    it('detects PATH executables, /opt and /usr/share binaries, and Flatpak apps', async () => {
      const env = fakeEnv('linux', {
        homeDir: '/home/ada',
        searchPath: '/usr/bin:/home/ada/.local/bin',
        executables: [
          '/usr/bin/flatpak',
          '/home/ada/.local/bin/zeditor',
          '/opt/cursor/cursor',
        ],
        dirs: ['/var/lib/flatpak/app/com.visualstudio.code'],
      })
      expect(await resolveEditorLaunch('zed', '/home/ada/repo', 'main.rs', 42, env)).toEqual({
        command: '/home/ada/.local/bin/zeditor',
        args: ['/home/ada/repo/main.rs:42'],
      })
      expect(await resolveEditorLaunch('cursor', '/home/ada/repo', undefined, undefined, env)).toEqual({
        command: '/opt/cursor/cursor',
        args: ['/home/ada/repo'],
      })
      expect(await resolveEditorLaunch('vscode', '/home/ada/repo', undefined, undefined, env)).toEqual({
        command: '/usr/bin/flatpak',
        args: ['run', 'com.visualstudio.code', '/home/ada/repo'],
      })

      const editors = await listEditors(env)
      expect(editors.find((e) => e.id === 'xcode')).toBeUndefined()
      expect(editors.find((e) => e.id === 'visual-studio')).toBeUndefined()
    })

    it('ignores Flatpak directories when the flatpak binary is missing', async () => {
      const env = fakeEnv('linux', {
        homeDir: '/home/ada',
        dirs: ['/home/ada/.local/share/flatpak/app/com.visualstudio.code'],
      })
      expect(await resolveEditorLaunch('vscode', '/home/ada/repo', undefined, undefined, env)).toBeNull()
    })
  })
})

describe('tooling terminal detection and launching', () => {
  describe('macOS (darwin)', () => {
    it('detects macOS terminals including Kitty, iTerm2, Ghostty, Warp, Alacritty, WezTerm, Rio, and Tabby', async () => {
      const env = fakeEnv('darwin', {
        homeDir: '/Users/ada',
        searchPath: '/opt/homebrew/bin',
        executables: ['/opt/homebrew/bin/kitty'],
        dirs: [
          '/System/Applications/Utilities/Terminal.app',
          '/Applications/iTerm.app',
          '/Applications/Ghostty.app',
          '/Applications/Warp.app',
          '/Users/ada/Applications/Alacritty.app',
        ],
      })
      const terminals = await listTerminals(env)
      const byId = Object.fromEntries(terminals.map((t) => [t.id, t.available]))
      expect(byId['']).toBe(true)
      expect(byId['terminal']).toBe(true)
      expect(byId['iterm']).toBe(true)
      expect(byId['kitty']).toBe(true)
      expect(byId['ghostty']).toBe(true)
      expect(byId['warp']).toBe(true)
      expect(byId['alacritty']).toBe(true)
      expect(byId['wezterm']).toBe(false)
      expect(byId['wt']).toBeUndefined()
    })

    it('resolves plain and command launches for macOS terminals', async () => {
      const env = fakeEnv('darwin', {
        homeDir: '/Users/ada',
        searchPath: '/opt/homebrew/bin',
        executables: [
          '/opt/homebrew/bin/kitty',
          '/Applications/WezTerm.app/Contents/MacOS/wezterm',
        ],
        dirs: [
          '/System/Applications/Utilities/Terminal.app',
          '/Applications/iTerm.app',
          '/Applications/Ghostty.app',
          '/Applications/Warp.app',
          '/Applications/Alacritty.app',
          '/Applications/WezTerm.app',
          '/Applications/Rio.app',
        ],
      })

      expect(await resolveTerminalLaunch('terminal', '/repo/my app', undefined, env)).toEqual({
        command: 'open',
        args: ['-a', '/System/Applications/Utilities/Terminal.app/'.slice(0, -1), '/repo/my app'],
      })
      const termCmd = await resolveTerminalLaunch('terminal', '/repo/my app', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)
      expect(termCmd?.command).toBe('osascript')
      expect(termCmd?.args[1]).toContain('tell application "Terminal"')
      expect(termCmd?.args[1]).toContain('sh ')
      expect(termCmd?.args[1]).toContain('/tmp/s.sh')

      const itermPlain = await resolveTerminalLaunch('iterm', '/repo/demo', undefined, env)
      expect(itermPlain?.command).toBe('osascript')
      expect(itermPlain?.args[1]).toContain('tell application "iTerm"')
      expect(itermPlain?.args[1]).toContain('tell current session of current window')

      const itermCmd = await resolveTerminalLaunch('iterm', '/repo/demo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)
      expect(itermCmd?.command).toBe('osascript')
      expect(itermCmd?.args[1]).toContain('; sh ')

      expect(await resolveTerminalLaunch('kitty', '/repo/demo', undefined, env)).toEqual({
        command: '/opt/homebrew/bin/kitty',
        args: ['--directory', '/repo/demo'],
      })
      expect(await resolveTerminalLaunch('kitty', '/repo/demo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: '/opt/homebrew/bin/kitty',
        args: ['--directory', '/repo/demo', '/tmp/s.sh'],
      })

      expect(await resolveTerminalLaunch('ghostty', '/repo/demo', undefined, env)).toEqual({
        command: 'open',
        args: ['-a', '/Applications/Ghostty.app', '/repo/demo'],
      })
      expect(await resolveTerminalLaunch('ghostty', '/repo/demo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: 'open',
        args: ['-na', '/Applications/Ghostty.app', '--args', '--working-directory=/repo/demo', '-e', '/tmp/s.sh'],
      })

      expect(await resolveTerminalLaunch('warp', '/repo/demo', undefined, env)).toEqual({
        command: 'open',
        args: ['-a', '/Applications/Warp.app', '/repo/demo'],
      })
      expect(await resolveTerminalLaunch('warp', '/repo/demo', { command: 'claude', scriptPath: '/tmp/s.sh', warpLaunchName: 'opengit-1' }, env)).toEqual({
        command: 'open',
        args: ['warp://launch/opengit-1'],
      })

      expect(await resolveTerminalLaunch('wezterm', '/repo/demo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: '/Applications/WezTerm.app/Contents/MacOS/wezterm',
        args: ['start', '--cwd', '/repo/demo', '--', '/tmp/s.sh'],
      })

      expect(await resolveTerminalLaunch('rio', '/repo/demo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: 'open',
        args: ['-na', '/Applications/Rio.app', '--args', '--working-dir', '/repo/demo', '-e', '/tmp/s.sh'],
      })
    })
  })

  describe('Windows (win32)', () => {
    it('prefers Windows Terminal as system default and detects PowerShell, cmd, Git Bash, Alacritty, and WezTerm', async () => {
      const env = fakeEnv('win32', {
        env: {
          LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local',
          ProgramFiles: 'C:\\Program Files',
        },
        searchPath: 'C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7',
        files: [
          'C:\\Users\\ada\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
          'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
          'C:\\Program Files\\Git\\git-bash.exe',
          'C:\\Program Files\\Alacritty\\alacritty.exe',
        ],
      })
      const terminals = await listTerminals(env)
      const byId = Object.fromEntries(terminals.map((t) => [t.id, t.available]))
      expect(byId['wt']).toBe(true)
      expect(byId['powershell']).toBe(true)
      expect(byId['cmd']).toBe(true)
      expect(byId['git-bash']).toBe(true)
      expect(byId['alacritty']).toBe(true)
      expect(byId['kitty']).toBeUndefined()

      expect(await resolveTerminalLaunch('', 'C:\\work\\repo', undefined, env)).toEqual({
        command: 'C:\\Users\\ada\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
        args: ['-d', 'C:\\work\\repo'],
      })
      expect(
        await resolveTerminalLaunch('wt', 'C:\\work\\repo', { command: 'claude', scriptPath: 'C:\\tmp\\s.ps1' }, env),
      ).toEqual({
        command: 'C:\\Users\\ada\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
        args: ['-d', 'C:\\work\\repo', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\tmp\\s.ps1'],
      })
      expect(
        await resolveTerminalLaunch('git-bash', 'C:\\work\\repo', { command: 'claude', scriptPath: 'C:\\tmp\\s.sh' }, env),
      ).toEqual({
        command: 'C:\\Program Files\\Git\\git-bash.exe',
        args: ['--cd=C:\\work\\repo', '-c', "sh 'C:/tmp/s.sh'; exec bash"],
      })
    })
  })

  describe('Linux', () => {
    it('respects $TERMINAL for system default and detects modern Linux terminals', async () => {
      const env = fakeEnv('linux', {
        homeDir: '/home/ada',
        env: { TERMINAL: 'konsole' },
        searchPath: '/usr/bin:/home/ada/.local/bin',
        executables: [
          '/usr/bin/gnome-terminal',
          '/usr/bin/konsole',
          '/usr/bin/kgx',
          '/usr/bin/ptyxis',
          '/usr/bin/xfce4-terminal',
          '/usr/bin/foot',
          '/home/ada/.local/kitty.app/bin/kitty',
        ],
      })
      expect(await resolveTerminalLaunch('', '/home/ada/repo', undefined, env)).toEqual({
        command: '/usr/bin/konsole',
        args: ['--workdir', '/home/ada/repo'],
      })
      expect(await resolveTerminalLaunch('kitty', '/home/ada/repo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: '/home/ada/.local/kitty.app/bin/kitty',
        args: ['--directory', '/home/ada/repo', '/tmp/s.sh'],
      })
      expect(await resolveTerminalLaunch('kgx', '/home/ada/repo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: '/usr/bin/kgx',
        args: ['--working-directory', '/home/ada/repo', '--', '/tmp/s.sh'],
      })
      expect(await resolveTerminalLaunch('ptyxis', '/home/ada/repo', undefined, env)).toEqual({
        command: '/usr/bin/ptyxis',
        args: ['--new-window', '--working-directory', '/home/ada/repo'],
      })
      expect(await resolveTerminalLaunch('xfce4-terminal', '/home/ada/repo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: '/usr/bin/xfce4-terminal',
        args: ['--working-directory', '/home/ada/repo', '-x', '/tmp/s.sh'],
      })
      expect(await resolveTerminalLaunch('foot', '/home/ada/repo', { command: 'claude', scriptPath: '/tmp/s.sh' }, env)).toEqual({
        command: '/usr/bin/foot',
        args: ['--working-directory', '/home/ada/repo', '/tmp/s.sh'],
      })
    })
  })

  describe('Custom terminal and launcher scripts', () => {
    it('splits args safely and preserves spaces inside substituted {cwd} and {command}', () => {
      expect(splitCommandArgs(`--title "My Terminal" --flag 'a b' plain\\ arg`)).toEqual([
        '--title',
        'My Terminal',
        '--flag',
        'a b',
        'plain arg',
      ])
      expect(
        renderCustomTerminalArgs('--working-directory {cwd} -e {command}', {
          cwd: '/Users/ada/my project',
          command: '/tmp/run script.sh',
        }),
      ).toEqual(['--working-directory', '/Users/ada/my project', '-e', '/tmp/run script.sh'])
    })

    it('resolves custom terminal executables and macOS .app bundles', async () => {
      const macEnv = fakeEnv('darwin', {
        homeDir: '/Users/ada',
        searchPath: '/usr/local/bin',
        executables: ['/usr/local/bin/my-term'],
        dirs: ['/Applications/CustomTerm.app'],
      })

      expect(
        await resolveTerminalLaunch(
          'custom',
          '/repo/my app',
          { customTerminal: { command: 'my-term', args: '--dir={cwd}', commandArgs: '' } },
          macEnv,
        ),
      ).toEqual({
        command: '/usr/local/bin/my-term',
        args: ['--dir=/repo/my app'],
      })

      expect(
        await resolveTerminalLaunch(
          'custom',
          '/repo/my app',
          {
            command: 'claude',
            scriptPath: '/tmp/s.sh',
            customTerminal: { command: 'CustomTerm.app', args: '', commandArgs: '--cwd {cwd} --run {command}' },
          },
          macEnv,
        ),
      ).toEqual({
        command: 'open',
        args: ['-na', '/Applications/CustomTerm.app', '--args', '--cwd', '/repo/my app', '--run', '/tmp/s.sh'],
      })
    })

    it('escapes AppleScript strings and executes generated POSIX launch scripts with cleanup', () => {
      expect(appleScriptString('a\\b "c"')).toBe('"a\\\\b \\"c\\""')

      const dir = mkdtempSync(join(tmpdir(), 'opengit-launch-test-'))
      try {
        const workdir = join(dir, 'repo with spaces')
        const outFile = join(dir, 'out.txt')
        const extraCleanup = join(dir, 'extra.yaml')
        const scriptPath = join(dir, 'launch.sh')
        execFileSync('mkdir', ['-p', workdir])
        execFileSync('touch', [extraCleanup])

        const script = buildPosixLaunchScript({
          cwd: workdir,
          command: `printf '%s|%s' "$PWD" "$OPENGIT_TEST_VAR" > '${outFile}'`,
          env: { OPENGIT_TEST_VAR: "it's ok" },
          keepOpen: false,
          cleanupPaths: [extraCleanup],
        })
        execFileSync('sh', ['-c', `cat > '${scriptPath}' && chmod 755 '${scriptPath}'`], { input: script })
        execFileSync('sh', [scriptPath])

        expect(readFileSync(outFile, 'utf8')).toBe(`${workdir}|it's ok`)
        expect(() => readFileSync(scriptPath)).toThrow()
        expect(() => readFileSync(extraCleanup)).toThrow()

        const ps = buildWindowsLaunchScript({
          cwd: "C:\\work\\ada's repo",
          command: 'claude',
          env: { MY_VAR: "hello 'world'" },
          cleanupPaths: ['C:\\temp\\warp.yaml'],
        })
        expect(ps).toContain("Set-Location -LiteralPath 'C:\\work\\ada''s repo'")
        expect(ps).toContain("$env:MY_VAR = 'hello ''world'''")
        expect(ps).toContain("Remove-Item -LiteralPath 'C:\\temp\\warp.yaml'")
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
})

describe('Git prerequisite detection', () => {
  it('parses standard and vendor-suffixed git --version outputs', () => {
    expect(parseGitVersion('git version 2.47.1')).toEqual({ major: 2, minor: 47, patch: 1 })
    expect(parseGitVersion('git version 2.47.1.windows.1')).toEqual({ major: 2, minor: 47, patch: 1 })
    expect(parseGitVersion('git version 2.39.5 (Apple Git-154)')).toEqual({ major: 2, minor: 39, patch: 5 })
    expect(parseGitVersion('git version 2.31.0.vfs.0.0')).toEqual({ major: 2, minor: 31, patch: 0 })
    expect(parseGitVersion('git version 2.43')).toEqual({ major: 2, minor: 43, patch: 0 })
    expect(parseGitVersion('not git at all')).toBeNull()
    expect(parseGitVersion('')).toBeNull()

    expect(isSupportedGitVersion({ major: 2, minor: 30, patch: 9 })).toBe(false)
    expect(isSupportedGitVersion({ major: 2, minor: 31, patch: 0 })).toBe(true)
    expect(isSupportedGitVersion({ major: 2, minor: 37, patch: 5 })).toBe(true)
    expect(compareGitVersion({ major: 2, minor: 31, patch: 0 }, { major: 2, minor: 31, patch: 0 })).toBe(0)
  })

  it('detects git on PATH across platforms and forwards refreshPath', async () => {
    const refreshCalls: Array<boolean | undefined> = []
    const env = fakeEnv('linux', {
      searchPath: '/usr/local/bin:/usr/bin',
      executables: ['/usr/local/bin/git'],
      onSearchPath: (opts) => refreshCalls.push(opts?.refresh),
      execGitVersion: async (bin) => {
        expect(bin).toBe('/usr/local/bin/git')
        return { ok: true, stdout: 'git version 2.45.2\n', stderr: '' }
      },
    })

    const status = await detectGit('', { refreshPath: true }, env)
    expect(refreshCalls).toEqual([true])
    expect(status).toEqual({
      status: 'ok',
      path: '/usr/local/bin/git',
      version: 'git version 2.45.2',
      parsedVersion: { major: 2, minor: 45, patch: 2 },
      minVersion: '2.31.0',
    })
  })

  it('discovers Git for Windows in standard install directories when absent from PATH', async () => {
    const cases = [
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      'C:\\Users\\ada\\AppData\\Local\\Programs\\Git\\cmd\\git.exe',
      'C:\\Program Files\\Git\\bin\\git.exe',
    ]
    for (const candidate of cases) {
      const env = fakeEnv('win32', {
        env: {
          ProgramFiles: 'C:\\Program Files',
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
          LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local',
        },
        searchPath: 'C:\\Windows\\System32',
        files: [candidate],
        execGitVersion: async () => ({ ok: true, stdout: 'git version 2.47.1.windows.1\n', stderr: '' }),
      })
      const status = await detectGit('', {}, env)
      expect(status).toMatchObject({
        status: 'ok',
        path: candidate,
        version: 'git version 2.47.1.windows.1',
        parsedVersion: { major: 2, minor: 47, patch: 1 },
      })
    }
  })

  it('reports missing when git is nowhere on PATH or standard directories', async () => {
    const env = fakeEnv('linux', { searchPath: '/usr/bin:/bin' })
    const status = await detectGit('', {}, env)
    expect(status.status).toBe('missing')
    expect(status.path).toBe('')
    expect(status.minVersion).toBe('2.31.0')
  })

  it('reports invalid-custom-path without falling back to system git', async () => {
    const missingEnv = fakeEnv('linux', {
      searchPath: '/usr/bin',
      executables: ['/usr/bin/git'],
      execGitVersion: async () => ({ ok: true, stdout: 'git version 2.47.0\n', stderr: '' }),
    })
    const missingCustom = await detectGit('/opt/bad/git', {}, missingEnv)
    expect(missingCustom.status).toBe('invalid-custom-path')
    expect(missingCustom.configuredPath).toBe('/opt/bad/git')
    expect(missingCustom.path).toBe('')

    const nonExecEnv = fakeEnv('linux', {
      files: ['/opt/not-exec/git'],
    })
    const nonExec = await detectGit('/opt/not-exec/git', {}, nonExecEnv)
    expect(nonExec.status).toBe('invalid-custom-path')
    expect(nonExec.detail).toContain('not executable')

    const failingEnv = fakeEnv('linux', {
      executables: ['/opt/broken/git'],
      execGitVersion: async () => ({ ok: false, stdout: '', stderr: 'libcurl missing' }),
    })
    const failing = await detectGit('/opt/broken/git', {}, failingEnv)
    expect(failing.status).toBe('invalid-custom-path')
    expect(failing.detail).toContain('libcurl missing')

    const notGitEnv = fakeEnv('linux', {
      executables: ['/opt/fake/git'],
      execGitVersion: async () => ({ ok: true, stdout: 'hello world\n', stderr: '' }),
    })
    const notGit = await detectGit('/opt/fake/git', {}, notGitEnv)
    expect(notGit.status).toBe('invalid-custom-path')
    expect(notGit.detail).toContain('Unexpected output')
  })

  it('skips macOS /usr/bin/git stub without invoking it when Xcode CLT is missing', async () => {
    const called: string[] = []
    const stubOnlyEnv = fakeEnv('darwin', {
      searchPath: '/usr/bin:/bin',
      executables: ['/usr/bin/git'],
      hasMacXcodeClt: async () => false,
      execGitVersion: async (bin) => {
        called.push(bin)
        return { ok: true, stdout: 'git version 2.39.5 (Apple Git-154)\n', stderr: '' }
      },
    })
    const missing = await detectGit('', {}, stubOnlyEnv)
    expect(called).toEqual([])
    expect(missing.status).toBe('missing')
    expect(missing.detail).toContain('Xcode Command Line Tools')

    // When Homebrew git is also installed, skip the stub and use Homebrew git.
    const homebrewEnv = fakeEnv('darwin', {
      searchPath: '/usr/bin:/opt/homebrew/bin',
      executables: ['/usr/bin/git', '/opt/homebrew/bin/git'],
      hasMacXcodeClt: async () => false,
      execGitVersion: async (bin) => {
        called.push(bin)
        return { ok: true, stdout: 'git version 2.47.0\n', stderr: '' }
      },
    })
    const brewStatus = await detectGit('', {}, homebrewEnv)
    expect(called).toEqual(['/opt/homebrew/bin/git'])
    expect(brewStatus.status).toBe('ok')
    expect(brewStatus.path).toBe('/opt/homebrew/bin/git')

    // Explicit /usr/bin/git with no CLT reports invalid-custom-path without executing it.
    called.length = 0
    const explicitStub = await detectGit('/usr/bin/git', {}, stubOnlyEnv)
    expect(called).toEqual([])
    expect(explicitStub.status).toBe('invalid-custom-path')

    // With CLT installed, /usr/bin/git succeeds normally.
    const cltEnv = fakeEnv('darwin', {
      searchPath: '/usr/bin',
      executables: ['/usr/bin/git'],
      hasMacXcodeClt: async () => true,
      execGitVersion: async () => ({ ok: true, stdout: 'git version 2.39.5 (Apple Git-154)\n', stderr: '' }),
    })
    const okStatus = await detectGit('', {}, cltEnv)
    expect(okStatus).toMatchObject({
      status: 'ok',
      path: '/usr/bin/git',
      version: 'git version 2.39.5 (Apple Git-154)',
      parsedVersion: { major: 2, minor: 39, patch: 5 },
    })
  })

  it('flags versions below 2.31.0 as unsupported-version and accepts 2.31–2.37 silently', async () => {
    const oldEnv = fakeEnv('linux', {
      searchPath: '/usr/bin',
      executables: ['/usr/bin/git'],
      execGitVersion: async () => ({ ok: true, stdout: 'git version 2.25.1\n', stderr: '' }),
    })
    const oldStatus = await detectGit('', {}, oldEnv)
    expect(oldStatus).toMatchObject({
      status: 'unsupported-version',
      path: '/usr/bin/git',
      version: 'git version 2.25.1',
      parsedVersion: { major: 2, minor: 25, patch: 1 },
      minVersion: '2.31.0',
    })

    const minEnv = fakeEnv('linux', {
      searchPath: '/usr/bin',
      executables: ['/usr/bin/git'],
      execGitVersion: async () => ({ ok: true, stdout: 'git version 2.31.0\n', stderr: '' }),
    })
    expect((await detectGit('', {}, minEnv)).status).toBe('ok')

    const midEnv = fakeEnv('linux', {
      searchPath: '/usr/bin',
      executables: ['/usr/bin/git'],
      execGitVersion: async () => ({ ok: true, stdout: 'git version 2.37.3\n', stderr: '' }),
    })
    expect((await detectGit('', {}, midEnv)).status).toBe('ok')
  })

  it('provides platform install guidance and status descriptions for all statuses', () => {
    expect(gitInstallGuidance('win32')).toMatchObject({ downloadUrl: 'https://git-scm.com/downloads', command: 'winget install Git.Git' })
    expect(gitInstallGuidance('darwin')).toMatchObject({ downloadUrl: 'https://git-scm.com/downloads', command: 'xcode-select --install' })
    expect(gitInstallGuidance('linux')).toMatchObject({ downloadUrl: 'https://git-scm.com/downloads', command: 'sudo apt install git' })

    expect(describeGitStatus({ status: 'ok', path: '/usr/bin/git', version: 'git version 2.47.0', minVersion: '2.31.0' }).tone).toBe('ok')
    expect(describeGitStatus({ status: 'missing', path: '', version: '', minVersion: '2.31.0' }).tone).toBe('error')
    expect(describeGitStatus({ status: 'invalid-custom-path', path: '', configuredPath: '/bad', version: '', minVersion: '2.31.0' }).tone).toBe('error')
    expect(describeGitStatus({ status: 'unsupported-version', path: '/usr/bin/git', version: 'git version 2.25.0', parsedVersion: { major: 2, minor: 25, patch: 0 }, minVersion: '2.31.0' }).tone).toBe('warning')
    expect(describeGitStatus({ status: 'error', path: '/usr/bin/git', version: '', minVersion: '2.31.0' }).tone).toBe('error')
  })
})

describe('Antigravity CLI version probing and caching (issue #237)', () => {
  it('probes agy --version in listAgents, caches by path+mtime/TTL, invalidates on mtime/TTL change, and degrades gracefully on failure', async () => {
    clearAntigravityVersionCache()
    let probeCalls = 0
    let currentMtime = 1000
    let currentStdout = '1.6.7\n'
    let currentOk = true
    let clock = 50_000

    const env = fakeEnv('darwin', {
      searchPath: '/Users/ada/.local/bin:/opt/homebrew/bin',
      executables: ['/Users/ada/.local/bin/agy', '/opt/homebrew/bin/claude'],
      statFile: async () => ({ mtimeMs: currentMtime, size: 1234 }),
      execAntigravityVersion: async () => {
        probeCalls += 1
        return { ok: currentOk, stdout: currentStdout, stderr: currentOk ? '' : 'timed out' }
      },
    })

    // 1. Tested version 1.6.7 -> ok, no warning.
    const first = await listAgents({ env, now: () => clock })
    const agy1 = first.find((a) => a.id === 'antigravity')
    expect(agy1).toEqual({
      id: 'antigravity',
      name: 'Antigravity CLI',
      available: true,
      version: '1.6.7',
      versionStatus: 'ok',
      versionWarning: null,
    })
    expect(first.find((a) => a.id === 'claude')).toEqual({ id: 'claude', name: 'Claude Code', available: true })
    expect(probeCalls).toBe(1)

    // 2. Repeated call within TTL with same mtime hits cache (zero extra spawns).
    clock += 1_000
    const second = await listAgents({ env, now: () => clock })
    expect(second.find((a) => a.id === 'antigravity')?.version).toBe('1.6.7')
    expect(probeCalls).toBe(1)

    // 3. Binary mtime changes -> cache invalidates immediately, picks up untested version 1.6.8.
    currentMtime = 2000
    currentStdout = '1.6.8\n'
    const third = await listAgents({ env, now: () => clock })
    const agy3 = third.find((a) => a.id === 'antigravity')
    expect(agy3).toMatchObject({
      available: true,
      version: '1.6.8',
      versionStatus: 'untested',
    })
    expect(agy3?.versionWarning).toContain('1.6.8')
    expect(probeCalls).toBe(2)

    // 4. Known-broken policy keeps available: true with versionStatus: 'blocked'.
    const blocked = await listAgents({
      env,
      now: () => clock,
      versionPolicy: { testedMin: '1.6.5', testedMax: '1.6.7', knownBroken: ['1.6.8'] },
    })
    expect(blocked.find((a) => a.id === 'antigravity')).toMatchObject({
      available: true,
      version: '1.6.8',
      versionStatus: 'blocked',
    })
    expect(blocked.find((a) => a.id === 'antigravity')?.versionWarning).toContain('blocked')

    // 5. TTL expiry + probe timeout/failure degrades cleanly to version: null, available: true.
    clock += ANTIGRAVITY_VERSION_CACHE_TTL_MS + 1
    currentOk = false
    currentStdout = ''
    const degraded = await listAgents({ env, now: () => clock })
    expect(degraded.find((a) => a.id === 'antigravity')).toEqual({
      id: 'antigravity',
      name: 'Antigravity CLI',
      available: true,
      version: null,
      versionWarning: null,
    })
    expect(probeCalls).toBe(3)

    // 6. Unparseable output also degrades cleanly.
    clearAntigravityVersionCache()
    const unparseable = await probeAntigravityVersion('/Users/ada/.local/bin/agy', {
      statFile: async () => ({ mtimeMs: 3000, size: 10 }),
      execVersion: async () => ({ ok: true, stdout: 'not a semver\n', stderr: '' }),
    })
    expect(unparseable).toBeNull()
  })
})
