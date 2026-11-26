import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  environmentForAnotherCopy,
  globalConfigFiles,
  inheritedGitConfigGlobal,
  keptPart,
  ORIGINAL_GLOBAL_VAR,
  profileGitconfig,
} from '../src/main/profileGitconfig'

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

const scratch = (): string => {
  const folder = mkdtempSync(path.join(tmpdir(), 'opengit-profile-gitconfig-'))
  folders.push(folder)
  return folder
}

describe('inheritedGitConfigGlobal', () => {
  it('is what the environment gives, unless a copy of the app that started this one said what it had inherited', () => {
    expect(inheritedGitConfigGlobal({})).toBeUndefined()
    expect(inheritedGitConfigGlobal({ GIT_CONFIG_GLOBAL: '/home/ada/.gitconfig-custom' })).toBe('/home/ada/.gitconfig-custom')
    // Started by a copy running in a profile with an identity: that profile's file is not the global configuration.
    expect(inheritedGitConfigGlobal({ GIT_CONFIG_GLOBAL: '/data/profiles/work/profile.gitconfig', [ORIGINAL_GLOBAL_VAR]: '/custom' })).toBe('/custom')
    expect(inheritedGitConfigGlobal({ GIT_CONFIG_GLOBAL: '/data/profiles/work/profile.gitconfig', [ORIGINAL_GLOBAL_VAR]: '' })).toBeUndefined()
  })
})

describe('globalConfigFiles', () => {
  it('reads the one given, else XDG’s and then ~/.gitconfig, as git does', () => {
    expect(globalConfigFiles('/custom', {}, '/home/ada')).toEqual(['/custom'])
    expect(globalConfigFiles(undefined, {}, '/home/ada')).toEqual([path.join('/home/ada', '.config', 'git', 'config'), path.join('/home/ada', '.gitconfig')])
    expect(globalConfigFiles(undefined, { XDG_CONFIG_HOME: '/xdg' }, '/home/ada')).toEqual([path.join('/xdg', 'git', 'config'), path.join('/home/ada', '.gitconfig')])
  })
})

describe('environmentForAnotherCopy', () => {
  it('hands on the global configuration this copy inherited, and not a link, open path, or scripted pick it was opened with', () => {
    const env = {
      PATH: '/bin',
      GIT_CONFIG_GLOBAL: '/data/profile.gitconfig',
      [ORIGINAL_GLOBAL_VAR]: '/custom',
      OPENGIT_OPEN_LINK: 'opengit://x',
      OPENGIT_OPEN_PATH: '/repos/demo',
      OPENGIT_PICK_PATH: '/repos/picked',
      UNSET: undefined,
    }
    expect(environmentForAnotherCopy(env)).toEqual({ PATH: '/bin', GIT_CONFIG_GLOBAL: '/custom' })
    expect(environmentForAnotherCopy({ PATH: '/bin', GIT_CONFIG_GLOBAL: '/data/profile.gitconfig', [ORIGINAL_GLOBAL_VAR]: '' })).toEqual({ PATH: '/bin' })
    // A copy with no profile file passes on what it was given.
    expect(environmentForAnotherCopy({ GIT_CONFIG_GLOBAL: '/custom' })).toEqual({ GIT_CONFIG_GLOBAL: '/custom' })
  })
})

describe('profileGitconfig', () => {
  const git = (cwd: string, globalFile: string, args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: globalFile, GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: undefined, GIT_WORK_TREE: undefined } }).trim()

  it('takes the global configuration, then the profile’s identity; a repository’s own still wins', () => {
    const folder = scratch()
    const global = path.join(folder, 'global')
    writeFileSync(global, '[user]\n\tname = Home Person\n\temail = home@example.com\n[alias]\n\tco = checkout\n')
    const file = path.join(folder, 'profile.gitconfig')
    // Quotes, backslashes and a newline in what was typed come through as one value.
    writeFileSync(file, profileGitconfig({ name: ' Ada "Work" \\ Lovelace\n', email: 'ada@work.example' }, [global, path.join(folder, 'missing')]))
    const repo = path.join(folder, 'repo')
    execFileSync('git', ['init', '-q', repo])

    expect(git(repo, file, ['config', 'user.name'])).toBe('Ada "Work" \\ Lovelace')
    expect(git(repo, file, ['config', 'user.email'])).toBe('ada@work.example')
    // The rest of the global configuration is there all the same.
    expect(git(repo, file, ['config', 'alias.co'])).toBe('checkout')

    git(repo, file, ['config', 'user.email', 'local@example.com'])
    expect(git(repo, file, ['config', 'user.email'])).toBe('local@example.com')
  })

  it('names only what the profile gives, and keeps what "git config --global" wrote below its mark', () => {
    const folder = scratch()
    const global = path.join(folder, 'global')
    writeFileSync(global, '[user]\n\tname = Home Person\n\temail = home@example.com\n')
    const file = path.join(folder, 'profile.gitconfig')
    writeFileSync(file, profileGitconfig({ name: '', email: 'ada@work.example' }, [global]))
    expect(git(folder, file, ['config', 'user.name'])).toBe('Home Person')
    expect(git(folder, file, ['config', 'user.email'])).toBe('ada@work.example')

    git(folder, file, ['config', '--global', 'alias.st', 'status'])
    const written = execFileSync('cat', [file], { encoding: 'utf8' })
    expect(keptPart(written)).toContain('st = status')
    // Written again with another identity: what was kept stays, and the identity is the new one.
    writeFileSync(file, profileGitconfig({ name: 'Ada', email: 'ada@new.example' }, [global], keptPart(written)))
    expect(git(folder, file, ['config', 'alias.st'])).toBe('status')
    expect(git(folder, file, ['config', 'user.email'])).toBe('ada@new.example')
    expect(keptPart('[user]\n\tname = no mark\n')).toBe('')
  })
})
