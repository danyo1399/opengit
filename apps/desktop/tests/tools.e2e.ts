import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, openChanges, waitFor, type LaunchedApp, type LaunchOptions } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function open(fixture: Fixture, options: LaunchOptions = {}): Promise<LaunchedApp> {
  app = await launchApp({ ...options, openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

const repoTab = (page: LaunchedApp['page']) => page.locator('[data-tab-id^="repo:"]').first()
const preferencesTab = (page: LaunchedApp['page']) => page.getByRole('tab', { name: 'Preferences' })

/** Open the preferences from the repository and go to one of their sections. */
async function preferences(page: LaunchedApp['page'], section: string): Promise<void> {
  if (await preferencesTab(page).count()) await preferencesTab(page).click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: section, exact: true }).click()
}

/**
 * Change a file outside the app and wait for it to be listed, then stage it and commit it. The
 * changes are on the right panel, which opens from the graph's WIP row.
 */
async function commitAChange(page: LaunchedApp['page'], fixture: Fixture, message: string): Promise<void> {
  await fixture.write('a.txt', `${message}\n`)
  await openChanges(page)
  await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').waitFor()
  await page.getByTestId('stage-all').click()
  await page.getByRole('textbox', { name: 'Commit summary' }).fill(message)
  await page.getByTestId('commit-button').click()
}

describe('git hooks', () => {
  test('adds a hook from the preferences, which git then runs; switches it off, and edits it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await preferences(page, 'Git hooks')
    await page.getByText('No hooks in this repository').waitFor()

    await page.getByRole('button', { name: 'Add hook…' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: 'Script' }).fill('#!/bin/sh\necho "refused by the pre-commit hook" >&2\nexit 1\n')
    await dialog.getByRole('button', { name: 'Add hook' }).click()
    const hook = page.getByRole('switch', { name: 'pre-commit hook enabled' })
    await hook.waitFor()
    expect(await hook.getAttribute('aria-checked')).toBe('true')
    // Written where git looks for it, as a script git may run.
    expect((await fs.stat(path.join(fixture.dir, '.git/hooks/pre-commit'))).mode & 0o111).toBe(0o111)

    // A commit made in the app is refused by it, as one made in a terminal would be.
    await repoTab(page).click()
    await commitAChange(page, fixture, 'Blocked')
    await page.getByText('Commit failed').waitFor()
    expect(fixture.git(['log', '--format=%s', '-1']).trim()).toBe('First')
    // Staged, and not committed.
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('M  a.txt')

    // Switched off in the preferences, it no longer runs.
    await preferences(page, 'Git hooks')
    await hook.click()
    await expect.poll(() => hook.getAttribute('aria-checked')).toBe('false')
    expect(await fs.readdir(path.join(fixture.dir, '.git/hooks'))).toContain('pre-commit.disabled')
    await repoTab(page).click()
    await openChanges(page)
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Not blocked any more')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Not blocked any more', 'the commit to go through')

    // Edited to do something, and on again, it does it.
    await preferences(page, 'Git hooks')
    // Exactly "Edit": the navigation holds a "Terminal and editor" too.
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const edit = page.getByRole('dialog')
    await edit.getByRole('textbox', { name: 'Script' }).fill('#!/bin/sh\necho ran > hook-ran.txt\n')
    await edit.getByRole('button', { name: 'Save' }).click()
    await hook.click()
    await expect.poll(() => hook.getAttribute('aria-checked')).toBe('true')
    await repoTab(page).click()
    await commitAChange(page, fixture, 'With the hook on')
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'With the hook on', 'the commit to go through')
    expect(await fixture.read('hook-ran.txt')).toBe('ran\n')
  })
})

describe('git LFS', () => {
  test('says LFS is not installed, and offers nothing that would need it', async () => {
    // This machine has no git-lfs; that is the state the test relies on.
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await preferences(page, 'Git LFS')
    await page.getByText('Not installed', { exact: true }).waitFor()
    await page.getByText('No LFS', { exact: true }).waitFor()
    for (const name of ['Install LFS hooks here', 'Fetch LFS files', 'Pull LFS files', 'Push LFS files']) {
      expect(await page.getByRole('button', { name }).isDisabled(), name).toBe(true)
    }
  })

  test('installs LFS in the repository, and fetches, pulls and pushes through it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    // A stand-in for git-lfs, first on the PATH the app's git uses. It records what it is asked
    // to do, and for `install` sets up the filters the real one does.
    const bin = fixture.path('bin')
    const log = fixture.path('lfs.log')
    await fs.mkdir(bin, { recursive: true })
    await fs.writeFile(
      path.join(bin, 'git-lfs'),
      [
        '#!/bin/sh',
        `echo "git-lfs $*" >> '${log}'`,
        'case "$1" in',
        '  version) echo "git-lfs/3.6.0 (stand-in)"; exit 0 ;;',
        '  install) for kv in "clean=git-lfs clean -- %f" "smudge=git-lfs smudge -- %f" "process=git-lfs filter-process" "required=true"; do git config --local "filter.lfs.${kv%%=*}" "${kv#*=}"; done; exit 0 ;;',
        '  *) exit 0 ;;',
        'esac',
        '',
      ].join('\n'),
    )
    await fs.chmod(path.join(bin, 'git-lfs'), 0o755)
    const { page } = await open(fixture, { path: bin })

    await preferences(page, 'Git LFS')
    await page.getByText('Installed', { exact: true }).waitFor()
    await page.getByText('No LFS', { exact: true }).waitFor()
    expect(await page.getByRole('button', { name: 'Fetch LFS files' }).isDisabled()).toBe(true)

    await page.getByRole('button', { name: 'Install LFS hooks here' }).click()
    await page.getByText('Uses LFS', { exact: true }).waitFor()
    // The filters git needs to treat large files as LFS objects are in the repository's configuration.
    expect(fixture.git(['config', '--get', 'filter.lfs.smudge']).trim()).toBe('git-lfs smudge -- %f')

    for (const [label, command] of [['Fetch LFS files', 'fetch'], ['Pull LFS files', 'pull'], ['Push LFS files', 'push']]) {
      const button = page.getByRole('button', { name: label })
      await expect.poll(() => button.isEnabled()).toBe(true)
      await button.click()
      await waitFor(() => fs.readFile(log, 'utf8').catch(() => ''), (text) => text.includes(`git-lfs ${command}\n`), `${command} to be asked for`)
    }
    // `version` is how the app checks that LFS is there.
    // Everything else the stand-in was asked is the check that LFS is installed, which the page
    // makes again after each action.
    const calls = (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean)
    expect(calls.filter((call) => call !== 'git-lfs version')).toEqual(['git-lfs install --local', 'git-lfs fetch', 'git-lfs pull', 'git-lfs push'])
  })
})

describe('SSH keys', () => {
  test('lists the keys of the .ssh folder, and generates one without a passphrase', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    // The app is given a home folder of its own, so that no key comes near the user's.
    const home = fixture.path('home')
    await fs.mkdir(path.join(home, '.ssh'), { recursive: true })
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(home, '.ssh', 'known_key')])
    const { page } = await open(fixture, { home })
    // Nor does the test put anything on the clipboard: it stands in for it.
    await page.evaluate(() => {
      const holder = window as unknown as { copied?: string }
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            holder.copied = text
          },
          readText: async () => '',
        },
        configurable: true,
      })
    })

    await preferences(page, 'SSH')
    await page.getByText('known_key', { exact: true }).waitFor()

    await page.getByRole('button', { name: 'Generate a new key…' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('File name', { exact: true }).fill('id_opengit_test')
    await dialog.getByRole('button', { name: 'Generate' }).click()
    await page.getByText('SSH key generated').waitFor()
    const key = page.locator('.og-pref__row', { hasText: 'id_opengit_test' })
    await key.waitFor()
    expect(await key.innerText()).toContain('ed25519')
    // Saved in the home folder the app was given, nowhere else.
    expect((await fs.readdir(path.join(home, '.ssh'))).sort()).toEqual(['id_opengit_test', 'id_opengit_test.pub', 'known_key', 'known_key.pub'])
    const public_key = await fs.readFile(path.join(home, '.ssh', 'id_opengit_test.pub'), 'utf8')
    expect(public_key).toMatch(/^ssh-ed25519 AAAA/)

    // The public key was put on the (stand-in) clipboard, once generated and once copied.
    const copied = () => page.evaluate(() => (window as unknown as { copied?: string }).copied)
    expect((await copied())?.trim()).toBe(public_key.trim())
    await key.getByRole('button', { name: 'Copy public key' }).click()
    await page.getByText('Public key copied').waitFor()
  })
})

describe('submodules', () => {
  test('lists a submodule, opens it in a tab, and initializes it when its checkout is missing', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await f.mkdir('upstream')
      await f.write('upstream/lib.txt', 'version one\n')
      f.commit('Add a folder to become the submodule', '2026-11-02T10:00:00Z')
    })
    const upstream = path.join(fixture.dir, 'upstream')
    const run = (args: string[], cwd = fixture.dir) => fixture.gitIn(cwd, ['-c', 'protocol.file.allow=always', ...args])
    run(['init', '-q', '-b', 'main'], upstream)
    run(['add', '-A'], upstream)
    run(['commit', '-q', '-m', 'Library one'], upstream)
    run(['submodule', 'add', '-q', upstream, 'vendor/lib'])
    run(['commit', '-q', '-m', 'Add the submodule'])
    // A later commit in the library, which the submodule could be updated to.
    await fs.writeFile(path.join(upstream, 'lib.txt'), 'version two\n')
    run(['add', '-A'], upstream)
    run(['commit', '-q', '-m', 'Library two'], upstream)
    // ...and its checkout removed, as after a fresh clone.
    run(['submodule', 'deinit', '-q', '-f', 'vendor/lib'])

    const { page } = await open(fixture)
    await ensureSectionOpen(page, 'submodules')
    const row = page.locator('[data-submodule="vendor/lib"]')
    await row.waitFor()
    expect(await row.innerText()).toContain('vendor/lib')

    // Brought back with its content.
    await row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Initialize', exact: true }).click()
    await waitFor(() => fixture.read('vendor/lib/lib.txt').catch(() => ''), (text) => text !== '', 'the submodule to be checked out')
    expect(fixture.git(['submodule', 'status']).trim()).not.toMatch(/^-/)

    // Opened in a tab of its own, where it is a repository like any other.
    await row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in new tab' }).click()
    await page.locator(`[data-tab-id="repo:${await fs.realpath(path.join(fixture.dir, 'vendor/lib'))}"]`).waitFor()
    expect(await page.getByTestId('graph-row').first().innerText()).toContain('Library one')
  })
})

describe('workspaces', () => {
  test('groups repositories and opens them together', async () => {
    const first = await createFixture(async (f) => {
      await f.write('README.md', '# first\n')
      f.commit('First of the first')
    })
    const second = await createFixture(async (f) => {
      await f.write('README.md', '# second\n')
      f.commit('First of the second')
    })
    // Both repositories have to have been opened before, for the workspace to choose from.
    app = await launchApp({ openPath: first.dir, picks: [second.dir] })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByRole('button', { name: /Open a repository/ }).click()
    await page.locator(`[data-tab-id="repo:${await fs.realpath(second.dir)}"]`).waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByRole('button', { name: 'New tab' }).click()

    await page.getByRole('button', { name: 'Create a workspace' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name', { exact: true }).fill('Both demos')
    await dialog.getByRole('button', { name: 'Create workspace' }).click()
    await expect.poll(() => dialog.getByText('Choose at least one repository.').first().isVisible()).toBe(true)
    // One box for each repository that has been opened, the latest first.
    await dialog.getByRole('checkbox').nth(0).check()
    await dialog.getByRole('checkbox').nth(1).check()
    await dialog.getByRole('button', { name: 'Create workspace' }).click()

    // The workspace opens both repositories, each in its own tab.
    await page.locator(`[data-tab-id="repo:${await fs.realpath(first.dir)}"]`).waitFor()
    await expect.poll(() => page.locator('[data-tab-id^="repo:"]').count()).toBe(2)

    // It is kept, and can be removed again.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByRole('button', { name: /Both demos/ }).waitFor()
    await page.getByRole('button', { name: /Both demos/ }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Remove workspace' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Remove workspace' }).click()
    await expect.poll(() => page.getByRole('button', { name: /Both demos/ }).count()).toBe(0)
  })
})

describe('submodules added and updated in the app', () => {
  test('adds a repository as a submodule from its address, and updates it to the commit the parent records', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      // A library of its own, with two commits.
      const library = f.path('library')
      await fs.mkdir(library)
      f.gitIn(library, ['init', '-q', '-b', 'main'])
      for (const text of ['one', 'two']) {
        await fs.writeFile(path.join(library, 'lib.txt'), `${text}\n`)
        f.gitIn(library, ['add', '-A'])
        f.gitIn(library, ['commit', '-q', '-m', `Library ${text}`])
      }
    })
    const profile = fixture.path('profile')
    await fs.mkdir(profile, { recursive: true })
    const { page } = await open(fixture, { userDataDir: profile })
    // git clones from a path on this computer as a submodule only when the user's own configuration says so.
    await fs.appendFile(path.join(profile, 'gitconfig'), '\n[protocol "file"]\n\tallow = always\n')
    const library = fixture.path('library')
    await ensureSectionOpen(page, 'submodules')
    const row = page.locator('[data-submodule="vendor/lib"]')

    // Added from its address and path: declared, cloned, and staged for a commit.
    await page.getByRole('button', { name: 'Add submodule' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Remote URL', { exact: true }).fill(library)
    await dialog.getByLabel('Path', { exact: true }).fill('vendor/lib')
    await dialog.getByRole('button', { name: 'Add submodule' }).click()
    await row.waitFor()
    expect(await fixture.read('.gitmodules')).toContain('path = vendor/lib')
    expect(await fixture.read('vendor/lib/lib.txt')).toBe('two\n')
    expect(fixture.git(['submodule', 'status']).trim().split(' ')[0]).toBe(fixture.gitIn(library, ['rev-parse', 'HEAD']).trim())
    // Committed from the right panel, which opens from the graph's WIP row.
    await openChanges(page)
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Add the submodule')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Add the submodule', 'the submodule to be committed')

    // In the submodule's own tab, the earlier commit is checked out, as work there would leave it.
    await row.click()
    const libraryTab = page.locator(`[data-tab-id="repo:${await fs.realpath(path.join(fixture.dir, 'vendor/lib'))}"]`)
    await libraryTab.waitFor()
    await page.locator('[data-testid="graph-row"]').nth(1).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Checkout this commit' }).click()
    await waitFor(() => fixture.read('vendor/lib/lib.txt'), (text) => text === 'one\n', 'the earlier commit to be checked out')

    // Back in the parent, the submodule is at another commit than the one recorded, until it is updated.
    await repoTab(page).click()
    // `git submodule status` marks a submodule at another commit than the recorded one with a `+`.
    await waitFor(() => fixture.git(['submodule', 'status']).trim(), (state) => state.startsWith('+'), 'the submodule to show as changed')
    await row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Update to the recorded commit' }).click()
    await waitFor(() => fixture.read('vendor/lib/lib.txt'), (text) => text === 'two\n', 'the recorded commit to be checked out again')
    expect(fixture.git(['submodule', 'status']).trim().split(' ')[0]).toBe(fixture.gitIn(library, ['rev-parse', 'HEAD']).trim())
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')
  })
})
