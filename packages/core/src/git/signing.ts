/**
 * Commit signing: git's configuration for it, the keys to sign with, and what
 * the signature on a commit comes to. Signing itself is git's: with
 * `commit.gpgsign` on, every commit made anywhere is signed, opengit's too.
 */
import { execFile } from 'node:child_process'
import type { CommitSignature, SigningConfig, SigningKey } from '../types'
import type { Repo } from './repo'

const KEYS = {
  signCommits: 'commit.gpgsign',
  signTags: 'tag.gpgsign',
  format: 'gpg.format',
  key: 'user.signingkey',
  gpgProgram: 'gpg.program',
  allowedSigners: 'gpg.ssh.allowedSignersFile',
} as const

const SETTING_KEYS: Record<keyof SigningConfig, string> = KEYS

/** A git boolean as `git config --get` prints it: `true`, `false`, or nothing at all for true. */
const booleanOf = (value: string | null): boolean => value !== null && value !== 'false'

async function setting(repo: Repo, key: string): Promise<string | null> {
  const result = await repo.run(['config', '--get', '--null', key], { allowFailure: true })
  // Unset: git exits 1. Otherwise the value, then a NUL.
  if (result.exitCode !== 0) return null
  return result.stdout.replace(/\0$/, '')
}

/** The repository's signing configuration, as git resolves it: the repository's own settings over the user's. */
export async function signingConfig(repo: Repo): Promise<SigningConfig> {
  const [signCommits, signTags, format, key, gpgProgram, allowedSigners] = await Promise.all(Object.values(KEYS).map((name) => setting(repo, name)))
  return {
    signCommits: booleanOf(signCommits),
    signTags: booleanOf(signTags),
    format: format === 'ssh' ? 'ssh' : 'openpgp',
    key: key ?? '',
    gpgProgram: gpgProgram ?? '',
    allowedSigners: allowedSigners ?? '',
  }
}

/**
 * Change the repository's signing configuration. A field left out is kept, and
 * one set to false or to nothing is taken out of the repository's settings, so
 * that the user's own applies again.
 */
export async function setSigningConfig(repo: Repo, patch: Partial<SigningConfig>): Promise<void> {
  await repo.mutate(async () => {
    for (const [field, value] of Object.entries(patch) as [keyof SigningConfig, SigningConfig[keyof SigningConfig]][]) {
      const key = SETTING_KEYS[field]
      if (value === false || value === '') {
        await repo.run(['config', '--local', '--unset', key], { allowFailure: true })
        continue
      }
      const text = value === true ? 'true' : String(value)
      await repo.run(['config', '--local', key, text])
    }
  })
}

/** The program that signs and verifies, as the repository is told to use it, or git's own default. */
export async function signingProgram(repo: Repo): Promise<string | null> {
  return setting(repo, KEYS.gpgProgram)
}

/**
 * The secret keys `gpg --list-secret-keys --with-colons --keyid-format=long`
 * lists, by key id, with a name and an address to show for each. Keys that are
 * revoked, expired or otherwise out of use are left out: nothing should be
 * signed with them.
 */
export function parseSecretKeys(output: string): SigningKey[] {
  const keys: SigningKey[] = []
  let current: SigningKey | null = null
  for (const line of output.split('\n')) {
    const fields = line.split(':')
    if (fields[0] === 'sec') {
      // A new key: whatever follows up to its line belongs to it.
      current = null
      const validity = fields[1]
      const id = fields[4]
      if (!id || ['r', 'e', 'o', 'i', 'd'].includes(validity)) continue
      current = { id, name: '', email: '' }
      keys.push(current)
    } else if (fields[0] === 'uid' && current) {
      // The first user id of the key, the one gpg signs as.
      if (current.email) continue
      const who = fields[9] ?? ''
      const match = /^(.*?)\s*<([^>]*)>$/.exec(who)
      if (match) {
        current.name = match[1]
        current.email = match[2]
      } else current.name = who
    }
  }
  return keys
}

/** Run a program other than git, in the repository's folder and with the app's environment, as the user's own. */
function runProgram(program: string, args: string[], input?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    try {
      // `--no-tty` keeps gpg from waiting on a terminal it does not have.
      const child = execFile(
        program,
        [...args, '--no-tty'],
        { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (error: (Error & { code?: string | number }) | null, stdout: string, stderr: string) => {
          // A program that could not be started has no exit code to report.
          if (error && typeof error.code !== 'number') {
            reject(new Error(`Could not start ${program}: ${error.message}`))
            return
          }
          resolve({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
        },
      )
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(input)
    } catch (error) {
      reject(error)
    }
  })
}

/** The secret keys on this computer, as the signing program lists them. Nothing found is an empty list. */
export async function listSecretKeys(repo: Repo): Promise<SigningKey[]> {
  const listed = await runProgram((await signingProgram(repo)) ?? 'gpg', ['--list-secret-keys', '--with-colons', '--keyid-format=long'])
  return parseSecretKeys(listed.stdout)
}

/**
 * Generate a signing key with GPG, named as given and without a passphrase, so
 * that commits can be signed without a prompt. Resolves with the key's id.
 */
export async function generateSecretKey(repo: Repo, who: { name: string; email: string }): Promise<string> {
  const program = (await signingProgram(repo)) ?? 'gpg'
  const parameters = [
    '%no-protection',
    'Key-Type: eddsa',
    'Key-Curve: Ed25519',
    `Name-Real: ${who.name}`,
    `Name-Email: ${who.email}`,
    'Expire-Date: 0',
    '%commit',
    '',
  ].join('\n')
  const generated = await runProgram(program, ['--batch', '--gen-key'], parameters)
  if (generated.exitCode !== 0) throw new Error(gpgSays(generated))
  // gpg prints "gpg: key ABCDEF01: secret key exported", naming it shortly; the id to sign with is the long one.
  const said = /key ([0-9A-F]{8,40}):/i.exec(`${generated.stderr}\n${generated.stdout}`)?.[1]
  const keys = await listSecretKeys(repo)
  const made = keys.find((key) => said && key.id.toLowerCase().startsWith(said.toLowerCase())) ?? keys.find((key) => key.email === who.email)
  if (!made) throw new Error(`GPG made a key, but did not say which: ${gpgSays(generated)}`)
  return made.id
}

/** A public key in the form to upload to a hosting service. */
export async function exportPublicKey(repo: Repo, keyId: string): Promise<string> {
  const exported = await runProgram((await signingProgram(repo)) ?? 'gpg', ['--armor', '--export', keyId])
  if (exported.exitCode !== 0 || !exported.stdout.trim()) throw new Error(gpgSays(exported) || `GPG has no public key ${keyId}.`)
  return exported.stdout
}

/** What gpg said of a failure, in the lines it wrote. */
function gpgSays(result: { stdout: string; stderr: string }): string {
  return (result.stderr.trim() || result.stdout.trim()).split('\n').filter((line) => !line.startsWith('[GNUPG:]') && !line.startsWith('gpg: no running')).slice(0, 4).join('\n')
}

/**
 * Whether a commit is signed, and if it is whether its signature holds. Git
 * verifies it with the signing program: for SSH signatures, only when
 * `gpg.ssh.allowedSignersFile` names who may have signed.
 */
export async function commitSignature(repo: Repo, sha: string): Promise<CommitSignature> {
  // Reading the commit itself says whether there is a signature at all, without running anything.
  const commit = await repo.run(['cat-file', 'commit', sha])
  if (!/^gpgsig /m.test(commit.stdout)) return { signed: false }
  // Git tells, of a signature: whether it holds, the key, and who signed: a name with an address for
  // OpenPGP, and the address alone for SSH.
  const verified = await repo.run(['log', '-1', '--format=%G?%x01%GK%x01%GS', sha], { allowFailure: true, timeoutMs: 20_000 })
  const [code = '', key = '', who = ''] = verified.stdout.trim().split('\x01')
  const validity: Exclude<CommitSignature, { signed: false }>['validity'] =
    code === 'G' ? 'good' : code === 'U' ? 'unknown' : code === 'B' ? 'bad' : code === 'X' || code === 'Y' ? 'expired' : code === 'R' ? 'revoked' : 'error'
  const named = /^(.*?)\s*<([^>]*)>$/.exec(who.trim())
  return { signed: true, validity, key, signer: named ? named[1] : who.trim(), email: named ? named[2] : '' }
}
