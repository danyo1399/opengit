import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { generateDevIcon } from './generate-dev-icon.mjs'

export const DEFAULT_LOCAL_APP_NAME = 'opengit Dev'
export const RELEASE_APP_NAME = 'opengit'
export const RELEASE_APP_ID = 'ai.opengit.desktop'

const REVERSE_DNS_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:\.[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)+$/

function slugifySegment(value) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Validate and derive `{ productName, appId }` for a parallel local build,
 * ensuring it never collides with the release app (`opengit` / `ai.opengit.desktop`).
 */
export function deriveLocalAppIdentity(nameInput, appIdOverride) {
  const productName = typeof nameInput === 'string' ? nameInput.trim() : ''
  if (!productName) {
    throw new Error('App name must not be empty.')
  }
  if (productName.length > 64) {
    throw new Error('App name must be 64 characters or fewer.')
  }
  if (/[\u0000-\u001f\u007f]/.test(productName) || /[\\/:]/.test(productName) || productName.startsWith('.') || productName.includes('..')) {
    throw new Error(`App name "${productName}" contains invalid characters.`)
  }
  if (/\.app$/i.test(productName)) {
    throw new Error(`App name "${productName}" should not include the .app extension.`)
  }
  if (productName.toLowerCase() === RELEASE_APP_NAME) {
    throw new Error('App name "opengit" is reserved for the release build. Choose a different name such as "opengit Dev".')
  }

  let appId
  if (appIdOverride !== undefined) {
    appId = typeof appIdOverride === 'string' ? appIdOverride.trim() : ''
    if (!appId || !REVERSE_DNS_PATTERN.test(appId)) {
      throw new Error(`Invalid bundle identifier "${appId}". Expected a reverse-DNS identifier such as "ai.opengit.desktop.dev".`)
    }
    if (appId.toLowerCase() === RELEASE_APP_ID) {
      throw new Error(`Bundle identifier "${RELEASE_APP_ID}" is reserved for the release build.`)
    }
  } else {
    const strippedMatch = /^opengit(?:[\s._-]+(.*))?$/i.exec(productName)
    const remainder = strippedMatch?.[1] ?? productName
    const suffix = slugifySegment(remainder) || slugifySegment(productName)
    if (!suffix) {
      throw new Error(`Could not derive a valid bundle identifier from "${productName}". Pass --app-id explicitly.`)
    }
    appId = `${RELEASE_APP_ID}.${suffix}`
  }

  return { productName, appId }
}

/**
 * Parse CLI arguments for `scripts/install-local.mjs`.
 */
export function parseLocalBuildArgs(argv, options = {}) {
  const homeDir = options.homeDir ?? os.homedir()
  const defaultIconPath = options.defaultIconPath

  const result = {
    name: DEFAULT_LOCAL_APP_NAME,
    appId: undefined,
    destDir: '/Applications',
    iconPath: defaultIconPath,
    install: true,
    open: false,
    help: false,
  }

  const readValue = (flag, index, inlineValue) => {
    if (inlineValue !== undefined) {
      if (!inlineValue) throw new Error(`Missing value for ${flag}`)
      return { value: inlineValue, nextIndex: index }
    }
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return { value: next, nextIndex: index + 1 }
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '-h' || arg === '--help') {
      result.help = true
      continue
    }
    if (arg === '--user') {
      result.destDir = path.join(homeDir, 'Applications')
      continue
    }
    if (arg === '--no-install' || arg === '--build-only') {
      result.install = false
      continue
    }
    if (arg === '--open') {
      result.open = true
      continue
    }

    const eqIndex = arg.indexOf('=')
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg
    const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined

    if (flag === '--name') {
      const { value, nextIndex } = readValue(flag, i, inlineValue)
      result.name = value
      i = nextIndex
    } else if (flag === '--app-id') {
      const { value, nextIndex } = readValue(flag, i, inlineValue)
      result.appId = value
      i = nextIndex
    } else if (flag === '--dest') {
      const { value, nextIndex } = readValue(flag, i, inlineValue)
      result.destDir = value
      i = nextIndex
    } else if (flag === '--icon') {
      const { value, nextIndex } = readValue(flag, i, inlineValue)
      result.iconPath = value
      i = nextIndex
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  return result
}

/**
 * Build a standalone electron-builder configuration for a parallel local macOS build
 * without mutating `baseBuildConfig` or touching `apps/desktop/package.json`.
 */
export function buildLocalElectronBuilderConfig({
  baseBuildConfig,
  desktopDir,
  productName,
  appId,
  iconPath,
  outputDir = 'release-local',
}) {
  const config = structuredClone(baseBuildConfig)
  const resolvedIconPath = path.resolve(iconPath)
  const resolveDesktopResource = (value) => (typeof value === 'string' && value.length > 0 ? path.resolve(desktopDir, value) : value)

  config.appId = appId
  config.productName = productName
  config.publish = null
  config.protocols = []
  config.directories = {
    ...(config.directories ?? {}),
    output: outputDir,
  }
  if (config.afterSign) {
    config.afterSign = resolveDesktopResource(config.afterSign)
  }

  const mac = { ...(config.mac ?? {}) }
  mac.icon = resolvedIconPath
  if (mac.entitlements) mac.entitlements = resolveDesktopResource(mac.entitlements)
  if (mac.entitlementsInherit) mac.entitlementsInherit = resolveDesktopResource(mac.entitlementsInherit)
  mac.extendInfo = {
    ...(mac.extendInfo ?? {}),
    NSAppleEventsUsageDescription: `${productName} uses Apple Events to open your chosen terminal application in a repository.`,
  }
  config.mac = mac

  return config
}

/**
 * Locate the unpacked `.app` bundle generated by `electron-builder --dir` under `outputRootDir`.
 */
export function findBuiltMacApp(outputRootDir, productName, arch = process.arch) {
  const candidates = [
    path.join(outputRootDir, `mac-${arch}`, `${productName}.app`),
    path.join(outputRootDir, 'mac', `${productName}.app`),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function printHelp() {
  console.log(`Usage: pnpm install:local -- [options]

Build and install a parallel local macOS copy of opengit alongside the release app.

Options:
  --name <name>       App display and bundle name (default: "${DEFAULT_LOCAL_APP_NAME}")
  --app-id <id>       Override bundle identifier (default: derived under "${RELEASE_APP_ID}.*")
  --dest <dir>        Destination folder for the .app bundle (default: "/Applications")
  --user              Install into ~/Applications instead of /Applications
  --icon <path>       Custom PNG icon path (default: apps/desktop/build/icon-dev.png)
  --no-install        Build into apps/desktop/release-local/ without installing
  --build-only        Alias for --no-install
  --open              Launch the installed app when done
  -h, --help          Show this help text`)
}

export function runInstallLocal(argv) {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const desktopDir = path.join(repoRoot, 'apps', 'desktop')
  const defaultIconPath = path.join(desktopDir, 'build', 'icon-dev.png')
  const parsed = parseLocalBuildArgs(argv, { defaultIconPath })

  if (parsed.help) {
    printHelp()
    return
  }

  if (process.platform !== 'darwin') {
    throw new Error(`pnpm install:local currently supports macOS only (current platform: ${process.platform}).`)
  }

  const { productName, appId } = deriveLocalAppIdentity(parsed.name, parsed.appId)
  const iconPath = path.resolve(repoRoot, parsed.iconPath ?? defaultIconPath)

  if (!existsSync(iconPath)) {
    if (path.resolve(iconPath) === path.resolve(defaultIconPath)) {
      generateDevIcon({ outputPath: iconPath })
    } else {
      throw new Error(`Icon file not found: ${iconPath}`)
    }
  }

  const desktopPkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'))
  const outputDir = 'release-local'
  const outputRootDir = path.join(desktopDir, outputDir)
  const builderConfig = buildLocalElectronBuilderConfig({
    baseBuildConfig: desktopPkg.build,
    desktopDir,
    productName,
    appId,
    iconPath,
    outputDir,
  })

  console.log(`Building "${productName}" (${appId})...`)
  execFileSync('pnpm', ['--dir', desktopDir, 'exec', 'electron-vite', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      OPENGIT_APP_NAME: productName,
      OPENGIT_APP_ID: appId,
      OPENGIT_LOCAL_BUILD: '1',
    },
  })

  execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'prepare-install.mjs')], {
    cwd: repoRoot,
    stdio: 'inherit',
  })

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'opengit-local-builder-'))
  try {
    const configPath = path.join(tempDir, 'electron-builder.local.json')
    writeFileSync(configPath, `${JSON.stringify(builderConfig, null, 2)}\n`, 'utf8')
    execFileSync(
      'pnpm',
      ['--dir', desktopDir, 'exec', 'electron-builder', '--dir', '--publish', 'never', '--config', configPath],
      {
        cwd: repoRoot,
        stdio: 'inherit',
        env: {
          ...process.env,
          CSC_IDENTITY_AUTO_DISCOVERY: process.env.CSC_IDENTITY_AUTO_DISCOVERY ?? 'false',
        },
      },
    )
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }

  const builtAppPath = findBuiltMacApp(outputRootDir, productName)
  if (!builtAppPath) {
    throw new Error(`Could not find packaged "${productName}.app" under ${outputRootDir}`)
  }

  const userDataDir = path.join(os.homedir(), 'Library', 'Application Support', productName)

  if (!parsed.install) {
    console.log(`\nBuilt ${productName} (${appId})`)
    console.log(`  App bundle: ${builtAppPath}`)
    console.log(`  User data:  ${userDataDir}`)
    return
  }

  const destDir = path.resolve(parsed.destDir)
  const installedAppPath = path.join(destDir, `${productName}.app`)
  if (path.basename(installedAppPath).toLowerCase() === 'opengit.app') {
    throw new Error('Refusing to overwrite opengit.app.')
  }

  try {
    mkdirSync(destDir, { recursive: true })
    rmSync(installedAppPath, { recursive: true, force: true })
    execFileSync('ditto', [builtAppPath, installedAppPath], { stdio: 'inherit' })
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(`Permission denied installing to ${destDir}. Re-run with --user to install into ~/Applications instead.`)
    }
    throw error
  }

  execFileSync('codesign', ['--verify', '--deep', '--strict', installedAppPath], { stdio: 'pipe' })

  console.log(`\nInstalled ${productName} (${appId})`)
  console.log(`  Location:  ${installedAppPath}`)
  console.log(`  User data: ${userDataDir}`)

  if (parsed.open) {
    execFileSync('open', ['-a', installedAppPath], { stdio: 'inherit' })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runInstallLocal(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
