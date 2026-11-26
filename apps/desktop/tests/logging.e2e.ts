import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp } from './harness'

afterAll(cleanupFixtures)

/** The diagnostic log the app wrote today, once it holds `pattern`. */
async function logHolding(userDataDir: string, pattern: RegExp): Promise<string> {
  const dir = path.join(userDataDir, 'logs')
  let text = ''
  for (let tries = 0; tries < 50; tries++) {
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => /^opengit-\d{4}-\d{2}-\d{2}(\.\d+)?\.log$/.test(name)).sort()
    text = (await Promise.all(names.map((name) => fs.readFile(path.join(dir, name), 'utf8')))).join('')
    if (pattern.test(text)) return text
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`The log never held ${pattern}:\n${text.slice(-4000)}`)
}

test('the app writes calls, git commands, failures and page errors to its log on disk', async () => {
  const fixture = await createFixture(async (fx) => {
    await fx.write('a.txt', 'a\n')
    fx.commit('first')
  })
  const app = await launchApp()
  try {
    await app.page.getByTestId('welcome-view').waitFor()
    const result = await app.page.evaluate(async (dir) => {
      const ok = await window.opengit.invoke('git.branches', [dir])
      const failed = await window.opengit.invoke('git.deleteBranch', [dir, 'no-such-branch'])
      window.opengit.log('error', 'test', 'a page error', { token: 'should-not-appear', at: 'here' })
      return { ok: ok.ok, failed: failed.ok }
    }, fixture.dir)
    expect(result).toEqual({ ok: true, failed: false })

    const text = await logHolding(app.userDataDir, /a page error/)
    expect(text).toMatch(/INFO  \[app\] session started \{"pid":\d+/)
    // The call, its git command and its answer.
    expect(text).toMatch(/DEBUG \[rpc\] → #\d+ git\.branches/)
    expect(text).toMatch(/DEBUG \[git\] git for-each-ref refs\/heads/)
    expect(text).toMatch(/DEBUG \[rpc\] ← #\d+ git\.branches ok \{"durationMs":\d+,"result":"array\(\d+\)"\}/)
    // A failure, with what git said.
    expect(text).toMatch(/WARN  \[rpc\] ← #\d+ git\.deleteBranch failed: .*no-such-branch/)
    expect(text).toMatch(/WARN  \[git\] git branch .*no-such-branch.* \(failed\).*"stderr":/)
    // What the page sent, its secrets kept out.
    expect(text).toMatch(/ERROR \[renderer:\d+:test\] a page error \{"token":"\[redacted\]","at":"here"\}/)
    expect(text).not.toContain('should-not-appear')
  } finally {
    await app.close()
  }
})
