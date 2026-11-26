import type { CreateTagOptions, ProgressCallback, Tag } from '../types'
import { remoteFailure } from './remote'
import type { Repo } from './repo'
import { GitError, trackProgress } from './repo'

export async function createTag(repo: Repo, options: CreateTagOptions): Promise<Tag> {
  return repo.mutate(async () => {
    const args = ['tag']
    if (options.sign) {
      // `git tag -s` without a message opens an editor, which this engine cannot offer.
      if (options.message === undefined) throw new GitError('Signing a tag requires a message.', [], null, '', '', repo.rootDir)
      args.push('--sign', '--message', options.message)
    } else if (options.message !== undefined) {
      args.push('--annotate', '--message', options.message)
    }
    if (options.force) args.push('--force')
    args.push('--', options.name, ...(options.sha ? [options.sha] : []))
    await repo.run(args)
    return readTag(repo, options.name)
  })
}

export async function deleteTag(repo: Repo, name: string): Promise<void> {
  await repo.mutate(() => repo.run(['tag', '--delete', '--', name]))
}

/** Push tags to a remote. */
export async function pushTags(
  repo: Repo,
  names: string[],
  options: { remote?: string; force?: boolean; onProgress?: ProgressCallback } = {},
): Promise<void> {
  // Without refspecs `git push` would push the current branch instead.
  if (names.length === 0) return
  await repo.mutate(async () => {
    const remote = options.remote ?? (await defaultRemote(repo))
    const args = ['push', '--progress', ...(options.force ? ['--force'] : []), remote]
    // Full names: a short name that is both a branch and a tag is ambiguous.
    args.push(...names.map((name) => `refs/tags/${name}:refs/tags/${name}`))
    try {
      await repo.run(args, { onStderr: trackProgress(options.onProgress) })
    } catch (error) {
      throw remoteFailure(error)
    }
  })
}

/** `origin`, or the only remote when there is just one. */
async function defaultRemote(repo: Repo): Promise<string> {
  // `lines()` reports an empty line for a repository without remotes.
  const remotes = (await repo.lines(['remote'])).filter((remote) => remote !== '')
  if (remotes.includes('origin')) return 'origin'
  if (remotes.length === 1) return remotes[0]
  throw new GitError(
    remotes.length === 0 ? 'This repository has no remotes.' : 'This repository has several remotes; choose one.',
    ['remote'],
    null,
    '',
    '',
    repo.rootDir,
  )
}

async function readTag(repo: Repo, name: string): Promise<Tag> {
  // The message is the last field, so everything after the fixed ones belongs to it.
  const out = await repo.text(['for-each-ref', `--format=${TAG_FIELDS}%(contents)`, `refs/tags/${name}`])
  const [refname, refSha, peeled, type, tagger, email, date, ...message] = out.split('\0')
  const tag: Tag = { name: refname.slice('refs/tags/'.length), sha: type === 'tag' ? peeled : refSha, refSha, annotated: type === 'tag' }
  if (!tag.annotated) return tag
  return {
    ...tag,
    message: message.join('\0'),
    ...(tagger ? { tagger: { name: tagger, email: email.replace(/^<|>$/g, '') }, date: Number(date) * 1000 } : {}),
  }
}

/** for-each-ref fields, NUL-separated; `*objectname` is empty for a lightweight tag. */
const TAG_FIELDS = '%(refname)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(taggername)%00%(taggeremail)%00%(taggerdate:unix)%00'
