import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const extraDirs: string[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const dir of extraDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeProfileDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-secrets-e2e-'))
  extraDirs.push(dir)
  await fs.writeFile(
    path.join(dir, 'profiles.json'),
    JSON.stringify([
      { id: 'default', name: 'Default', authorName: '', email: '', syncGitconfig: false },
      { id: 'work', name: 'Work', authorName: '', email: '', syncGitconfig: false },
    ]),
  )
  await fs.mkdir(path.join(dir, 'profiles', 'work'), { recursive: true })
  return dir
}

async function openPreferencesSecrets(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Preferences' }).click()
  await page.getByTestId('preferences').waitFor()
  await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: 'Secrets' }).click()
  await page.getByTestId('preferences-secrets').waitFor()
}

async function readAllDiagnosticLogs(userDataDir: string): Promise<string> {
  const logsDir = path.join(userDataDir, 'logs')
  let entries: string[]
  try {
    entries = await fs.readdir(logsDir)
  } catch {
    return ''
  }
  const contents = await Promise.all(
    entries
      .filter((name) => name.endsWith('.log'))
      .map((name) => fs.readFile(path.join(logsDir, name), 'utf8').catch(() => '')),
  )
  return contents.join('\n')
}

describe('managed secrets store', () => {
  test('manages secrets in Preferences, enforces write-only DOM/IPC/logs, warns on referenced delete, persists across restarts, and isolates profiles', async () => {
    const userDataDir = await makeProfileDataDir()

    // Seed a profile MCP config referencing `${secret:GITHUB_MCP_TOKEN}` in env and headers.
    const agentRuntimeDir = path.join(userDataDir, 'agent-runtime')
    await fs.mkdir(agentRuntimeDir, { recursive: true })
    await fs.writeFile(
      path.join(agentRuntimeDir, 'mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            github: {
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-github'],
              env: {
                GITHUB_TOKEN: '${secret:GITHUB_MCP_TOKEN}',
              },
            },
            'remote-api': {
              url: 'https://api.example.com/mcp',
              headers: {
                Authorization: 'Bearer ${secret:GITHUB_MCP_TOKEN}',
              },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const initialValue = 'e2e-secret-v1-never-visible-97'
    const rotatedValue = 'e2e-secret-v2-rotated-97'

    app = await launchApp({ userDataDir, mockClipboard: true })
    let { page } = app

    await openPreferencesSecrets(page)
    await page.getByTestId('secrets-empty').waitFor()
    expect(await page.getByTestId('secrets-plaintext-warning').count()).toBe(0)

    // 1. Add secret.
    await page.getByTestId('secrets-add').click()
    const addDialog = page.getByRole('dialog', { name: 'Add secret' })
    await addDialog.waitFor()
    await addDialog.getByLabel('Name').fill('GITHUB_MCP_TOKEN')
    await addDialog.getByLabel('Value').fill(initialValue)
    await addDialog.getByLabel('Description').fill('GitHub MCP token')
    await addDialog.getByRole('button', { name: 'Save secret' }).click()
    await addDialog.waitFor({ state: 'hidden' })

    const row = page.locator('[data-testid="secret-row"][data-secret-name="GITHUB_MCP_TOKEN"]')
    await row.waitFor()
    expect((await row.getByTestId('secret-masked-value').textContent())?.trim()).toBe('••••••••')
    expect((await row.getByTestId('secret-encrypted-badge').textContent())?.trim()).toBe('Encrypted')
    expect((await row.getByTestId('secret-description').textContent())?.trim()).toBe('GitHub MCP token')
    expect(await row.getByTestId('secret-references').textContent()).toContain('Used in 2 places')

    // 2. Value is never visible in DOM or returned over IPC after save.
    const domAfterSave = await page.evaluate(() => document.documentElement.outerHTML)
    expect(domAfterSave).not.toContain(initialValue)

    const ipcListJson = await page.evaluate(async () => {
      const result = await window.opengit.invoke('secrets.list', [])
      return JSON.stringify(result)
    })
    expect(ipcListJson).toContain('GITHUB_MCP_TOKEN')
    expect(ipcListJson).not.toContain(initialValue)

    // On disk, secrets.json stores encrypted ciphertext rather than plaintext.
    const secretsJsonPath = path.join(userDataDir, 'secrets.json')
    const rawDisk = await fs.readFile(secretsJsonPath, 'utf8')
    expect(rawDisk).not.toContain(initialValue)
    expect(rawDisk).toContain('"valueEncrypted"')

    // 3. Copy placeholder copies `${secret:GITHUB_MCP_TOKEN}`, never the value.
    await row.getByTestId('secret-copy-placeholder').click()
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const result = await window.opengit.invoke<string>('app.readClipboardText', [])
          return result.ok ? result.value : ''
        }),
      )
      .toBe('${secret:GITHUB_MCP_TOKEN}')

    // 4. Case-insensitive duplicate name is rejected in the add dialog.
    await page.getByTestId('secrets-add').click()
    const dupDialog = page.getByRole('dialog', { name: 'Add secret' })
    await dupDialog.waitFor()
    await dupDialog.getByLabel('Name').fill('github_mcp_token')
    await dupDialog.getByLabel('Value').fill('another-val')
    await dupDialog.getByRole('button', { name: 'Save secret' }).click()
    await expect.poll(async () => (await dupDialog.textContent()) ?? '').toContain('cannot differ only by case')
    await dupDialog.getByRole('button', { name: 'Cancel' }).click()
    await dupDialog.waitFor({ state: 'hidden' })

    // 5. Edit description (name remains immutable).
    await row.getByTestId('secret-edit-description').click()
    const editDialog = page.getByRole('dialog', { name: 'Edit "GITHUB_MCP_TOKEN"' })
    await editDialog.waitFor()
    await editDialog.getByLabel('Description').fill('Rotated GitHub MCP token')
    await editDialog.getByRole('button', { name: 'Save' }).click()
    await editDialog.waitFor({ state: 'hidden' })
    await expect
      .poll(async () => (await row.getByTestId('secret-description').textContent())?.trim() ?? '')
      .toBe('Rotated GitHub MCP token')

    // 6. Replace value: dialog never prefills previous value and never exposes new value after save.
    await row.getByTestId('secret-replace-value').click()
    const replaceDialog = page.getByRole('dialog', { name: 'Replace value for "GITHUB_MCP_TOKEN"' })
    await replaceDialog.waitFor()
    const newValueField = replaceDialog.getByLabel('New value')
    expect(await newValueField.inputValue()).toBe('')
    await newValueField.fill(rotatedValue)
    await replaceDialog.getByRole('button', { name: 'Replace value' }).click()
    await replaceDialog.waitFor({ state: 'hidden' })

    const domAfterReplace = await page.evaluate(() => document.documentElement.outerHTML)
    expect(domAfterReplace).not.toContain(initialValue)
    expect(domAfterReplace).not.toContain(rotatedValue)
    const rawDiskAfterReplace = await fs.readFile(secretsJsonPath, 'utf8')
    expect(rawDiskAfterReplace).not.toContain(rotatedValue)

    // 7. Profile isolation: `work` profile does not see Default profile's secret.
    await app.close()
    app = await launchApp({ userDataDir, profile: 'work' })
    page = app.page
    await openPreferencesSecrets(page)
    await page.getByTestId('secrets-empty').waitFor()
    expect(await page.getByTestId('secret-row').count()).toBe(0)

    // 8. Restart in Default profile retains secret metadata and references; delete warns with affected MCP servers.
    await app.close()
    app = await launchApp({ userDataDir })
    page = app.page
    await openPreferencesSecrets(page)
    const persistedRow = page.locator('[data-testid="secret-row"][data-secret-name="GITHUB_MCP_TOKEN"]')
    await persistedRow.waitFor()
    expect((await persistedRow.getByTestId('secret-description').textContent())?.trim()).toBe('Rotated GitHub MCP token')
    expect(await persistedRow.getByTestId('secret-references').textContent()).toContain('Used in 2 places')

    await persistedRow.getByTestId('secret-delete').click()
    const deleteDialog = page.getByRole('dialog', { name: 'Delete referenced secret "GITHUB_MCP_TOKEN"?' })
    await deleteDialog.waitFor()
    const refsText = (await deleteDialog.getByTestId('secret-delete-references').textContent()) ?? ''
    expect(refsText).toContain('MCP server "github" (env.GITHUB_TOKEN)')
    expect(refsText).toContain('MCP server "remote-api" (headers.Authorization)')
    await deleteDialog.getByRole('button', { name: 'Delete anyway' }).click()
    await deleteDialog.waitFor({ state: 'hidden' })
    await page.getByTestId('secrets-empty').waitFor()

    // 9. Diagnostic logs never contain either saved secret value.
    await app.close()
    app = null
    const logs = await readAllDiagnosticLogs(userDataDir)
    expect(logs).not.toContain(initialValue)
    expect(logs).not.toContain(rotatedValue)
  })

  test('shows plaintext-fallback warning banner when OS keychain encryption is unavailable and clears after re-encrypting', async () => {
    const userDataDir = await makeProfileDataDir()
    const plainValue = 'plaintext-fallback-secret-97'
    const reencryptedValue = 'reencrypted-secret-97'

    app = await launchApp({
      userDataDir,
      env: { OPENGIT_MOCK_KEYCHAIN_UNAVAILABLE: '1' },
    })
    let { page } = app

    await openPreferencesSecrets(page)
    const banner = page.getByTestId('secrets-plaintext-warning')
    await banner.waitFor()
    expect(await banner.textContent()).toContain('OS keychain encryption is unavailable')

    // Save a secret while keychain is unavailable.
    await page.getByTestId('secrets-add').click()
    const addDialog = page.getByRole('dialog', { name: 'Add secret' })
    await addDialog.waitFor()
    await addDialog.getByLabel('Name').fill('FALLBACK_SECRET')
    await addDialog.getByLabel('Value').fill(plainValue)
    await addDialog.getByRole('button', { name: 'Save secret' }).click()
    await addDialog.waitFor({ state: 'hidden' })

    const row = page.locator('[data-testid="secret-row"][data-secret-name="FALLBACK_SECRET"]')
    await row.waitFor()
    expect((await row.getByTestId('secret-plaintext-badge').textContent())?.trim()).toBe('Plain text')
    expect((await row.getByTestId('secret-masked-value').textContent())?.trim()).toBe('••••••••')

    // Even in plaintext fallback mode, the value must never appear in the DOM or IPC list.
    expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain(plainValue)

    // Relaunch with keychain available: warning banner still alerts that an existing secret is stored in plaintext.
    await app.close()
    app = await launchApp({ userDataDir })
    page = app.page

    await openPreferencesSecrets(page)
    const remainingBanner = page.getByTestId('secrets-plaintext-warning')
    await remainingBanner.waitFor()
    expect(await remainingBanner.textContent()).toContain('Some stored secrets are saved in plain text')

    // Replacing value re-encrypts the secret and clears the warning banner.
    const rowAfterRestart = page.locator('[data-testid="secret-row"][data-secret-name="FALLBACK_SECRET"]')
    await rowAfterRestart.getByTestId('secret-replace-value').click()
    const replaceDialog = page.getByRole('dialog', { name: 'Replace value for "FALLBACK_SECRET"' })
    await replaceDialog.waitFor()
    await replaceDialog.getByLabel('New value').fill(reencryptedValue)
    await replaceDialog.getByRole('button', { name: 'Replace value' }).click()
    await replaceDialog.waitFor({ state: 'hidden' })

    await expect
      .poll(async () => (await rowAfterRestart.getByTestId('secret-encrypted-badge').textContent())?.trim() ?? '')
      .toBe('Encrypted')
    await expect.poll(() => page.getByTestId('secrets-plaintext-warning').count()).toBe(0)

    const diskContent = await fs.readFile(path.join(userDataDir, 'secrets.json'), 'utf8')
    expect(diskContent).not.toContain(plainValue)
    expect(diskContent).not.toContain(reencryptedValue)
  })
})
