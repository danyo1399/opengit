import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { IgnoreScope } from '../types'
import type { Repo } from './repo'

/** Escape the characters a `.gitignore` pattern gives a meaning to, so that the name is matched literally. */
const literal = (text: string): string => text.replace(/[\s#!*?[\]\\]/g, '\\$&')

/**
 * The rule the root `.gitignore` gets for a file or folder: the file itself,
 * every file with its extension, everything in its parent folder, or a folder
 * itself. Null when the file has neither, i.e. no extension, or it is at the
 * root of the repository.
 */
export function ignoreRule(file: string, scope: IgnoreScope): string | null {
  if (scope === 'file') return `/${literal(file)}`
  if (scope === 'extension') {
    const extension = path.posix.extname(file)
    return extension === '' ? null : `*${literal(extension)}`
  }
  if (scope === 'folder') {
    const normalized = file.replace(/^\/+|\/+$/g, '')
    return normalized === '' || normalized === '.' ? null : `/${literal(normalized)}/`
  }
  const folder = path.posix.dirname(file)
  return folder === '.' ? null : `/${literal(folder)}/`
}

/**
 * The files in the index that an ignore rule covers. An ignore rule does not
 * reach them: git keeps showing their changes until they are removed from the
 * index.
 */
export async function trackedByIgnore(repo: Repo, file: string, scope: IgnoreScope): Promise<string[]> {
  if (ignoreRule(file, scope) === null || repo.isBare) return []
  // A pathspec matches as an ignore pattern does: `*` crosses folders, and a folder stands for what is in it.
  const pathspec =
    scope === 'file'
      ? `:(literal)${file}`
      : scope === 'extension'
        ? `*${path.posix.extname(file)}`
        : scope === 'folder'
          ? `:(literal)${file.replace(/^\/+|\/+$/g, '')}/`
          : `:(literal)${path.posix.dirname(file)}/`
  const listed = await repo.run(['ls-files', '-z', '--', pathspec])
  return listed.stdout.split('\0').filter(Boolean)
}

/**
 * Add the rule for each file to the `.gitignore` at the root of the working
 * tree, creating the file if need be. With `untrack`, the files in the index
 * that the rule covers are removed from it; they stay on disk. Resolves with
 * the rules written.
 */
export async function ignorePaths(
  repo: Repo,
  files: readonly string[],
  scope: IgnoreScope,
  options: { untrack?: boolean } = {},
): Promise<string[]> {
  const rules = [...new Set(files.map((file) => ignoreRule(file, scope)).filter((rule): rule is string => rule !== null))]
  if (rules.length === 0) return []
  await repo.mutate(async () => {
    const file = path.join(repo.rootDir, '.gitignore')
    const current = await fs.readFile(file, 'utf8').catch(() => '')
    const added = rules.filter((rule) => !current.split(/\r?\n/).includes(rule))
    if (added.length > 0) {
      // A new rule goes on a line of its own, after a last line that lacks its newline.
      await fs.writeFile(file, (current === '' || current.endsWith('\n') ? current : `${current}\n`) + `${added.join('\n')}\n`)
    }
    if (options.untrack) {
      const tracked: string[] = []
      for (const name of files) tracked.push(...(await trackedByIgnore(repo, name, scope)))
      if (tracked.length > 0) await repo.run(['rm', '--cached', '-r', '--force', '--quiet', '--', ...tracked])
    }
  })
  return rules
}
