import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { AI_KEY, configureAi, launchApp, openBotsWindow, openChanges, standInAi, waitFor, type AiForm, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

/** The two forms of endpoint the app speaks, each named for a test's title. */
const FORMS: readonly [AiForm, string][] = [
  ['openai', 'OpenAI-compatible'],
  ['anthropic', 'Anthropic'],
]

describe('AI assistance', () => {
  for (const [form, named] of FORMS) {
    test(`writes the commit message from the staged changes, and explains a commit, through the ${named} form of the endpoint`, async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# demo\n')
        f.commit('First', '2026-11-01T10:00:00Z')
      })
      // A stand-in for the endpoint: it answers as a model would to the two things asked of it here.
      const endpoint = await standInAi(
        (prompt) => {
          if (prompt.includes('Generate sessionName')) return JSON.stringify({ sessionName: 'Explain commit' })
          if (prompt.includes('Explain commit')) return 'This commit adds `answer.txt`, which holds the answer to everything.'
          return 'feat: add the answer file'
        },
        form,
      )
      try {
        app = await launchApp({ openPath: fixture.dir })
        const { page } = app
        await page.getByTestId('repo-view').waitFor()
        await page.getByTestId('graph-row').first().waitFor()
        // Told of the endpoint, as the preferences would.
        await configureAi(page, endpoint.url, 'stand-in', form, AI_KEY)

        // A change staged, then described by the model for the commit message.
        await fixture.write('answer.txt', '42\n')
        // The changes are on the right panel, which opens from the graph's WIP row.
        await openChanges(page)
        const file = page.locator('[data-testid="unstaged-files"] [data-file="answer.txt"]')
        await file.waitFor()
        await page.getByTestId('stage-all').click()
        await page.getByRole('button', { name: 'Generate commit message' }).click()
        const message = page.getByRole('textbox', { name: 'Commit summary' })
        await waitFor(() => message.inputValue(), (text) => text === 'feat: add the answer file', 'the message to come from the endpoint')
        expect(endpoint.asked[0]).toMatchObject({ model: 'stand-in' })
        expect(endpoint.asked[0].prompt).toContain('answer.txt')
        expect(endpoint.asked[0].system.length).toBeGreaterThan(10)

        // Committed with it, and then explained in a new Agent chat.
        await page.getByTestId('commit-button').click()
        await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'feat: add the answer file', 'the commit to be made')
        await page.getByTestId('graph-row').first().click()
        await page.getByTestId('explain-commit').click()
        await page.getByTestId('chat-panel').waitFor()
        const userMessage = page.getByTestId('chat-user').last()
        await userMessage.locator('[data-context-kind="commit"]').waitFor()
        expect(await userMessage.textContent()).toContain('Explain commit')
        await page.getByTestId('chat-assistant').last().getByText(/which holds the answer to everything\./).waitFor()
        const explainRequest = endpoint.asked.find((item) => item.prompt.includes('Explain commit') && !item.prompt.includes('Generate sessionName'))
        expect(explainRequest).toBeDefined()
        expect(explainRequest!.prompt).toContain('<git-context kind="commit"')
        // Each request was in the form the endpoint has: nothing was asked of it in the other one's shape.
        expect(endpoint.violations()).toEqual([])
      } finally {
        await endpoint.close()
      }
    })
  }

  test('keeps the caret where the user types in the middle of a setting, as each keystroke is saved', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, 'http://localhost:11434/v1', 'llama')
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()

    // Typed after the second letter: each key lands where the caret is, and the caret stays after it.
    const model = page.getByRole('textbox', { name: 'Model', exact: true })
    await model.click()
    await model.evaluate((input: HTMLInputElement) => input.setSelectionRange(2, 2))
    await model.pressSequentially('XYZ', { delay: 30 })
    expect(await model.inputValue()).toBe('llXYZama')
    expect(await model.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(5)
    // And saved as typed.
    await waitFor(
      () => page.evaluate(() => window.opengit.invoke('app.getSettings', []) as Promise<unknown>),
      (saved) => JSON.stringify(saved).includes('"id":"llXYZama"'),
      'the model to be saved as typed',
    )
  })

  test('lets the user add a custom endpoint and a built-in provider in Preferences, test connection, and use them in Agent chat', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const endpoint = await standInAi(() => 'OK', 'openai')
    try {
      app = await launchApp({ openPath: fixture.dir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      // Open Preferences › AI from the tab bar.
      await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByTestId('preferences').waitFor()
      await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await page.getByTestId('preferences-ai').waitFor()

      // Add a custom endpoint via the dialog, leaving the model ID to the fetch.
      await page.getByTestId('ai-add-custom').click()
      const customDialog = page.getByRole('dialog')
      await customDialog.getByLabel('Name').fill('Local Server')
      await customDialog.getByLabel('Base URL').fill(endpoint.url)
      await customDialog.getByRole('button', { name: 'Add endpoint' }).click()

      await page.getByTestId('ai-provider-local-server').waitFor()
      // The model IDs are fetched from the endpoint, not remembered; the fetch lists them for picking.
      await page.getByTestId('ai-fetch-models-local-server').click()
      const pickerDialog = page.getByRole('dialog')
      await pickerDialog.getByRole('heading', { name: 'Choose models to add' }).waitFor()
      // Nothing is pre-selected: submitting without a choice is refused, and a handful is picked.
      await pickerDialog.getByRole('button', { name: 'Add selected' }).click()
      await pickerDialog.getByText('Select at least one model.').waitFor()
      await pickerDialog.getByRole('checkbox', { name: 'stand-in' }).check()
      await pickerDialog.getByRole('button', { name: 'Add selected' }).click()
      await page.getByTestId('ai-fetch-status-local-server').getByText('Added 1 model.').waitFor()
      await page.getByTestId('ai-default-model').selectOption('local-server/stand-in')
      await expect.poll(() => page.getByTestId('ai-default-model').inputValue()).toBe('local-server/stand-in')

      // Test the connection directly from Preferences › AI.
      await page.getByTestId('ai-test-default').click()
      await page.getByTestId('ai-test-status').getByText('Connected to stand-in: OK').waitFor()

      // Also add a built-in catalog provider and verify its bundled models become selectable.
      await page.getByTestId('ai-add-provider').click()
      const builtinDialog = page.getByRole('dialog')
      await builtinDialog.getByLabel('Provider').selectOption('anthropic')
      await builtinDialog.getByLabel('API key').fill('sk-ant-test-key')
      await builtinDialog.getByRole('button', { name: 'Add provider' }).click()

      await page.getByTestId('ai-provider-anthropic').waitFor()
      await expect.poll(async () => page.getByTestId('ai-default-model').locator('optgroup[label="Anthropic"] option').count()).toBeGreaterThan(0)
      await app.screenshot('preferences-ai-providers')

      // Switch back to the repository tab and open Agent chat: the configured model is ready immediately.
      await page.locator('[data-tab-id^="repo:"]').first().click()
      await page.getByTestId('toolbar-chat').click()
      await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('local-server/stand-in')
    } finally {
      await endpoint.close()
    }
  })

  test('encrypts and decrypts API keys with the mock keychain when HOME is a scratch folder', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('home'), { recursive: true })
      await fs.mkdir(f.path('user-data'), { recursive: true })
    })
    const home = fixture.path('home')
    const userDataDir = fixture.path('user-data')

    app = await launchApp({ openPath: fixture.dir, home, userDataDir })
    expect(await app.electron.evaluate(({ app: electronApp }) => electronApp.commandLine.hasSwitch('use-mock-keychain'))).toBe(true)
    await app.page.getByTestId('repo-view').waitFor()
    await configureAi(app.page, 'http://localhost:11434/v1', 'stand-in', 'openai', AI_KEY)

    const stored = await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8')
    expect(stored.includes(AI_KEY)).toBe(!stored.includes('providerKeysEncrypted'))
    if (process.platform === 'darwin') expect(stored).toContain('providerKeysEncrypted')

    await app.close()
    app = null

    app = await launchApp({ openPath: fixture.dir, home, userDataDir })
    await app.page.getByTestId('repo-view').waitFor()
    const reloaded = await app.page.evaluate(
      () => window.opengit.invoke<{ ai: { providers: { id: string; apiKey: string }[] } }>('app.getSettings', []),
    )
    expect(reloaded.ok).toBe(true)
    if (reloaded.ok) {
      expect(reloaded.value.ai.providers.find((provider) => provider.id === 'standin')?.apiKey).toBe(AI_KEY)
    }
  })

  test('auto-sizes a TextArea that mounts inside a closed details section once opened', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    const saved = await page.evaluate(() =>
      window.opengit.invoke('app.updateSettings', [
        {
          ai: {
            providers: [
              {
                id: 'standin',
                name: 'Stand-in',
                kind: 'custom',
                enabled: true,
                api: 'openai-completions',
                baseUrl: 'http://localhost:11434/v1',
                apiKey: '',
                headers: {
                  'X-Header-1': 'one',
                  'X-Header-2': 'two',
                  'X-Header-3': 'three',
                  'X-Header-4': 'four',
                  'X-Header-5': 'five',
                  'X-Header-6': 'six',
                },
                models: [{ id: 'llama', name: 'llama', images: true }],
              },
            ],
            defaultModel: { provider: 'standin', id: 'llama' },
            chatModel: null,
          },
        },
      ]),
    )
    expect(saved).toMatchObject({ ok: true })

    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
    await page.getByTestId('preferences-ai').waitFor()

    await page.getByText('Custom HTTP headers (optional)').click()
    const headers = page.getByLabel('Custom HTTP headers')
    await headers.waitFor()

    await expect
      .poll(() =>
        headers.evaluate((element: HTMLTextAreaElement) => ({
          fits: element.scrollHeight <= element.clientHeight,
          clientHeight: element.clientHeight,
        })),
      )
      .toMatchObject({ fits: true })

    const clientHeight = await headers.evaluate((element: HTMLTextAreaElement) => element.clientHeight)
    expect(clientHeight).toBeGreaterThan(80)
  })

  test('configures custom AI prompt instructions in Preferences and applies them to commit messages and Explain Changes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const endpoint = await standInAi((prompt) => {
      if (prompt.includes('Generate sessionName')) return JSON.stringify({ sessionName: 'Explain commit' })
      if (prompt.includes('Explain commit')) return 'Explained with custom instructions.'
      return 'feat: add override test'
    }, 'openai')
    try {
      app = await launchApp({ openPath: fixture.dir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('graph-row').first().waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByTestId('preferences').waitFor()
      await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await page.getByTestId('preferences-ai').waitFor()

      await page.getByTestId('ai-prompt-overrides').waitFor()
      for (const key of ['global', 'commitMessage', 'explainChanges', 'stashMessage', 'pullRequest', 'conflictResolution', 'agentChat']) {
        await page.getByTestId(`ai-prompt-${key}`).waitFor()
      }

      // Toggle a preset chip on and off in Commit Message Generation.
      const commitBlock = page.getByTestId('ai-prompt-commitMessage')
      const commitChip = commitBlock.getByRole('button', { name: '50 character limit', exact: true })
      const commitInput = page.getByTestId('ai-prompt-input-commitMessage')
      await commitChip.click()
      await expect.poll(() => commitInput.inputValue()).toBe('50 character limit')
      await expect.poll(() => commitChip.getAttribute('aria-pressed')).toBe('true')
      await commitChip.click()
      await expect.poll(() => commitInput.inputValue()).toBe('')
      await expect.poll(() => commitChip.getAttribute('aria-pressed')).toBe('false')

      // Enter custom instructions for Global, Commit Message Generation, and Explain Changes.
      await page.getByTestId('ai-prompt-input-global').fill('Always respond concisely.')
      await page.getByTestId('ai-prompt-input-global').blur()
      await commitInput.fill('Use scope in commit subject.')
      await commitInput.blur()
      const explainInput = page.getByTestId('ai-prompt-input-explainChanges')
      await explainInput.fill('Explain business impact clearly.')
      await explainInput.blur()

      await waitFor(
        () => page.evaluate(() => window.opengit.invoke('app.getSettings', []) as Promise<unknown>),
        (saved) => {
          const text = JSON.stringify(saved)
          return (
            text.includes('Always respond concisely.') &&
            text.includes('Use scope in commit subject.') &&
            text.includes('Explain business impact clearly.')
          )
        },
        'prompt overrides to be persisted in settings',
      )

      // Return to repo and generate a commit message: system prompt includes Global + Commit Message overrides.
      await page.locator('[data-tab-id^="repo:"]').first().click()
      await fixture.write('notes.txt', 'hello\n')
      await openChanges(page)
      await page.locator('[data-testid="unstaged-files"] [data-file="notes.txt"]').waitFor()
      await page.getByTestId('stage-all').click()
      await page.getByRole('button', { name: 'Generate commit message' }).click()
      const summary = page.getByRole('textbox', { name: 'Commit summary' })
      await waitFor(() => summary.inputValue(), (text) => text === 'feat: add override test', 'generated commit message')

      const commitRequest = endpoint.asked.find((item) => item.prompt.includes('notes.txt'))
      expect(commitRequest).toBeDefined()
      expect(commitRequest!.system).toContain('Always respond concisely.')
      expect(commitRequest!.system).toContain('Use scope in commit subject.')

      // Explain commit in Agent chat: system prompt includes Global + Explain Changes overrides.
      await page.getByTestId('graph-row').first().click()
      await page.getByTestId('explain-commit').click()
      await page.getByTestId('chat-panel').waitFor()
      await page.getByTestId('chat-assistant').last().getByText('Explained with custom instructions.').waitFor()

      const explainRequest = endpoint.asked.find((item) => item.prompt.includes('Explain commit') && !item.prompt.includes('Generate sessionName'))
      expect(explainRequest).toBeDefined()
      expect(explainRequest!.system).toContain('Always respond concisely.')
      expect(explainRequest!.system).toContain('Explain business impact clearly.')
      expect(endpoint.violations()).toEqual([])
    } finally {
      await endpoint.close()
    }
  })

  test('supports "Last model used" for Agent chat across new chats and app restarts', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('user-data'), { recursive: true })
    })
    const userDataDir = fixture.path('user-data')
    const endpoint = await standInAi((prompt) => {
      if (prompt.includes('Generate sessionName')) return JSON.stringify({ sessionName: 'Model test' })
      return 'Reply from stand-in.'
    }, 'openai')
    try {
      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      const saved = await page.evaluate(
        (baseUrl) =>
          window.opengit.invoke('app.updateSettings', [
            {
              ai: {
                providers: [
                  {
                    id: 'standin',
                    name: 'Stand-in',
                    kind: 'custom',
                    enabled: true,
                    api: 'openai-completions',
                    baseUrl,
                    apiKey: '',
                    models: [
                      { id: 'alpha', name: 'Alpha', images: true },
                      { id: 'beta', name: 'Beta', images: true },
                    ],
                  },
                ],
                defaultModel: { provider: 'standin', id: 'alpha' },
                chatModel: null,
              },
            },
          ]),
        endpoint.url,
      )
      expect(saved).toMatchObject({ ok: true })

      // Select "Last model used" in Preferences › AI › Agent chat model.
      await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByTestId('preferences').waitFor()
      await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await page.getByTestId('preferences-ai').waitFor()

      const chatModelSelect = page.getByTestId('ai-chat-model')
      await chatModelSelect.locator('option[value="last"]').waitFor({ state: 'attached' })
      await expect.poll(() => chatModelSelect.locator('option[value="last"]').textContent()).toBe('Last model used')
      await chatModelSelect.selectOption('last')
      await expect.poll(() => chatModelSelect.inputValue()).toBe('last')
      await waitFor(
        () => page.evaluate(() => window.opengit.invoke<{ ai: { chatModel: unknown } }>('app.getSettings', [])),
        (res) => res.ok && res.value.ai.chatModel === 'last',
        'chatModel="last" to be persisted',
      )

      // Open Agent chat, switch from default (alpha) to beta, and send a prompt.
      await page.locator('[data-tab-id^="repo:"]').first().click()
      await page.getByTestId('toolbar-chat').click()
      await page.getByTestId('chat-panel').waitFor()
      const modelPicker = page.getByTestId('chat-model')
      await expect.poll(() => modelPicker.inputValue()).toBe('standin/alpha')
      await modelPicker.selectOption('standin/beta')
      await expect.poll(() => modelPicker.inputValue()).toBe('standin/beta')

      await page.getByTestId('chat-input').fill('Hello beta')
      await page.getByTestId('chat-send').click()
      await page.getByTestId('chat-assistant').last().getByText('Reply from stand-in.').waitFor()

      // Starting a new chat automatically defaults to the last model used (standin/beta).
      await page.getByTestId('chat-new').click()
      await expect.poll(() => modelPicker.inputValue()).toBe('standin/beta')

      // Persists across app restart with the same profile directory.
      await app.close()
      app = null
      app = await launchApp({ openPath: fixture.dir, userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('toolbar-chat').click()
      await app.page.getByTestId('chat-panel').waitFor()
      await expect.poll(() => app!.page.getByTestId('chat-model').inputValue()).toBe('standin/beta')
    } finally {
      await endpoint.close()
    }
  })

  test('lets the user configure default and Agent chat reasoning effort in Preferences › AI, removes "Last effort used", and syncs bidirectionally across restarts', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('user-data'), { recursive: true })
    })
    const userDataDir = fixture.path('user-data')
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    await page.evaluate(() =>
      window.opengit.invoke('app.updateSettings', [
        {
          ai: {
            providers: [
              {
                id: 'standin',
                name: 'Stand-in',
                kind: 'custom',
                enabled: true,
                api: 'openai-completions',
                baseUrl: 'http://127.0.0.1:1/v1',
                apiKey: 'stand-in-key',
                models: [{ id: 'thinker', name: 'Thinker', images: true, reasoning: true }],
              },
            ],
            defaultModel: { provider: 'standin', id: 'thinker' },
            chatModel: null,
          },
        },
      ]),
    )

    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
    await page.getByTestId('preferences-ai').waitFor()

    const defaultReasoning = page.getByTestId('ai-reasoning-effort')
    const chatReasoning = page.getByTestId('ai-chat-reasoning-effort')
    await expect.poll(() => defaultReasoning.inputValue()).toBe('medium')
    await expect.poll(() => chatReasoning.inputValue()).toBe('')

    // "Last effort used" option has been removed.
    const optionValues = await chatReasoning.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value))
    expect(optionValues).not.toContain('last')

    await defaultReasoning.selectOption('high')
    await chatReasoning.selectOption('low')
    await waitFor(
      () => page.evaluate(() => window.opengit.invoke<{ ai: { reasoningEffort?: string; chatReasoningEffort?: unknown } }>('app.getSettings', [])),
      (res) => res.ok && res.value.ai.reasoningEffort === 'high' && res.value.ai.chatReasoningEffort === 'low',
      'reasoning effort preferences to be persisted',
    )

    // Bidirectional sync: changing reasoning effort in Agent chat updates Preferences › AI without altering ai.reasoningEffort.
    await page.locator('[data-tab-id^="repo:"]').click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-reasoning').inputValue()).toBe('low')
    await page.getByTestId('chat-reasoning').selectOption('minimal')
    await waitFor(
      () => page.evaluate(() => window.opengit.invoke<{ ai: { reasoningEffort?: string; chatReasoningEffort?: unknown } }>('app.getSettings', [])),
      (res) => res.ok && res.value.ai.reasoningEffort === 'high' && res.value.ai.chatReasoningEffort === 'minimal',
      'Agent chat reasoning change to sync to settings',
    )

    // Persists across app restart with the same profile directory.
    await app.close()
    app = null
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await app.page.getByTestId('preferences').waitFor()
    await app.page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
    await app.page.getByTestId('preferences-ai').waitFor()
    await expect.poll(() => app!.page.getByTestId('ai-reasoning-effort').inputValue()).toBe('high')
    await expect.poll(() => app!.page.getByTestId('ai-chat-reasoning-effort').inputValue()).toBe('minimal')
  })

  test('shows the Windows Pi SDK shell tool selector only on Windows and persists changes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('user-data'), { recursive: true })
    })
    const userDataDir = fixture.path('user-data')

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
    await page.getByTestId('preferences-ai').waitFor()

    const selector = page.getByTestId('ai-windows-shell-tool')
    if (process.platform === 'win32') {
      await selector.waitFor()
      expect(await selector.inputValue()).toBe('powershell')
      await selector.selectOption('bash')
      await waitFor(
        () => page.evaluate(() => window.opengit.invoke<{ ai: { windowsShellTool?: string } }>('app.getSettings', [])),
        (res) => res.ok && res.value.ai.windowsShellTool === 'bash',
        'Windows shell tool preference to persist',
      )
      await app.close()
      app = null

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await app.page.getByTestId('preferences').waitFor()
      await app.page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await app.page.getByTestId('preferences-ai').waitFor()
      await expect.poll(() => app!.page.getByTestId('ai-windows-shell-tool').inputValue()).toBe('bash')
    } else {
      expect(await selector.count()).toBe(0)
    }
  })

  test('generates a stash message on demand from the Stash tab button', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const endpoint = await standInAi((prompt) => {
      if (prompt.includes('current uncommitted changes')) return 'WIP: add stash notes'
      return 'OK'
    }, 'openai')
    try {
      app = await launchApp({ openPath: fixture.dir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('graph-row').first().waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      await fixture.write('notes.txt', 'stash note content\n')
      await openChanges(page)
      await page.locator('[data-testid="unstaged-files"] [data-file="notes.txt"]').waitFor()
      await page.getByTestId('stash-tab').click()

      const stashInput = page.getByTestId('stash-message')
      const generateButton = page.getByTestId('generate-stash-message')
      await stashInput.waitFor()
      expect(endpoint.asked).toHaveLength(0)
      expect(await stashInput.inputValue()).toBe('')

      const includeUntracked = page.getByRole('checkbox', { name: 'Include untracked files' })
      await includeUntracked.uncheck()
      await expect.poll(() => generateButton.isDisabled()).toBe(true)

      await includeUntracked.check()
      await expect.poll(() => generateButton.isDisabled()).toBe(false)
      await page.getByRole('button', { name: 'Generate stash message' }).click()

      await waitFor(() => stashInput.inputValue(), (text) => text === 'WIP: add stash notes', 'the stash message to come from the endpoint')
      expect(endpoint.asked).toHaveLength(1)
      expect(endpoint.asked[0].prompt).toContain('notes.txt')

      await page.getByTestId('stash-changes').click()
      await waitFor(() => fixture.git(['stash', 'list']).trim(), (list) => list.includes('WIP: add stash notes'), 'the stash to be saved with the generated message')
      await expect.poll(() => generateButton.isDisabled()).toBe(true)
      expect(endpoint.violations()).toEqual([])
    } finally {
      await endpoint.close()
    }
  })

  test('toggles per-custom-model Extra high and Max reasoning levels in Preferences › AI and exposes them in Agent chat and Bots across restarts', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('user-data'), { recursive: true })
    })
    const userDataDir = fixture.path('user-data')
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    await page.evaluate(() =>
      window.opengit.invoke('app.updateSettings', [
        {
          ai: {
            providers: [
              {
                id: 'local',
                name: 'Local',
                kind: 'custom',
                enabled: true,
                api: 'openai-completions',
                baseUrl: 'http://127.0.0.1:1/v1',
                apiKey: '',
                models: [{ id: 'qwen-custom', name: 'Qwen Custom', images: false, reasoning: false }],
              },
              {
                id: 'openai',
                name: 'OpenAI',
                kind: 'builtin',
                enabled: true,
                apiKey: 'sk-test-key',
                models: [{ id: 'openai-custom', name: 'OpenAI Custom', images: false, reasoning: false }],
              },
            ],
            defaultModel: { provider: 'local', id: 'qwen-custom' },
            chatModel: null,
          },
        },
      ]),
    )

    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
    await page.getByTestId('preferences-ai').waitFor()

    // Expand both provider cards.
    await page.getByTestId('ai-provider-local').getByRole('button', { expanded: false }).click()
    await page.getByTestId('ai-provider-openai').getByRole('button', { expanded: false }).click()

    const localRow = page.getByTestId('ai-provider-local').getByTestId('ai-model-row').first()
    const openaiRow = page.getByTestId('ai-provider-openai').getByTestId('ai-model-row').first()

    // Extended checkboxes are hidden until Reasoning is checked.
    await expect.poll(() => localRow.getByTestId('ai-model-extended-reasoning').count()).toBe(0)
    await expect.poll(() => openaiRow.getByTestId('ai-model-extended-reasoning').count()).toBe(0)

    // Custom endpoint model: check Reasoning -> check Extra high & Max -> uncheck Reasoning clears them -> re-check & enable both.
    await localRow.getByRole('checkbox', { name: 'Reasoning', exact: true }).check()
    await localRow.getByTestId('ai-model-extended-reasoning').waitFor()
    await localRow.getByRole('checkbox', { name: 'Extra high', exact: true }).check()
    await localRow.getByRole('checkbox', { name: 'Max', exact: true }).check()
    await waitFor(
      () =>
        page.evaluate(() =>
          window.opengit.invoke<{ ai: { providers: Array<{ id: string; models: Array<{ id: string; reasoningLevels?: string[] }> }> } }>(
            'app.getSettings',
            [],
          ),
        ),
      (res) => {
        if (!res.ok) return false
        const m = res.value.ai.providers.find((p) => p.id === 'local')?.models[0]
        return JSON.stringify(m?.reasoningLevels) === JSON.stringify(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
      },
      'custom model reasoningLevels to persist',
    )

    await localRow.getByRole('checkbox', { name: 'Reasoning', exact: true }).uncheck()
    await expect.poll(() => localRow.getByTestId('ai-model-extended-reasoning').count()).toBe(0)
    await waitFor(
      () =>
        page.evaluate(() =>
          window.opengit.invoke<{ ai: { providers: Array<{ id: string; models: Array<{ id: string; reasoningLevels?: string[] }> }> } }>(
            'app.getSettings',
            [],
          ),
        ),
      (res) => {
        if (!res.ok) return false
        const m = res.value.ai.providers.find((p) => p.id === 'local')?.models[0]
        return m?.reasoningLevels === undefined
      },
      'unchecking Reasoning to clear reasoningLevels',
    )

    await localRow.getByRole('checkbox', { name: 'Reasoning', exact: true }).check()
    await localRow.getByTestId('ai-model-extended-reasoning').waitFor()
    await expect.poll(() => localRow.getByRole('checkbox', { name: 'Extra high', exact: true }).isChecked()).toBe(false)
    await expect.poll(() => localRow.getByRole('checkbox', { name: 'Max', exact: true }).isChecked()).toBe(false)
    await localRow.getByRole('checkbox', { name: 'Extra high', exact: true }).check()
    await localRow.getByRole('checkbox', { name: 'Max', exact: true }).check()

    // User-added custom model under built-in provider: enable Max only.
    await openaiRow.getByRole('checkbox', { name: 'Reasoning', exact: true }).check()
    await openaiRow.getByTestId('ai-model-extended-reasoning').waitFor()
    await openaiRow.getByRole('checkbox', { name: 'Max', exact: true }).check()
    await waitFor(
      () =>
        page.evaluate(() =>
          window.opengit.invoke<{ ai: { providers: Array<{ id: string; models: Array<{ id: string; reasoningLevels?: string[] }> }> } }>(
            'app.getSettings',
            [],
          ),
        ),
      (res) => {
        if (!res.ok) return false
        const m = res.value.ai.providers.find((p) => p.id === 'openai')?.models[0]
        return JSON.stringify(m?.reasoningLevels) === JSON.stringify(['off', 'minimal', 'low', 'medium', 'high', 'max'])
      },
      'built-in provider custom model reasoningLevels to persist',
    )

    // Restart and confirm Agent chat and Bots selectors expose Extra high and Max.
    await app.close()
    app = null
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    await app.page.getByTestId('repo-view').waitFor()

    await app.page.getByTestId('toolbar-chat').click()
    await app.page.getByTestId('agent-chat').waitFor()
    const chatReasoning = app.page.getByTestId('chat-reasoning')
    await chatReasoning.waitFor()
    await expect
      .poll(() => chatReasoning.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value)))
      .toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    await expect.poll(() => chatReasoning.locator('option[value="xhigh"]').textContent()).toBe('Reasoning: Extra high')
    await expect.poll(() => chatReasoning.locator('option[value="max"]').textContent()).toBe('Reasoning: Max')

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Extended Effort Bot')
    await createDialog.getByLabel('About').fill('Use extended reasoning.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()

    const botReasoning = botsPage.getByTestId('bot-reasoning')
    await botReasoning.waitFor()
    await expect
      .poll(() => botReasoning.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value)))
      .toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    await expect.poll(() => botReasoning.locator('option[value="xhigh"]').textContent()).toBe('Reasoning: Extra high')
    await expect.poll(() => botReasoning.locator('option[value="max"]').textContent()).toBe('Reasoning: Max')
  })

  test('refreshes Pi built-in model catalogs with manual force-refresh, error fallback, override preservation, and offline restart persistence', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# catalog-refresh\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('home'), { recursive: true })
      await fs.mkdir(f.path('user-data'), { recursive: true })
    })
    const home = fixture.path('home')
    const userDataDir = fixture.path('user-data')

    let catalogMode: 'v1' | 'v2' | 'error' = 'v1'
    let anthropicRequestCount = 0
    const catalogServer = createServer((req, res) => {
      const url = req.url ?? '/'
      const match = /^\/api\/models\/providers\/([^/?]+)/.exec(url)
      const providerId = match ? decodeURIComponent(match[1]) : ''
      if (providerId !== 'anthropic') {
        res.writeHead(404)
        res.end()
        return
      }
      anthropicRequestCount++
      if (catalogMode === 'error') {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('catalog unavailable')
        return
      }
      const modelId = catalogMode === 'v1' ? 'claude-pi-catalog-v1' : 'claude-pi-catalog-v2'
      const modelName = catalogMode === 'v1' ? 'Claude Pi Catalog V1' : 'Claude Pi Catalog V2'
      res.writeHead(200, {
        'content-type': 'application/json',
        'last-modified': 'Wed, 31 Dec 2099 00:00:00 GMT',
        etag: catalogMode === 'v1' ? '"e2e-v1"' : '"e2e-v2"',
      })
      res.end(
        JSON.stringify([
          {
            id: modelId,
            name: modelName,
            api: 'anthropic-messages',
            provider: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            reasoning: true,
            input: ['text', 'image'],
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            contextWindow: 200_000,
            maxTokens: 16_384,
          },
        ]),
      )
    })
    await new Promise<void>((resolve) => catalogServer.listen(0, '127.0.0.1', resolve))
    const { port } = catalogServer.address() as { port: number }
    const catalogBaseUrl = `http://127.0.0.1:${port}`
    const closeCatalogServer = () =>
      new Promise<void>((resolve) => {
        catalogServer.closeAllConnections?.()
        catalogServer.close(() => resolve())
      })

    try {
      app = await launchApp({
        openPath: fixture.dir,
        home,
        userDataDir,
        env: {
          OPENGIT_PI_CATALOG_BASE_URL: catalogBaseUrl,
          OPENGIT_PI_CATALOG_REFRESH_TIMEOUT_MS: '2000',
        },
      })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      // Configure Anthropic (built-in with baseUrl override + user-added model) AND a custom endpoint.
      const saved = await page.evaluate(() =>
        window.opengit.invoke('app.updateSettings', [
          {
            ai: {
              providers: [
                {
                  id: 'anthropic',
                  name: 'Anthropic',
                  kind: 'builtin',
                  enabled: true,
                  baseUrl: 'https://anthropic-proxy.local',
                  apiKey: 'sk-ant-e2e-key',
                  headers: { 'X-Custom-Proxy': 'keep-me' },
                  models: [{ id: 'my-extra-claude', name: 'My Extra Claude', images: true }],
                },
                {
                  id: 'local-custom',
                  name: 'Local Custom',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl: 'http://127.0.0.1:11434/v1',
                  apiKey: '',
                  models: [{ id: 'local-llama', name: 'Local Llama', images: false }],
                },
              ],
              defaultModel: { provider: 'local-custom', id: 'local-llama' },
              chatModel: null,
            },
          },
        ]),
      )
      expect(saved).toMatchObject({ ok: true })

      // Open Preferences › AI and verify initial background refresh delivers v1 as auto-disabled while preserving overrides and custom models.
      await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByTestId('preferences').waitFor()
      await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await page.getByTestId('preferences-ai').waitFor()

      const defaultModelSelect = page.getByTestId('ai-default-model')
      const chatModelSelect = page.getByTestId('ai-chat-model')
      const enabledModelsSection = page.getByTestId('ai-enabled-models')

      // Newly discovered remote built-in v1 appears immediately in Preferences › AI as unchecked/disabled,
      // and is excluded from selectable pickers; user-added and custom models stay enabled immediately.
      const v1Toggle = page.getByTestId('ai-model-toggle-anthropic/claude-pi-catalog-v1')
      await v1Toggle.waitFor({ state: 'attached' })
      await expect.poll(() => v1Toggle.isChecked()).toBe(false)
      await expect
        .poll(() => enabledModelsSection.locator('[data-model-key="anthropic/claude-pi-catalog-v1"]').getAttribute('data-model-disabled'))
        .toBe('true')
      expect(await defaultModelSelect.locator('option[value="anthropic/claude-pi-catalog-v1"]').count()).toBe(0)
      expect(await chatModelSelect.locator('option[value="anthropic/claude-pi-catalog-v1"]').count()).toBe(0)
      await expect
        .poll(() => defaultModelSelect.locator('option[value="anthropic/my-extra-claude"]').count())
        .toBe(1)
      await expect
        .poll(() => defaultModelSelect.locator('option[value="local-custom/local-llama"]').count())
        .toBe(1)

      // Advance stand-in server to v2 and click manual Refresh catalog to force a new check immediately.
      const countBeforeManual = anthropicRequestCount
      catalogMode = 'v2'
      await page.getByTestId('ai-refresh-catalog').click()

      const v2Toggle = page.getByTestId('ai-model-toggle-anthropic/claude-pi-catalog-v2')
      await v2Toggle.waitFor({ state: 'attached' })
      await expect.poll(() => v2Toggle.isChecked()).toBe(false)
      expect(anthropicRequestCount).toBeGreaterThan(countBeforeManual)
      await expect.poll(() => page.getByTestId('ai-catalog-status').getAttribute('data-state')).toBe('ready')
      // v2 is excluded from selectable pickers until explicitly enabled; user-added and custom models stay intact.
      expect(await defaultModelSelect.locator('option[value="anthropic/claude-pi-catalog-v2"]').count()).toBe(0)
      expect(await chatModelSelect.locator('option[value="anthropic/claude-pi-catalog-v2"]').count()).toBe(0)
      expect(await defaultModelSelect.locator('option[value="anthropic/my-extra-claude"]').count()).toBe(1)
      expect(await defaultModelSelect.locator('option[value="local-custom/local-llama"]').count()).toBe(1)

      // Explicitly enable v2 in Preferences › AI -> immediately selectable in pickers!
      await v2Toggle.check()
      await expect.poll(() => v2Toggle.isChecked()).toBe(true)
      await expect
        .poll(() => defaultModelSelect.locator('option[value="anthropic/claude-pi-catalog-v2"]').count())
        .toBe(1)
      await expect
        .poll(() => chatModelSelect.locator('option[value="anthropic/claude-pi-catalog-v2"]').count())
        .toBe(1)

      // Verify cache lives in profile agent-runtime and never in ~/.pi/agent.
      const cachedFile = path.join(userDataDir, 'agent-runtime', 'models-store.json')
      const cachedJson = await fs.readFile(cachedFile, 'utf8')
      expect(cachedJson).toContain('claude-pi-catalog-v2')
      await expect(fs.access(path.join(home, '.pi', 'agent', 'models-store.json'))).rejects.toThrow()

      // Switch stand-in server to HTTP 500: manual refresh reports a non-blocking error and keeps enabled v2 usable.
      catalogMode = 'error'
      await page.getByTestId('ai-refresh-catalog').click()
      await expect.poll(() => page.getByTestId('ai-catalog-status').getAttribute('data-state')).toBe('error')
      await expect.poll(() => page.getByTestId('ai-catalog-status').textContent()).toMatch(/Anthropic/i)
      expect(await defaultModelSelect.locator('option[value="anthropic/claude-pi-catalog-v2"]').count()).toBe(1)
      expect(await defaultModelSelect.locator('option[value="anthropic/my-extra-claude"]').count()).toBe(1)

      // Verify newly enabled model is also visible live in Agent chat without restarting.
      await page.locator('[data-tab-id^="repo:"]').first().click()
      await page.getByTestId('toolbar-chat').click()
      await page.getByTestId('agent-chat').waitFor()
      await expect
        .poll(() => page.getByTestId('chat-model').locator('option[value="anthropic/claude-pi-catalog-v2"]').count())
        .toBe(1)

      // Close app and stop catalog server, then restart OFFLINE against the same profile folder.
      await app.close()
      app = null
      await closeCatalogServer()

      app = await launchApp({
        openPath: fixture.dir,
        home,
        userDataDir,
        env: { PI_OFFLINE: '1' },
      })
      const offlinePage = app.page
      await offlinePage.getByTestId('repo-view').waitFor()
      await offlinePage.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await offlinePage.getByTestId('preferences').waitFor()
      await offlinePage.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await offlinePage.getByTestId('preferences-ai').waitFor()

      // Offline startup still serves the enabled cached built-in model alongside user overrides and custom models.
      const offlineSelect = offlinePage.getByTestId('ai-default-model')
      await expect
        .poll(() => offlineSelect.locator('option[value="anthropic/claude-pi-catalog-v2"]').count())
        .toBe(1)
      await expect
        .poll(() => offlineSelect.locator('option[value="anthropic/my-extra-claude"]').count())
        .toBe(1)
      await expect
        .poll(() => offlineSelect.locator('option[value="local-custom/local-llama"]').count())
        .toBe(1)
      await expect.poll(() => offlinePage.getByTestId('ai-catalog-status').textContent()).toMatch(/cached/i)

      // Built-in provider overrides (baseUrl, headers) and knownBuiltinModels baseline survived every refresh and restart untouched.
      const reloadedSettings = await offlinePage.evaluate(() =>
        window.opengit.invoke<{
          ai: {
            providers: Array<{ id: string; baseUrl?: string; headers?: Record<string, string>; models: Array<{ id: string }> }>
            knownBuiltinModels?: string[]
            disabledModels?: string[]
          }
        }>('app.getSettings', []),
      )
      expect(reloadedSettings.ok).toBe(true)
      if (reloadedSettings.ok) {
        const anthropic = reloadedSettings.value.ai.providers.find((p) => p.id === 'anthropic')
        expect(anthropic?.baseUrl).toBe('https://anthropic-proxy.local')
        expect(anthropic?.headers).toEqual({ 'X-Custom-Proxy': 'keep-me' })
        expect(anthropic?.models.map((m) => m.id)).toEqual(['my-extra-claude'])
        expect(reloadedSettings.value.ai.knownBuiltinModels).toContain('anthropic/claude-pi-catalog-v1')
        expect(reloadedSettings.value.ai.knownBuiltinModels).toContain('anthropic/claude-pi-catalog-v2')
        expect(reloadedSettings.value.ai.disabledModels ?? []).not.toContain('anthropic/claude-pi-catalog-v2')
      }
    } finally {
      await closeCatalogServer()
    }
  })

  test('preserves existing built-in models on rollout, auto-disables newly discovered catalog models across Preferences/Chat/Bots, and persists live enable toggle across restarts', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# rollout-auto-disable\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('home'), { recursive: true })
      await fs.mkdir(f.path('user-data'), { recursive: true })
    })
    const home = fixture.path('home')
    const userDataDir = fixture.path('user-data')

    // Pre-seed a pre-feature profile on disk (no `knownBuiltinModels`) with an existing cached built-in model.
    const agentRuntimeDir = path.join(userDataDir, 'agent-runtime')
    await fs.mkdir(agentRuntimeDir, { recursive: true })
    const existingModel = {
      id: 'claude-rollout-existing',
      name: 'Claude Rollout Existing',
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200_000,
      maxTokens: 16_384,
    }
    const newlyServedModel = {
      ...existingModel,
      id: 'claude-rollout-new',
      name: 'Claude Rollout New',
    }
    await fs.writeFile(
      path.join(agentRuntimeDir, 'models-store.json'),
      `${JSON.stringify(
        {
          anthropic: {
            models: [existingModel],
            lastModified: Date.parse('Wed, 31 Dec 2099 00:00:00 GMT'),
            checkedAt: Date.now() - 86_400_000,
            etag: '"rollout-v1"',
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    await fs.writeFile(
      path.join(userDataDir, 'settings.json'),
      `${JSON.stringify(
        {
          ai: {
            providers: [
              {
                id: 'anthropic',
                name: 'Anthropic',
                kind: 'builtin',
                enabled: true,
                apiKey: 'sk-ant-rollout-e2e',
                models: [],
              },
            ],
            defaultModel: { provider: 'anthropic', id: 'claude-rollout-existing' },
            chatModel: null,
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )

    const catalogServer = createServer((req, res) => {
      const url = req.url ?? '/'
      const match = /^\/api\/models\/providers\/([^/?]+)/.exec(url)
      const providerId = match ? decodeURIComponent(match[1]) : ''
      if (providerId !== 'anthropic') {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'last-modified': 'Wed, 31 Dec 2099 00:00:00 GMT',
        etag: '"rollout-v2"',
      })
      res.end(JSON.stringify([existingModel, newlyServedModel]))
    })
    await new Promise<void>((resolve) => catalogServer.listen(0, '127.0.0.1', resolve))
    const { port } = catalogServer.address() as { port: number }
    const catalogBaseUrl = `http://127.0.0.1:${port}`
    const closeCatalogServer = () =>
      new Promise<void>((resolve) => {
        catalogServer.closeAllConnections?.()
        catalogServer.close(() => resolve())
      })

    try {
      app = await launchApp({
        openPath: fixture.dir,
        home,
        userDataDir,
        env: {
          OPENGIT_PI_CATALOG_BASE_URL: catalogBaseUrl,
          OPENGIT_PI_CATALOG_REFRESH_TIMEOUT_MS: '2000',
        },
      })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      // Open Preferences › AI: existing model stayed enabled on rollout, while newly served model is disabled/unchecked.
      await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByTestId('preferences').waitFor()
      await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await page.getByTestId('preferences-ai').waitFor()

      const existingToggle = page.getByTestId('ai-model-toggle-anthropic/claude-rollout-existing')
      const newToggle = page.getByTestId('ai-model-toggle-anthropic/claude-rollout-new')
      await existingToggle.waitFor({ state: 'attached' })
      await newToggle.waitFor({ state: 'attached' })

      await expect.poll(() => existingToggle.isChecked()).toBe(true)
      await expect.poll(() => newToggle.isChecked()).toBe(false)

      const defaultModelSelect = page.getByTestId('ai-default-model')
      await expect
        .poll(() => defaultModelSelect.locator('option[value="anthropic/claude-rollout-existing"]').count())
        .toBe(1)
      expect(await defaultModelSelect.locator('option[value="anthropic/claude-rollout-new"]').count()).toBe(0)

      // Agent Chat picker includes rollout-existing and excludes newly auto-disabled model.
      await page.locator('[data-tab-id^="repo:"]').first().click()
      await page.getByTestId('toolbar-chat').click()
      await page.getByTestId('agent-chat').waitFor()
      const chatModelSelect = page.getByTestId('chat-model')
      await expect
        .poll(() => chatModelSelect.locator('option[value="anthropic/claude-rollout-existing"]').count())
        .toBe(1)
      expect(await chatModelSelect.locator('option[value="anthropic/claude-rollout-new"]').count()).toBe(0)

      // Bots picker also includes rollout-existing and excludes newly auto-disabled model.
      const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
      await botsPage.getByTestId('bots-new').click()
      const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
      await createDialog.waitFor()
      await createDialog.getByLabel('Name').fill('Rollout Test Bot')
      await createDialog.getByLabel('About').fill('Checks Pi model availability.')
      await createDialog.getByRole('button', { name: 'Create bot' }).click()

      const botModelSelect = botsPage.getByTestId('bot-model')
      await botModelSelect.waitFor()
      await expect
        .poll(() => botModelSelect.locator('option[value="anthropic/claude-rollout-existing"]').count())
        .toBe(1)
      expect(await botModelSelect.locator('option[value="anthropic/claude-rollout-new"]').count()).toBe(0)

      // Enable claude-rollout-new live in Preferences › AI -> immediately appears in Default, Agent Chat, and Bots pickers!
      await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByTestId('preferences').waitFor()
      await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await page.getByTestId('preferences-ai').waitFor()
      await page.getByTestId('ai-model-toggle-anthropic/claude-rollout-new').check()

      await expect
        .poll(() => page.getByTestId('ai-default-model').locator('option[value="anthropic/claude-rollout-new"]').count())
        .toBe(1)
      await expect
        .poll(() => botModelSelect.locator('option[value="anthropic/claude-rollout-new"]').count())
        .toBe(1)

      await page.locator('[data-tab-id^="repo:"]').first().click()
      await expect
        .poll(() => page.getByTestId('chat-model').locator('option[value="anthropic/claude-rollout-new"]').count())
        .toBe(1)

      // Restart offline against the same profile folder -> enabled state persists!
      await app.close()
      app = null
      await closeCatalogServer()

      app = await launchApp({
        openPath: fixture.dir,
        home,
        userDataDir,
        env: { PI_OFFLINE: '1' },
      })
      const restartedPage = app.page
      await restartedPage.getByTestId('repo-view').waitFor()
      await restartedPage.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await restartedPage.getByTestId('preferences').waitFor()
      await restartedPage.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
      await restartedPage.getByTestId('preferences-ai').waitFor()

      await expect
        .poll(() => restartedPage.getByTestId('ai-model-toggle-anthropic/claude-rollout-new').isChecked())
        .toBe(true)
      await expect
        .poll(() => restartedPage.getByTestId('ai-default-model').locator('option[value="anthropic/claude-rollout-new"]').count())
        .toBe(1)
    } finally {
      await closeCatalogServer()
    }
  })
})
