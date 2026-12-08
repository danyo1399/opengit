import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Verify an electron-builder `latest*.yml` update manifest against the release output folder.
 * Ensures referenced filenames contain no spaces, exist verbatim on disk, include the
 * expected installer/archive target, and exclude forbidden artifacts (e.g. `.dmg`, `.deb`, `.zip`).
 */
export function verifyUpdateMetadata({ ymlPath, releaseDir, requireRef, forbidExt, exact = false }) {
  if (!existsSync(ymlPath) || statSync(ymlPath).size === 0) {
    throw new Error(`Expected non-empty update metadata at ${ymlPath}`)
  }

  const content = readFileSync(ymlPath, 'utf8')
  const refs = [...content.matchAll(/^\s*(?:-\s*)?(?:url|path):\s*(.+?)\s*$/gm)].map((match) =>
    match[1].replace(/^['"]|['"]$/g, ''),
  )
  if (refs.length === 0) {
    throw new Error(`${ymlPath} has no url/path entries`)
  }

  for (const ref of refs) {
    if (/\s/.test(ref)) {
      throw new Error(`${ymlPath} references filename with spaces: ${ref}`)
    }
    if (forbidExt && ref.endsWith(forbidExt)) {
      throw new Error(`${ymlPath} must not reference ${forbidExt}: ${ref}`)
    }
    const target = path.join(releaseDir, ref)
    if (!existsSync(target)) {
      throw new Error(`${ymlPath} references missing file: ${target}`)
    }
  }

  const matched = exact ? refs.includes(requireRef) : refs.some((ref) => ref.endsWith(requireRef))
  if (!matched) {
    throw new Error(`${ymlPath} must reference ${exact ? requireRef : `a ${requireRef}`}`)
  }
  return refs
}

function parseCliArgs(argv) {
  const positionals = []
  let requireRef = ''
  let forbidExt
  let exact = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--require') {
      requireRef = argv[++i] ?? ''
    } else if (arg === '--forbid') {
      forbidExt = argv[++i] ?? ''
    } else if (arg === '--exact') {
      exact = true
    } else {
      positionals.push(arg)
    }
  }

  const [ymlPath = '', releaseDir = ''] = positionals
  if (!ymlPath || !releaseDir || !requireRef) {
    throw new Error('Usage: node scripts/verify-update-yml.mjs <yml-path> <release-dir> --require <ref> [--forbid <ext>] [--exact]')
  }
  return { ymlPath, releaseDir, requireRef, ...(forbidExt ? { forbidExt } : {}), exact }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    verifyUpdateMetadata(parseCliArgs(process.argv.slice(2)))
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
