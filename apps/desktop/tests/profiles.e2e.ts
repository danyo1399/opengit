import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, test } from 'vitest'
import type { Profile } from '../src/shared/profiles'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { appCommand, isAlive, launchApp, openChanges, releaseDataFolder, waitFor, type LaunchedApp } from './harness'

const run = promisify(execFile)

let app: LaunchedApp | null = null
/** A second copy, run beside `app` in another profile. */
let beside: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await beside?.close()
  beside = null
  // An app that a switch started again runs on its own, beyond the harness: stop what is left of those.
  await stop(await restartedIn())
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const processes = async (): Promise<string[]> => (await run('ps', ['-axo', 'pid=,command='])).stdout.split('\n')

/**
 * The app's main processes started again in a profile from this build: in
 * `profile` when one is named, in any otherwise. A process counts only when
 * its command begins with exactly how the app is started. The helper that
 * starts the app again speaks of that same command on its own command line,
 * for a moment before the app is there, and so must not pass; nor must
 * anything else that speaks of it.
 */
async function restartedIn(profile?: string): Promise<number[]> {
  const startedWith = `${appCommand} --opengit-profile=${profile ?? ''}`
  return (await processes())
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((found): found is RegExpExecArray => found !== null && found[2].startsWith(startedWith))
    .map((found) => Number(found[1]))
}

/** The processes that are left of `pids`. */
const alive = (pids: number[]): number[] => pids.filter(isAlive)

/** Whether nothing is left of `pids` within a few seconds. */
async function gone(pids: number[]): Promise<boolean> {
  try {
    await waitFor(() => alive(pids), (left) => left.length === 0, 'the app started again to stop', 5_000)
    return true
  } catch {
    return false
  }
}

/**
 * End the app's processes. Asked first, as a closing session asks: the app
 * quits as it does from its menu, and lets go of what it holds. What will not
 * go is made to. With `folder`, nothing may be left using it, as the next app
 * to run there needs its lock back.
 */
async function stop(pids: number[], folder?: string): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    for (const pid of alive(pids)) {
      try {
        process.kill(pid, signal)
      } catch {
        /* gone in the meantime */
      }
    }
    if (await gone(pids)) {
      if (folder) await releaseDataFolder(folder)
      return
    }
  }
  throw new Error(`Timed out waiting for the app started again to stop (${alive(pids).join(', ')})`)
}

/** A repository with a commit in it. */
const repository = () =>
  createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    f.commit('First', '2026-11-01T10:00:00Z')
  })

const real = (folder: string) => fs.realpath(folder)

/** A data folder of the app's own, as the default profile's folder. */
async function dataFolder(fixture: Fixture): Promise<string> {
  const data = fixture.path('data')
  await fs.mkdir(data, { recursive: true })
  return data
}

const readJson = async <T>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8')) as T
const profilesOf = (data: string) => readJson<Profile[]>(path.join(data, 'profiles.json'))
/** The recent repositories kept in `folder`; none while the app has not written the list yet. */
const recentsOf = async (folder: string): Promise<string[]> =>
  (await readJson<{ path: string }[]>(path.join(folder, 'recent-repos.json')).catch(() => [])).map((item) => item.path)

const profileButton = (page: Page) => page.getByTestId('profile-button')
const menu = (page: Page) => page.getByRole('menu')
const dialog = (page: Page) => page.getByRole('dialog')
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme)

/** Open a page of the preferences. */
async function preferences(page: Page, section: string): Promise<void> {
  if (await page.getByRole('tab', { name: 'Preferences' }).count()) await page.getByRole('tab', { name: 'Preferences' }).click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: section, exact: true }).click()
}

interface Details {
  name: string
  author?: string
  email?: string
  sync?: boolean
}

/** Answer the form that a new profile, or one being changed, asks for. */
async function answerForm(page: Page, details: Details, submit: string): Promise<void> {
  const form = dialog(page)
  await form.getByLabel('Profile name').fill(details.name)
  if (details.author !== undefined) await form.getByLabel('Author name').fill(details.author)
  if (details.email !== undefined) await form.getByLabel('Email', { exact: true }).fill(details.email)
  const sync = form.getByLabel('Keep my .gitconfig updated with my profile info')
  if (details.sync === true) await sync.check()
  if (details.sync === false) await sync.uncheck()
  await form.getByRole('button', { name: submit }).click()
}

/** Make a profile from the profile's button. */
async function newProfile(page: Page, details: Details): Promise<void> {
  await profileButton(page).click()
  await menu(page).getByRole('menuitem', { name: 'New profile…' }).click()
  await answerForm(page, details, 'Create profile')
}

/** Open the app in a data folder, and wait until its window is up. */
async function start(data: string, options: { profile?: string; openPath?: string; picks?: string[] } = {}): Promise<LaunchedApp> {
  app = await launchApp({ userDataDir: data, ...options })
  await app.page.getByTestId('welcome-view').or(app.page.getByTestId('repo-view')).first().waitFor()
  return app
}

describe('profiles', () => {
  test('a new profile starts empty, keeps preferences and repositories of its own, and switching restarts the app in it', { timeout: 90_000 }, async () => {
    const fixture = await repository()
    const other = await repository()
    const data = await dataFolder(fixture)
    const [here, there] = await Promise.all([real(fixture.dir), real(other.dir)])
    // Opened through its dialog rather than asked of the command line: a switch has to hand the tab on itself.
    app = await launchApp({ userDataDir: data, picks: [here] })
    let { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await page.getByRole('button', { name: /Open a repository/ }).click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // The default profile, with a preference of its own.
    expect(await profileButton(page).getAttribute('aria-label')).toBe('Profile: Default')
    await preferences(page, 'General')
    await page.getByRole('radio', { name: 'Light', exact: true }).click()
    await waitFor(() => theme(page), (value) => value === 'light', 'the light theme')

    // A new profile, made from the profile's button while a repository is open.
    await newProfile(page, { name: 'Work', author: 'Ada Lovelace', email: 'ada@example.com' })
    await page.getByText('Profile "Work" created').waitFor()
    // Written down without what is open in this profile: a new one starts with nothing. The app is still in the default profile.
    expect(await profilesOf(data)).toEqual([
      { id: 'default', name: 'Default', authorName: '', email: '', syncGitconfig: false },
      { id: 'work', name: 'Work', authorName: 'Ada Lovelace', email: 'ada@example.com', syncGitconfig: false },
    ])
    expect(await profileButton(page).getAttribute('aria-label')).toBe('Profile: Default')
    expect(await fs.readdir(path.join(data, 'profiles'))).toEqual(['work'])

    // Chosen from the same button, it restarts the app: said first, with what that comes to.
    await profileButton(page).click()
    expect(await menu(page).locator('.og-menu__check').locator('..').innerText()).toBe('Default')
    await menu(page).getByRole('menuitem', { name: 'Work — Ada Lovelace <ada@example.com>' }).click()
    expect(await dialog(page).innerText()).toContain('opengit restarts in it')
    await dialog(page).getByRole('button', { name: 'Restart' }).click()
    await waitFor(() => page.isClosed(), (closed) => closed, 'the app to quit for the switch')
    app = null
    // And up again in the profile: its own data folder, and none of the default profile's repositories.
    const restarted = await waitFor(() => restartedIn('work'), (pids) => pids.length === 1, 'the app to start again in the profile')
    const work = path.join(data, 'profiles', 'work')
    await waitFor(() => fs.readFile(path.join(work, 'instance.json'), 'utf8').then(() => true, () => false), (running) => running, 'the restarted app to take the profile’s folder')
    await waitFor(() => fs.readFile(path.join(work, 'open-tabs.json'), 'utf8').then(() => true, () => false), (ready) => ready, 'the restarted app to finish bootstrapping')
    expect(await recentsOf(work)).toEqual([])
    await stop(restarted, work)

    // Started in the profile afterwards, it has git's default preferences rather than the default profile's, and repositories of its own.
    app = await start(data, { profile: 'work', openPath: there })
    page = app.page
    await waitFor(() => theme(page), (value) => value === 'dark', 'the profile’s own theme')
    expect(await profileButton(page).getAttribute('aria-label')).toBe('Profile: Work')
    await waitFor(() => recentsOf(work), (paths) => paths.includes(there), 'the other repository among the profile’s own')
    // Only what was opened in it: the default profile's repository was never carried over.
    expect(await recentsOf(work)).toEqual([there])
    expect(await recentsOf(data)).toEqual([here])
    // From there the way back is offered, and "Manage profiles…" is the profiles page.
    await profileButton(page).click()
    await menu(page).getByRole('menuitem', { name: 'Manage profiles…' }).click()
    await page.getByTestId('preferences-profiles').waitFor()
    expect(await page.locator('[data-testid="profile-actions"][data-profile="default"]').getByRole('button', { name: 'Switch to' }).count()).toBe(1)
    expect(await page.locator('[data-testid="profile-actions"][data-profile="work"]').getByRole('button', { name: 'Switch to' }).count()).toBe(0)
    await app.close()
    app = null

    // The default profile again: its theme, and only its own repositories.
    app = await start(data)
    page = app.page
    await waitFor(() => theme(page), (value) => value === 'light', 'the default profile’s theme')
    expect(await profileButton(page).getAttribute('aria-label')).toBe('Profile: Default')
    expect(await recentsOf(data)).toEqual([here])
  })

  test('a profile is changed from its page, and removed with what it kept; the one in use and the default one stay', { timeout: 90_000 }, async () => {
    const fixture = await repository()
    const data = await dataFolder(fixture)
    app = await start(data, { openPath: await real(fixture.dir) })
    let { page } = app

    // A name that is taken is refused, and so is keeping .gitconfig updated without saying who to commit as.
    await profileButton(page).click()
    await menu(page).getByRole('menuitem', { name: 'New profile…' }).click()
    await answerForm(page, { name: 'Default' }, 'Create profile')
    expect(await dialog(page).getByRole('alert').innerText()).toBe('There is already a profile named "Default".')
    await answerForm(page, { name: 'Side', sync: true }, 'Create profile')
    expect(await dialog(page).getByRole('alert').innerText()).toBe('To keep .gitconfig updated, give both an author name and an email.')
    await answerForm(page, { name: 'Side', sync: false }, 'Create profile')
    await page.getByText('Profile "Side" created').waitFor()
    await app.close()
    app = null

    // Run in it once, so that it has something of its own to lose.
    app = await start(data, { profile: 'side', openPath: await real(fixture.dir) })
    await waitFor(() => recentsOf(path.join(data, 'profiles', 'side')), (paths) => paths.length === 1, 'the profile to keep a repository of its own')
    await app.close()
    app = null

    app = await start(data)
    page = app.page
    await preferences(page, 'Profiles')
    await page.getByTestId('preferences-profiles').getByText('Side', { exact: true }).waitFor()
    // The default profile is in use: it is not switched to, nor removed.
    expect(await page.locator('[data-testid="profile-actions"][data-profile="default"]').getByRole('button').allInnerTexts()).toEqual(['Edit…'])
    expect(await page.getByTestId('preferences-profiles').getByText('in use').count()).toBe(1)

    // Changed from its page. Its folder stays the one it was made with.
    await page.locator('[data-testid="profile-actions"][data-profile="side"]').getByRole('button', { name: 'Edit…' }).click()
    expect(await dialog(page).locator('h2').innerText()).toBe('Edit "Side"')
    await answerForm(page, { name: 'Side projects', author: 'Ada', email: 'ada@example.com' }, 'Save')
    await page.getByTestId('preferences-profiles').getByText('Side projects', { exact: true }).waitFor()
    expect(await page.getByTestId('preferences-profiles').getByText('Ada <ada@example.com>', { exact: true }).count()).toBe(1)
    expect(await profileButton(page).getAttribute('aria-label')).toBe('Profile: Default')
    await profileButton(page).click()
    await menu(page).getByRole('menuitem', { name: 'Side projects — Ada <ada@example.com>' }).waitFor()
    await page.keyboard.press('Escape')
    expect((await fs.readdir(path.join(data, 'profiles'))).sort()).toEqual(['side'])

    // Removed, once said so: its folder goes with it.
    await page.locator('[data-testid="profile-actions"][data-profile="side"]').getByRole('button', { name: 'Remove' }).click()
    expect(await dialog(page).innerText()).toContain('Remove the profile "Side projects"?')
    await dialog(page).getByRole('button', { name: 'Remove' }).click()
    await waitFor(() => fs.readdir(path.join(data, 'profiles')), (left) => left.length === 0, 'the profile’s folder to go')
    expect(await profilesOf(data)).toEqual([{ id: 'default', name: 'Default', authorName: '', email: '', syncGitconfig: false }])
    expect(await page.getByTestId('preferences-profiles').getByText('Side projects', { exact: true }).count()).toBe(0)

    // The one in use can be changed too, the default one included: its name here.
    await page.locator('[data-testid="profile-actions"][data-profile="default"]').getByRole('button', { name: 'Edit…' }).click()
    await answerForm(page, { name: 'Personal' }, 'Save')
    await expect.poll(() => profileButton(page).getAttribute('aria-label')).toBe('Profile: Personal')
    await app.close()
    app = null

    // Back in the default profile by its new name; and in it too when the one named is gone.
    app = await start(data)
    expect(await profileButton(app.page).getAttribute('aria-label')).toBe('Profile: Personal')
    await app.close()
    app = null
    app = await start(data, { profile: 'side' })
    expect(await profileButton(app.page).getAttribute('aria-label')).toBe('Profile: Personal')
  })

  test('keeps the global .gitconfig in step with the profile, where it says to', async () => {
    const fixture = await repository()
    const data = await dataFolder(fixture)
    // What the harness writes as the global configuration, for the test to see the app change it.
    const gitconfig = path.join(data, 'gitconfig')
    const here = await real(fixture.dir)
    const identity = async (): Promise<[string, string] | undefined> => (await fs.readFile(gitconfig, 'utf8')).match(/name = (.*)\n\s*email = (.*)/)?.slice(1) as
      | [string, string]
      | undefined
    const theirs: [string, string] = ['Ada Lovelace', 'ada@example.com']

    app = await start(data, { openPath: here })
    let { page } = app
    // Made with the option on. Nothing is written while the app is not in the profile.
    await newProfile(page, { name: 'Work', author: 'Ada Lovelace', email: 'ada@example.com', sync: true })
    await page.getByText('Profile "Work" created').waitFor()
    expect(await identity()).toEqual(['opengit test', 'opengit-test@example.com'])
    await app.close()
    app = null

    // Run in it, the profile's identity is git's on this computer before anything commits, and a commit made in the app is theirs.
    app = await start(data, { profile: 'work', openPath: here })
    page = app.page
    await waitFor(identity, (value) => value?.[0] === theirs[0] && value[1] === theirs[1], 'the profile’s identity in the global .gitconfig')
    await fixture.write('notes.txt', 'a note\n')
    // The change is staged from the right panel, which opens from the graph's WIP row.
    await openChanges(page)
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Who by')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '--format=%an <%ae> | %cn <%ce>', '-1']).trim(), (who) => who === 'Ada Lovelace <ada@example.com> | Ada Lovelace <ada@example.com>', 'the commit to be theirs')

    // Changed while in use, it is written at once.
    await preferences(page, 'Profiles')
    await page.locator('[data-testid="profile-actions"][data-profile="work"]').getByRole('button', { name: 'Edit…' }).click()
    await answerForm(page, { name: 'Work', author: 'Ada Lovelace', email: 'grace@example.com' }, 'Save')
    // Said in a note, with what that comes to under its "Details".
    const saved = page.locator('.og-toast', { hasText: 'Profile saved' })
    await saved.getByRole('button', { name: 'Details' }).click()
    await saved.getByText('Your global .gitconfig now names this identity.').waitFor()
    expect(await identity()).toEqual(['Ada Lovelace', 'grace@example.com'])

    // And no longer, once the option is off: not then, and not the next time the app runs in the profile.
    await page.locator('[data-testid="profile-actions"][data-profile="work"]').getByRole('button', { name: 'Edit…' }).click()
    await answerForm(page, { name: 'Work', sync: false }, 'Save')
    await expect.poll(() => page.getByTestId('preferences-profiles').getByText('Keeps .gitconfig updated').count()).toBe(0)
    expect(await identity()).toEqual(['Ada Lovelace', 'grace@example.com'])
    await app.close()
    app = null
    app = await start(data, { profile: 'work', openPath: here })
    await app.page.getByTestId('graph-row').first().waitFor()
    expect(await identity()).toEqual(['opengit test', 'opengit-test@example.com'])
  })

  test('copies of the app run side by side in different profiles, each committing as its own, and the .gitconfig untouched', async () => {
    const home = await repository()
    const office = await repository()
    const data = await dataFolder(home)
    const gitconfig = path.join(data, 'gitconfig')
    const profiles: Profile[] = [
      { id: 'default', name: 'Home', authorName: 'Ada at home', email: 'ada@home.example', syncGitconfig: false },
      { id: 'work', name: 'Work', authorName: 'Ada at work', email: 'ada@work.example', syncGitconfig: false },
    ]
    await fs.writeFile(path.join(data, 'profiles.json'), JSON.stringify(profiles))
    await fs.mkdir(path.join(data, 'profiles', 'work'), { recursive: true })

    // Both at once: each holds the lock of its own profile's folder.
    ;[app, beside] = await Promise.all([
      launchApp({ userDataDir: data, openPath: await real(home.dir) }),
      launchApp({ userDataDir: data, profile: 'work', openPath: await real(office.dir) }),
    ])
    const titleOf = (launched: LaunchedApp) => launched.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle())
    expect(await titleOf(app)).toBe('opengit — Home')
    expect(await titleOf(beside)).toBe('opengit — Work')
    expect(await profileButton(beside.page).getAttribute('aria-label')).toBe('Profile: Work')

    /** Commit a new file from the app's own changes panel, and say who the commit is by. */
    const commit = async (page: Page, fixture: Fixture, summary: string): Promise<string> => {
      await page.getByTestId('graph-row').first().waitFor()
      await fixture.write(`${summary}.txt`, 'a note\n')
      await openChanges(page)
      await page.getByTestId('stage-all').click()
      await page.getByRole('textbox', { name: 'Commit summary' }).fill(summary)
      await page.getByTestId('commit-button').click()
      return waitFor(() => fixture.git(['log', '--format=%s|%an <%ae>|%cn <%ce>', '-1']).trim(), (line) => line.startsWith(`${summary}|`), 'the commit')
    }
    expect(await commit(app.page, home, 'home')).toBe('home|Ada at home <ada@home.example>|Ada at home <ada@home.example>')
    expect(await commit(beside.page, office, 'office')).toBe('office|Ada at work <ada@work.example>|Ada at work <ada@work.example>')
    // Neither wrote the global configuration.
    expect(await fs.readFile(gitconfig, 'utf8')).toContain('name = opengit test')

    // A profile open in the other copy is not removed from under it.
    await preferences(app.page, 'Profiles')
    await app.page.locator('[data-testid="profile-actions"][data-profile="work"]').getByRole('button', { name: 'Remove' }).click()
    await dialog(app.page).getByRole('button', { name: 'Remove' }).click()
    const refused = app.page.locator('.og-toast', { hasText: 'Could not remove the profile' })
    await refused.getByRole('button', { name: 'Details' }).click()
    await refused.getByText('"Work" is open in another opengit window', { exact: false }).waitFor()
    expect((await profilesOf(data)).map((profile) => profile.id)).toEqual(['default', 'work'])
    expect(await fs.readdir(path.join(data, 'profiles'))).toEqual(['work'])
  })

  test('a profile opened in a new window runs beside this one, and opening it again brings that copy forward', async () => {
    const fixture = await repository()
    const data = await dataFolder(fixture)
    app = await start(data, { openPath: await real(fixture.dir) })
    const { page } = app
    // Made by another copy, it is in the menu all the same: the list is read again as the menu opens.
    await fs.writeFile(path.join(data, 'profiles.json'), JSON.stringify([{ id: 'work', name: 'Work', authorName: '', email: '', syncGitconfig: false }]))
    await fs.mkdir(path.join(data, 'profiles', 'work'), { recursive: true })

    const openWork = async (): Promise<void> => {
      await profileButton(page).click()
      await menu(page).getByRole('menuitem', { name: 'Open in new window' }).click()
      // The second of its name: the one in the submenu, not the one that switches.
      await menu(page).getByRole('menuitem', { name: 'Work', exact: true }).last().click()
    }
    await openWork()
    const started = await waitFor(() => restartedIn('work'), (pids) => pids.length === 1, 'a copy of the app in the profile')
    const work = path.join(data, 'profiles', 'work')
    // Up in its own folder, while this one carries on, and without inheriting the default profile's launch repo.
    await waitFor(() => fs.readFile(path.join(work, 'instance.json'), 'utf8').catch(() => ''), (text) => text.includes(String(started[0])), 'the copy to hold its profile')
    await waitFor(() => fs.readFile(path.join(work, 'open-tabs.json'), 'utf8').then(() => true, () => false), (ready) => ready, 'the new window to finish bootstrapping')
    expect(await recentsOf(work)).toEqual([])
    expect(page.isClosed()).toBe(false)
    expect(await profileButton(page).getAttribute('aria-label')).toBe('Profile: Default')

    // Asked again, the copy that runs in it already is the one: the new one hands over and quits.
    await openWork()
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    await waitFor(() => restartedIn('work'), (pids) => pids.length === 1 && pids[0] === started[0], 'one copy in the profile still')
    await stop(started, work)
  })

  test('isolates recent repositories, favorites, workspaces, open tabs, and session storage across profiles', { timeout: 90_000 }, async () => {
    const first = await repository()
    const second = await repository()
    const data = await dataFolder(first)
    const [repoA, repoB] = await Promise.all([real(first.dir), real(second.dir)])

    // Default profile opens repoA, stars it, creates a workspace with it, and seeds legacy/UI localStorage.
    app = await start(data, { openPath: repoA })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.evaluate((target) => {
      localStorage.setItem('opengit.open-tabs', JSON.stringify([target]))
      localStorage.setItem('opengit.clone.folder', '/tmp/default-clone-folder')
    }, repoA)
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByTestId('welcome-view').waitFor()
    await page.locator(`[data-repo="${repoA}"]`).getByRole('button', { name: /favorites$/ }).click()
    await page.getByRole('heading', { name: 'Favorites' }).waitFor()
    await page.getByRole('button', { name: 'New workspace' }).click()
    const wsDialog = dialog(page)
    await wsDialog.getByLabel('Name').fill('Default Workspace')
    await wsDialog.getByRole('checkbox').first().check()
    await wsDialog.getByRole('button', { name: 'Create workspace' }).click()
    await page.getByText('Default Workspace', { exact: true }).waitFor()

    await newProfile(page, { name: 'Work', author: 'Ada Lovelace', email: 'ada@example.com' })
    await page.getByText('Profile "Work" created').waitFor()
    await app.close()
    app = null

    // Work profile starts completely empty with isolated userData and sessionData.
    const work = path.join(data, 'profiles', 'work')
    app = await start(data, { profile: 'work' })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    const paths = await app.electron.evaluate(({ app: electronApp }) => ({
      userData: electronApp.getPath('userData'),
      sessionData: electronApp.getPath('sessionData'),
    }))
    expect(path.resolve(paths.userData)).toBe(path.resolve(work))
    expect(path.resolve(paths.sessionData)).toBe(path.resolve(work))
    expect(await page.locator('[role="tab"][data-tab-id^="repo:"]').count()).toBe(0)
    await page.getByText('Repositories you open will be listed here.').waitFor()
    expect(await page.getByRole('heading', { name: 'Favorites' }).count()).toBe(0)
    expect(await page.getByText('Default Workspace').count()).toBe(0)
    expect(await page.locator(`[data-repo="${repoA}"]`).count()).toBe(0)
    expect(await recentsOf(work)).toEqual([])
    const workStorage = await page.evaluate(() => ({
      legacyTabs: localStorage.getItem('opengit.open-tabs'),
      cloneFolder: localStorage.getItem('opengit.clone.folder'),
    }))
    expect(workStorage).toEqual({ legacyTabs: null, cloneFolder: null })

    // Opening and favoriting repoB in Work stays isolated from Default.
    await app.close()
    app = null
    app = await start(data, { profile: 'work', openPath: repoB })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByTestId('welcome-view').waitFor()
    await page.locator(`[data-repo="${repoB}"]`).getByRole('button', { name: /favorites$/ }).click()
    await waitFor(() => recentsOf(work), (items) => items.includes(repoB), 'repoB in Work recents')
    expect(await recentsOf(work)).toEqual([repoB])
    await app.close()
    app = null

    // Default still only sees repoA, never repoB.
    app = await start(data)
    page = app.page
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByTestId('welcome-view').waitFor()
    expect(await recentsOf(data)).toEqual([repoA])
    expect(await page.locator(`[data-repo="${repoA}"]`).count()).toBeGreaterThan(0)
    expect(await page.locator(`[data-repo="${repoB}"]`).count()).toBe(0)
    await page.getByText('Default Workspace', { exact: true }).waitFor()

    // Deleting Work and recreating a profile with the same name starts clean with no leftover repos.
    await preferences(page, 'Profiles')
    await page.locator('[data-testid="profile-actions"][data-profile="work"]').getByRole('button', { name: 'Remove' }).click()
    await dialog(page).getByRole('button', { name: 'Remove' }).click()
    await waitFor(() => fs.readdir(path.join(data, 'profiles')), (left) => left.length === 0, 'Work folder to be deleted')
    await newProfile(page, { name: 'Work', author: 'Ada Lovelace', email: 'ada@example.com' })
    await page.getByText('Profile "Work" created').waitFor()
    await app.close()
    app = null

    app = await start(data, { profile: 'work' })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    await page.getByText('Repositories you open will be listed here.').waitFor()
    expect(await recentsOf(work)).toEqual([])
    expect(await page.locator(`[data-repo="${repoB}"]`).count()).toBe(0)
  })
})
