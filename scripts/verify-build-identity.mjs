import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

function extractFunctionBody(content, name) {
  const signature = new RegExp(`function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`)
  const match = signature.exec(content)
  if (!match) return null

  const bodyStart = match.index + match[0].length
  let depth = 1
  for (let i = bodyStart; i < content.length; i++) {
    const ch = content[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return content.slice(bodyStart, i)
    }
  }
  return null
}

/**
 * Verify that the compiled main-process bundle (`apps/desktop/out/main/index.js`)
 * for a release build has `OPENGIT_GIT_BUILD` inlined as empty (`""`) and does not
 * embed a `-dirty` or commit-hash build identity.
 */
export function verifyBuildIdentity({ bundlePath }) {
  if (!existsSync(bundlePath) || statSync(bundlePath).size === 0) {
    throw new Error(`Expected non-empty main bundle at ${bundlePath}`)
  }

  const content = readFileSync(bundlePath, 'utf8')
  const dirtyIdentityMatch = content.match(/(?:\([0-9a-f]{7,}-dirty\)|['"`][0-9a-f]{7,}-dirty['"`])/)
  if (dirtyIdentityMatch) {
    throw new Error(`Release bundle embeds dirty build identity ${dirtyIdentityMatch[0]} in ${bundlePath}`)
  }

  const body = extractFunctionBody(content, 'appVersion')
  if (body === null) {
    throw new Error(`Expected appVersion() in ${bundlePath}`)
  }
  if (body.includes('OPENGIT_GIT_BUILD')) {
    throw new Error(`OPENGIT_GIT_BUILD was not inlined into appVersion() in ${bundlePath}`)
  }
  if (body.includes('-dirty')) {
    throw new Error(`Release bundle embeds a -dirty build identity in appVersion() of ${bundlePath}`)
  }

  const foldedIdentityMatch = body.match(/\([0-9a-f]{7,}(?:-dirty)?\)/)
  if (foldedIdentityMatch) {
    throw new Error(
      `Expected clean release build with OPENGIT_GIT_BUILD="" in ${bundlePath}, found ${foldedIdentityMatch[0]}`,
    )
  }

  const assignedIdentityMatch = body.match(/(?:const|let|var)\s+\w+\s*=\s*(['"`])([^'"`]+)\1/)
  if (assignedIdentityMatch) {
    throw new Error(
      `Expected clean release build with OPENGIT_GIT_BUILD="" in ${bundlePath}, found ${assignedIdentityMatch[2]}`,
    )
  }
}

function parseCliArgs(argv) {
  const [bundlePath = ''] = argv
  if (!bundlePath || argv.length > 1) {
    throw new Error('Usage: node scripts/verify-build-identity.mjs <bundle-path>')
  }
  return { bundlePath }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    verifyBuildIdentity(parseCliArgs(process.argv.slice(2)))
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
