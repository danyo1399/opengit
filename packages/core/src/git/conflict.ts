import { promises as fs } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { MergeStages } from '../types'
import type { Repo } from './repo'

/** The three sides of a conflicted file and the marked-up working tree content. */
export async function getMergeStages(repo: Repo, path: string, options: { maxBytes?: number } = {}): Promise<MergeStages> {
  const maxBytes = options.maxBytes ?? Infinity
  // A side that is not in the index (e.g. no base for an add/add conflict) is null.
  const [base, ours, theirs] = await Promise.all([1, 2, 3].map((stage) => readStage(repo, stage, path, maxBytes)))
  const workingTree = await fs.readFile(join(repo.rootDir, path)).catch(() => Buffer.alloc(0))
  return {
    base: base?.text ?? null,
    ours: ours?.text ?? null,
    theirs: theirs?.text ?? null,
    result: asText(workingTree, maxBytes),
    binary: [base, ours, theirs].some((side) => side?.binary === true),
  }
}

/** Write the resolved content and stage the file. */
export async function resolveConflict(repo: Repo, path: string, content: string): Promise<void> {
  await repo.mutate(async () => {
    const file = resolve(repo.rootDir, path)
    // The path comes from the UI; it must not write outside the working tree.
    if (!file.startsWith(`${repo.rootDir}${sep}`)) throw new Error(`Path is outside the repository: ${path}`)
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.writeFile(file, content)
    await repo.run(['add', '--', path])
  })
}

/** Resolve a conflict by taking one side wholesale and staging the file. */
export async function takeConflictSide(repo: Repo, path: string, side: 'ours' | 'theirs' | 'base'): Promise<void> {
  await repo.mutate(async () => {
    // git has no `checkout --base`: the base is written straight from stage 1.
    const restore = side === 'base' ? ['checkout-index', '--force', '--stage=1'] : ['checkout', `--${side}`]
    await repo.run([...restore, '--', path])
    // Checking a side out leaves the path unmerged; staging it is what resolves it.
    await repo.run(['add', '--', path])
  })
}

async function readStage(repo: Repo, stage: number, file: string, maxBytes: number): Promise<{ text: string; binary: boolean } | null> {
  const result = await repo.run(['show', `:${stage}:${file}`], { allowFailure: true, encoding: 'buffer' })
  if (result.exitCode !== 0) return null
  const bytes = result.stdout as unknown as Buffer
  return { text: asText(bytes, maxBytes), binary: bytes.includes(0) }
}

/** At most `maxBytes` bytes as text, never ending in half of a multi-byte character. */
function asText(bytes: Buffer, maxBytes: number): string {
  return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true })
}
