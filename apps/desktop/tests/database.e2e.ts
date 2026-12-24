import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

const require = createRequire(import.meta.url)

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

function seedSqliteDb(filePath: string): void {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (filename: string) => { exec(sql: string): void; close(): void }
  }
  const db = new DatabaseSync(filePath)
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      total REAL NOT NULL
    );
    CREATE INDEX idx_orders_user ON orders(user_id);
    CREATE VIEW user_totals AS
      SELECT u.name, SUM(o.total) AS total
      FROM users u
      LEFT JOIN orders o ON u.id = o.user_id
      GROUP BY u.id;
    INSERT INTO users (name, role) VALUES ('Alice', 'admin'), ('Bob', 'member');
    INSERT INTO orders (user_id, total) VALUES (1, 120.5), (2, 42.0);
  `)
  db.close()
}

describe('database workbench', () => {
  test('connects to SQLite, browses/filters/edits data, runs SQL & explain, creates table, runs maintenance, and opens from File Explorer', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# DB Repo\n')
      f.commit('Initial')
    })
    const dbPath = path.join(fixture.dir, 'sample.sqlite')
    seedSqliteDb(dbPath)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    // Open Database tab from top tab bar
    await page.getByTestId('tab-database').click()
    await page.getByTestId('database-view').waitFor()

    // Create & test connection
    await page.getByTestId('db-empty-add-conn').click()
    await page.getByTestId('db-connection-dialog').waitFor()
    await page.getByTestId('db-conn-name').fill('Sample DB')
    await page.getByTestId('db-conn-path').fill(dbPath)
    await page.getByTestId('db-conn-test-btn').click()
    await expect.poll(async () => (await page.getByTestId('db-conn-test-result').textContent()) ?? '').toContain('Connection OK')
    await page.getByTestId('db-conn-save-btn').click()

    // Explorer lists tables and views
    await page.getByTestId('db-tree-table-users').waitFor()
    await page.getByTestId('db-tree-table-orders').waitFor()

    // Expand users columns
    await page.getByTestId('db-tree-table-users').locator('.og-db-tree-row__chev').click()
    await page.getByTestId('db-tree-col-users-name').waitFor()

    // Double-click users to open Table Data browser
    await page.getByTestId('db-tree-table-users').dblclick()
    await page.getByTestId('db-table-data').waitFor()
    await page.getByTestId('db-cell-0-name').waitFor()
    expect(await page.getByTestId('db-cell-0-name').textContent()).toBe('Alice')

    // Apply WHERE filter & clear
    await page.getByTestId('db-where-input').fill("name = 'Bob'")
    await page.getByTestId('db-where-apply').click()
    await expect.poll(async () => (await page.getByTestId('db-cell-0-name').textContent()) ?? '').toBe('Bob')
    await page.getByTestId('db-where-clear').click()
    await expect.poll(async () => (await page.getByTestId('db-cell-0-name').textContent()) ?? '').toBe('Alice')

    // Inline cell edit -> preview SQL -> commit -> reload
    await page.getByTestId('db-cell-0-name').dblclick()
    const editorInput = page.getByTestId('db-cell-editor-input')
    await editorInput.fill('Alicia')
    await editorInput.press('Enter')
    await page.getByTestId('db-pending-count').waitFor()
    await page.getByTestId('db-table-preview-sql').click()
    await page.getByTestId('db-sql-preview-dialog').waitFor()
    expect(await page.getByTestId('db-sql-preview-text').textContent()).toContain('Alicia')
    await page.getByTestId('db-sql-preview-commit').click()
    await expect.poll(() => page.getByTestId('db-pending-count').count()).toBe(0)
    await page.getByTestId('db-table-refresh').click()
    await expect.poll(async () => (await page.getByTestId('db-cell-0-name').textContent()) ?? '').toBe('Alicia')

    // Add row and commit
    await page.getByTestId('db-table-add-row').click()
    await page.getByTestId('db-insert-cell-0-name').dblclick()
    const insertName = page.locator('[data-testid="db-insert-cell-0-name"] input')
    await insertName.fill('Carol')
    await insertName.press('Enter')
    await page.getByTestId('db-insert-cell-0-role').dblclick()
    const insertRole = page.locator('[data-testid="db-insert-cell-0-role"] input')
    await insertRole.fill('guest')
    await insertRole.press('Enter')
    await page.getByTestId('db-table-commit').click()
    await expect.poll(async () => (await page.getByTestId('db-pager-info').textContent()) ?? '').toContain('3 row(s)')

    // Open SQL Console, run JOIN query, Explain Plan, History
    await page.getByTestId('db-new-console-btn').click()
    await page.getByTestId('db-console').waitFor()
    const sqlInput = page.locator('[data-testid="db-console-editor"] textarea')
    await sqlInput.fill('SELECT u.name, o.total FROM users u JOIN orders o ON u.id = o.user_id ORDER BY o.id;')
    await page.getByTestId('db-console-run').click()
    await page.getByTestId('db-console-grid').waitFor()
    expect(await page.getByTestId('db-console-grid').textContent()).toContain('Alicia')

    await page.getByTestId('db-console-explain').click()
    await expect.poll(async () => (await page.getByTestId('db-console-grid').textContent()) ?? '').toContain('SEARCH u USING INTEGER PRIMARY KEY')

    await page.getByTestId('db-console-history-toggle').click()
    await page.getByTestId('db-history-item').first().waitFor()

    // Open Structure & DDL
    await page.getByTestId('db-tree-table-orders').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'View Structure & DDL' }).click()
    await page.getByTestId('db-table-structure').waitFor()
    await page.getByTestId('db-struct-tab-foreign-keys').click()
    expect(await page.getByTestId('db-table-structure').textContent()).toContain('users')
    await page.getByTestId('db-struct-tab-ddl').click()
    expect(await page.getByTestId('db-table-structure').textContent()).toContain('CREATE TABLE')

    // Create Table via context menu
    await page.getByTestId('db-tree-conn-Sample DB').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Create Table…' }).click()
    await page.getByTestId('db-create-table-dialog').waitFor()
    await page.getByTestId('db-new-table-name').fill('notes')
    await page.getByTestId('db-create-table-submit').click()
    await page.getByTestId('db-tree-table-notes').waitFor()

    // Maintenance tab: Integrity Check & Vacuum
    await page.getByTestId('db-tree-conn-Sample DB').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Maintenance & Info' }).click()
    await page.getByTestId('db-maintenance-stats').waitFor()
    await page.getByTestId('db-maint-integrity-check').click()
    await expect.poll(async () => (await page.getByTestId('db-maintenance-log').textContent()) ?? '').toContain('integrity-check')
    await page.getByTestId('db-maint-vacuum').click()
    await expect.poll(async () => (await page.getByTestId('db-maintenance-log').textContent()) ?? '').toContain('vacuum')

    // File Explorer integration: right-click sample.sqlite -> Open in Database
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    const fileRow = page.getByTestId('file-explorer-panel').getByText('sample.sqlite', { exact: true })
    await fileRow.waitFor()
    await fileRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in Database' }).click()
    await page.getByTestId('database-view').waitFor()

    // Close the Database tab via its close button: removes the tab, returns to repo, and disconnects cleanly.
    const dbTab = page.locator('[data-tab-id="database"]')
    await dbTab.waitFor()
    await page.getByRole('button', { name: 'Close Database' }).click()
    await expect.poll(() => dbTab.count()).toBe(0)
    await page.getByTestId('repo-view').waitFor()

    // Reopen from tab bar button, verify connection is collapsed/disconnected and reconnects cleanly, then close via context menu.
    await page.getByTestId('tab-database').click()
    await page.getByTestId('database-view').waitFor()
    await dbTab.waitFor()
    await expect.poll(() => page.getByTestId('db-tree-table-users').count()).toBe(0)
    await page.getByTestId('db-tree-conn-Sample DB').locator('.og-db-tree-row__chev').click()
    await page.getByTestId('db-tree-table-users').waitFor()
    await dbTab.click({ button: 'right' })
    await page.getByRole('menuitem', { name: /^Close/ }).click()
    await expect.poll(() => dbTab.count()).toBe(0)
    await page.getByTestId('repo-view').waitFor()

    // Reopen and close via Mod+W.
    await page.getByTestId('tab-database').click()
    await page.getByTestId('database-view').waitFor()
    await dbTab.waitFor()
    await page.keyboard.press('ControlOrMeta+w')
    await expect.poll(() => dbTab.count()).toBe(0)
    await page.getByTestId('repo-view').waitFor()

    // Reopen and close via middle-click.
    await page.getByTestId('tab-database').click()
    await page.getByTestId('database-view').waitFor()
    await dbTab.waitFor()
    await dbTab.click({ button: 'middle' })
    await expect.poll(() => dbTab.count()).toBe(0)
    await page.getByTestId('repo-view').waitFor()
  })

  test('opens Database from the welcome screen and returns to welcome when closed', async () => {
    app = await launchApp()
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()

    const dbTab = page.locator('[data-tab-id="database"]')
    expect(await dbTab.count()).toBe(0)

    await page.getByTestId('welcome-database').click()
    await page.getByTestId('database-view').waitFor()
    await dbTab.waitFor()

    await page.getByRole('button', { name: 'Close Database' }).click()
    await expect.poll(() => dbTab.count()).toBe(0)
    await page.getByTestId('welcome-view').waitFor()
  })
})
