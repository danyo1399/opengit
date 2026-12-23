// Build the PyInstaller onedir `opengit-extract` sidecar into
// `apps/desktop/build/sidecars/opengit-extract/`.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const sidecarDir = path.join(rootDir, 'sidecars', 'opengit-extract')
const venvDir = path.join(sidecarDir, '.venv')
const distDir = path.join(sidecarDir, 'dist', 'opengit-extract')
const targetDir = path.join(rootDir, 'apps', 'desktop', 'build', 'sidecars', 'opengit-extract')

const isWin = process.platform === 'win32'
const venvPython = path.join(venvDir, isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python')

function run(cmd, args, cwd = sidecarDir) {
  console.log(`> ${cmd} ${args.join(' ')}`)
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

function hasCommand(cmd) {
  const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore' })
  return probe.status === 0
}

const useUv = hasCommand('uv')
if (!existsSync(venvPython)) {
  if (useUv) {
    run('uv', ['venv', venvDir])
  } else {
    const py = isWin ? 'python' : 'python3'
    run(py, ['-m', 'venv', venvDir])
  }
}

if (useUv) {
  run('uv', ['pip', 'install', '--python', venvPython, '-r', 'requirements.txt'])
} else {
  run(venvPython, ['-m', 'pip', 'install', '--upgrade', 'pip'])
  run(venvPython, ['-m', 'pip', 'install', '-r', 'requirements.txt'])
}

run(venvPython, ['-m', 'PyInstaller', '--clean', '--noconfirm', 'opengit-extract.spec'])

if (!existsSync(distDir)) {
  console.error(`Expected PyInstaller output at ${distDir}`)
  process.exit(1)
}

rmSync(targetDir, { recursive: true, force: true })
mkdirSync(path.dirname(targetDir), { recursive: true })
cpSync(distDir, targetDir, { recursive: true })
console.log(`Copied opengit-extract sidecar to ${targetDir}`)
