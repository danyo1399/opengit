import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp, type LaunchOptions } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

/** Make an SSH key pair for signing, and the line that says its address may have signed. */
async function keyPair(dir: string, name: string, comment: string): Promise<{ publicFile: string; principals: string }> {
  const file = path.join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file])
  const publicFile = `${file}.pub`
  const [type, material] = (await fs.readFile(publicFile, 'utf8')).trim().split(' ')
  return { publicFile, principals: `${comment} ${type} ${material}\n` }
}

async function open(fixture: Fixture, options: LaunchOptions = {}): Promise<LaunchedApp> {
  app = await launchApp({ ...options, openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

async function preferences(page: Page, section: string): Promise<void> {
  if (await page.getByRole('tab', { name: 'Preferences' }).count()) await page.getByRole('tab', { name: 'Preferences' }).click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: section, exact: true }).click()
}

/** The repository's tab, and the n-th row of the graph's commit in the right panel. */
const repoTab = (page: Page) => page.locator('[data-tab-id^="repo:"]').first()
async function showCommit(page: Page, row: number): Promise<void> {
  await page.locator('[data-testid="graph-row"]').nth(row).click()
  await page.getByTestId('commit-title').waitFor()
}
/** A git setting of the repository, and an empty string while it is not set. */
const setting = (fixture: Fixture, key: string): string => {
  try {
    return fixture.git(['config', '--get', key]).trim()
  } catch {
    return ''
  }
}

/** What `gpg --list-secret-keys --with-colons --keyid-format=long` says of two keys. */
const LISTED = [
  'sec:-:4096:1:1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D:1600000000:1700000000::u:::scESCA::::::23::0:',
  'fpr:::::::::1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D:',
  'uid:-::::1600000000::1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D::Ada Lovelace <ada@example.com>::::::::::0:',
  'sec:u:255:22:ABCDEF0123456789ABCDEF0123456789ABCDEF01:1700000000::::::u:::scESC::::::23::0:',
  'fpr:::::::::ABCDEF0123456789ABCDEF0123456789ABCDEF01:',
  'uid:-::::1700000000::ABCDEF0123456789ABCDEF0123456789ABCDEF01::Grace Hopper <grace@navy.mil>::::::::::0:',
  '',
].join('\n')

describe('commit signing', () => {
  test('signs commits with an SSH key chosen in the preferences, shows on each commit whether its signature holds, and signs a tag', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
    })
    const key = await keyPair(fixture.root, 'signing-key', 'ada@example.com')
    const allowed = fixture.path('allowed_signers')
    await fs.writeFile(allowed, key.principals)
    const { page } = await open(fixture, { picks: [key.publicFile, allowed] })
    await preferences(page, 'Commit signing')
    const toggle = (label: string) => page.getByRole('switch', { name: label })
    const choose = () => page.getByRole('button', { name: 'Choose…' })

    // Nothing is signed until it is set up: the format, the key, and who may have signed.
    expect(await toggle('Sign commits').getAttribute('aria-checked')).toBe('false')
    await page.getByRole('radio', { name: 'SSH' }).click()
    expect(await page.getByTestId('ssh-signing-key').innerText()).toBe('None chosen')
    await choose().nth(0).click()
    await expect.poll(() => page.getByTestId('ssh-signing-key').innerText()).toContain('signing-key.pub')
    await choose().nth(1).click()
    await expect.poll(() => page.getByTestId('allowed-signers').innerText()).toContain('allowed_signers')
    await toggle('Sign commits').click()
    await expect.poll(() => toggle('Sign commits').getAttribute('aria-checked')).toBe('true')
    // It is git's own configuration, so the command line signs the same way.
    expect(setting(fixture, 'gpg.format')).toBe('ssh')
    expect(setting(fixture, 'commit.gpgsign')).toBe('true')
    expect(setting(fixture, 'user.signingkey')).toBe(key.publicFile)
    expect(setting(fixture, 'gpg.ssh.allowedSignersFile')).toBe(allowed)

    // A commit made in the app is signed, and its signature holds.
    await repoTab(page).click()
    await fixture.write('a.txt', 'a\n')
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').waitFor()
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Signed work')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '-1', '--format=%s']).trim(), (subject) => subject === 'Signed work', 'the commit to be made')
    expect(fixture.git(['cat-file', 'commit', 'HEAD'])).toContain('gpgsig -----BEGIN SSH SIGNATURE-----')
    expect(fixture.git(['verify-commit', 'HEAD']).trim()).toBe('')
    await showCommit(page, 0)
    const badge = page.getByTestId('commit-signature')
    await badge.waitFor()
    expect(await badge.innerText()).toBe('Verified')
    expect(await badge.getAttribute('data-validity')).toBe('good')
    expect(await badge.getAttribute('data-tip')).toContain('Good signature from ada@example.com.')
    // The commit made before any of this was signed carries no signature, and no badge.
    await page.getByTestId('close-commit').click()
    await showCommit(page, 1)
    expect(await page.getByTestId('commit-signature').count()).toBe(0)
    await page.getByTestId('close-commit').click()

    // Without the file of who may have signed, the signature is there, and cannot be checked.
    fixture.git(['config', '--unset', 'gpg.ssh.allowedSignersFile'])
    await showCommit(page, 0)
    await expect.poll(() => badge.getAttribute('data-validity')).toBe('error')
    expect(await badge.innerText()).toBe('Signed')
    await page.getByTestId('close-commit').click()

    // With another key allowed instead, it is of unknown validity: not a verification.
    const other = await keyPair(fixture.root, 'other-key', 'someone@elsewhere.org')
    await fs.writeFile(allowed, other.principals)
    fixture.git(['config', 'gpg.ssh.allowedSignersFile', allowed])
    await showCommit(page, 0)
    await expect.poll(() => badge.getAttribute('data-validity')).toBe('unknown')
    expect(await badge.innerText()).toBe('Unverified')
    await page.getByTestId('close-commit').click()

    // A tag is signed when asked, as the setting says by default.
    await fs.writeFile(allowed, key.principals)
    await preferences(page, 'Commit signing')
    await toggle('Sign tags').click()
    await repoTab(page).click()
    await showCommit(page, 0)
    await page.getByRole('button', { name: 'Tag', exact: true }).click()
    const createTag = page.getByRole('dialog')
    await createTag.getByLabel('Tag name').fill('v1.0.0')
    await createTag.getByLabel('Message').fill('First release')
    expect(await createTag.getByLabel('Sign the tag').isChecked()).toBe(true)
    await createTag.getByRole('button', { name: 'Create tag' }).click()
    await waitFor(() => fixture.git(['tag', '--list']).trim(), (tags) => tags === 'v1.0.0', 'the tag to be made')
    expect(fixture.git(['cat-file', 'tag', 'v1.0.0'])).toContain('-----BEGIN SSH SIGNATURE-----')
    expect(fixture.git(['verify-tag', 'v1.0.0']).trim()).toBe('')
  })

  test('chooses a GPG key, generates one and copies its public key, all through the gpg program', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Base')
    })
    // A stand-in for gpg, first on the app's PATH: it answers what gpg would, and keeps what it was asked.
    const bin = fixture.path('bin')
    const asked = fixture.path('gpg.asked')
    await fs.mkdir(bin, { recursive: true })
    await fs.writeFile(
      path.join(bin, 'gpg'),
      [
        '#!/bin/sh',
        `echo "gpg $*" >> '${asked}'`,
        'case "$1" in',
        `  --list-secret-keys) printf '%s' '${LISTED}' ;;`,
        `  --batch) cat >> '${asked}.stdin'; echo "gpg: key 1A2B3C4D5E6F70819A2B3C4D: secret key exported" >&2 ;;`,
        '  --armor) echo "-----BEGIN PGP PUBLIC KEY BLOCK-----"; echo "mQIN"; echo "-----END PGP PUBLIC KEY BLOCK-----" ;;',
        '  *) exit 2 ;;',
        'esac',
        '',
      ].join('\n'),
    )
    await fs.chmod(path.join(bin, 'gpg'), 0o755)
    const { page } = await open(fixture, { path: bin })
    await preferences(page, 'Commit signing')
    const select = page.getByRole('combobox', { name: 'Signing key' })
    await select.waitFor()
    await select.selectOption('ABCDEF0123456789ABCDEF0123456789ABCDEF01')
    await waitFor(() => setting(fixture, 'user.signingkey'), (value) => value === 'ABCDEF0123456789ABCDEF0123456789ABCDEF01', 'the key to be chosen')
    // Asked of the program without a terminal, which it does not have here.
    expect((await fs.readFile(asked, 'utf8')).split('\n')[0]).toBe('gpg --list-secret-keys --with-colons --keyid-format=long --no-tty')

    // A key is generated with the name and address given, and chosen.
    await page.getByRole('button', { name: 'Generate a key…' }).click()
    const generate = page.getByRole('dialog')
    await generate.getByLabel('Name', { exact: true }).fill('Ada Lovelace')
    await generate.getByLabel('Email', { exact: true }).fill('ada@example.com')
    await generate.getByRole('button', { name: 'Generate key' }).click()
    await waitFor(() => setting(fixture, 'user.signingkey'), (value) => value === '1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D', 'the new key to be chosen')
    const parameters = await fs.readFile(`${asked}.stdin`, 'utf8')
    expect(parameters).toContain('Name-Real: Ada Lovelace')
    expect(parameters).toContain('Name-Email: ada@example.com')

    // Its public key, as gpg exports it, goes to the clipboard: the test stands in for that too.
    await page.evaluate(() => {
      const holder = window as unknown as { copied?: string }
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => void (holder.copied = text), readText: async () => '' },
        configurable: true,
      })
    })
    await page.getByRole('button', { name: 'Copy public key' }).click()
    await page.getByText('Public key copied').waitFor()
    expect(await page.evaluate(() => (window as unknown as { copied?: string }).copied)).toBe(
      '-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQIN\n-----END PGP PUBLIC KEY BLOCK-----\n',
    )
    expect((await fs.readFile(asked, 'utf8')).split('\n').filter(Boolean).at(-1)).toBe('gpg --armor --export 1A2B3C4D5E6F70819A2B3C4D5E6F70819A2B3C4D --no-tty')
  })
})
