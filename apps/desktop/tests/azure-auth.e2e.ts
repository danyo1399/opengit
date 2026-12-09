import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  await Promise.all(closers.splice(0).map((close) => close()))
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const bodyOf = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

const OAUTH_TOKEN = 'eyJ_from_microsoft_device_flow'
const PASTED_PAT = 'azp_pasted_by_hand'
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()

const ada = {
  displayName: 'Ada Lovelace',
  id: 'ada-id',
  uniqueName: 'ada@example.com',
  imageUrl: 'https://dev.azure.com/acme/_api/_common/identityImage?id=ada-id',
}
const linus = { displayName: 'Linus T', id: 'linus-id', uniqueName: 'linus@example.com' }

/**
 * Stand-in for Microsoft Entra ID + VSSPS + Azure DevOps REST APIs for the
 * `acme` organization (`Fabrikam` project, `widget` repository).
 */
async function standInAzure() {
  const asked: { method: string; path: string; authorization: string; body: unknown }[] = []
  const repositories: Record<string, unknown>[] = []
  const revoked = new Set<string>()
  let approved = false

  const pullRequests = [
    {
      pullRequestId: 1,
      status: 'active',
      isDraft: false,
      title: 'Enable audit attribute',
      description: 'Adds audit.',
      sourceRefName: 'refs/heads/feat/audit',
      targetRefName: 'refs/heads/main',
      createdBy: ada,
      creationDate: ago(200),
      mergeStatus: 'succeeded',
      reviewers: [],
      lastMergeSourceCommit: { commitId: '1'.repeat(40) },
    },
    {
      pullRequestId: 2,
      status: 'active',
      isDraft: true,
      title: 'Rewrite everything',
      description: '',
      sourceRefName: 'refs/heads/rewrite',
      targetRefName: 'refs/heads/main',
      createdBy: linus,
      creationDate: ago(120),
      mergeStatus: 'conflicts',
      reviewers: [{ ...ada, vote: 0 }],
      lastMergeSourceCommit: { commitId: '2'.repeat(40) },
    },
  ]

  const workItems = [
    {
      id: 7,
      fields: {
        'System.TeamProject': 'Fabrikam',
        'System.WorkItemType': 'Task',
        'System.State': 'In Progress',
        'System.AssignedTo': ada,
        'System.CreatedDate': ago(300),
        'System.CreatedBy': linus,
        'System.ChangedDate': ago(40),
        'System.Title': 'Nothing works',
        'System.Tags': 'client; sample',
      },
    },
  ]

  const server = createServer((request, response) => {
    void bodyOf(request).then((raw) => {
      const text = raw.toString('utf8')
      const reqUrl = request.url ?? ''
      const reqPath = reqUrl.split('?')[0]
      const method = request.method ?? 'GET'
      const json = (status: number, value: unknown): void => {
        response.writeHead(status, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(value))
      }

      if (reqPath === '/common/oauth2/v2.0/devicecode') {
        return json(200, {
          device_code: 'az-device-1',
          user_code: 'MSAZ-9876',
          verification_uri: 'https://microsoft.com/devicelogin',
          interval: 1,
          expires_in: 900,
        })
      }
      if (reqPath === '/common/oauth2/v2.0/token') {
        return approved
          ? json(200, { access_token: OAUTH_TOKEN, refresh_token: 'rt_azure_1', expires_in: 3600, token_type: 'Bearer' })
          : json(400, { error: 'authorization_pending' })
      }

      const authorization = String(request.headers.authorization ?? '')
      let parsed: unknown = {}
      try {
        parsed = text ? JSON.parse(text) : {}
      } catch {
        parsed = {}
      }
      asked.push({ method, path: reqUrl, authorization, body: parsed })

      let token = ''
      if (authorization.startsWith('Bearer ')) token = authorization.slice('Bearer '.length)
      else if (authorization.startsWith('Basic ')) {
        const decoded = Buffer.from(authorization.slice('Basic '.length), 'base64').toString('utf8')
        token = decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : decoded
      }
      if ((token !== OAUTH_TOKEN && token !== PASTED_PAT) || revoked.has(token)) {
        return json(401, { message: 'TF400813: The user is not authorized to access this resource.' })
      }

      if (reqPath === '/_apis/profile/profiles/me') {
        return json(200, { id: 'prof-ada', displayName: 'Ada Lovelace', emailAddress: 'ada@example.com' })
      }
      if (reqPath === '/_apis/accounts') {
        return json(200, { value: [{ accountName: 'acme' }] })
      }
      if (reqPath === '/acme/_apis/connectionData') {
        return json(200, { authenticatedUser: { id: 'ada-id', providerDisplayName: 'Ada Lovelace' } })
      }
      if (reqPath === '/acme/_apis/projects') {
        return json(200, { value: [{ name: 'Fabrikam', description: 'Fabrikam project' }] })
      }
      if (reqPath === '/acme/Fabrikam/_apis/git/repositories') {
        return json(200, { value: repositories })
      }
      if (reqPath === '/acme/Fabrikam/_apis/git/repositories/widget/pullrequests') {
        return json(200, { value: pullRequests })
      }
      if (reqPath === '/acme/Fabrikam/_apis/wit/wiql') {
        return json(200, { workItems: workItems.map((item) => ({ id: item.id })) })
      }
      if (reqPath === '/acme/Fabrikam/_apis/wit/workitems') {
        return json(200, { value: workItems })
      }
      return json(404, { message: `Not Found: ${reqPath}` })
    })
  })

  const url = await listen(server)
  return { url, asked, repositories, revoked, approve: () => void (approved = true) }
}

/** Git smart HTTP server accepting Basic (`user:token`) and Bearer (`bearer:token`) credentials. */
async function serveGitOverHttp(root: string, acceptedCredentials: string[]) {
  const refused: string[] = []
  const refusedWith: string[] = []
  const accepted = new Set(acceptedCredentials)
  const server = createServer((request, response) => {
    const auth = String(request.headers.authorization ?? '')
    let given = ''
    let ok = false
    if (auth.startsWith('Bearer ')) {
      given = `bearer:${auth.slice('Bearer '.length)}`
      ok = accepted.has(given)
    } else if (auth.startsWith('Basic ')) {
      given = Buffer.from(auth.slice('Basic '.length), 'base64').toString('utf8')
      ok = accepted.has(given)
    }
    if (!ok) {
      refused.push(request.url ?? '')
      refusedWith.push(given)
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Azure DevOps"' }).end()
      return
    }
    const address = new URL(request.url ?? '/', 'http://localhost')
    const backend = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: address.pathname,
        QUERY_STRING: address.search.slice(1),
        REQUEST_METHOD: request.method ?? 'GET',
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
        ...(request.headers['content-length'] ? { CONTENT_LENGTH: request.headers['content-length'] } : {}),
        GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
        REMOTE_USER: 'ada',
        REMOTE_ADDR: '127.0.0.1',
      },
    })
    request.pipe(backend.stdin)
    let head = Buffer.alloc(0)
    let started = false
    backend.stdout.on('data', (chunk: Buffer) => {
      if (started) return void response.write(chunk)
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      started = true
      const headers: Record<string, string> = {}
      let status = 200
      for (const line of head.subarray(0, end).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':')
        const name = line.slice(0, colon).trim()
        const value = line.slice(colon + 1).trim()
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10)
        else headers[name] = value
      }
      response.writeHead(status, headers)
      response.write(head.subarray(end + 4))
    })
    backend.on('close', () => response.end())
  })
  const url = await listen(server)
  return { url, refused, refusedWith, accepted }
}

/** Stand-in `az` and `gh` scripts that are signed out everywhere and log any unexpected `az` invocations. */
async function signedOutAz(f: Fixture): Promise<string> {
  await fs.mkdir(f.path('bin'), { recursive: true })
  await Promise.all([
    fs.writeFile(
      path.join(f.path('bin'), 'az'),
      `#!/bin/sh\necho "az $*" >> '${f.path('az.log')}'\necho 'ERROR: Before you can run Azure DevOps commands, you need to run the login command(az login if using AAD/MSA identity else az devops login if using PAT token) to setup credentials.' >&2\nexit 1\n`,
      { mode: 0o755 },
    ),
    fs.writeFile(
      path.join(f.path('bin'), 'gh'),
      `#!/bin/sh\necho 'You are not logged into any GitHub hosts.' >&2\nexit 1\n`,
      { mode: 0o755 },
    ),
  ])
  return f.path('bin')
}

const openAzurePreferences = async (page: Page): Promise<void> => {
  await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: 'Azure DevOps', exact: true }).click()
  await page.getByTestId('preferences-azure-devops').waitFor()
}

const invoke = (page: Page, method: string, args: unknown[]) =>
  page.evaluate(([name, rest]) => window.opengit.invoke(name, rest), [method, args] as const)

describe('signing in to Azure DevOps in Preferences, instead of with the az CLI', () => {
  test('signs in through the browser with Microsoft device flow, loads pull requests and work items via REST without az, and signs out', async () => {
    const azure = await standInAzure()
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://dev.azure.com/acme/Fabrikam/_git/widget.git'])
    })
    const bin = await signedOutAz(fixture)
    app = await launchApp({
      openPath: fixture.dir,
      path: bin,
      env: {
        OPENGIT_AZURE_API_URL: azure.url,
        OPENGIT_AZURE_VSSPS_URL: azure.url,
        OPENGIT_AZURE_LOGIN_URL: azure.url,
        OPENGIT_AZURE_CLIENT_ID: 'opengit-azure-test-client',
      },
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.locator('[data-section="pull requests"]').getByText(/Sign in to Azure DevOps/).waitFor()

    await openAzurePreferences(page)
    await page.getByTestId('preferences-azure-devops').getByText('Not signed in').waitFor()
    await page.getByRole('button', { name: 'Sign in with Microsoft…' }).click()

    const code = page.getByTestId('azure-device-code')
    await code.getByText('MSAZ-9876').waitFor()
    await waitFor(
      () => fs.readFile(path.join(app!.userDataDir, 'opened-links.txt'), 'utf8').catch(() => ''),
      (links) => links.includes('https://microsoft.com/devicelogin'),
      'Microsoft device login page to open',
    )

    azure.approve()
    const account = page.getByTestId('azure-account-dev.azure.com')
    await account.waitFor()
    expect(await page.getByTestId('preferences-azure-devops').innerText()).toContain('Ada Lovelace')
    expect(await page.getByTestId('preferences-azure-devops').innerText()).toContain('signed in through the browser')
    await code.waitFor({ state: 'detached' })

    const stored = await fs.readFile(path.join(app.userDataDir, 'azure-accounts.json'), 'utf8')
    expect(stored.includes(OAUTH_TOKEN)).toBe(!stored.includes('tokenEncrypted'))
    expect(await fs.readFile(path.join(app.userDataDir, 'settings.json'), 'utf8').catch(() => '')).not.toContain(OAUTH_TOKEN)

    // Back in the repository, pull requests and work items load through the REST API without calling `az` for data.
    const azCallsBeforeRepo = (await fs.readFile(fixture.path('az.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length
    await page.getByRole('tab', { name: 'repo' }).click()
    await ensureSectionOpen(page, 'pull-requests')
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('pull-request-1').waitFor()
    expect(await page.getByTestId('pull-request-2').innerText()).toContain('Rewrite everything')
    await page.getByTestId('pull-request-2').getByRole('img', { name: 'Waiting for your review' }).waitFor()
    await page.getByTestId('issue-7').waitFor()

    expect(
      azure.asked.some((item) => item.path.includes('/acme/Fabrikam/_apis/git/repositories/widget/pullrequests') && item.authorization === `Bearer ${OAUTH_TOKEN}`),
    ).toBe(true)
    expect(azure.asked.some((item) => item.path.includes('/acme/Fabrikam/_apis/wit/wiql') && item.authorization === `Bearer ${OAUTH_TOKEN}`)).toBe(true)
    const azCallsAfterRepo = (await fs.readFile(fixture.path('az.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length
    expect(azCallsAfterRepo).toBe(azCallsBeforeRepo)

    // Signing out forgets the token and asks to sign in again.
    await openAzurePreferences(page)
    await account.getByRole('button', { name: 'Sign out' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click()
    await page.getByTestId('preferences-azure-devops').getByText('Not signed in').waitFor()
    expect(await fs.readFile(path.join(app.userDataDir, 'azure-accounts.json'), 'utf8')).not.toContain('Ada Lovelace')
    await page.getByRole('tab', { name: 'repo' }).click()
    await page.locator('[data-section="pull requests"]').getByText(/Sign in to Azure DevOps/).waitFor()
  })

  test("pushes and pulls over HTTPS with a pasted PAT given to opengit's own git, leaving git config untouched", async () => {
    const azure = await standInAzure()
    let git: Awaited<ReturnType<typeof serveGitOverHttp>> | null = null
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      const first = f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '-q', '--bare', '--initial-branch=main', 'widget.git'])
      f.git(['push', '-q', f.path('widget.git'), 'main'])
      git = await serveGitOverHttp(f.root, [`pat:${PASTED_PAT}`])
      f.git(['remote', 'add', 'origin', `${git.url}/widget.git`])
      f.git(['update-ref', 'refs/remotes/origin/main', first])
      f.git(['branch', '--set-upstream-to=origin/main', 'main'])
      await f.write('answer.txt', '42\n')
      f.commit('Answer', '2026-11-02T10:00:00Z')
    })
    const served = git!
    app = await launchApp({
      openPath: fixture.dir,
      path: await signedOutAz(fixture),
      env: { OPENGIT_AZURE_API_URL: azure.url, OPENGIT_AZURE_GIT_URL: served.url },
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const globalConfig = path.join(app.userDataDir, 'gitconfig')
    const configBefore = await fs.readFile(globalConfig, 'utf8')

    // Not signed in: git push is refused.
    expect(await invoke(page, 'git.push', [fixture.dir, {}])).toMatchObject({ ok: false })
    expect(served.refused.length).toBeGreaterThan(0)

    await openAzurePreferences(page)
    await page.getByRole('button', { name: 'Sign in with a token…' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Organization').fill('acme')
    await dialog.getByLabel('Personal access token').fill(PASTED_PAT)
    await dialog.getByRole('button', { name: 'Sign in' }).click()
    await page.getByTestId('azure-account-https://dev.azure.com/acme').waitFor()
    expect(await page.getByTestId('preferences-azure-devops').innerText()).toContain('signed in with a token')
    expect(
      azure.asked.some(
        (item) => item.path.startsWith('/acme/_apis/connectionData') && item.authorization === `Basic ${Buffer.from(`:${PASTED_PAT}`).toString('base64')}`,
      ),
    ).toBe(true)

    // Push & pull work over HTTPS with the stored PAT without touching git config.
    expect(await invoke(page, 'git.push', [fixture.dir, {}])).toMatchObject({ ok: true })
    expect(fixture.gitIn(fixture.path('widget.git'), ['log', '--format=%s', '-1']).trim()).toBe('Answer')

    const other = fixture.path('other')
    fixture.gitIn(fixture.root, ['clone', '-q', fixture.path('widget.git'), other])
    await fs.writeFile(path.join(other, 'later.txt'), 'later\n')
    fixture.gitIn(other, ['add', '-A'])
    fixture.gitIn(other, ['commit', '-q', '-m', 'Later'])
    fixture.gitIn(other, ['push', '-q', 'origin', 'main'])
    expect(await invoke(page, 'git.pull', [fixture.dir, {}])).toMatchObject({ ok: true })
    expect(fixture.git(['log', '--format=%s', '-1']).trim()).toBe('Later')

    expect(await fs.readFile(globalConfig, 'utf8')).toBe(configBefore)
    expect(await fixture.read('.git/config')).not.toContain('credential')

    // Sign out: git loses the token.
    await page.getByTestId('azure-account-https://dev.azure.com/acme').getByRole('button', { name: 'Sign out' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click()
    await page.getByTestId('preferences-azure-devops').getByText('Not signed in').waitFor()
    const before = served.refused.length
    expect(await invoke(page, 'git.fetch', [fixture.dir, {}])).toMatchObject({ ok: false })
    expect(served.refused.length).toBeGreaterThan(before)
  })

  test("sets aside a PAT Azure DevOps has revoked: retries with user's own git credentials, and Preferences says to sign in again", async () => {
    const azure = await standInAzure()
    let git: Awaited<ReturnType<typeof serveGitOverHttp>> | null = null
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      const first = f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '-q', '--bare', '--initial-branch=main', 'widget.git'])
      f.git(['push', '-q', f.path('widget.git'), 'main'])
      git = await serveGitOverHttp(f.root, [`pat:${PASTED_PAT}`])
      f.git(['remote', 'add', 'origin', `${git.url}/widget.git`])
      f.git(['update-ref', 'refs/remotes/origin/main', first])
      f.git(['branch', '--set-upstream-to=origin/main', 'main'])
      await f.write('answer.txt', '42\n')
      f.commit('Answer', '2026-11-02T10:00:00Z')
    })
    const served = git!
    app = await launchApp({
      openPath: fixture.dir,
      path: await signedOutAz(fixture),
      env: { OPENGIT_AZURE_API_URL: azure.url, OPENGIT_AZURE_GIT_URL: served.url },
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const globalConfig = path.join(app.userDataDir, 'gitconfig')
    const configBefore = await fs.readFile(globalConfig, 'utf8')

    await openAzurePreferences(page)
    await page.getByRole('button', { name: 'Sign in with a token…' }).click()
    await page.getByRole('dialog').getByLabel('Organization').fill('acme')
    await page.getByRole('dialog').getByLabel('Personal access token').fill(PASTED_PAT)
    await page.getByRole('dialog').getByRole('button', { name: 'Sign in' }).click()
    await page.getByTestId('azure-account-https://dev.azure.com/acme').waitFor()
    expect(await invoke(page, 'git.push', [fixture.dir, {}])).toMatchObject({ ok: true })

    // Revoke the PAT on Azure DevOps; user's own git helper takes over on retry.
    azure.revoked.add(PASTED_PAT)
    served.accepted.clear()
    served.accepted.add('ada:az_from_gcm')
    await fs.writeFile(globalConfig, `${configBefore}[credential]\n\thelper = "!f() { cat >/dev/null; echo username=ada; echo password=az_from_gcm; }; f"\n`)
    await fixture.write('later.txt', 'later\n')
    fixture.commit('Later', '2026-11-03T10:00:00Z')

    const refusedBefore = served.refused.length
    expect(await invoke(page, 'git.push', [fixture.dir, {}])).toMatchObject({ ok: true })
    expect(served.refusedWith.slice(refusedBefore)).toContain(`pat:${PASTED_PAT}`)
    expect(fixture.gitIn(fixture.path('widget.git'), ['log', '--format=%s', '-1']).trim()).toBe('Later')

    // Preferences shows the refused badge and explanation; without fallback credentials fetch hints Preferences › Azure DevOps.
    await page.locator('.og-pref__nav').getByRole('button', { name: 'General', exact: true }).click()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'Azure DevOps', exact: true }).click()
    await page.getByTestId('preferences-azure-devops').getByText('Azure DevOps no longer accepts this token', { exact: false }).waitFor()
    expect(await page.getByTestId('azure-account-https://dev.azure.com/acme').innerText()).toContain('Sign in again')

    await fs.writeFile(globalConfig, configBefore)
    const failed = (await invoke(page, 'git.fetch', [fixture.dir, {}])) as { ok: boolean; error?: { name: string; details?: { hint?: string } } }
    expect(failed.ok).toBe(false)
    expect(failed.error?.name).toBe('AuthError')
    expect(failed.error?.details?.hint).toContain('Sign in again in Preferences › Azure DevOps')
  })

  test("clones one of the signed-in Azure DevOps organization's repositories from the Clone dialog over HTTPS with the token", async () => {
    const azure = await standInAzure()
    let git: Awaited<ReturnType<typeof serveGitOverHttp>> | null = null
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '-q', '--bare', '--initial-branch=main', 'widget.git'])
      f.git(['push', '-q', f.path('widget.git'), 'main'])
      git = await serveGitOverHttp(f.root, [`pat:${PASTED_PAT}`])
      await fs.mkdir(f.path('clones'))
    })
    const served = git!
    azure.repositories.push(
      {
        name: 'portal',
        remoteUrl: 'https://dev.azure.com/acme/Fabrikam/_git/portal',
        sshUrl: 'git@ssh.dev.azure.com:v3/acme/Fabrikam/portal',
        isFork: false,
        isDisabled: false,
        project: { name: 'Fabrikam', visibility: 'public', description: 'Customer portal' },
      },
      {
        name: 'widget',
        remoteUrl: `${served.url}/widget.git`,
        sshUrl: 'git@ssh.dev.azure.com:v3/acme/Fabrikam/widget',
        isFork: false,
        isDisabled: false,
        project: { name: 'Fabrikam', visibility: 'private', description: 'Core widget' },
      },
    )
    app = await launchApp({
      path: await signedOutAz(fixture),
      env: { OPENGIT_AZURE_API_URL: azure.url, OPENGIT_AZURE_GIT_URL: served.url },
    })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()

    // Not signed in anywhere: dialog offers GitHub and Azure DevOps links.
    await page.getByRole('button', { name: /Clone a repository/ }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Azure DevOps…' }).waitFor()
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    expect(await invoke(page, 'azure.signInWithToken', [{ organization: 'acme', token: PASTED_PAT }])).toMatchObject({ ok: true })

    await page.getByRole('button', { name: /Clone a repository/ }).click()
    const picker = dialog.getByTestId('github-repository-picker')
    await picker.getByRole('option', { name: 'Fabrikam/widget, private' }).waitFor()
    expect(await picker.getByRole('option').count()).toBe(2)
    await picker.getByRole('textbox', { name: 'Search repositories' }).fill('widget')
    await expect.poll(() => picker.getByRole('option').count()).toBe(1)

    await picker.getByRole('textbox', { name: 'Search repositories' }).press('Enter')
    const address = dialog.getByLabel('URL', { exact: true })
    await expect.poll(() => address.inputValue()).toBe(`${served.url}/widget.git`)
    await picker.getByRole('radio', { name: 'SSH' }).click()
    await expect.poll(() => address.inputValue()).toBe('git@ssh.dev.azure.com:v3/acme/Fabrikam/widget')
    await picker.getByRole('radio', { name: 'HTTPS' }).click()
    await expect.poll(() => address.inputValue()).toBe(`${served.url}/widget.git`)

    await dialog.getByRole('textbox', { name: 'Destination folder' }).fill(fixture.path('clones'))
    await dialog.getByRole('button', { name: 'Clone', exact: true }).click()
    const clone = path.join(await fs.realpath(fixture.path('clones')), 'widget')
    await page.locator(`[data-tab-id="repo:${clone}"]`).waitFor()
    expect(fixture.gitIn(clone, ['log', '--format=%s', '-1']).trim()).toBe('First')
  })
})
