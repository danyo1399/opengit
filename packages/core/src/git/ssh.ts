import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface SshKeyOptions {
  /** File name without extension, e.g. `id_ed25519_github`. */
  name: string
  comment: string
  passphrase?: string
  bits?: number
  /** Directory to write to; defaults to `~/.ssh`. */
  dir?: string
}

export interface SshKey {
  /** Absolute path of the private key. */
  privateKeyPath: string
  publicKey: string
  algorithm: string
  bits: number
}

/** Generate an SSH key pair with `ssh-keygen`. Fails when the key already exists. */
export async function generateSshKey(options: SshKeyOptions): Promise<SshKey> {
  const dir = options.dir ?? sshDir()
  if (options.name === '' || options.name === '.' || options.name === '..' || options.name !== path.basename(options.name)) {
    throw new Error(`Invalid key name: ${options.name}`)
  }
  const privateKeyPath = path.resolve(dir, options.name)
  const publicKeyPath = `${privateKeyPath}.pub`
  // ssh-keygen would ask whether to overwrite; this engine can only fail.
  if ((await isFile(privateKeyPath)) || (await isFile(publicKeyPath))) {
    throw new Error(`A key named ${options.name} already exists in ${dir}`)
  }
  // ed25519 has one fixed size; RSA is used when a bit length is requested.
  const rsa = options.bits !== undefined && options.bits >= 2048
  await fs.mkdir(dir, { recursive: true })
  await sshKeygen([
    '-t',
    rsa ? 'rsa' : 'ed25519',
    ...(rsa ? ['-b', String(options.bits)] : ['-a', '100']),
    '-C',
    options.comment,
    '-f',
    privateKeyPath,
    '-N',
    options.passphrase ?? '',
    '-q',
  ])
  const publicKey = (await fs.readFile(publicKeyPath, 'utf8')).trim()
  return { privateKeyPath, publicKey, ...describe(publicKey) }
}

/** Public keys already present in `~/.ssh`. */
export async function listSshKeys(dir?: string): Promise<SshKey[]> {
  const location = dir ?? sshDir()
  const files = await fs.readdir(location).catch<string[]>(() => [])
  const keys: SshKey[] = []
  for (const file of files.filter((name) => name.endsWith('.pub')).sort()) {
    const privateKeyPath = path.resolve(location, file.slice(0, -'.pub'.length))
    if (!(await isFile(privateKeyPath))) continue
    // One unreadable entry must not hide the other keys.
    const text = await fs.readFile(path.resolve(location, file), 'utf8').catch(() => null)
    if (text === null) continue
    const publicKey = text.trim()
    keys.push({ privateKeyPath, publicKey, ...describe(publicKey) })
  }
  return keys
}

const sshDir = (): string => path.join(os.homedir(), '.ssh')

const isFile = (file: string): Promise<boolean> =>
  fs.stat(file).then(
    (stat) => stat.isFile(),
    () => false,
  )

function sshKeygen(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    // stdin is closed so that an unexpected question fails instead of waiting for an answer.
    execFile('ssh-keygen', args, { encoding: 'utf8', timeout: 120_000 }, (error, stdout, stderr) => {
      if (error === null) return resolve()
      const notFound = (error as NodeJS.ErrnoException).code === 'ENOENT'
      reject(new Error(notFound ? 'ssh-keygen was not found on PATH' : `ssh-keygen failed: ${(stderr || stdout || error.message).trim()}`))
    }).stdin?.end()
  })
}

/** Algorithm and size of an OpenSSH public key: `<type> <base64 blob> <comment>`. */
function describe(publicKey: string): { algorithm: string; bits: number } {
  const [type = '', blob = ''] = publicKey.split(' ')
  const secureKey = type.startsWith('sk-')
  if (type.includes('ed25519')) return { algorithm: secureKey ? 'ed25519-sk' : 'ed25519', bits: 256 }
  // The curve, and with it the size, is part of an ECDSA type name.
  const curve = /nistp(\d+)/.exec(type)
  if (curve !== null) return { algorithm: secureKey ? 'ecdsa-sk' : 'ecdsa', bits: Number(curve[1]) }

  // RSA and DSA sizes only exist inside the blob, as the big-endian key numbers.
  const numbers = keyNumbers(Buffer.from(blob, 'base64'))
  const size = type === 'ssh-rsa' ? bitLength(numbers[2]) : type === 'ssh-dss' ? bitLength(numbers[1]) : 0
  return { algorithm: type === 'ssh-rsa' ? 'rsa' : type === 'ssh-dss' ? 'dss' : type, bits: size }
}

/** The length-prefixed numbers in a public key blob; the first is the type name. */
function keyNumbers(blob: Buffer): Buffer[] {
  const numbers: Buffer[] = []
  let offset = 0
  while (offset + 4 <= blob.length) {
    const length = blob.readUInt32BE(offset)
    offset += 4
    numbers.push(blob.subarray(offset, offset + length))
    offset += length
  }
  return numbers
}

/** Bits of an SSH mpint: big-endian, with a leading zero byte that only marks it positive. */
function bitLength(number: Buffer | undefined): number {
  if (number === undefined) return 0
  const first = number.findIndex((byte) => byte !== 0)
  return first === -1 ? 0 : (number.length - first - 1) * 8 + number[first].toString(2).length
}
