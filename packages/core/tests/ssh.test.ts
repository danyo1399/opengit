import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { SshKey } from '../src/git/ssh'
import { generateSshKey, listSshKeys } from '../src/git/ssh'

/** A throwaway directory. The tests never write to the real ~/.ssh. */
async function keyDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ssh-test-'))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

/** ssh-keygen itself derives the public key from the private one, or refuses without the passphrase. */
function unlocks(privateKeyPath: string, passphrase: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('ssh-keygen', ['-y', '-P', passphrase, '-f', privateKeyPath], (error, stdout) => resolve(error === null && stdout.startsWith('ssh-')))
  })
}

/** What ssh-keygen reports as a key's size, independent of the code under test. */
function reportedSize(publicKeyPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile('ssh-keygen', ['-l', '-f', publicKeyPath], (error, stdout) =>
      error === null ? resolve(Number(stdout.split(' ')[0])) : reject(new Error(stderrOf(error, stdout))),
    )
  })
}

const stderrOf = (error: Error, stdout: string): string => ('stderr' in error ? String(error.stderr) : '') || stdout || error.message

/** Put a public key line with a matching (dummy) private key file in `dir`. */
async function placeKey(dir: string, name: string, publicKey: string): Promise<string> {
  await fs.writeFile(path.join(dir, name), 'not a real private key\n')
  await fs.writeFile(path.join(dir, `${name}.pub`), `${publicKey}\n`)
  return path.join(dir, name)
}

/** An SSH public key blob: length-prefixed strings, the first one being the type name. */
function blob(...parts: Buffer[]): string {
  return Buffer.concat(parts.flatMap((part) => [Buffer.from([part.length >>> 24, part.length >>> 16, part.length >>> 8, part.length]), part])).toString('base64')
}

/** An mpint of `significantBytes` bytes whose top bit is set, preceded by the sign byte. */
const mpint = (significantBytes: number): Buffer => Buffer.concat([Buffer.from([0]), Buffer.from([0x80]), Buffer.alloc(significantBytes - 1, 0x5a)])

describe('generateSshKey', () => {
  it('generates an ed25519 key pair and returns the public key', async () => {
    const dir = await keyDir()
    const key = await generateSshKey({ name: 'id_test', comment: 'me@example.com', dir })
    expect(key).toEqual({
      privateKeyPath: path.join(dir, 'id_test'),
      publicKey: expect.stringMatching(/^ssh-ed25519 [A-Za-z0-9+/=]+ me@example\.com$/),
      algorithm: 'ed25519',
      bits: 256,
    })
    expect(await fs.readFile(`${key.privateKeyPath}.pub`, 'utf8')).toBe(`${key.publicKey}\n`)
    expect((await fs.readdir(dir)).sort()).toEqual(['id_test', 'id_test.pub'])
    expect(await unlocks(key.privateKeyPath, '')).toBe(true)
    expect(await reportedSize(`${key.privateKeyPath}.pub`)).toBe(256)
  })

  it('protects the private key with the passphrase', async () => {
    const dir = await keyDir()
    const key = await generateSshKey({ name: 'id_protected', comment: 'with passphrase', passphrase: 's3cret phrase', dir })
    expect(await unlocks(key.privateKeyPath, 's3cret phrase')).toBe(true)
    expect(await unlocks(key.privateKeyPath, '')).toBe(false)
  })

  it('uses RSA with the requested size for 2048 bits and up', async () => {
    const dir = await keyDir()
    const key = await generateSshKey({ name: 'id_rsa', comment: 'rsa', bits: 2048, dir })
    expect(key).toMatchObject({ algorithm: 'rsa', bits: 2048, privateKeyPath: path.join(dir, 'id_rsa') })
    expect(key.publicKey).toMatch(/^ssh-rsa [A-Za-z0-9+/=]+ rsa$/)
    expect(await reportedSize(`${key.privateKeyPath}.pub`)).toBe(2048)
  })

  it('passes other sizes on to RSA', async () => {
    const dir = await keyDir()
    const key = await generateSshKey({ name: 'id_rsa3072', comment: 'rsa', bits: 3072, dir })
    expect(key).toMatchObject({ algorithm: 'rsa', bits: 3072 })
    expect(await reportedSize(`${key.privateKeyPath}.pub`)).toBe(3072)
  })

  it('makes an ed25519 key when bits is left out or is below 2048', async () => {
    const dir = await keyDir()
    expect(await generateSshKey({ name: 'default', comment: 'c', dir })).toMatchObject({ algorithm: 'ed25519', bits: 256 })
    expect(await generateSshKey({ name: 'small', comment: 'c', bits: 1024, dir })).toMatchObject({ algorithm: 'ed25519', bits: 256 })
    expect(await generateSshKey({ name: 'nonsense', comment: 'c', bits: Number.NaN, dir })).toMatchObject({ algorithm: 'ed25519', bits: 256 })
  })

  it('fails with the ssh-keygen message when the key cannot be written, and leaves nothing behind', async () => {
    const dir = await keyDir()
    // A directory where the key file has to go: ssh-keygen asks to overwrite it and gets no answer.
    await fs.mkdir(path.join(dir, 'id_test'))
    await expect(generateSshKey({ name: 'id_test', comment: 'c', dir })).rejects.toThrow(/ssh-keygen failed: .*already exists/)
    expect(await fs.readdir(dir)).toEqual(['id_test'])
  })

  it('fails when the key already exists and leaves the old key alone', async () => {
    const dir = await keyDir()
    const first = await generateSshKey({ name: 'id_test', comment: 'first', dir })
    await expect(generateSshKey({ name: 'id_test', comment: 'second', dir })).rejects.toThrow(/already exists/)
    expect(await fs.readFile(path.join(dir, 'id_test.pub'), 'utf8')).toBe(`${first.publicKey}\n`)
    expect(await listSshKeys(dir)).toEqual([first])
  })

  it('fails when only the public key file is in the way', async () => {
    const dir = await keyDir()
    await fs.writeFile(path.join(dir, 'id_test.pub'), 'ssh-ed25519 AAAA someone else\n')
    await expect(generateSshKey({ name: 'id_test', comment: 'c', dir })).rejects.toThrow(/already exists/)
    expect(await fs.readdir(dir)).toEqual(['id_test.pub'])
  })

  it('rejects a name that would escape the directory', async () => {
    const dir = await keyDir()
    for (const name of ['../escape', 'nested/key', '..', '.']) {
      await expect(generateSshKey({ name, comment: 'c', dir })).rejects.toThrow(/Invalid key name/)
    }
    expect(await fs.readdir(dir)).toEqual([])
    expect(await fs.readdir(path.dirname(dir))).not.toContain('escape')
  })

  it('never hands out the private key', async () => {
    const dir = await keyDir()
    const key = await generateSshKey({ name: 'id_test', comment: 'c', dir })
    expect(JSON.stringify(key)).not.toContain('PRIVATE KEY')
    expect(Object.keys(key).sort()).toEqual(['algorithm', 'bits', 'privateKeyPath', 'publicKey'])
  })
})

describe('listSshKeys', () => {
  it('is empty for a directory without keys and for a directory that does not exist', async () => {
    expect(await listSshKeys(await keyDir())).toEqual([])
    expect(await listSshKeys(path.join(await keyDir(), 'missing'))).toEqual([])
  })

  it('lists generated keys by name with their algorithm and size', async () => {
    const dir = await keyDir()
    const rsa = await generateSshKey({ name: 'b_rsa', comment: 'rsa', bits: 2048, dir })
    const ed = await generateSshKey({ name: 'a_ed25519', comment: 'ed', dir })
    expect(await listSshKeys(dir)).toEqual([ed, rsa])
  })

  it('needs both the public key and its private key', async () => {
    const dir = await keyDir()
    await fs.writeFile(path.join(dir, 'orphan.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 orphan\n')
    await fs.writeFile(path.join(dir, 'lonely'), 'private key without a public one\n')
    await fs.writeFile(path.join(dir, 'notes.txt'), 'not a key\n')
    expect(await listSshKeys(dir)).toEqual([])
  })

  it('skips an entry that cannot be read and lists the rest', async () => {
    const dir = await keyDir()
    const good = await generateSshKey({ name: 'a_good', comment: 'good', dir })
    // A directory with a key's name: nothing to read there.
    await fs.mkdir(path.join(dir, 'b_odd.pub'))
    await fs.writeFile(path.join(dir, 'b_odd'), 'private\n')
    expect(await listSshKeys(dir)).toEqual([good])
  })

  it('reads ECDSA keys of every curve', async () => {
    const dir = await keyDir()
    for (const [bits, curve] of [[256, 'nistp256'], [384, 'nistp384'], [521, 'nistp521']] as const) {
      const privateKeyPath = await placeKey(dir, `ec${bits}`, `ecdsa-sha2-${curve} ${blob(Buffer.from('ecdsa-sha2-nistp256'), Buffer.alloc(65))} comment`)
      expect(await listSshKeys(dir)).toContainEqual({ privateKeyPath, algorithm: 'ecdsa', bits, publicKey: expect.stringContaining(`ecdsa-sha2-${curve}`) })
    }
  })

  it('recognises keys that live on a hardware token', async () => {
    const dir = await keyDir()
    await placeKey(dir, 'sk_ed', `sk-ssh-ed25519@openssh.com ${blob(Buffer.from('sk-ssh-ed25519@openssh.com'), Buffer.alloc(32))} token`)
    await placeKey(dir, 'sk_ec', `sk-ecdsa-sha2-nistp384@openssh.com ${blob(Buffer.from('sk-ecdsa-sha2-nistp256@openssh.com'), Buffer.alloc(65))} token`)
    expect((await listSshKeys(dir)).map(({ algorithm, bits }) => [algorithm, bits])).toEqual([
      ['ecdsa-sk', 384],
      ['ed25519-sk', 256],
    ])
  })

  it('decodes the RSA size from the key blob', async () => {
    const dir = await keyDir()
    for (const [name, size] of [['r2048', 2048], ['r3072', 3072], ['r4096', 4096]] as const) {
      // RSA numbers: the type, the exponent, the modulus.
      const publicKey = `ssh-rsa ${blob(Buffer.from('ssh-rsa'), Buffer.from([1, 0, 1]), mpint(size / 8))} ${name}`
      await placeKey(dir, name, publicKey)
    }
    expect((await listSshKeys(dir)).map((key) => [key.algorithm, key.bits])).toEqual([['rsa', 2048], ['rsa', 3072], ['rsa', 4096]])
  })

  it('counts the bits of odd-sized DSA and RSA numbers exactly', async () => {
    const dir = await keyDir()
    await placeKey(dir, 'd1024', `ssh-dss ${blob(Buffer.from('ssh-dss'), mpint(128), mpint(20), mpint(128), mpint(128))} d`)
    await placeKey(dir, 'd1025', `ssh-dss ${blob(Buffer.from('ssh-dss'), Buffer.concat([Buffer.from([0, 1]), Buffer.alloc(128)]), mpint(20), mpint(128), mpint(128))} d`)
    // 127 full bytes and one with only its top seven bits, behind the sign byte: 1023 bits.
    await placeKey(dir, 'r1023', `ssh-rsa ${blob(Buffer.from('ssh-rsa'), Buffer.from([1, 0, 1]), Buffer.concat([Buffer.from([0, 0x7f]), Buffer.alloc(127)]))} r`)
    const sizes = Object.fromEntries((await listSshKeys(dir)).map((key) => [path.basename(key.privateKeyPath), key.bits]))
    expect(sizes).toEqual({ d1024: 1024, d1025: 1025, r1023: 1023 })
  })

  it('reports a type it does not know as written, with no size', async () => {
    const dir = await keyDir()
    await placeKey(dir, 'future', 'future-key-type-v1@openssh.com AAAAE3Vua25vd24 future')
    const [key]: SshKey[] = await listSshKeys(dir)
    expect(key).toMatchObject({ algorithm: 'future-key-type-v1@openssh.com', bits: 0 })
  })

  it('trims the public key line and nothing else', async () => {
    const dir = await keyDir()
    const line = `ssh-ed25519 ${blob(Buffer.from('ssh-ed25519'), Buffer.alloc(32))} trailing comment  `
    await fs.writeFile(path.join(dir, 'k.pub'), `\n${line}\n\n`)
    await fs.writeFile(path.join(dir, 'k'), 'private\n')
    expect((await listSshKeys(dir))[0]?.publicKey).toBe(line.trimEnd())
  })

  it('never includes private key material', async () => {
    const dir = await keyDir()
    await generateSshKey({ name: 'id_test', comment: 'c', dir })
    const listed = await listSshKeys(dir)
    expect(JSON.stringify(listed)).not.toContain('PRIVATE KEY')
    expect(listed[0]).toMatchObject({ algorithm: 'ed25519', bits: 256, privateKeyPath: path.join(dir, 'id_test') })
  })
})
