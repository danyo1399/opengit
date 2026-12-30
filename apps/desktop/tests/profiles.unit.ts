import { describe, expect, it } from 'vitest'
import { DEFAULT_PROFILE, botsWindowTitle, isProfileId, profileArg, profileIdOf, profileIdentity, profileInitials, profileInputError, profileLabel, relaunchArgs, windowTitle } from '../src/shared/profiles'

const work = { ...DEFAULT_PROFILE, id: 'work', name: 'Work', authorName: 'Ada Lovelace', email: 'ada@example.com' }

describe('profileInputError', () => {
  it('asks for a name, and for one that no other profile has', () => {
    const input = { name: 'Work', authorName: '', email: '', syncGitconfig: false }
    expect(profileInputError({ ...input, name: '  ' }, ['Default'])).toBe('Enter a name for the profile.')
    expect(profileInputError({ ...input, name: 'Default' }, ['Default'])).toBe('There is already a profile named "Default".')
    // However either is spelled, and not for the profile of its own.
    expect(profileInputError({ ...input, name: ' work ' }, ['Default', 'Side projects'])).toBeUndefined()
    expect(profileInputError({ ...input, name: 'Work' }, ['Work'])).toBe('There is already a profile named "Work".')
  })

  it('takes an email that could be one, or none at all', () => {
    const input = { name: 'Work', authorName: 'Ada', email: '', syncGitconfig: false }
    expect(profileInputError(input, [])).toBeUndefined()
    expect(profileInputError({ ...input, email: 'ada@example.com' }, [])).toBeUndefined()
    expect(profileInputError({ ...input, email: 'ada at example' }, [])).toBe('Enter an email address, or nothing.')
  })

  it('wants both an author and an email where the .gitconfig is to be kept updated', () => {
    const input = { name: 'Work', authorName: '', email: '', syncGitconfig: true }
    expect(profileInputError(input, [])).toBe('To keep .gitconfig updated, give both an author name and an email.')
    expect(profileInputError({ ...input, authorName: 'Ada' }, [])).toBe('To keep .gitconfig updated, give both an author name and an email.')
    expect(profileInputError({ ...input, authorName: 'Ada', email: 'ada@example.com' }, [])).toBeUndefined()
  })
})

describe('profileIdOf', () => {
  it('makes a folder name of the name, and one no other profile has', () => {
    expect(profileIdOf('Work', ['default'])).toBe('work')
    expect(profileIdOf('  Side projects! ', ['default'])).toBe('side-projects')
    expect(profileIdOf('Ünïcödé', ['default'])).toBe('unicode')
    expect(profileIdOf('Work', ['default', 'work'])).toBe('work-2')
    expect(profileIdOf('Work', ['default', 'work', 'work-2'])).toBe('work-3')
    // Nothing in it that a folder can be named by.
    expect(profileIdOf('工作', ['default'])).toBe('profile-new')
    expect(profileIdOf('!!!', ['default', 'profile-new'])).toBe('profile-new-2')
    // Every one a folder can have.
    for (const name of ['Work', '  Side projects! ', 'Ünïcödé', '工作', '!!!', 'x'.repeat(100)]) expect(isProfileId(profileIdOf(name, ['default'])), name).toBe(true)
  })
})

describe('isProfileId', () => {
  it('admits small letters, digits and dashes from a letter or a digit, and nothing else', () => {
    for (const id of ['default', 'work', 'side-projects', 'a1', 'x'.repeat(64)]) expect(isProfileId(id), id).toBe(true)
    // A profile id is the name of its folder, so nothing that leads out of it, and no case that two systems would disagree on.
    for (const id of ['', '.', '..', 'Work', '-work', 'work/', '../work', 'a\\b', 'a b', 'work\n', 'x'.repeat(65)]) expect(isProfileId(id), JSON.stringify(id)).toBe(false)
  })
})

describe('profileArg and relaunchArgs', () => {
  it('reads the profile the command line names, wherever its switch is', () => {
    expect(profileArg(['electron', '--inspect=0', 'out/main/index.js', '--opengit-profile=work'])).toBe('work')
    expect(profileArg(['opengit', '--opengit-profile=side-projects'])).toBe('side-projects')
    // None named, one that could not be a folder of ours, or a switch that is not ours.
    expect(profileArg(['opengit'])).toBeUndefined()
    expect(profileArg(['opengit', '--opengit-profile=../elsewhere'])).toBeUndefined()
    expect(profileArg(['opengit', '--profile=work'])).toBeUndefined()
  })

  it('starts the app again in the profile: by its entry script in development, and by the switch alone once packaged', () => {
    // What the tests and a debugger start: switches up front, the entry script after.
    expect(relaunchArgs(['/Electron', '--inspect=0', '--remote-debugging-port=0', '/build/main/index.js'], false, 'work')).toEqual([
      '/build/main/index.js',
      '--opengit-profile=work',
    ])
    // A packaged app has no entry script on its command line, and what was asked of that launch is not asked again.
    expect(relaunchArgs(['/Applications/opengit.app/Contents/MacOS/opengit', '-psn_0_12345', '/repos/demo'], true, 'work')).toEqual(['--opengit-profile=work'])
    expect(relaunchArgs(['C:\\opengit\\opengit.exe'], true, 'work')).toEqual(['--opengit-profile=work'])
    // The switch the app was started with gives way to the new one.
    expect(relaunchArgs(['/Electron', '--inspect=0', '/build/main/index.js', '--opengit-profile=work'], false, 'default')).toEqual([
      '/build/main/index.js',
      '--opengit-profile=default',
    ])
  })
})

describe('how a profile is shown', () => {
  it('is named with who it commits as, where it says', () => {
    expect(profileIdentity(work)).toBe('Ada Lovelace <ada@example.com>')
    expect(profileIdentity({ ...work, authorName: '' })).toBe('<ada@example.com>')
    expect(profileIdentity(DEFAULT_PROFILE)).toBe('')
    expect(profileLabel(work)).toBe('Work — Ada Lovelace <ada@example.com>')
    expect(profileLabel({ ...work, authorName: '' })).toBe('Work — <ada@example.com>')
    expect(profileLabel(DEFAULT_PROFILE)).toBe('Default')
  })

  it('goes by two initials, of who it commits as and else of its name', () => {
    expect(profileInitials(work)).toBe('AL')
    expect(profileInitials(DEFAULT_PROFILE)).toBe('D')
    expect(profileInitials({ ...work, authorName: '屈 原' })).toBe('屈原')
    expect(profileInitials({ ...work, authorName: 'ada' })).toBe('A')
  })
})

describe('windowTitle and botsWindowTitle', () => {
  it('names the profile where there is more than one, so copies side by side are told apart', () => {
    expect(windowTitle({ current: 'default', profiles: [DEFAULT_PROFILE] })).toBe('opengit')
    expect(windowTitle({ current: 'work', profiles: [DEFAULT_PROFILE, work] })).toBe('opengit — Work')
    expect(windowTitle({ current: 'default', profiles: [DEFAULT_PROFILE, work] })).toBe('opengit — Default')
  })

  it('formats the dedicated Bots window title as Bots — opengit or Bots — <profile>', () => {
    expect(botsWindowTitle({ current: 'default', profiles: [DEFAULT_PROFILE] })).toBe('Bots — opengit')
    expect(botsWindowTitle({ current: 'work', profiles: [DEFAULT_PROFILE, work] })).toBe('Bots — Work')
    expect(botsWindowTitle({ current: 'default', profiles: [DEFAULT_PROFILE, work] })).toBe('Bots — Default')
    expect(botsWindowTitle({ current: 'default', profiles: [DEFAULT_PROFILE] }, 'opengit (local)')).toBe('Bots — opengit (local)')
  })
})
