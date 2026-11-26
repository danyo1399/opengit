import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { commit } from '../src/git/commit'
import { commitSignature, exportPublicKey, generateSecretKey, listSecretKeys, parseSecretKeys, setSigningConfig, signingConfig } from '../src/git/signing'
import { createTempRepo, type TestRepo } from './helpers'

const LISTED = [
  'sec:-:4096:1:1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D:1600000000:1700000000::u:::scESCA::::::23::0:',
  'fpr:::::::::1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D:',
  'uid:-::::1600000000::1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D::Ada Lovelace <ada@example.com>::::::::::0:',
  'uid:-::::1600000001::1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D::Ada King <countess@example.com>::::::::::0:',
  'ssb:-:4096:1:0F0E0D0C0B0A09080F0E0D0C0B0A09080F0E0D0C:1600000000::::::e:::',
  'sec:u:255:22:ABCDEF0123456789ABCDEF0123456789ABCDEF01:1700000000::::::u:::scESC::::::23::0:',
  'fpr:::::::::ABCDEF0123456789ABCDEF0123456789ABCDEF01:',
  'uid:-::::1700000000::ABCDEF0123456789ABCDEF0123456789ABCDEF01::Grace Hopper <grace@navy.mil>::::::::::0:',
  'sec:r:2048:1:DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF:1500000000::::::r:::sc::::::23::0:',
  'uid:-::::1500000000::DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF::Old Key <old@example.com>::::::::::0:',
  'sec:e:2048:1:EXPIRED000000000000000000000000000001:1400000000:1500000000::e:::sc::::::23::0:',
  'uid:-::::1400000000::EXPIRED000000000000000000000000000001::Gone <gone@example.com>::::::::::0:',
  '',
].join('\n')

/** Make an SSH key pair for signing, and the file that says its address may have signed. */
async function sshKey(dir: string, name: string, comment: string): Promise<{ publicFile: string; principals: string }> {
  const file = path.join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file])
  const publicFile = `${file}.pub`
  const [type, material] = (await fs.readFile(publicFile, 'utf8')).trim().split(' ')
  return { publicFile, principals: `${comment} ${type} ${material}\n` }
}

describe('parseSecretKeys', () => {
  it('lists the keys in use by id, with the first name and address of each, and leaves out the rest', () => {
    expect(parseSecretKeys(LISTED)).toEqual([
      { id: '1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D', name: 'Ada Lovelace', email: 'ada@example.com' },
      { id: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01', name: 'Grace Hopper', email: 'grace@navy.mil' },
    ])
    expect(parseSecretKeys('')).toEqual([])
  })
})

describe('signingConfig', () => {
  it('reads nothing set as no signing with OpenPGP, and keeps what it is told, in the repository', async () => {
    const r = await createTempRepo()
    expect(await signingConfig(r.repo)).toEqual({ signCommits: false, signTags: false, format: 'openpgp', key: '', gpgProgram: '', allowedSigners: '' })
    await setSigningConfig(r.repo, { signCommits: true, format: 'ssh', key: '/keys/id.pub', allowedSigners: '/keys/signers' })
    expect(await signingConfig(r.repo)).toMatchObject({ signCommits: true, signTags: false, format: 'ssh', key: '/keys/id.pub', allowedSigners: '/keys/signers' })
    // The user's own settings are named the same way, so anything else made with them follows.
    expect((await r.git(['config', '--local', '--get', 'commit.gpgsign'])).trim()).toBe('true')
    expect((await r.git(['config', '--local', '--get', 'gpg.format'])).trim()).toBe('ssh')
    // A field left out is kept; one set to nothing is taken out of the repository's settings.
    await setSigningConfig(r.repo, { signCommits: false, allowedSigners: '' })
    expect(await signingConfig(r.repo)).toMatchObject({ signCommits: false, signTags: false, format: 'ssh', key: '/keys/id.pub', allowedSigners: '' })
    await r.git(['config', '--local', '--unset', 'gpg.format'])
  })
})

describe('commit signatures', () => {
  async function repository(): Promise<TestRepo> {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('First')
    return r
  }

  it('says of a commit without a signature that it has none', async () => {
    const r = await repository()
    expect(await commitSignature(r.repo, (await r.git(['rev-parse', 'HEAD'])).trim())).toEqual({ signed: false })
  })

  it('holds for a commit signed with an SSH key that is allowed to have signed it', async () => {
    const r = await repository()
    const { publicFile, principals } = await sshKey(r.dir, 'signing-key', 'ada@example.com')
    const allowed = path.join(r.dir, 'allowed_signers')
    await fs.writeFile(allowed, principals)
    await setSigningConfig(r.repo, { signCommits: true, format: 'ssh', key: publicFile, allowedSigners: allowed })

    // Signed by git itself when the commit is made, as the repository is told to.
    await r.write('b.txt', 'two\n')
    await r.git(['add', 'b.txt'])
    await commit(r.repo, { message: 'Second' })
    const head = (await r.git(['rev-parse', 'HEAD'])).trim()
    expect(await r.git(['cat-file', 'commit', head])).toContain('gpgsig -----BEGIN SSH SIGNATURE-----')
    // The key is named by its fingerprint, and the signer by the address allowed to have signed.
    expect(await commitSignature(r.repo, head)).toEqual({
      signed: true,
      validity: 'good',
      key: expect.stringMatching(/^SHA256:/),
      signer: 'ada@example.com',
      email: '',
    })
    // The one before it is as it was.
    expect(await commitSignature(r.repo, (await r.git(['rev-parse', 'HEAD~1'])).trim())).toEqual({ signed: false })
  })

  it('cannot be checked without the file of who may have signed, and is of unknown validity for another key', async () => {
    const r = await repository()
    const { publicFile } = await sshKey(r.dir, 'signing-key', 'ada@example.com')
    await setSigningConfig(r.repo, { signCommits: true, format: 'ssh', key: publicFile })
    await r.write('b.txt', 'two\n')
    await r.git(['add', 'b.txt'])
    await commit(r.repo, { message: 'Second' })
    const head = (await r.git(['rev-parse', 'HEAD'])).trim()
    expect(await commitSignature(r.repo, head)).toMatchObject({ signed: true, validity: 'error' })
    // Another key altogether is allowed: the signature is there, and git gives it an unknown validity, naming no signer.
    const { principals } = await sshKey(r.dir, 'another-key', 'someone@elsewhere.org')
    const allowed = path.join(r.dir, 'allowed_signers')
    await fs.writeFile(allowed, principals)
    await setSigningConfig(r.repo, { allowedSigners: allowed })
    expect(await commitSignature(r.repo, head)).toMatchObject({ signed: true, validity: 'unknown', signer: '' })
  })
})

describe('with GPG', () => {
  /**
   * A stand-in for gpg, told of by `gpg.program`: it answers what gpg would to
   * the three requests, and records what it was asked. It says nothing of gpg
   * itself, only of what opengit asks of it.
   */
  async function standIn(r: TestRepo): Promise<{ asked: () => Promise<string> }> {
    const script = path.join(r.dir, 'gpg')
    const log = path.join(r.dir, 'gpg.log')
    await fs.writeFile(
      script,
      [
        '#!/bin/sh',
        `echo "gpg $*" >> '${log}'`,
        'case "$1" in',
        `  --list-secret-keys) printf '%s' '${LISTED.replaceAll("'", "'\\\\''")}' ;;`,
        `  --batch) cat >> '${log}'.stdin; echo "gpg: key 1A2B3C4D5E6F70819A2B3C4D: secret key exported" >&2 ;;`,
        '  --armor) echo "-----BEGIN PGP PUBLIC KEY BLOCK-----" ;;',
        '  *) exit 2 ;;',
        'esac',
        '',
      ].join('\n'),
    )
    await fs.chmod(script, 0o755)
    await r.git(['config', 'gpg.program', script])
    return { asked: async () => fs.readFile(log, 'utf8') }
  }

  it('lists the keys, generates one named as asked, and exports a public key', async () => {
    const r = await createTempRepo()
    const gpg = await standIn(r)
    expect(await listSecretKeys(r.repo)).toEqual([
      { id: '1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D', name: 'Ada Lovelace', email: 'ada@example.com' },
      { id: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01', name: 'Grace Hopper', email: 'grace@navy.mil' },
    ])
    // Asked of the program the repository names, as gpg is asked.
    expect(await gpg.asked()).toContain('--list-secret-keys --with-colons --keyid-format=long')

    const id = await generateSecretKey(r.repo, { name: 'Ada Lovelace', email: 'ada@example.com' })
    expect(id).toBe('1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D')
    const given = await fs.readFile(`${path.join(r.dir, 'gpg.log')}.stdin`, 'utf8')
    expect(given).toContain('Name-Email: ada@example.com')
    expect(given).toContain('Name-Real: Ada Lovelace')
    expect(given).toContain('%no-protection')

    expect(await exportPublicKey(r.repo, id)).toContain('BEGIN PGP PUBLIC KEY BLOCK')
  })
})
