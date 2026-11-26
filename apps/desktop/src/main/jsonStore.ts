import { app } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'

/** Small JSON documents kept in the user data directory. */
export async function readJson<T>(name: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(path.join(app.getPath('userData'), name), 'utf8')) as T
  } catch {
    return fallback
  }
}

export async function writeJson<T>(name: string, value: T): Promise<void> {
  const dir = app.getPath('userData')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
