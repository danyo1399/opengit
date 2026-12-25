import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setGitEnv } from '@opengit/core/git'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { azureOrgName, azureRepo, normalizeAzureOrganization, pullRequestQuery, sameAzureOrganization } from '../src/shared/azure'
import { applyGitCredentials, gitCredentialEnv, setGitCredentialSource, withdrawGitCredential } from '../src/main/gitCredentials'
import type { AzureAccountStore, StoredAzureAccount } from '../src/main/azureAccounts'
import {
  commentOnWorkItem,
  connectionData,
  createPullRequest,
  createWorkItem,
  deleteWorkItem,
  getWorkItem,
  getWorkItemType,
  gitCredentialUrls,
  listPullRequests,
  listRepositories,
  listWorkItemComments,
  listWorkItems,
  orgRoot,
  pollDeviceToken,
  refreshOAuthToken,
  requestDeviceCode,
  toAzureRepository,
  updateWorkItemState,
  userOrganizations,
  userProfile,
} from '../src/main/azureClient'
import {
  applyStoredAzureCredentials,
  checkStoredAzureTokens,
  createAzureApi,
  findAzureRefusedAccessHint,
  findRefusedAzureSignInHint,
  stopAzureTokenRefreshTimer,
} from '../src/main/azure'

describe('Azure organization helpers', () => {
  it('parses and normalizes organization names, dev.azure.com URLs, and visualstudio.com hosts', () => {
    expect(azureOrgName('acme')).toBe('acme')
    expect(azureOrgName('  dev.azure.com/acme/Fabrikam/_git/widget  ')).toBe('acme')
    expect(azureOrgName('https://dev.azure.com/acme')).toBe('acme')
    expect(azureOrgName('https://acme.visualstudio.com/Fabrikam/_git/widget')).toBe('acme')
    expect(azureOrgName('acme.visualstudio.com')).toBe('acme')

    expect(normalizeAzureOrganization('acme')).toBe('https://dev.azure.com/acme')
    expect(normalizeAzureOrganization('https://acme.visualstudio.com/Fabrikam')).toBe('https://dev.azure.com/acme')
    expect(sameAzureOrganization('ACME', 'https://acme.visualstudio.com')).toBe(true)
    expect(sameAzureOrganization('acme', 'https://dev.azure.com/other')).toBe(false)

    expect(azureOrgName('')).toBeNull()
    expect(azureOrgName('https://github.com/acme')).toBeNull()
    expect(azureOrgName('https://example.com/acme')).toBeNull()
    expect(azureOrgName('-invalid-')).toBeNull()
    expect(normalizeAzureOrganization('https://github.com/acme')).toBeNull()
  })
})

describe('multi-provider gitCredentialEnv and setGitCredentialSource', () => {
  const githubGrant = { url: 'https://github.com', username: 'ada', token: 'gho_secret' }
  const azurePatGrant = { url: 'https://dev.azure.com/acme', username: 'pat', token: 'azp_acme', auth: 'basic' as const, useHttpPath: true }
  const azureBearerGrant = { url: 'https://dev.azure.com/contoso', username: 'ada', token: 'eyJ_contoso', auth: 'bearer' as const, useHttpPath: true }

  it('emits credential.<origin>.useHttpPath only for path-scoped grants and supports bearer extraHeader', () => {
    const env = gitCredentialEnv([githubGrant, azurePatGrant, azureBearerGrant], {})
    expect(env.GIT_CONFIG_KEY_0).toBe('credential.https://dev.azure.com.useHttpPath')
    expect(env.GIT_CONFIG_VALUE_0).toBe('true')
    // Basic GitHub grant at index 0
    expect(env.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper')
    expect(env.GIT_CONFIG_VALUE_1).toBe('')
    expect(env.GIT_CONFIG_KEY_2).toBe('credential.https://github.com.helper')
    expect(env.OPENGIT_GIT_TOKEN_0).toBe('gho_secret')
    // Basic Azure PAT grant at index 1
    expect(env.GIT_CONFIG_KEY_3).toBe('credential.https://dev.azure.com/acme.helper')
    expect(env.GIT_CONFIG_KEY_4).toBe('credential.https://dev.azure.com/acme.helper')
    expect(env.OPENGIT_GIT_TOKEN_1).toBe('azp_acme')
    // Bearer Azure OAuth grant clears helper and sets http.<url>.extraHeader without exposing OPENGIT_GIT_TOKEN_2
    expect(env.GIT_CONFIG_KEY_5).toBe('credential.https://dev.azure.com/contoso.helper')
    expect(env.GIT_CONFIG_VALUE_5).toBe('')
    expect(env.GIT_CONFIG_KEY_6).toBe('http.https://dev.azure.com/contoso.extraHeader')
    expect(env.GIT_CONFIG_VALUE_6).toBe('Authorization: Bearer eyJ_contoso')
    expect(env.OPENGIT_GIT_TOKEN_2).toBeUndefined()
  })

  it('keeps GitHub and Azure credential sources independent and withdraws only the refused token', () => {
    const calls: Record<string, string | undefined>[] = []
    const record = (env: Record<string, string | undefined>) => calls.push(env)

    setGitCredentialSource('github', [githubGrant], record, {})
    setGitCredentialSource('azure', [azurePatGrant], record, {})
    expect(Object.values(calls.at(-1)!)).toContain('gho_secret')
    expect(Object.values(calls.at(-1)!)).toContain('azp_acme')

    expect(withdrawGitCredential('azp_acme')).toBe(true)
    expect(Object.values(calls.at(-1)!)).toContain('gho_secret')
    expect(Object.values(calls.at(-1)!)).not.toContain('azp_acme')

    // Updating Azure later does not resurrect the withdrawn token; clearing both cleans up.
    setGitCredentialSource('azure', [], record, {})
    setGitCredentialSource('github', [], record, {})
    expect(Object.values(calls.at(-1)!).every((value) => value === undefined)).toBe(true)
  })

  describe('path-scoped Azure credential helper with git credential fill', () => {
    let home = ''
    beforeAll(() => {
      home = mkdtempSync(join(tmpdir(), 'opengit-azure-cred-'))
      writeFileSync(join(home, '.gitconfig'), '[credential]\n\thelper = "!f() { cat >/dev/null; echo username=mine; echo password=from-my-keychain; }; f"\n')
    })
    afterAll(() => rmSync(home, { recursive: true, force: true }))

    const fill = (url: string): Record<string, string> => {
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries({
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_SYSTEM: undefined,
        GIT_CONFIG_PARAMETERS: undefined,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
        ...gitCredentialEnv([azurePatGrant], {}),
      })) {
        if (value !== undefined) env[key] = value
      }
      const { protocol, host, pathname } = new URL(url)
      const answer = execFileSync('git', ['credential', 'fill'], {
        cwd: home,
        env,
        input: `protocol=${protocol.slice(0, -1)}\nhost=${host}\npath=${pathname.slice(1)}\n\n`,
        encoding: 'utf8',
      })
      return Object.fromEntries(answer.trim().split('\n').map((line) => line.split('=', 2) as [string, string]))
    }

    it('matches the acme org even with username in URL and leaves other orgs on dev.azure.com to the user helper', () => {
      const acme = fill('https://acme@dev.azure.com/acme/Fabrikam/_git/widget')
      expect(acme.username).toBe('pat')
      expect(acme.password).toBe('azp_acme')

      const other = fill('https://dev.azure.com/other/Proj/_git/repo')
      expect(other.password).toBe('from-my-keychain')
    })
  })
})

describe('the Azure DevOps REST API and Entra ID client', () => {
  let server: Server
  let url = ''
  const asked: { method: string; path: string; authorization: string; fedAuth: string; contentType: string; body: unknown }[] = []
  const answers = new Map<string, (body: unknown, path: string) => { status?: number; headers?: Record<string, string>; body: unknown }>()

  const readBody = async (request: IncomingMessage): Promise<string> => {
    let text = ''
    for await (const chunk of request) text += String(chunk)
    return text
  }

  beforeAll(async () => {
    server = createServer((request, response) => {
      void readBody(request).then((text) => {
        const reqPath = request.url ?? ''
        let body: unknown = {}
        try {
          body = text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text))
        } catch {
          body = text
        }
        asked.push({
          method: request.method ?? '',
          path: reqPath,
          authorization: String(request.headers.authorization ?? ''),
          fedAuth: String(request.headers['x-tfs-fedauthredirect'] ?? ''),
          contentType: String(request.headers['content-type'] ?? ''),
          body,
        })
        const key = `${request.method} ${reqPath.split('?')[0]}`
        const answer = answers.get(key)?.(body, reqPath) ?? { status: 404, body: { message: `Not Found: ${key}` } }
        const isString = typeof answer.body === 'string'
        response.writeHead(answer.status ?? 200, {
          'Content-Type': isString ? 'text/html' : 'application/json',
          ...answer.headers,
        })
        response.end(isString ? (answer.body as string) : JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    process.env.OPENGIT_AZURE_API_URL = url
    process.env.OPENGIT_AZURE_VSSPS_URL = url
    process.env.OPENGIT_AZURE_LOGIN_URL = url
  })

  afterEach(() => {
    asked.length = 0
    answers.clear()
  })

  afterAll(async () => {
    delete process.env.OPENGIT_AZURE_API_URL
    delete process.env.OPENGIT_AZURE_VSSPS_URL
    delete process.env.OPENGIT_AZURE_LOGIN_URL
    await new Promise((resolve) => server.close(resolve))
  })

  const patCred = { accountId: 'https://dev.azure.com/acme', organization: 'https://dev.azure.com/acme', token: 'pat_secret', method: 'token' as const }
  const oauthCred = { accountId: 'dev.azure.com', organization: 'https://dev.azure.com/acme', token: 'eyJ_secret', method: 'oauth' as const }
  const repo = azureRepo('https://dev.azure.com/acme/Fabrikam/_git/widget')!

  it('builds org roots and git credential URLs for dev.azure.com and visualstudio.com', () => {
    expect(orgRoot('https://dev.azure.com/acme')).toBe(`${url}/acme`)
    expect(gitCredentialUrls('https://dev.azure.com/acme')).toEqual(['https://dev.azure.com/acme', 'https://acme.visualstudio.com'])
    expect(gitCredentialUrls('https://acme.visualstudio.com')).toEqual(['https://dev.azure.com/acme', 'https://acme.visualstudio.com'])
    expect(gitCredentialUrls('')).toEqual(['https://dev.azure.com'])
  })

  it('uses Basic auth for PATs, Bearer for OAuth, sends X-TFS-FedAuthRedirect, and treats 203 HTML as 401', async () => {
    answers.set('GET /acme/_apis/connectionData', () => ({ body: { authenticatedUser: { id: 'ada-id', providerDisplayName: 'Ada Lovelace' } } }))
    expect(await connectionData(patCred, repo.organization)).toEqual({ id: 'ada-id', name: 'Ada Lovelace' })
    expect(asked[0].authorization).toBe(`Basic ${Buffer.from(':pat_secret').toString('base64')}`)
    expect(asked[0].fedAuth).toBe('Suppress')

    await connectionData(oauthCred, repo.organization)
    expect(asked[1].authorization).toBe('Bearer eyJ_secret')

    // Azure DevOps often answers HTTP 203 with HTML sign-in page for bad PATs.
    answers.set('GET /acme/_apis/connectionData', () => ({ status: 203, body: '<!DOCTYPE html><html>Sign in</html>' }))
    await expect(connectionData(patCred, repo.organization)).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining('Preferences › Azure DevOps'),
    })
  })

  it('runs Entra ID device code flow (handling HTTP 400 authorization_pending & slow_down) and refreshes tokens', async () => {
    answers.set('POST /common/oauth2/v2.0/devicecode', () => ({
      body: { device_code: 'dev-1', user_code: 'WXYZ-1234', verification_uri: 'https://microsoft.com/devicelogin', interval: 5, expires_in: 900 },
    }))
    let polls = 0
    answers.set('POST /common/oauth2/v2.0/token', (body) => {
      const form = body as Record<string, string>
      if (form.grant_type === 'refresh_token') {
        if (form.refresh_token === 'bad_rt') return { status: 400, body: { error: 'invalid_grant' } }
        if (form.refresh_token === 'err_rt') return { status: 500, body: { error: 'server_error' } }
        return { body: { access_token: 'eyJ_rotated', refresh_token: 'rt_rotated', expires_in: 3600 } }
      }
      polls += 1
      if (polls === 1) return { status: 400, body: { error: 'authorization_pending' } }
      if (polls === 2) return { status: 400, body: { error: 'slow_down' } }
      return { body: { access_token: 'eyJ_fresh', refresh_token: 'rt_fresh', expires_in: 3600 } }
    })

    const code = await requestDeviceCode('client-1', 'common')
    expect(code.userCode).toBe('WXYZ-1234')
    const waits: number[] = []
    const grant = await pollDeviceToken('client-1', 'common', code, new AbortController().signal, async (ms) => void waits.push(ms))
    expect(grant.token).toBe('eyJ_fresh')
    expect(grant.refreshToken).toBe('rt_fresh')
    expect(grant.expiresAt).toBeGreaterThan(Date.now())
    expect(waits).toEqual([5000, 5000, 10000])

    const refreshed = await refreshOAuthToken('client-1', 'common', 'rt_old')
    expect(refreshed).toMatchObject({ token: 'eyJ_rotated', refreshToken: 'rt_rotated' })
    await expect(refreshOAuthToken('client-1', 'common', 'bad_rt')).rejects.toMatchObject({ status: 401 })
    await expect(refreshOAuthToken('client-1', 'common', 'err_rt')).rejects.toMatchObject({ status: 500 })

    // Declined and cancelled device sign-in
    answers.set('POST /common/oauth2/v2.0/token', () => ({ status: 400, body: { error: 'authorization_declined' } }))
    const fastCode = { ...code, interval: 0 }
    await expect(pollDeviceToken('client-1', 'common', fastCode, new AbortController().signal, async () => undefined)).rejects.toThrow('declined in the browser')
    const abort = new AbortController()
    abort.abort()
    await expect(pollDeviceToken('client-1', 'common', fastCode, abort.signal, async () => undefined)).rejects.toThrow('cancelled')
  })

  it('discovers user profile, organizations, and project Git repositories', async () => {
    answers.set('GET /_apis/profile/profiles/me', () => ({ body: { id: 'prof-1', displayName: 'Ada Lovelace', emailAddress: 'ada@example.com' } }))
    answers.set('GET /_apis/accounts', () => ({ body: { value: [{ accountName: 'zeta' }, { accountName: 'acme' }, { accountName: 'acme' }] } }))
    answers.set('GET /acme/_apis/projects', () => ({
      body: {
        value: [
          { name: 'Fabrikam', description: 'Main project' },
          { name: 'Docs', description: '' },
        ],
      },
    }))
    answers.set('GET /acme/Fabrikam/_apis/git/repositories', () => ({
      body: {
        value: [
          {
            name: 'widget',
            remoteUrl: 'https://acme@dev.azure.com/acme/Fabrikam/_git/widget',
            sshUrl: 'git@ssh.dev.azure.com:v3/acme/Fabrikam/widget',
            isFork: false,
            isDisabled: false,
            project: { name: 'Fabrikam', visibility: 'private' },
          },
        ],
      },
    }))
    answers.set('GET /acme/Docs/_apis/git/repositories', () => ({
      body: {
        value: [
          {
            name: 'handbook',
            remoteUrl: 'https://dev.azure.com/acme/Docs/_git/handbook',
            sshUrl: 'git@ssh.dev.azure.com:v3/acme/Docs/handbook',
            isFork: true,
            isDisabled: true,
            project: { name: 'Docs', visibility: 'public', description: 'Public docs' },
          },
        ],
      },
    }))

    expect(await userProfile('eyJ_secret')).toEqual({ id: 'prof-1', displayName: 'Ada Lovelace', emailAddress: 'ada@example.com' })
    expect(await userOrganizations('eyJ_secret', 'prof-1')).toEqual(['https://dev.azure.com/acme', 'https://dev.azure.com/zeta'])
    expect(toAzureRepository({ name: 'broken' })).toBeNull()

    const repos = await listRepositories(oauthCred, repo.organization)
    expect(repos).toEqual([
      {
        fullName: 'Docs/handbook',
        owner: 'Docs',
        name: 'handbook',
        description: 'Public docs',
        private: false,
        fork: true,
        archived: true,
        pushedAt: 0,
        httpsUrl: 'https://dev.azure.com/acme/Docs/_git/handbook',
        sshUrl: 'git@ssh.dev.azure.com:v3/acme/Docs/handbook',
      },
      {
        fullName: 'Fabrikam/widget',
        owner: 'Fabrikam',
        name: 'widget',
        description: 'Main project',
        private: true,
        fork: false,
        archived: false,
        pushedAt: 0,
        httpsUrl: 'https://acme@dev.azure.com/acme/Fabrikam/_git/widget',
        sshUrl: 'git@ssh.dev.azure.com:v3/acme/Fabrikam/widget',
      },
    ])
  })

  it('lists and creates pull requests and manages work items via REST API', async () => {
    answers.set('GET /acme/Fabrikam/_apis/git/repositories/widget/pullrequests', () => ({
      body: {
        value: [
          {
            pullRequestId: 1,
            status: 'active',
            title: 'First',
            sourceRefName: 'refs/heads/feat',
            targetRefName: 'refs/heads/main',
            createdBy: { id: 'ada-id', displayName: 'Ada Lovelace' },
            creationDate: '2026-11-01T10:00:00Z',
            reviewers: [{ id: 'linus-id', displayName: 'Linus T', vote: 0 }],
          },
          {
            pullRequestId: 2,
            status: 'active',
            title: 'Second',
            sourceRefName: 'refs/heads/other',
            targetRefName: 'refs/heads/main',
            createdBy: { id: 'linus-id', displayName: 'Linus T' },
            creationDate: '2026-11-01T10:00:00Z',
            reviewers: [],
          },
        ],
      },
    }))
    answers.set('POST /acme/Fabrikam/_apis/git/repositories/widget/pullrequests', (body) => ({
      body: { pullRequestId: 9, status: 'active', ...(body as object), creationDate: '2026-11-01T10:00:00Z' },
    }))
    answers.set('POST /acme/Fabrikam/_apis/wit/wiql', () => ({ body: { workItems: [{ id: 12 }, { id: 7 }] } }))
    answers.set('GET /acme/Fabrikam/_apis/wit/workitems', () => ({
      body: {
        value: [
          { id: 7, fields: { 'System.Title': 'Seven' } },
          { id: 12, fields: { 'System.Title': 'Twelve' } },
        ],
      },
    }))
    answers.set('GET /acme/Fabrikam/_apis/wit/workitems/7', () => ({ body: { id: 7, fields: { 'System.Title': 'Seven', 'System.WorkItemType': 'Task' } } }))
    answers.set('GET /acme/Fabrikam/_apis/wit/workitems/7/comments', () => ({ body: { comments: [] } }))
    answers.set('GET /acme/Fabrikam/_apis/wit/workitemtypes/Task', () => ({ body: { name: 'Task', states: [] } }))
    answers.set('POST /acme/Fabrikam/_apis/wit/workitems/$Task', () => ({ body: { id: 15, fields: { 'System.Title': 'New task' } } }))
    answers.set('POST /acme/Fabrikam/_apis/wit/workitems/7/comments', () => ({ body: { commentId: 1 } }))
    answers.set('PATCH /acme/Fabrikam/_apis/wit/workitems/7', () => ({ body: { id: 7 } }))
    answers.set('DELETE /acme/Fabrikam/_apis/wit/workitems/7', () => ({ body: { id: 7 } }))

    const prs = await listPullRequests(patCred, repo, pullRequestQuery('source=feat target=main creator=ada reviewer=linus'))
    expect(prs.map((pr) => pr.pullRequestId)).toEqual([1])
    const prQuery = new URL(asked[0].path, 'http://x').searchParams
    expect(prQuery.get('searchCriteria.sourceRefName')).toBe('refs/heads/feat')
    expect(prQuery.get('searchCriteria.targetRefName')).toBe('refs/heads/main')

    await createPullRequest(patCred, repo, { base: 'main', head: 'feat', title: 'Ship it', body: 'Details', draft: true })
    expect(asked[1].body).toEqual({ sourceRefName: 'refs/heads/feat', targetRefName: 'refs/heads/main', title: 'Ship it', description: 'Details', isDraft: true })

    // WIQL order [12, 7] is preserved even though batch returns [7, 12]
    const items = await listWorkItems(patCred, repo, 'SELECT [System.Id] FROM WorkItems')
    expect(items.map((item) => item.id)).toEqual([12, 7])

    // Delete work item sends DELETE without destroy=true (recycle bin) and surfaces 403 permission errors
    await deleteWorkItem(patCred, repo, 7)
    const deleteReq = asked.find((req) => req.method === 'DELETE' && req.path.startsWith('/acme/Fabrikam/_apis/wit/workitems/7'))
    expect(deleteReq).toBeDefined()
    const deleteQuery = new URL(deleteReq!.path, 'http://x').searchParams
    expect(deleteQuery.get('api-version')).toBe('7.1')
    expect(deleteQuery.get('destroy')).toBeNull()

    answers.set('DELETE /acme/Fabrikam/_apis/wit/workitems/7', () => ({
      status: 403,
      body: { message: 'TF401232: You do not have permission to delete work items.' },
    }))
    await expect(deleteWorkItem(patCred, repo, 7)).rejects.toThrow(/TF401232|permission/i)

    await getWorkItem(patCred, repo, 7)
    await listWorkItemComments(patCred, repo, 7)
    await getWorkItemType(patCred, repo, 'Task')
    await createWorkItem(patCred, repo, { title: 'New task', body: 'Desc' })
    expect(asked.at(-1)?.contentType).toBe('application/json-patch+json')
    expect(asked.at(-1)?.body).toEqual([
      { op: 'add', path: '/fields/System.Title', value: 'New task' },
      { op: 'add', path: '/fields/System.Description', value: 'Desc' },
    ])
    await commentOnWorkItem(patCred, repo, 7, 'Hello')
    await updateWorkItemState(patCred, repo, 7, 'Done')
    expect(asked.at(-1)?.contentType).toBe('application/json-patch+json')
    expect(asked.at(-1)?.body).toEqual([{ op: 'add', path: '/fields/System.State', value: 'Done' }])
  })

  describe('automatic OAuth refresh and hints through createAzureApi', () => {
    const memoryStore = (initial: StoredAzureAccount[] = []): AzureAccountStore & { items: StoredAzureAccount[] } => {
      const items = [...initial]
      return {
        items,
        async list() {
          return [...items]
        },
        async save(account) {
          const stored: StoredAzureAccount = { ...account, encrypted: true }
          const next = [...items.filter((item) => item.id !== account.id), stored]
          items.splice(0, items.length, ...next)
          return stored
        },
        async remove(id) {
          const next = items.filter((item) => item.id !== id)
          items.splice(0, items.length, ...next)
        },
      }
    }

    afterEach(async () => {
      stopAzureTokenRefreshTimer()
      createAzureApi()
      await applyStoredAzureCredentials([])
      applyGitCredentials([], setGitEnv)
    })

    it('stores refreshToken and expiresAt during Microsoft device sign-in while keeping secrets out of public accounts', async () => {
      answers.set('POST /common/oauth2/v2.0/devicecode', () => ({
        body: { device_code: 'dev-1', user_code: 'ABCD-5678', verification_uri: 'https://microsoft.com/devicelogin', interval: 0, expires_in: 900 },
      }))
      answers.set('POST /common/oauth2/v2.0/token', () => ({
        body: { access_token: 'eyJ_init', refresh_token: 'rt_init', expires_in: 3600 },
      }))
      answers.set('GET /_apis/profile/profiles/me', () => ({
        body: { id: 'prof-1', displayName: 'Ada Lovelace', emailAddress: 'ada@example.com' },
      }))
      answers.set('GET /_apis/accounts', () => ({
        body: { value: [{ accountName: 'acme' }] },
      }))

      const store = memoryStore()
      const api = createAzureApi({ accounts: store })
      await api.startDeviceSignIn()
      const signedIn = await api.finishDeviceSignIn()

      expect(signedIn).toEqual({
        id: 'dev.azure.com',
        organization: '',
        organizations: ['https://dev.azure.com/acme'],
        login: 'Ada Lovelace',
        method: 'oauth',
        encrypted: true,
      })
      expect(signedIn).not.toHaveProperty('token')
      expect(signedIn).not.toHaveProperty('refreshToken')
      expect(signedIn).not.toHaveProperty('expiresAt')
      expect(store.items[0]).toMatchObject({ id: 'dev.azure.com', token: 'eyJ_init', refreshToken: 'rt_init' })
    })

    it('deduplicates concurrent 401 refreshes into one refresh_token call and proactively refreshes due tokens', async () => {
      let refreshCalls = 0
      answers.set('POST /common/oauth2/v2.0/token', () => {
        refreshCalls += 1
        return { body: { access_token: 'eyJ_fresh', refresh_token: 'rt_rotated', expires_in: 3600 } }
      })
      const authed = (handler: () => unknown) => () =>
        asked.at(-1)?.authorization === 'Bearer eyJ_fresh' ? { body: handler() } : { status: 401, body: { message: 'Expired' } }
      answers.set('GET /acme/_apis/projects', authed(() => ({ value: [] })))
      answers.set('GET /zeta/_apis/projects', authed(() => ({ value: [] })))

      const store = memoryStore([
        {
          id: 'dev.azure.com',
          organization: '',
          organizations: ['https://dev.azure.com/acme', 'https://dev.azure.com/zeta'],
          login: 'Ada Lovelace',
          method: 'oauth',
          encrypted: true,
          token: 'eyJ_old',
          refreshToken: 'rt_1',
          expiresAt: Date.now() + 60 * 60_000,
        },
      ])
      const api = createAzureApi({ accounts: store })

      const [a, b] = await Promise.all([api.listRepositories('acme'), api.listRepositories('zeta')])
      expect(a).toEqual([])
      expect(b).toEqual([])
      expect(refreshCalls).toBe(1)
      expect(store.items[0]).toMatchObject({ token: 'eyJ_fresh', refreshToken: 'rt_rotated' })

      // Transient 500 during proactive refresh leaves account usable; 401 invalid_grant marks refused
      store.items[0] = { ...store.items[0], expiresAt: Date.now() + 60_000 }
      answers.set('POST /common/oauth2/v2.0/token', () => ({ status: 500, body: { error: 'server_error' } }))
      expect(await checkStoredAzureTokens()).toBe(false)
      expect((await api.accounts()).accounts[0].refused).toBeUndefined()

      answers.set('POST /common/oauth2/v2.0/token', () => ({ status: 400, body: { error: 'invalid_grant' } }))
      expect(await checkStoredAzureTokens()).toBe(true)
      expect((await api.accounts()).accounts[0].refused).toBe(true)
    })

    it('matches refused-token sign-in and access hints for Azure DevOps URLs without matching lookalikes', () => {
      const refused = [
        { organization: 'https://dev.azure.com/acme', organizations: ['https://dev.azure.com/acme'], login: 'Ada Lovelace' },
      ]
      expect(
        findRefusedAzureSignInHint("fatal: Authentication failed for 'https://acme@dev.azure.com/acme/Fabrikam/_git/widget/'\n", refused),
      ).toContain('Preferences › Azure DevOps')
      expect(
        findRefusedAzureSignInHint("fatal: could not read Password for 'https://acme.visualstudio.com/Fabrikam/_git/widget'\n", refused),
      ).toContain('Ada Lovelace signed in to acme')
      expect(
        findRefusedAzureSignInHint("fatal: Authentication failed for 'https://dev.azure.com/acme-other/Fabrikam/_git/widget'\n", refused),
      ).toBeUndefined()
      expect(
        findRefusedAzureSignInHint("fatal: Authentication failed for 'https://dev.azure.com.evil.com/acme/Fabrikam/_git/widget'\n", refused),
      ).toBeUndefined()
      expect(
        findAzureRefusedAccessHint(
          "remote: TF401019: The Git repository with name or identifier widget does not exist or you do not have permissions\nfatal: unable to access 'https://dev.azure.com/acme/Fabrikam/_git/widget/': The requested URL returned error: 403\n",
          refused,
        ),
      ).toContain('git fell back to your own credentials')
    })
  })
})
