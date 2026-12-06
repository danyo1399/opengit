import { promises as fs } from 'node:fs'
import path from 'node:path'
import { recordActivityError } from './activity'
import { logger } from './log'
import { activeProfileDataDir } from './profiles'

const log = logger('store')

/** Small JSON documents kept in the active profile's data directory. */
export async function readJson<T>(name: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(path.join(activeProfileDataDir(), name), 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.error(`${name} unreadable; using the default`, { error })
      recordActivityError({ label: name, error })
    }
    return fallback
  }
}

export async function writeJson<T>(name: string, value: T): Promise<void> {
  const dir = activeProfileDataDir()
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
