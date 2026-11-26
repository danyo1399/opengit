// What pnpm's install can leave undone, and opengit needs before it runs.
// It runs after `pnpm install`, and again before the app is packaged.
import { chmodSync, existsSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const desktopDir = fileURLToPath(new URL('../apps/desktop/node_modules/', import.meta.url))

// pnpm can link `electron` from its cache without running the package's
// postinstall, which is what downloads the Electron binary. Make sure it ran.
const electronDir = `${desktopDir}electron/`

if (!existsSync(`${electronDir}path.txt`) && existsSync(`${electronDir}install.js`)) {
  console.log('Electron binary missing; running its installer...')
  const result = spawnSync(process.execPath, [`${electronDir}install.js`], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// The built-in terminal starts its shells through node-pty, which on macOS does it with a small
// helper program. The published package ships that helper without the execute bit, so as installed
// every terminal fails with "posix_spawnp failed". (Other platforms build it from source, which
// sets it.) Nothing in the package fixes this, so it is done here.
const ptyHelper = `${desktopDir}node-pty/prebuilds/${process.platform}-${process.arch}/spawn-helper`

if (existsSync(ptyHelper) && !(statSync(ptyHelper).mode & 0o111)) {
  console.log('Making the terminal helper of node-pty executable...')
  chmodSync(ptyHelper, 0o755)
}

// macOS UNUserNotificationCenter rejects Electron's default unbound linker signature
// with UNErrorDomain error 1, so ad-hoc sign Electron.app for local dev/test runs.
if (process.platform === 'darwin') {
  const electronApp = `${electronDir}dist/Electron.app`
  if (existsSync(electronApp)) {
    const verified = spawnSync('codesign', ['--verify', '--deep', '--strict', electronApp], { stdio: 'ignore' })
    if (verified.status !== 0) {
      console.log('Ad-hoc signing Electron.app for macOS notifications...')
      const signed = spawnSync('codesign', ['--force', '--deep', '--sign', '-', electronApp], { stdio: 'inherit' })
      if (signed.status !== 0) process.exit(signed.status ?? 1)
    }
  }
}
