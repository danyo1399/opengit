const { execFileSync, spawnSync } = require('node:child_process')
const { existsSync, readdirSync, statSync } = require('node:fs')
const path = require('node:path')

function verifySignature(targetPath) {
  try {
    execFileSync('codesign', ['--verify', '--deep', '--strict', targetPath], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function readSignatureInfo(targetPath) {
  const res = spawnSync('codesign', ['-dvv', targetPath], { encoding: 'utf8' })
  return `${res.stdout || ''}\n${res.stderr || ''}`
}

function hasDeveloperIdSignature(targetPath) {
  const info = readSignatureInfo(targetPath)
  return info.includes('Authority=Developer ID Application:') && !info.includes('Signature=adhoc')
}

function collectUnpackedBinaries(dir, results = []) {
  if (!existsSync(dir)) return results
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectUnpackedBinaries(fullPath, results)
    } else if (entry.isFile()) {
      const mode = statSync(fullPath).mode
      if (
        entry.name.endsWith('.node') ||
        entry.name.endsWith('.dylib') ||
        entry.name.endsWith('.so') ||
        (mode & 0o111) !== 0
      ) {
        results.push(fullPath)
      }
    }
  }
  return results
}

/**
 * Ensure macOS builds always carry a bundle-bound signature (Developer ID when
 * available, ad-hoc otherwise) so UNUserNotificationCenter accepts notifications.
 */
async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return

  const appName = path.basename(`${context.packager.appInfo.productFilename}.app`)
  const appPath = path.join(context.appOutDir, appName)
  const requireDeveloperId =
    process.env.REQUIRE_MAC_SIGNING === 'true' ||
    Boolean(context.packager && context.packager.forceCodeSigning)

  if (verifySignature(appPath)) {
    if (requireDeveloperId && !hasDeveloperIdSignature(appPath)) {
      throw new Error(
        `[after-sign] REQUIRE_MAC_SIGNING is enabled, but ${appName} does not carry a Developer ID Application signature`,
      )
    }
    console.log(`[after-sign] Verified existing macOS signature for ${appName}`)
    return
  }

  if (requireDeveloperId) {
    throw new Error(
      `[after-sign] Refusing ad-hoc macOS fallback for ${appName} because REQUIRE_MAC_SIGNING / forceCodeSigning is enabled`,
    )
  }

  console.log(`[after-sign] Applying ad-hoc macOS signature to ${appName}`)
  const unpackedDir = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked')
  for (const binaryPath of collectUnpackedBinaries(unpackedDir)) {
    execFileSync('codesign', ['--force', '--sign', '-', binaryPath], { stdio: 'inherit' })
  }
  const sidecarDir = path.join(appPath, 'Contents', 'Resources', 'sidecars', 'opengit-extract')
  for (const binaryPath of collectUnpackedBinaries(sidecarDir)) {
    execFileSync('codesign', ['--force', '--sign', '-', binaryPath], { stdio: 'inherit' })
  }

  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' })
}

module.exports = afterSign
module.exports.default = afterSign
