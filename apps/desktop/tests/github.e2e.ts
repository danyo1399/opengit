import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, serveRemote, type Fixture } from './fixture'
import { AI_KEY, configureAi, ensureSectionOpen, launchApp, standInAi, waitFor, type AiForm, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const address = (kind: 'pull' | 'issues', number: number): string => `https://github.com/octocat/demo/${kind}/${number}`

/**
 * What the signed-in user "ada" has on octocat/demo, as `gh` would tell it: a pull request of
 * their own whose checks pass, a draft waiting for their review that conflicts and fails its
 * checks, and an issue assigned to them. A stand-in answers with this and records what it was
 * asked: opengit's reading of `gh` is what is checked, not GitHub.
 */
const PULL_REQUESTS = [
  {
    number: 1,
    title: 'Answer the question',
    state: 'OPEN',
    isDraft: false,
    author: { login: 'ada' },
    headRefName: 'feature/answer',
    headRefOid: '1'.repeat(40),
    headRepository: { name: 'demo' },
    headRepositoryOwner: { login: 'octocat' },
    isCrossRepository: false,
    baseRefName: 'main',
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    createdAt: ago(300),
    updatedAt: ago(20),
    url: address('pull', 1),
  },
  {
    number: 2,
    title: 'Rewrite everything',
    state: 'OPEN',
    isDraft: true,
    author: { login: 'linus' },
    headRefName: 'rewrite',
    headRefOid: '2'.repeat(40),
    headRepository: { name: 'demo' },
    headRepositoryOwner: { login: 'octocat' },
    isCrossRepository: false,
    baseRefName: 'main',
    reviewDecision: 'REVIEW_REQUIRED',
    mergeable: 'CONFLICTING',
    statusCheckRollup: [{ conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }],
    additions: 900,
    deletions: 850,
    changedFiles: 40,
    createdAt: ago(200),
    updatedAt: ago(5),
    url: address('pull', 2),
  },
]

/** What the signed-in user "ada" is assigned to on octocat/demo: an open bug. */
const ISSUES = [
  {
    number: 7,
    title: 'Nothing works',
    state: 'OPEN',
    stateReason: '',
    author: { login: 'linus' },
    url: address('issues', 7),
    createdAt: ago(400),
    updatedAt: ago(50),
    labels: [{ name: 'bug' }],
    assignees: [{ login: 'ada' }],
  },
]

/** Another open issue of octocat/demo, of someone else's and assigned to no one; and two that were closed, each in its way. */
const OTHER_ISSUE = {
  number: 12,
  title: 'Add a dark theme',
  state: 'OPEN',
  stateReason: '',
  author: { login: 'guy' },
  url: address('issues', 12),
  createdAt: ago(900),
  updatedAt: ago(600),
  labels: [{ name: 'enhancement' }],
  assignees: [],
}
const CLOSED_ISSUES = [
  { ...ISSUES[0], number: 3, title: 'The button is grey', state: 'CLOSED', stateReason: 'COMPLETED', updatedAt: ago(9000), url: address('issues', 3) },
  { ...ISSUES[0], number: 4, title: 'Turn it upside down', state: 'CLOSED', stateReason: 'NOT_PLANNED', updatedAt: ago(9500), url: address('issues', 4) },
]

/**
 * The stand-in for `gh`. It answers as GitHub would about the pull requests
 * and the issues above, and writes down all it is asked. For an issue it keeps
 * what was done to it in the fixture's folder, so that a comment, a closing or
 * a title given at creation is there the next time the issue is read.
 */
async function standIn(f: Fixture, signedInTo: readonly string[] = []): Promise<string> {
  // Signed in to GitHub alone unless told otherwise: the hosts are named for `gh auth status`.
  if (signedInTo.length > 0) {
    const account = (host: string): string => JSON.stringify({ state: 'success', active: true, host, login: host === 'github.com' ? 'ada' : 'ada-at-work' })
    // Answered as `gh auth status --json hosts` answers: the hosts, each with its accounts.
    await fs.writeFile(f.path('hosts.json'), `{"hosts":{${signedInTo.map((host) => `${JSON.stringify(host)}:[${account(host)}]`).join(',')}}}`)
  }
  return String.raw`#!/bin/sh
D='${f.root}'
NODE='${process.execPath}'
echo "gh $*" >> '${f.path('gh.log')}'
issue() {
  if [ -f "$D/deleted-$1" ]; then
    echo "GraphQL: Could not resolve to an Issue with the number of $1." >&2
    exit 1
  fi
  if [ -f "$D/issue-$1.json" ]; then
    cat "$D/issue-$1.json"
    return
  fi
  state=OPEN; reason=''
  [ -f "$D/closed-$1" ] && state=CLOSED && reason=COMPLETED
  comments=''; sep=''
  if [ -f "$D/comments-$1.txt" ]; then
    while IFS='|' read -r who when what; do
      [ -z "$who" ] && continue
      comments="$comments$sep{\"author\":{\"login\":\"$who\"},\"createdAt\":\"$when\",\"url\":\"https://github.com/octocat/demo/issues/$1#issuecomment-1\",\"body\":\"$what\"}"
      sep=','
    done < "$D/comments-$1.txt"
  fi
  title='Nothing works'
  [ -f "$D/title-$1.txt" ] && title="$(cat "$D/title-$1.txt")"
  body='It does not work at all.\n\n- [ ] reproduce\n- [ ] then **fix** it.'
  [ -f "$D/body-$1.txt" ] && body="$(cat "$D/body-$1.txt")"
  cat <<EOF
{"number":$1,"title":"$title","state":"$state","stateReason":"$reason","author":{"login":"linus"},"url":"https://github.com/octocat/demo/issues/$1","createdAt":"2026-11-01T09:00:00Z","updatedAt":"2026-11-20T10:00:00Z","labels":[{"name":"bug"}],"assignees":[{"login":"ada"}],"body":"$body","comments":[$comments]}
EOF
}
case "$1 $2" in
  'api user') case "$*" in *ghe.example.com*) echo ada-at-work ;; *) echo ada ;; esac ;;
  'api graphql')
    "$NODE" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const dir = process.argv[1];
      const raw = fs.readFileSync(0, "utf8").trim();
      const payload = raw ? JSON.parse(raw) : {};
      const query = String(payload.query ?? "");
      const vars = payload.variables ?? {};
      if (query.includes("deleteIssue(")) {
        const match = /^I_issue_(\d+)$/.exec(String(vars.issueId ?? ""));
        const num = match ? Number(match[1]) : Number.NaN;
        if (!Number.isInteger(num) || fs.existsSync(path.join(dir, "deleted-" + num))) {
          console.log(JSON.stringify({ errors: [{ message: "Could not resolve issue to delete." }] }));
          process.exit(0);
        }
        fs.writeFileSync(path.join(dir, "deleted-" + num), "1");
        for (const file of ["issues.json", "all-issues.json"]) {
          const filePath = path.join(dir, file);
          if (!fs.existsSync(filePath)) continue;
          const items = JSON.parse(fs.readFileSync(filePath, "utf8"));
          fs.writeFileSync(filePath, JSON.stringify(items.filter((item) => item.number !== num)));
        }
        console.log(JSON.stringify({ data: { deleteIssue: { repository: { nameWithOwner: "octocat/demo" } } } }));
        process.exit(0);
      }
      if (query.includes("issue(number:") && query.includes("{ id }")) {
        const num = Number(vars.number ?? 0);
        if (fs.existsSync(path.join(dir, "deleted-" + num))) {
          console.log(JSON.stringify({ data: { repository: { issue: null } } }));
        } else {
          console.log(JSON.stringify({ data: { repository: { issue: { id: "I_issue_" + num } } } }));
        }
        process.exit(0);
      }
      const fallback = path.join(dir, "graphql-issue.json");
      if (fs.existsSync(fallback)) {
        process.stdout.write(fs.readFileSync(fallback, "utf8"));
      } else {
        console.log("{\"data\":{\"repository\":{\"issue\":{\"bodyHTML\":\"\",\"comments\":{\"nodes\":[]}}}}}");
      }
    ' "$D" ;;
  'api --method')
    case "$*" in
      *labels*) echo '[{"name":"bug","color":"d73a4a","description":"Something is broken"},{"name":"enhancement","color":"a2eeef","description":"New feature"}]' ;;
      *assignees*) echo '[{"login":"ada","avatar_url":""},{"login":"linus","avatar_url":""}]' ;;
      *) echo '[]' ;;
    esac ;;
  'auth status') cat "$D/hosts.json" 2>/dev/null || echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"ada"}]}}' ;;
  'pr list') case "$*" in *review-requested*) echo '[{"number":2}]' ;; *--state=merged*) cat "$D/merged.json" ;; *--search*) cat "$D/matching.json" ;; *) cat "$D/pull-requests.json" ;; esac ;;
  'pr create') echo 'https://github.com/octocat/demo/pull/9' ;;
  'pr view') cat "$D/pull-request-9.json" ;;
  'issue list')
    case "$*" in
      *--search*nomatch*) echo '[]' ;;
      *--search*button*) cat "$D/closed.json" ;;
      *--search*#3*) echo '[]' ;;
      *--assignee*) cat "$D/issues.json" ;;
      *--state=closed*) cat "$D/closed.json" ;;
      *--search*) cat "$D/matching-issue.json" ;;
      *) cat "$D/all-issues.json" ;;
    esac ;;
  'issue view') issue "$3" ;;
  'issue create')
    "$NODE" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const dir = process.argv[1];
      const args = process.argv.slice(2);
      let title = "";
      let body = "";
      const attaches = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--title") title = args[++i] ?? "";
        else if (args[i] === "--body") body = args[++i] ?? "";
        else if (args[i] === "--attach") attaches.push(args[++i] ?? "");
      }
      fs.writeFileSync(path.join(dir, "title-8.txt"), title + "\n");
      if (attaches.length > 0) {
        let finalBody = body;
        const unreferenced = [];
        attaches.forEach((spec, idx) => {
          const hash = spec.indexOf("#");
          const filePath = hash >= 0 ? spec.slice(0, hash) : spec;
          const alt = hash >= 0 ? spec.slice(hash + 1) : path.basename(filePath);
          const st = fs.statSync(filePath);
          if (!st.isFile() || st.size <= 0) throw new Error("Missing attached file: " + filePath);
          const url = "https://github.com/user-attachments/assets/00000000-0000-0000-0000-00000000000" + (idx + 1);
          if (finalBody.includes(filePath)) {
            finalBody = finalBody.split(filePath).join(url);
          } else {
            unreferenced.push("![" + alt + "](" + url + ")");
          }
        });
        if (unreferenced.length > 0) {
          finalBody = (finalBody ? finalBody + "\n\n" : "") + unreferenced.join("\n\n");
        }
        fs.writeFileSync(path.join(dir, "issue-8.json"), JSON.stringify({
          number: 8,
          title,
          state: "OPEN",
          stateReason: "",
          author: { login: "ada" },
          url: "https://github.com/octocat/demo/issues/8",
          createdAt: "2026-11-01T09:00:00Z",
          updatedAt: "2026-11-20T10:00:00Z",
          labels: [],
          assignees: [],
          body: finalBody,
          comments: []
        }));
      }
    ' "$D" "$@"
    echo 'https://github.com/octocat/demo/issues/8' ;;
  'issue comment') prev=''; for arg in "$@"; do prev="$arg"; done; echo "ada|2026-11-27T10:00:00Z|$prev" >> "$D/comments-$3.txt"; echo "https://github.com/octocat/demo/issues/$3#issuecomment-2" ;;
  'issue close') touch "$D/closed-$3"; echo "Closed issue #$3" ;;
  'issue reopen') rm -f "$D/closed-$3"; echo "Reopened issue #$3" ;;
  *) cat "$D/issues.json" ;;
esac
`
}

/**
 * A repository that tracks GitHub's octocat/demo, with one commit more than its remote has. Its address may be put
 * on an Enterprise server, and the stand-in for `gh` signed in to the hosts named.
 */
async function repository(options: { address?: string; signedInTo?: string[] } = {}): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', options.address ?? 'https://github.com/octocat/demo.git'])
    // The remote's main, as a fetch would have left it, before the second commit.
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    f.git(['branch', '--set-upstream-to=origin/main', 'main'])
    await f.write('answer.txt', '42\n')
    f.commit('Answer', '2026-11-02T10:00:00Z')
    // Nothing here reaches GitHub: the CLI is stood in for below.
    await fs.mkdir(f.path('bin'), { recursive: true })
    await fs.writeFile(path.join(f.path('bin'), 'gh'), await standIn(f, options.signedInTo))
    await fs.writeFile(f.path('pull-requests.json'), JSON.stringify(PULL_REQUESTS))
    // The one that opening a pull request makes, as `gh pr view` then reads it.
    await fs.writeFile(
      f.path('pull-request-9.json'),
      JSON.stringify({ ...PULL_REQUESTS[0], number: 9, title: 'Answer it properly', body: 'It does now.', isDraft: true, headRefName: 'feature/answer', url: address('pull', 9) }),
    )
    // What GitHub answers to a filter, and to a list of merged pull requests.
    await fs.writeFile(f.path('matching.json'), JSON.stringify([{ ...PULL_REQUESTS[1], number: 9, title: 'A third one, matching the filter' }]))
    await fs.writeFile(f.path('merged.json'), JSON.stringify([{ ...PULL_REQUESTS[0], number: 5, title: 'Long since merged', state: 'MERGED' }]))
    await fs.writeFile(f.path('issues.json'), JSON.stringify(ISSUES))
    // Issues: every open one, the closed ones, and what a filter brings.
    await fs.writeFile(f.path('all-issues.json'), JSON.stringify([ISSUES[0], OTHER_ISSUE]))
    await fs.writeFile(f.path('closed.json'), JSON.stringify(CLOSED_ISSUES))
    await fs.writeFile(f.path('matching-issue.json'), JSON.stringify([{ ...OTHER_ISSUE, number: 9, title: 'A matching one' }]))
    await fs.chmod(path.join(f.path('bin'), 'gh'), 0o755)
  })
}

const section = (page: Page, title: string) => page.locator('section', { has: page.getByRole('heading', { name: title }) })
/** The two forms of AI endpoint the app speaks, each named for a test's title. */
const FORMS: readonly [AiForm, string][] = [
  ['openai', 'OpenAI-compatible'],
  ['anthropic', 'Anthropic'],
]

describe('GitHub pull requests and issues, read through the gh CLI', () => {
  test('the left panel lists the pull requests with what stands out about each, and offers to open a new one', async () => {
    const fixture = await repository()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    // Pull requests starts collapsed by default with its open count badge visible on the header.
    await expect.poll(() => page.locator('[data-section="pull requests"] > header .og-side__count').innerText()).toBe('2')
    await ensureSectionOpen(page, 'pull-requests')
    const mine = page.getByTestId('pull-request-1')
    await mine.waitFor()
    expect(await mine.innerText()).toContain('Answer the question')
    // A draft, waiting for the user's review, that would conflict: each said on the row.
    const review = page.getByTestId('pull-request-2')
    await review.getByText('Draft', { exact: true }).waitFor()
    await review.getByRole('img', { name: 'Waiting for your review' }).waitFor()
    await review.getByRole('img', { name: 'Has merge conflicts' }).waitFor()
    // The repository is named under the list, with the actions on it.
    const panel = page.locator('[data-section="pull requests"]')
    expect(await panel.getByText('octocat/demo', { exact: true }).count()).toBe(1)
    expect(await page.getByRole('button', { name: 'Create pull request' }).count()).toBe(1)
    expect(await panel.locator('> header').getByRole('button', { name: 'Refresh pull requests' }).count()).toBe(1)
    expect(await panel.locator('.og-side__foot').getByRole('button', { name: 'Refresh pull requests' }).count()).toBe(0)

    // Each has its menu, and the form for a new one opens and can be left.
    await review.click({ button: 'right' })
    for (const item of ['Open in browser', 'Check out rewrite', 'Copy link']) await page.getByRole('menuitem', { name: item }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Create pull request' }).click()
    const form = page.getByRole('dialog')
    await form.waitFor()
    await form.getByRole('button', { name: 'Cancel' }).click()
    await form.waitFor({ state: 'detached' })

    // A filter, in GitHub's search syntax, narrows the list: handed to the CLI as it was typed.
    const filter = page.getByTestId('pull-request-filter')
    await filter.fill('author:linus label:"Release Critical"')
    await page.getByTestId('pull-request-9').waitFor()
    expect(await page.getByTestId('pull-request-1').count()).toBe(0)
    expect(await page.getByTestId('pull-request-summary').innerText()).toContain('author:linus label:"Release Critical"')
    // `is:` says which pull requests to list at all: it becomes the state asked for, and leaves the search.
    await filter.fill('is:merged')
    await page.getByTestId('pull-request-5').waitFor()
    expect(await page.getByTestId('pull-request-5').innerText()).toContain('Long since merged')
    expect(await page.getByTestId('pull-request-1').count()).toBe(0)
    // Cleared, the open ones are back.
    await filter.fill('')
    await page.getByTestId('pull-request-1').waitFor()
    expect(await page.getByTestId('pull-request-9').count()).toBe(0)

    // Asked of the CLI for the list, and separately for what waits for the signed-in user's review.
    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh pr list --repo octocat/demo --state=open --limit 50 --json number,title,state,isDraft,author')
    expect(log).toContain('--state=open --limit 50 --search author:linus label:"Release Critical" --json number,title')
    expect(log).toContain('gh pr list --repo octocat/demo --state=merged --limit 50 --json number,title')
    expect(log).not.toContain('is:merged')
    expect(log).toContain('--search review-requested:@me --json number')
  })

  test('opens a pull request from the current branch, with every input given to the CLI as a flag and read back as it stands', async () => {
    const fixture = await repository()
    fixture.git(['checkout', '-b', 'feature/answer'])
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByRole('button', { name: 'Create pull request' }).click()
    const form = page.getByRole('dialog')
    await form.getByRole('heading', { name: 'Create a pull request' }).waitFor()
    expect(await form.innerText()).toContain('From feature/answer on octocat/demo.')
    await form.getByLabel('Title', { exact: true }).fill('Answer it properly')
    await form.getByLabel('Description').fill('It does now.')
    await form.getByRole('checkbox', { name: 'Create as a draft' }).check()
    // GitHub lists the new one from now on; the panel asks again once it is made, not only when the current commit changes.
    await fs.writeFile(fixture.path('pull-requests.json'), JSON.stringify([{ ...PULL_REQUESTS[0], number: 9, title: 'Answer it properly', headRefName: 'feature/answer' }, ...PULL_REQUESTS]))
    await form.getByRole('button', { name: 'Create pull request' }).click()
    await page.getByText('Pull request #9 created').waitFor()
    await page.getByTestId('pull-request-9').waitFor()

    // A base branch is given, the default one, chosen from the start; and what was made is read back by its number.
    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh pr create --repo octocat/demo --base main --head feature/answer --title Answer it properly --body It does now. --draft')
    expect(log).toContain(
      'gh pr view 9 --repo octocat/demo --json body,number,title,state,isDraft,author,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,baseRefName,reviewDecision,mergeable,statusCheckRollup,additions,deletions,changedFiles,createdAt,updatedAt,url',
    )
  })

  test('filters a long list of base branches in the pull request dialog like a popover menu', async () => {
    const fixture = await repository()
    fixture.git(['branch', 'staging'])
    fixture.git(['branch', 'release/2.4'])
    for (let i = 1; i <= 23; i++) {
      fixture.git(['branch', `topic/branch-${String(i).padStart(2, '0')}`])
    }
    fixture.git(['checkout', '-b', 'feature/answer'])

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByRole('button', { name: 'Create pull request' }).click()

    const form = page.getByRole('dialog')
    await form.getByRole('heading', { name: 'Create a pull request' }).waitFor()
    const baseTrigger = form.getByLabel('Base branch', { exact: true })
    expect(await baseTrigger.innerText()).toBe('main')

    await baseTrigger.click()
    const menu = page.locator('.og-menu')
    await menu.waitFor()
    const filterInput = menu.locator('.og-menu__filter-input')
    await filterInput.waitFor()
    expect(await menu.getByRole('menuitem', { name: 'main', exact: true }).locator('.og-menu__check').count()).toBe(1)

    const triggerBox = (await baseTrigger.boundingBox())!
    const menuBox = (await menu.boundingBox())!
    expect(menuBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height - 1)

    // Multi-token speed search filters branches and highlights matched segments.
    await page.keyboard.type('rel 2.4')
    const activeItem = menu.locator('.og-menu__item--active')
    await activeItem.waitFor()
    expect(await activeItem.innerText()).toBe('release/2.4')
    expect(await activeItem.locator('mark.og-menu__match').allTextContents()).toEqual(['rel', '2.4'])

    // Empty state on non-matching query, then Escape clears filter first and closes menu second.
    await filterInput.fill('zzz')
    await menu.getByText('No matching items').waitFor()
    expect(await menu.locator('.og-menu__filter--empty').count()).toBe(1)

    await page.keyboard.press('Escape')
    expect(await filterInput.inputValue()).toBe('')
    expect(await menu.isVisible()).toBe(true)
    expect(await form.isVisible()).toBe(true)

    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('.og-menu').count()).toBe(0)
    expect(await form.isVisible()).toBe(true)

    // Reopen, filter to staging, and press Enter to select without submitting the dialog.
    await baseTrigger.click()
    await menu.waitFor()
    await page.keyboard.type('stag')
    expect(await menu.locator('.og-menu__item--active').innerText()).toBe('staging')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.locator('.og-menu').count()).toBe(0)
    expect(await form.isVisible()).toBe(true)
    expect(await baseTrigger.innerText()).toBe('staging')

    await form.getByLabel('Title', { exact: true }).fill('Ship staging fix')
    await form.getByRole('button', { name: 'Create pull request' }).click()
    await page.getByText('Pull request #9 created').waitFor()

    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh pr create --repo octocat/demo --base staging --head feature/answer --title Ship staging fix')
  })

  test('scrolls a long pull request description inside the textarea without adding an outer dialog scrollbar', async () => {
    const fixture = await repository()
    fixture.git(['checkout', '-b', 'feature/long-pr'])
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByRole('button', { name: 'Create pull request' }).click()
    const form = page.getByRole('dialog')
    await form.getByRole('heading', { name: 'Create a pull request' }).waitFor()

    const description = form.getByLabel('Description')
    const draftCheckbox = form.getByRole('checkbox', { name: 'Create as a draft' })

    const longDescription = Array.from({ length: 50 }, (_, index) => `- Change item ${index + 1}: details about the update`).join('\n')
    await description.fill(longDescription)

    const longMetrics = await form.evaluate((dialog) => {
      const dialogBody = dialog.querySelector('.og-dialog__body') as HTMLElement
      const textareaField = dialogBody.querySelector('.og-field--textarea') as HTMLElement
      const textareaLabel = textareaField.querySelector('.og-field__label') as HTMLElement
      const textarea = dialogBody.querySelector('textarea') as HTMLTextAreaElement
      const checkbox = dialogBody.querySelector('input[type="checkbox"]') as HTMLInputElement
      const minFieldHeight = parseFloat(getComputedStyle(textareaField).getPropertyValue('--og-textarea-field-min-height'))
      const nextField = textareaField.nextElementSibling as HTMLElement | null
      const textareaRect = textarea.getBoundingClientRect()
      const textareaMinHeight = parseFloat(getComputedStyle(textarea).minHeight)
      return {
        bodyScrollHeight: dialogBody.scrollHeight,
        bodyClientHeight: dialogBody.clientHeight,
        textareaScrollHeight: textarea.scrollHeight,
        textareaClientHeight: textarea.clientHeight,
        textareaHeight: Math.round(textareaRect.height * 100) / 100,
        textareaOffsetHeight: textarea.offsetHeight,
        textareaMinHeight,
        bodyBottom: dialogBody.getBoundingClientRect().bottom,
        draftBottom: checkbox.getBoundingClientRect().bottom,
        labelHeight: textareaLabel.offsetHeight,
        minFieldHeight,
        fieldBottom: textareaField.getBoundingClientRect().bottom,
        nextFieldTop: nextField ? nextField.getBoundingClientRect().top : Number.POSITIVE_INFINITY,
      }
    })
    expect(longMetrics.bodyScrollHeight).toBeLessThanOrEqual(longMetrics.bodyClientHeight)
    expect(longMetrics.textareaScrollHeight).toBeGreaterThan(longMetrics.textareaClientHeight)
    expect(longMetrics.textareaMinHeight).toBeGreaterThanOrEqual(120)
    expect(longMetrics.textareaHeight).toBeGreaterThanOrEqual(120)
    expect(longMetrics.textareaOffsetHeight).toBeGreaterThanOrEqual(120)
    expect(longMetrics.minFieldHeight).toBeGreaterThanOrEqual(longMetrics.labelHeight + 120)
    expect(longMetrics.fieldBottom).toBeLessThanOrEqual(longMetrics.nextFieldTop)
    expect(longMetrics.draftBottom).toBeLessThanOrEqual(longMetrics.bodyBottom)
    expect(await draftCheckbox.isVisible()).toBe(true)

    await description.fill('Short summary.\nSecond line.')

    const shortMetrics = await form.evaluate((dialog) => {
      const dialogBody = dialog.querySelector('.og-dialog__body') as HTMLElement
      const textarea = dialogBody.querySelector('textarea') as HTMLTextAreaElement
      return {
        bodyScrollHeight: dialogBody.scrollHeight,
        bodyClientHeight: dialogBody.clientHeight,
        textareaScrollHeight: textarea.scrollHeight,
        textareaClientHeight: textarea.clientHeight,
        textareaHeight: Math.round(textarea.getBoundingClientRect().height * 100) / 100,
        textareaOffsetHeight: textarea.offsetHeight,
      }
    })
    expect(shortMetrics.bodyScrollHeight).toBeLessThanOrEqual(shortMetrics.bodyClientHeight)
    expect(shortMetrics.textareaScrollHeight).toBeLessThanOrEqual(shortMetrics.textareaClientHeight)
    expect(shortMetrics.textareaHeight).toBeGreaterThanOrEqual(120)
    expect(shortMetrics.textareaOffsetHeight).toBeGreaterThanOrEqual(120)
  })

  test('pushes a branch from its label in the graph and starts a pull request of it', async () => {
    const fixture = await repository()
    // Pushes go to a folder here, while the address the repository is known by on GitHub stays as it is.
    fixture.git(['init', '--bare', '-q', fixture.path('pushed.git')])
    fixture.git(['config', 'remote.origin.pushurl', fixture.path('pushed.git')])
    fixture.git(['checkout', '-q', '-b', 'feature/answer'])
    await fixture.write('answer.txt', '43\n')
    fixture.commit('Answer it properly', '2026-11-03T10:00:00Z')
    fixture.git(['checkout', '-q', 'main'])
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-1').waitFor()

    await page.locator('[data-ref-kind="local"][data-ref-name="feature/answer"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Push feature/answer and start a pull request…' }).click()
    const form = page.getByRole('dialog')
    await form.getByRole('heading', { name: 'Create a pull request' }).waitFor()
    // Pushed before the form opens, with an upstream to push to from then on.
    expect(fixture.gitIn(fixture.path('pushed.git'), ['rev-parse', 'feature/answer']).trim()).toBe(fixture.git(['rev-parse', 'feature/answer']).trim())
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'feature/answer@{upstream}']).trim()).toBe('origin/feature/answer')
    expect(await form.innerText()).toContain('From feature/answer on octocat/demo.')
    expect(await form.getByLabel('Title', { exact: true }).inputValue()).toBe('Answer it properly')
    await form.getByRole('button', { name: 'Create pull request' }).click()
    await page.getByText('Pull request #9 created').waitFor()
    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh pr create --repo octocat/demo --base main --head feature/answer --title Answer it properly')
  })

  for (const [form, named] of FORMS) {
    test(`offers a description of a new pull request written by the AI endpoint from the commits and the change, through the ${named} form, and creates it with that`, async () => {
      const fixture = await repository()
      fixture.git(['checkout', '-b', 'feature/answer'])
      const described = '## Summary\n\n- Adds the answer.\n\n## Testing\n\n- Open it.'
      const endpoint = await standInAi(() => described, form)
      try {
        app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
        const { page } = app
        await page.getByTestId('repo-view').waitFor()
        await ensureSectionOpen(page, 'pull-requests')
        await page.getByTestId('pull-request-1').waitFor()
        await configureAi(page, endpoint.url, 'stand-in', form, AI_KEY)
        await page.getByRole('button', { name: 'Create pull request' }).click()
        const dialog = page.getByRole('dialog')
        await dialog.getByRole('heading', { name: 'Create a pull request' }).waitFor()
        await expect.poll(() => dialog.getByLabel('Description').inputValue()).toBe(described)
        // Asked with the commits the branch has over its base, and with the branch diff.
        expect(endpoint.asked[0].prompt).toContain('Commits:\n')
        expect(endpoint.asked[0].prompt).toContain('Diff (')
        // Created with it, as it stands.
        await dialog.getByLabel('Title', { exact: true }).fill('Answer the question properly')
        await dialog.getByRole('button', { name: 'Create pull request' }).click()
        await page.getByText('Pull request #9 created').waitFor()
        expect(await fs.readFile(fixture.path('gh.log'), 'utf8')).toContain(`--body ${described}\n`)
        // Each request in the form the endpoint has, none in the other one's.
        expect(endpoint.violations()).toEqual([])
      } finally {
        await endpoint.close()
      }
    })
  }

  test('shows a loading indicator in the pull request dialog while the AI drafts its description after pushing, and hides it once drafted', async () => {
    const fixture = await repository()
    fixture.git(['init', '--bare', '-q', fixture.path('pushed.git')])
    fixture.git(['config', 'remote.origin.pushurl', fixture.path('pushed.git')])
    fixture.git(['checkout', '-q', '-b', 'feature/answer'])
    await fixture.write('answer.txt', '43\n')
    fixture.commit('Answer it properly', '2026-11-03T10:00:00Z')
    fixture.git(['checkout', '-q', 'main'])
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const described = '## Summary\n\n- Pushed the answer.\n\n## Testing\n\n- Verified.'
    const endpoint = await standInAi(async () => {
      await gate
      return described
    })
    try {
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(page, 'pull-requests')
      await page.getByTestId('pull-request-1').waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      await page.locator('[data-ref-kind="local"][data-ref-name="feature/answer"]').click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Push feature/answer and start a pull request…' }).click()

      const dialog = page.getByRole('dialog')
      await dialog.getByRole('heading', { name: 'Create a pull request' }).waitFor()
      const loading = dialog.getByTestId('pr-draft-loading')
      await loading.waitFor()
      expect(await loading.innerText()).toContain('Generating pull request description…')
      expect(await dialog.getByLabel('Description').inputValue()).toBe('')

      release()
      await expect.poll(() => dialog.getByLabel('Description').inputValue()).toBe(described)
      await loading.waitFor({ state: 'detached' })
    } finally {
      release()
      await endpoint.close()
    }
  })

  test('hides the loading indicator and preserves manual edits if the user edits the description while AI is drafting', async () => {
    const fixture = await repository()
    fixture.git(['checkout', '-b', 'feature/answer'])
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const endpoint = await standInAi(async () => {
      await gate
      return '## Summary\n\n- Should not overwrite user text.'
    })
    try {
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(page, 'pull-requests')
      await page.getByTestId('pull-request-1').waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      await page.getByRole('button', { name: 'Create pull request' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('heading', { name: 'Create a pull request' }).waitFor()
      const loading = dialog.getByTestId('pr-draft-loading')
      await loading.waitFor()

      await dialog.getByLabel('Description').fill('My custom description.')
      await loading.waitFor({ state: 'detached' })

      release()
      await expect.poll(() => endpoint.asked.length).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(await dialog.getByLabel('Description').inputValue()).toBe('My custom description.')
    } finally {
      release()
      await endpoint.close()
    }
  })

  test('checks out a pull request whose branch is not on the remote, from the ref GitHub keeps for it, as for one from a fork', async () => {
    const fixture = await repository({ address: 'http://github.com/octocat/demo.git' })
    // Nothing named "rewrite" on the remote: only the ref GitHub holds for the pull request itself.
    await serveRemote(fixture, 'refs/heads/main', 'refs/pull/2/head')
    const held = fixture.git(['rev-parse', 'HEAD']).trim()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-2').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Check out rewrite' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === 'rewrite', 'the pull request to be checked out')
    // Fetched to where its branch's remote-tracking ref would be, at what the pull request holds.
    expect(fixture.git(['rev-parse', 'refs/remotes/origin/rewrite']).trim()).toBe(held)
  })

  test('the Launchpad gathers the repositories, the pull requests and the issues', async () => {
    const fixture = await repository()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()

    // The repository, with what its branch has that the remote has not.
    const repo = page.getByTestId('launchpad-repo-repo')
    await repo.waitFor()
    expect(await repo.innerText()).toContain('1')
    // The pull request waiting for a review, and the user's own, each with its state.
    const review = page.getByTestId('launchpad-pr-2')
    await review.waitFor()
    expect(await review.innerText()).toContain('Checks failing')
    expect(await section(page, 'Pull requests to review').getByTestId('launchpad-pr-1').count()).toBe(0)
    const own = section(page, 'Your pull requests').getByTestId('launchpad-pr-1')
    expect(await own.innerText()).toContain('Checks pass')
    expect(await own.innerText()).toContain('feature/answer → main')
    // The issue assigned to the user.
    expect(await section(page, 'Issues assigned to you').innerText()).toContain('Nothing works')
  })

  test('the Launchpad My issues tab lists, filters, scopes, branches, and opens issues', async () => {
    const fixture = await repository()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    await page.getByTestId('launchpad-repo-repo').waitFor()

    const myIssuesTab = page.getByTestId('launchpad-tab-issues')
    await myIssuesTab.waitFor()
    await expect.poll(() => myIssuesTab.innerText()).toContain('1')
    await myIssuesTab.click()

    const table = page.getByTestId('launchpad-issues-table')
    await table.waitFor()
    const row7 = page.getByTestId('launchpad-issue-7')
    await row7.waitFor()
    expect(await row7.innerText()).toContain('Nothing works')
    expect(await row7.innerText()).toContain('#7')
    expect(await row7.innerText()).toContain('octocat/demo')
    expect(await row7.innerText()).toContain('Create a branch')
    expect(await row7.innerText()).toContain('Open in GitHub')
    expect(await row7.locator('[aria-label="linus"]').count()).toBe(1)
    expect(await row7.locator('[aria-label="ada"]').count()).toBe(1)

    // Search filters rows live and can be cleared.
    const search = page.getByTestId('launchpad-issues-search')
    await search.fill('nonexistent')
    expect(await page.getByTestId('launchpad-issue-7').count()).toBe(0)
    expect(await page.getByTestId('launchpad-my-issues').innerText()).toContain('No issues match your filters.')
    await search.fill('')
    await row7.waitFor()

    // Scope dropdown switches between Mine, All open, and Closed.
    await page.getByTestId('launchpad-issues-scope').click()
    await page.getByRole('menuitem', { name: 'All open' }).click()
    await page.getByTestId('launchpad-issue-12').waitFor()
    expect(await page.getByTestId('launchpad-issue-12').innerText()).toContain('Add a dark theme')
    expect(await page.getByTestId('launchpad-issue-7').count()).toBe(1)

    await page.getByTestId('launchpad-issues-scope').click()
    await page.getByRole('menuitem', { name: 'Closed' }).click()
    await page.getByTestId('launchpad-issue-3').waitFor()
    expect(await page.getByTestId('launchpad-issue-3').innerText()).toContain('The button is grey')

    await page.getByTestId('launchpad-issues-scope').click()
    await page.getByRole('menuitem', { name: 'Mine' }).click()
    await row7.waitFor()

    // Create a branch opens the repo tab and prefills the branch name from the issue.
    await page.getByTestId('launchpad-issue-create-branch-7').click()
    const branchInput = page.getByRole('dialog').getByLabel('Name')
    await branchInput.waitFor()
    expect(await branchInput.inputValue()).toBe('7-nothing-works')
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()

    // Returning to Launchpad -> My issues -> View in OpenGit opens the issue view.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad-tab-issues').click()
    await page.getByTestId('launchpad-issue-actions-7').click()
    await page.getByRole('menuitem', { name: 'View in OpenGit' }).click()
    await page.getByTestId('issue-view').waitFor()
    expect(await page.getByTestId('issue-title').innerText()).toContain('Nothing works')
  })

  test('the Launchpad My pull requests view groups authored PRs, shows metadata, and supports pinning, filtering, collapsing, and menus', async () => {
    const fixture = await repository()
    const authoredPrs = [
      {
        ...PULL_REQUESTS[0],
        number: 1745,
        title: 'Add custom CSS to theme system',
        headRefName: 'unhide-download',
        reviewDecision: 'APPROVED',
        mergeable: 'MERGEABLE',
        statusCheckRollup: [{ conclusion: 'SUCCESS' }],
        additions: 102,
        deletions: 0,
        changedFiles: 4,
        labels: [
          { name: 'good first issue', color: '7057ff' },
          { name: 'question', color: 'd876e3' },
        ],
        milestone: { title: 'Milestone 0' },
        reviewRequests: [],
        latestReviews: [{ author: { login: 'linus', avatarUrl: '' }, state: 'APPROVED' }],
        updatedAt: ago(21),
        url: address('pull', 1745),
      },
      {
        ...PULL_REQUESTS[0],
        number: 8198,
        title: 'Clean up other old code',
        headRefName: 'clean-up-other',
        reviewDecision: 'REVIEW_REQUIRED',
        mergeable: 'CONFLICTING',
        statusCheckRollup: [{ conclusion: 'SUCCESS' }],
        additions: 201,
        deletions: 58,
        changedFiles: 7,
        labels: [],
        milestone: null,
        reviewRequests: [],
        latestReviews: [],
        updatedAt: ago(240),
        url: address('pull', 8198),
      },
      {
        ...PULL_REQUESTS[0],
        number: 8228,
        title: 'Clean up old code',
        headRefName: 'clean-up-old',
        reviewDecision: 'REVIEW_REQUIRED',
        mergeable: 'MERGEABLE',
        statusCheckRollup: [{ conclusion: 'FAILURE' }],
        additions: 201,
        deletions: 58,
        changedFiles: 5,
        labels: [{ name: 'dependencies', color: '0366d6' }],
        milestone: null,
        reviewRequests: [{ __typename: 'User', login: 'grace', avatarUrl: '' }],
        latestReviews: [],
        updatedAt: ago(240),
        url: address('pull', 8228),
      },
      PULL_REQUESTS[1],
    ]
    await fs.writeFile(fixture.path('pull-requests.json'), JSON.stringify(authoredPrs))

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()

    await page.getByTestId('launchpad-tab-mine').click()
    await page.getByTestId('launchpad-my-pull-requests').waitFor()

    // Grouped sections appear for authored PRs; linus's PR #2 is excluded.
    const readyGroup = page.getByTestId('launchpad-mypr-group-ready')
    const unassignedGroup = page.getByTestId('launchpad-mypr-group-unassigned')
    const ciFailingGroup = page.getByTestId('launchpad-mypr-group-ciFailing')
    await readyGroup.waitFor()
    await unassignedGroup.waitFor()
    await ciFailingGroup.waitFor()
    expect(await page.getByTestId('launchpad-mypr-row-2').count()).toBe(0)

    const readyText = await readyGroup.innerText()
    expect(readyText).toContain('READY TO MERGE')
    expect(readyText).toContain('#1745')
    expect(readyText).toContain('+102')
    expect(readyText).toContain('good first issue')
    expect(readyText).toContain('Milestone 0')
    expect(readyText).toContain('unhide-download')
    expect(readyText).toContain('Merge')

    expect(await unassignedGroup.innerText()).toContain('View Conflict')
    expect(await ciFailingGroup.innerText()).toContain('View CI Errors')

    // Pinning adds a PINNED section at the top while keeping the PR in its status section.
    await readyGroup.getByTestId('launchpad-mypr-pin-1745').click()
    const pinnedGroup = page.getByTestId('launchpad-mypr-group-pinned')
    await pinnedGroup.waitFor()
    expect(await pinnedGroup.getByTestId('launchpad-mypr-row-1745').count()).toBe(1)
    expect(await readyGroup.getByTestId('launchpad-mypr-row-1745').count()).toBe(1)

    // Unpinning removes the PINNED section.
    await pinnedGroup.getByTestId('launchpad-mypr-pin-1745').click()
    expect(await page.getByTestId('launchpad-mypr-group-pinned').count()).toBe(0)

    // Collapsing and expanding a group hides and restores its rows.
    await readyGroup.getByRole('button', { name: /READY TO MERGE/i }).click()
    expect(await readyGroup.getByTestId('launchpad-mypr-row-1745').count()).toBe(0)
    await readyGroup.getByRole('button', { name: /READY TO MERGE/i }).click()
    expect(await readyGroup.getByTestId('launchpad-mypr-row-1745').count()).toBe(1)

    // Filtering narrows visible groups and rows.
    await page.getByTestId('launchpad-mypr-search').fill('Milestone 0')
    expect(await page.getByTestId('launchpad-mypr-row-1745').count()).toBe(1)
    expect(await page.getByTestId('launchpad-mypr-row-8228').count()).toBe(0)
    await page.getByTestId('launchpad-mypr-search').fill('')
    await ciFailingGroup.getByTestId('launchpad-mypr-row-8228').waitFor()

    // Split button dropdown opens with PR actions.
    await readyGroup.getByTestId('launchpad-mypr-menu-1745').click()
    await page.getByRole('menuitem', { name: 'Merge pull request…' }).waitFor()
    await page.getByRole('menuitem', { name: 'Copy branch name' }).waitFor()
  })
})

describe('GitHub issues, read and worked on through the gh CLI', () => {
  const issues = (page: Page) => page.locator('[data-section="issues"]')

  test('the panel lists the issues from whichever list is asked for, and one opens in the app with what it says and what was said about it', async () => {
    const fixture = await repository()
    await fs.writeFile(fixture.path('comments-7.txt'), 'linus|2026-11-02T10:00:00Z|Can you share the log?\nada|2026-11-03T10:00:00Z|Here it is: nothing was printed.\n')
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')

    // To start with, the issues assigned to the signed-in user: the bug, with its label on the row.
    const own = page.getByTestId('issue-7')
    await own.waitFor()
    expect(await own.innerText()).toContain('Nothing works')
    expect(await own.innerText()).toContain('bug')
    expect(await page.getByTestId('issue-12').count()).toBe(0)
    expect(await page.getByTestId('issue-summary').innerText()).toContain('octocat/demo')
    expect(await issues(page).locator('> header').getByRole('button', { name: 'Refresh issues' }).count()).toBe(1)
    expect(await issues(page).locator('.og-side__foot').getByRole('button', { name: 'Refresh issues' }).count()).toBe(0)

    // Every issue of the repository when asked.
    await issues(page).getByRole('radio', { name: 'All', exact: true }).click()
    await page.getByTestId('issue-12').waitFor()
    expect(await page.getByTestId('issue-12').innerText()).toContain('Add a dark theme')

    // A filter in GitHub's search syntax for issues narrows the list, handed on as typed. `is:closed` says which to list at all.
    const filter = page.getByTestId('issue-filter')
    await filter.fill('label:enhancement no:assignee')
    await page.getByTestId('issue-9').waitFor()
    expect(await page.getByTestId('issue-12').count()).toBe(0)
    expect(await page.getByTestId('issue-summary').innerText()).toContain('label:enhancement no:assignee')
    await filter.fill('is:closed')
    await page.getByTestId('issue-3').waitFor()
    expect(await page.getByTestId('issue-3').innerText()).toContain('Closed')
    expect(await page.getByTestId('issue-4').innerText()).toContain('Not planned')
    expect(await page.getByTestId('issue-7').count()).toBe(0)
    await filter.fill('')
    await page.getByTestId('issue-7').waitFor()

    // Each has its menu.
    await own.click({ button: 'right' })
    for (const item of ['Create a branch for this issue', 'Open in browser', 'Copy link']) await page.getByRole('menuitem', { name: item }).waitFor()
    await page.keyboard.press('Escape')

    // Opened where the graph was: its state, who opened it and when, its labels, and its text rendered.
    await own.click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('#7')
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Open')
    expect(await view.innerText()).toContain('linus opened this')
    expect(await page.getByTestId('issue-assignees').innerText()).toContain('ada')
    const body = view.locator('.og-markdown').first()
    expect(await body.locator('input[type="checkbox"]').count()).toBe(2)
    expect(await body.locator('strong').innerText()).toBe('fix')
    // And what was said about it, each with who and when.
    const comments = view.getByTestId('issue-comment')
    expect(await comments.count()).toBe(2)
    expect(await comments.first().innerText()).toContain('Can you share the log?')
    expect(await comments.last().innerText()).toContain('nothing was printed')
    expect(await comments.last().innerText()).toContain('ada')

    // A branch is offered for it, named for the issue; made, it is checked out.
    await page.getByTestId('issue-branch').click()
    const dialog = page.getByRole('dialog')
    await expect.poll(() => dialog.getByLabel('Name', { exact: true }).inputValue()).toBe('7-nothing-works')
    await dialog.getByRole('button', { name: 'Create branch' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === '7-nothing-works', 'the branch made for the issue')

    // Asked of the CLI: the lists by the state and the assignment, the filter as typed, and the issue with its text.
    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh issue list --repo octocat/demo --state=open --limit 50 --assignee @me --json number,title,state,stateReason,author,url,createdAt,updatedAt,labels,assignees')
    expect(log).toContain('gh issue list --repo octocat/demo --state=open --limit 50 --json number,title,state,stateReason')
    expect(log).toContain('--state=all --limit 50 --search label:enhancement no:assignee --json')
    expect(log).toContain('gh issue list --repo octocat/demo --state=closed --limit 50 --json')
    expect(log).not.toContain('is:closed')
    expect(log).toContain('gh issue view 7 --repo octocat/demo --json body,comments,number,title,state,stateReason')
  })

  test('searches closed issues without a state qualifier, supports direct #N lookup, explicit state/assignee overrides, and broadening scope', async () => {
    const fixture = await repository()
    await fs.writeFile(
      fixture.path('issue-3.json'),
      JSON.stringify({ ...CLOSED_ISSUES[0], body: 'Fixed long ago.', comments: [] }),
    )
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').waitFor()

    const filter = page.getByTestId('issue-filter')

    // 1. Direct lookup by #3 while on Assigned to me finds and opens the closed issue in-app.
    await filter.fill('#3')
    const closedByNumber = page.getByTestId('issue-3')
    await closedByNumber.waitFor()
    expect(await closedByNumber.innerText()).toContain('The button is grey')
    expect(await closedByNumber.innerText()).toContain('Closed')
    await closedByNumber.click()
    await page.getByTestId('issue-view').waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('#3')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Closed')
    await page.getByTestId('close-view').click()

    // 2. Empty search under Assigned to me offers one-click switch to All.
    await filter.fill('nomatch')
    await page.getByTestId('issue-search-all').waitFor()
    await page.getByTestId('issue-search-all').click()
    const allRadio = issues(page).getByRole('radio', { name: 'All', exact: true })
    await expect.poll(() => allRadio.getAttribute('aria-checked')).toBe('true')
    await page.getByText('No issues match.').waitFor()

    // 3. Keyword search without is:closed queries all states and opens a matching closed issue.
    await filter.fill('button')
    await page.getByTestId('issue-3').waitFor()
    await page.getByTestId('issue-3').click()
    await page.getByTestId('issue-view').waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('#3')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Closed')
    await page.getByTestId('close-view').click()

    // 4. Explicit is:open overrides default all-state search.
    await filter.fill('is:open label:enhancement')
    await page.getByTestId('issue-9').waitFor()

    // 5. Explicit assignee: overrides Assigned to me.
    await issues(page).getByRole('radio', { name: 'Assigned to me', exact: true }).click()
    await filter.fill('assignee:guy')
    await page.getByTestId('issue-9').waitFor()

    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh issue view 3 --repo octocat/demo --json')
    expect(log).toContain('gh issue list --repo octocat/demo --state=all --limit 50 --assignee @me --search nomatch --json')
    expect(log).toContain('gh issue list --repo octocat/demo --state=all --limit 50 --search nomatch --json')
    expect(log).toContain('gh issue list --repo octocat/demo --state=all --limit 50 --search button --json')
    expect(log).toContain('gh issue list --repo octocat/demo --state=open --limit 50 --search label:enhancement --json')
    expect(log).toContain('gh issue list --repo octocat/demo --state=all --limit 50 --search assignee:guy --json')
  })

  test('persists the issues scope selection across tab switches and restarts within the active profile', async () => {
    const fixture = await repository()
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-issues-scope-'))
    try {
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(app.page, 'issues')

      const mineRadio = (page: Page) => issues(page).getByRole('radio', { name: 'Assigned to me', exact: true })
      const allRadio = (page: Page) => issues(page).getByRole('radio', { name: 'All', exact: true })

      // Starts on Assigned to me.
      await app.page.getByTestId('issue-7').waitFor()
      expect(await mineRadio(app.page).getAttribute('aria-checked')).toBe('true')
      expect(await app.page.getByTestId('issue-12').count()).toBe(0)

      // Switch to All and verify all issues load.
      await allRadio(app.page).click()
      await app.page.getByTestId('issue-12').waitFor()
      expect(await allRadio(app.page).getAttribute('aria-checked')).toBe('true')

      // Switch to Launchpad and back to the repository tab: All remains selected.
      await app.page.getByRole('tab', { name: 'Launchpad' }).click()
      await app.page.getByTestId('launchpad').waitFor()
      await app.page.getByRole('tab', { name: /repo/ }).click()
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('issue-12').waitFor()
      expect(await allRadio(app.page).getAttribute('aria-checked')).toBe('true')

      // Restart the app in the same profile: All remains selected.
      await app.close()
      app = null
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('issue-12').waitFor()
      expect(await allRadio(app.page).getAttribute('aria-checked')).toBe('true')

      // Switch back to Assigned to me and restart: Assigned to me persists.
      await mineRadio(app.page).click()
      await expect.poll(() => app!.page.getByTestId('issue-12').count()).toBe(0)
      expect(await mineRadio(app.page).getAttribute('aria-checked')).toBe('true')

      await app.close()
      app = null
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('issue-7').waitFor()
      expect(await mineRadio(app.page).getAttribute('aria-checked')).toBe('true')
      expect(await app.page.getByTestId('issue-12').count()).toBe(0)
    } finally {
      await app?.close()
      app = null
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  test('a comment is added to an issue, it is closed and reopened, and a new one is made, each asked of the CLI as gh takes it', async () => {
    const fixture = await repository()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()
    expect(await page.getByTestId('issue-comment').count()).toBe(0)

    // Nothing to send until something is written; sent, it is among the comments at once.
    expect(await page.getByTestId('issue-comment-send').isDisabled()).toBe(true)
    await page.getByLabel('Write a comment').fill('Same here, on macOS 15.')
    await page.getByTestId('issue-comment-send').click()
    await waitFor(() => page.getByTestId('issue-comment').count(), (count) => count === 1, 'the comment to be listed')
    expect(await page.getByTestId('issue-comment').first().innerText()).toContain('Same here, on macOS 15.')
    expect(await page.getByLabel('Write a comment').inputValue()).toBe('')

    // Closed, and so reopened: the state follows what GitHub was told.
    await page.getByRole('button', { name: 'Close issue' }).click()
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Closed')
    await page.getByRole('button', { name: 'Reopen issue' }).click()
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Open')

    // A new issue, opened from the top header button in the Create New Issue view, with labels, assignees, and branch creation.
    await page.getByTestId('close-view').click()
    const issuesHeader = page.locator('[data-section-id="issues"] header')
    const issuesFooter = page.getByTestId('issues-section').locator('.og-side__foot')
    expect(await issuesHeader.getByRole('button', { name: 'Create issue' }).count()).toBe(1)
    expect(await issuesFooter.getByRole('button', { name: 'Create issue' }).count()).toBe(0)
    await page.getByTestId('create-issue-button').click()
    const form = page.getByTestId('create-issue-view')
    await form.waitFor()
    expect(await form.getByTestId('create-issue-submit').isDisabled()).toBe(true)
    await form.getByLabel('Title', { exact: true }).fill('Add a dark theme')
    await form.getByLabel('Description').fill('Preferably **blue**.')
    await form.getByTestId('create-issue-labels-input').click()
    await form.getByTestId('create-issue-labels-option-enhancement').click()
    await form.getByTestId('create-issue-assignees-input').click()
    await form.getByTestId('create-issue-assignees-option-ada').click()
    await form.getByTestId('create-issue-branch-checkbox').check()
    await form.getByTestId('create-issue-submit').click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('#8')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Add a dark theme')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Open')
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === '8-add-a-dark-theme', 'the branch made for the created issue')

    // Asked of the CLI, in the repository, with what was written.
    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh issue comment 7 --repo octocat/demo --body Same here, on macOS 15.')
    expect(log).toContain('gh issue close 7 --repo octocat/demo')
    expect(log).toContain('gh issue reopen 7 --repo octocat/demo')
    expect(log).toContain('gh issue create --repo octocat/demo --title Add a dark theme --body Preferably **blue**. --label enhancement --assignee ada')
    expect((await fs.readFile(fixture.path('title-8.txt'), 'utf8')).trim()).toBe('Add a dark theme')
  })

  test('renders GitHub screenshot img tags in issues and syncs title changes on refresh', async () => {
    const fixture = await repository()
    const uuid = '2f6aa922-cae2-48d3-9192-5ba4281b68ab'
    const assetUrl = `https://github.com/user-attachments/assets/${uuid}`
    const signedUrl = `https://private-user-images.githubusercontent.com/45319227/733063624-${uuid}.png?jwt=signed-token`
    await fs.writeFile(
      fixture.path('body-7.txt'),
      `See screenshot:\\n\\n<img width=\\"1393\\" height=\\"505\\" alt=\\"OpenSnap Screenshot\\" src=\\"${assetUrl}\\" />`,
    )
    await fs.writeFile(
      fixture.path('graphql-issue.json'),
      JSON.stringify({
        data: {
          repository: {
            issue: {
              bodyHTML: `<p><img src="${signedUrl}" alt="OpenSnap Screenshot" /></p>`,
              comments: { nodes: [] },
            },
          },
        },
      }),
    )

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
    await page.route('https://private-user-images.githubusercontent.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: png }),
    )
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').click()

    const view = page.getByTestId('issue-view')
    await view.waitFor()
    const img = view.locator('img.og-markdown__image')
    await img.waitFor({ state: 'attached' })
    expect(await img.getAttribute('src')).toBe(signedUrl)
    expect(await img.getAttribute('alt')).toBe('OpenSnap Screenshot')
    expect(await img.getAttribute('width')).toBe('1393')
    await expect.poll(() => img.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
    expect(await view.innerText()).not.toContain('<img')

    // When the issue title changes on GitHub and the issue is refreshed, both IssueView and sidebar update.
    await fs.writeFile(fixture.path('title-7.txt'), 'Renamed on GitHub')
    await page.getByTestId('issue-refresh').click()
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Renamed on GitHub')
    await expect.poll(() => page.getByTestId('issue-7').innerText()).toContain('Renamed on GitHub')
  })

  test('shows issue label pills in the hover tooltip placed to the right of the panel without covering neighboring rows', async () => {
    const fixture = await repository()
    const longTitle = 'Investigate hover tooltip obscuring neighboring issue rows inside the left sidebar list'
    await fs.writeFile(
      fixture.path('issues.json'),
      JSON.stringify([
        {
          ...ISSUES[0],
          number: 6,
          title: 'First issue above the hovered row',
          url: address('issues', 6),
          labels: [{ name: 'triage' }],
        },
        {
          ...ISSUES[0],
          title: longTitle,
          labels: [{ name: 'bug' }, { name: 'enhancement' }, { name: 'needs triage' }],
        },
        {
          ...ISSUES[0],
          number: 8,
          title: 'Second issue without labels',
          url: address('issues', 8),
          labels: [],
        },
      ]),
    )

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')

    const issue6 = page.getByTestId('issue-6')
    const issue7 = page.getByTestId('issue-7')
    const issue8 = page.getByTestId('issue-8')
    await issue6.waitFor()
    await issue7.waitFor()
    await issue8.waitFor()

    const issue6Box = (await issue6.boundingBox())!
    const issue7Box = (await issue7.boundingBox())!
    const issue8Box = (await issue8.boundingBox())!
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))

    const overlaps = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

    await issue7.hover()

    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.locator('.og-tooltip__text').innerText()).toBe(longTitle)
    expect(await tooltip.locator('.og-tooltip__pill').allInnerTexts()).toEqual(['bug', 'enhancement', 'needs triage'])
    expect(await tooltip.getAttribute('data-side')).toBe('right')

    const portalInfo = await tooltip.evaluate((el) => ({
      parentTag: el.parentElement?.tagName,
      position: getComputedStyle(el).position,
    }))
    expect(portalInfo).toEqual({ parentTag: 'BODY', position: 'fixed' })

    const tooltip7Box = (await tooltip.boundingBox())!
    expect(tooltip7Box.x).toBeGreaterThanOrEqual(issue7Box.x + issue7Box.width)
    expect(Math.abs(tooltip7Box.y - issue7Box.y)).toBeLessThanOrEqual(2)
    expect(overlaps(tooltip7Box, issue6Box)).toBe(false)
    expect(overlaps(tooltip7Box, issue7Box)).toBe(false)
    expect(overlaps(tooltip7Box, issue8Box)).toBe(false)
    expect(tooltip7Box.x + tooltip7Box.width).toBeLessThanOrEqual(viewport.width - 7.5)
    expect(tooltip7Box.y).toBeGreaterThanOrEqual(7.5)
    expect(tooltip7Box.y + tooltip7Box.height).toBeLessThanOrEqual(viewport.height - 7.5)

    await screenshot('issues-panel-tooltip-right')

    await issue8.hover()
    await expect.poll(() => tooltip.locator('.og-tooltip__text').innerText()).toBe('Second issue without labels')
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await page.locator('.og-tooltip .og-tooltip__pill').count()).toBe(0)
    expect(await tooltip.getAttribute('data-side')).toBe('right')

    const tooltip8Box = (await tooltip.boundingBox())!
    expect(tooltip8Box.x).toBeGreaterThanOrEqual(issue8Box.x + issue8Box.width)
    expect(Math.abs(tooltip8Box.y - issue8Box.y)).toBeLessThanOrEqual(2)
    expect(overlaps(tooltip8Box, issue7Box)).toBe(false)
    expect(overlaps(tooltip8Box, issue8Box)).toBe(false)
  })

  test('attaches multiple images via file picker, drag-and-drop, and clipboard paste when creating an issue', async () => {
    const fixture = await repository()
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const png = Buffer.from(pngBase64, 'base64')
    const pickerFile = fixture.path('picker.png')
    const badFile = fixture.path('notes.txt')
    await fs.writeFile(pickerFile, png)
    await fs.writeFile(badFile, 'not an image')

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.route('https://github.com/user-attachments/assets/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: png }),
    )

    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('create-issue-button').click()
    const form = page.getByTestId('create-issue-view')
    await form.waitFor()

    await form.getByLabel('Title', { exact: true }).fill('Screenshot bug')
    await form.getByLabel('Description').fill('Steps to reproduce:')

    // Reject unsupported file types while preserving form input.
    await form.getByTestId('create-issue-image-input').setInputFiles([badFile])
    await form.getByTestId('create-issue-image-error').waitFor()
    expect(await form.getByTestId('create-issue-image-chip').count()).toBe(0)

    // Stage via file picker.
    await form.getByTestId('create-issue-image-input').setInputFiles([pickerFile])
    await expect.poll(() => form.getByTestId('create-issue-image-chip').count()).toBe(1)
    expect(await form.getByTestId('create-issue-image-error').count()).toBe(0)
    expect(await form.getByLabel('Description').inputValue()).toContain('![picker](attachment:img-1)')

    // Stage via drag-and-drop onto the form.
    await form.evaluate((el, b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const data = new DataTransfer()
      data.items.add(new File([bytes], 'dropped.png', { type: 'image/png' }))
      el.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }))
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }))
    }, pngBase64)
    await expect.poll(() => form.getByTestId('create-issue-image-chip').count()).toBe(2)
    expect(await form.getByLabel('Description').inputValue()).toContain('![dropped](attachment:img-2)')

    // Stage via clipboard paste into description.
    await form.getByTestId('create-issue-description-input').evaluate((textarea, b64) => {
      textarea.focus()
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const data = new DataTransfer()
      data.items.add(new File([bytes], 'image.png', { type: 'image/png' }))
      textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, pngBase64)
    await expect.poll(() => form.getByTestId('create-issue-image-chip').count()).toBe(3)
    expect(await form.getByLabel('Description').inputValue()).toContain('![pasted-image-1](attachment:img-3)')

    // Remove the dropped image and confirm its placeholder is removed from description.
    await form.getByRole('button', { name: 'Remove dropped.png' }).click()
    await expect.poll(() => form.getByTestId('create-issue-image-chip').count()).toBe(2)
    expect(await form.getByLabel('Description').inputValue()).not.toContain('attachment:img-2')

    await form.getByTestId('create-issue-submit').click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('#8')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Screenshot bug')

    const view = page.getByTestId('issue-view')
    const imgs = view.locator('img.og-markdown__image')
    await expect.poll(() => imgs.count()).toBe(2)
    expect(await imgs.nth(0).getAttribute('src')).toBe('https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001')
    expect(await imgs.nth(1).getAttribute('src')).toBe('https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000002')
    await expect.poll(() => imgs.nth(0).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)
    await expect.poll(() => imgs.nth(1).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)

    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('--attach')
  })
})

describe('a repository on GitHub Enterprise Server', () => {
  const address = 'https://ghe.example.com/octocat/demo.git'
  /** What the CLI was asked so far; nothing before the first command. */
  const asked = (fixture: Fixture): Promise<string> => fs.readFile(fixture.path('gh.log'), 'utf8').catch(() => '')

  test('counts as GitHub once gh has said which server it is signed in to, and is asked of by that name', async () => {
    const fixture = await repository({ address, signedInTo: ['github.com', 'ghe.example.com'] })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await ensureSectionOpen(page, 'issues')

    // The sections are there, as for any repository on GitHub, with what they list.
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByTestId('issue-7').waitFor()
    expect(await page.getByTestId('issue-summary').innerText()).toBe('ghe.example.com/octocat/demo')

    // Asked of the CLI by the name it takes for the server, and of the account signed in there.
    const log = await asked(fixture)
    expect(log).toContain('gh auth status --json hosts')
    expect(log).toContain('gh pr list --repo ghe.example.com/octocat/demo --state=open')
    expect(log).toContain('gh issue list --repo ghe.example.com/octocat/demo --state=open --limit 50 --assignee @me')
    expect(log).toContain('gh api user --hostname ghe.example.com --jq .login')
    expect(log).not.toContain('--repo octocat/demo')

    // And the fork is offered, as it is for a repository on GitHub.
    await page.locator('.og-remote__header', { hasText: 'origin' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Fork on GitHub…' }).waitFor()
  })

  test('is left alone while gh is signed in only to GitHub, as any other host is', async () => {
    const fixture = await repository({ address, signedInTo: ['github.com'] })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    // Once gh has answered about its hosts, and the panel has been drawn again for it.
    await waitFor(() => asked(fixture), (log) => log.includes('gh auth status --json hosts'), 'the hosts to be asked of the CLI')
    await ensureSectionOpen(page, 'pull-requests')
    await expect.poll(() => page.locator('[data-section="pull requests"]').innerText()).toContain('Available for repositories on GitHub, GitLab, Azure DevOps or Bitbucket.')
    expect(await page.locator('[data-section="issues"]').count()).toBe(0)
    await page.locator('.og-remote__header', { hasText: 'origin' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Remove origin/ }).waitFor()
    expect(await page.getByRole('menuitem', { name: /Fork/ }).count()).toBe(0)
  })
})

describe('forking on GitHub', () => {
  test('forks the repository under the signed-in user, with the fork as origin and the repository before it as upstream', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      // By name only: nothing here reaches GitHub.
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
      f.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'])
      f.git(['config', 'branch.main.remote', 'origin'])
      f.git(['config', 'branch.main.merge', 'refs/heads/main'])
      // A stand-in for the CLI, which does to the remotes what gh does with `--remote`.
      const bin = f.path('bin')
      await fs.mkdir(bin, { recursive: true })
      await fs.writeFile(
        path.join(bin, 'gh'),
        [
          '#!/bin/sh',
          `echo "gh $*" >> '${f.path('gh.log')}'`,
          'case "$1 $2" in',
          '  "api user") echo ada ;;',
          '  "repo fork") git remote rename origin upstream; git remote add origin "https://github.com/ada/${3#*/}.git"; git config remote.pushDefault origin; echo "✓ Created fork ada/${3#*/}" ;;',
          '  *) exit 1 ;;',
          'esac',
          '',
        ].join('\n'),
      )
      await fs.chmod(path.join(bin, 'gh'), 0o755)
    })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const remotes = (): string[] => fixture.git(['remote', '-v']).trim().split('\n').map((line) => line.replace(/\s+/g, ' ')).filter((line) => line.includes('(fetch)'))
    expect(remotes()).toEqual(['origin https://github.com/octocat/demo.git (fetch)'])

    // Asked for from the remote's menu, after saying what it comes to.
    const origin = page.locator('.og-remote__header', { hasText: 'origin' })
    await origin.waitFor()
    await origin.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Fork on GitHub…' }).click()
    const ask = page.getByRole('dialog')
    await ask.getByText('Fork octocat/demo on GitHub?').waitFor()
    await ask.getByRole('button', { name: 'Fork' }).click()
    await page.getByText('Forked as https://github.com/ada/demo').waitFor()
    // Asked of the CLI in the repository, to make the fork and move the remotes.
    expect(await fs.readFile(fixture.path('gh.log'), 'utf8')).toContain('gh repo fork octocat/demo --remote')
    expect(remotes()).toEqual(['origin https://github.com/ada/demo.git (fetch)', 'upstream https://github.com/octocat/demo.git (fetch)'])
    // Both are listed, where the remote was.
    await page.locator('.og-remote__header', { hasText: 'upstream' }).waitFor()
    expect(await page.locator('.og-remote__header').count()).toBe(2)
  })

  test('deletes issues from the issue view and context menu via gh api graphql fallback with confirmation and list refresh', async () => {
    const fixture = await repository()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByRole('radio', { name: 'All', exact: true }).click()
    await page.getByTestId('issue-7').waitFor()
    await page.getByTestId('issue-12').waitFor()

    // Open #7 in IssueView, cancel deletion -> view stays open and #7 remains in list.
    await page.getByTestId('issue-7').click()
    await page.getByTestId('issue-view').waitFor()
    await page.getByTestId('issue-delete').click()
    const cancelDialog = page.getByRole('dialog')
    await cancelDialog.getByRole('heading', { name: 'Delete issue #7?' }).waitFor()
    expect(await cancelDialog.innerText()).toContain('Permanently delete')
    await cancelDialog.getByRole('button', { name: 'Cancel' }).click()
    await cancelDialog.waitFor({ state: 'detached' })
    expect(await page.getByTestId('issue-view').isVisible()).toBe(true)

    // Confirm deletion from IssueView -> toast, IssueView closes, and #7 is removed from the list.
    await page.getByTestId('issue-delete').click()
    const confirmDialog = page.getByRole('dialog')
    await confirmDialog.getByRole('button', { name: 'Delete issue' }).click()
    await page.getByText('Issue #7 deleted').waitFor()
    await page.getByTestId('issue-view').waitFor({ state: 'detached' })
    await page.getByTestId('issue-7').waitFor({ state: 'detached' })

    // Delete #12 from the Issues sidebar context menu -> toast and removed from the list.
    await page.getByTestId('issue-12').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete issue…' }).click()
    const menuDialog = page.getByRole('dialog')
    await menuDialog.getByRole('heading', { name: 'Delete issue #12?' }).waitFor()
    await menuDialog.getByRole('button', { name: 'Delete issue' }).click()
    await page.getByText('Issue #12 deleted').waitFor()
    await page.getByTestId('issue-12').waitFor({ state: 'detached' })

    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log).toContain('gh api graphql --input -')
  })

  test('is not offered for a remote that is not on GitHub', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      f.git(['remote', 'add', 'origin', 'https://gitlab.com/octocat/demo.git'])
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const origin = page.locator('.og-remote__header', { hasText: 'origin' })
    await origin.waitFor()
    await origin.click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Remove origin/ }).waitFor()
    expect(await page.getByRole('menuitem', { name: /Fork/ }).count()).toBe(0)
  })
})
