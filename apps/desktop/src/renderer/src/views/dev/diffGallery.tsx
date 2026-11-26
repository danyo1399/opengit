import { useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { DiffLine, DiffLineType, FileDiff, Hunk, LineSelection } from '@opengit/core'
import { DiffView } from '@renderer/components/diff/DiffView'
import type { HunkActions } from '@renderer/components/diff/diffTypes'
import { setHighlightTheme } from '@renderer/components/diff/highlight'
import { Button } from '@renderer/ui/Button'

// ---------------------------------------------------------------------------
// Fixture data
// ---------------------------------------------------------------------------

/** The hunks of a unified diff as git prints them for one text file, without the file header. */
function hunksOf(patch: string): Hunk[] {
  const hunks: Hunk[] = []
  let hunk: Hunk | undefined
  let last: DiffLine | undefined
  let remaining = 0
  let oldNumber = 0
  let newNumber = 0
  for (const raw of patch.split('\n')) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw)
    if (header) {
      oldNumber = Number(header[1])
      newNumber = Number(header[3])
      hunk = {
        oldStart: oldNumber,
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: newNumber,
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        section: header[5],
        lines: [],
      }
      hunks.push(hunk)
      remaining = hunk.oldLines + hunk.newLines
    } else if (hunk && raw.startsWith('\\')) {
      if (last) last.noNewline = true
    } else if (hunk && remaining > 0) {
      const type: DiffLineType = raw[0] === '+' ? 'insert' : raw[0] === '-' ? 'delete' : 'context'
      last = { type, text: raw.slice(1), oldLineNumber: null, newLineNumber: null, noNewline: false }
      if (type !== 'insert') last.oldLineNumber = oldNumber++
      if (type !== 'delete') last.newLineNumber = newNumber++
      if (type !== 'insert') remaining--
      if (type !== 'delete') remaining--
      hunk.lines.push(last)
    }
  }
  return hunks
}

/** A text file diff from its hunks. */
function fixture(path: string, status: FileDiff['status'], patch: string): FileDiff {
  const hunks = hunksOf(patch)
  const changes = hunks.flatMap((hunk) => hunk.lines)
  return {
    path,
    oldPath: path,
    status,
    binary: false,
    oldMode: '100644',
    newMode: '100644',
    oldSha: '3f9a1c7e5b2d4860a1d2c3b4e5f60718293a4b5c',
    newSha: '9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c',
    additions: changes.filter((line) => line.type === 'insert').length,
    deletions: changes.filter((line) => line.type === 'delete').length,
    hunks,
    isImage: false,
    truncated: false,
  }
}

const tokenStore = fixture(
  'src/renderer/src/state/tokenStore.ts',
  'modified',
  `@@ -6,7 +6,9 @@ const log = createLogger('tokenStore')
 
 /** Seconds subtracted from the expiry time before a token counts as expired. */
 const DEFAULT_LEEWAY_SECONDS = 30
-const MIN_REFRESH_DELAY_MS = 500
+const MIN_REFRESH_DELAY_MS = 250
+/** Fraction of the token lifetime after which a refresh is scheduled. */
+const REFRESH_AT = 0.8
 
 export interface TokenStoreOptions {
   /** Leeway applied when deciding whether a token has expired. */
@@ -22,6 +24,7 @@ export interface TokenStoreOptions {
  */
 export class TokenStore {
   private token: Token | null = null
+  private expired: Token | null = null
   private refreshTimer: ReturnType<typeof setTimeout> | null = null
   private readonly leewaySeconds: number
 
@@ -34,15 +37,20 @@ export class TokenStore {
 
   /** The current token, refreshed first when it has expired. */
   async get(): Promise<Token> {
-    if (!this.token || this.isExpired(this.token)) {
+    if (!this.token || this.hasExpired(this.token)) {
       await this.load()
     }
     return this.token
   }
 
-  private isExpired(token: Token): boolean {
-    const expiresAt = token.expiresAt - this.leewaySeconds
-    return this.clock.now() >= expiresAt * 1000
+  private hasExpired(token: Token): boolean {
+    const latestUse = token.expiresAt - this.leewaySeconds
+    return this.clock.now() >= latestUse * 1000
+  }
+
+  /** The latest token dropped because it had expired, or null. */
+  peekExpired(): Token | null {
+    return this.expired
   }
 
   private get clock(): Clock {
@@ -52,10 +60,18 @@ export class TokenStore {
   clear(): void {
     this.cancelRefresh()
     this.token = null
+    this.expired = null
   }
 
   private async load(): Promise<void> {
-    this.token = await this.refresh()
+    try {
+      this.token = await this.refresh()
+    } catch (error) {
+      const detail = error instanceof Error ? error.message : String(error)
+      log.warn('Token refresh failed', detail)
+      const message = 'The token could not be refreshed'
+      throw new TokenRefreshError(message, { cause: error })
+    }
     this.scheduleRefresh()
   }
 
@@ -64,12 +80,14 @@ export class TokenStore {
     const token = this.token
     if (!token) return
     const expiresAt = token.expiresAt * 1000 - this.leewaySeconds * 1000
+    const lifetime = token.expiresAt * 1000 - token.issuedAt * 1000
     const delay = expiresAt - this.clock.now()
-    this.refreshTimer = setTimeout(() => void this.load(), Math.max(delay, MIN_REFRESH_DELAY_MS))
+    this.refreshTimer = setTimeout(() => void this.load(), Math.max(delay - (1 - REFRESH_AT) * lifetime, MIN_REFRESH_DELAY_MS))
   }
 
   private cancelRefresh(): void {
-    if (this.refreshTimer !== null) clearTimeout(this.refreshTimer)
+    if (this.refreshTimer === null) return
+    clearTimeout(this.refreshTimer)
     this.refreshTimer = null
   }
-}
+}
\\ No newline at end of file
`,
)

const config = fixture(
  'tools/config.py',
  'modified',
  `@@ -1,24 +1,33 @@
 import copy
+from pathlib import Path
+
+import yaml
+
+
+DEFAULTS = {'timeout': 30, 'retries': 3, 'log': {'level': 'info'}}
 
 
 def merge_config(base, override):
-    """Merge two configuration mappings, with \`\`override\`\` winning."""
-    merged = dict(base)
+    """Merge two configuration mappings, \`\`override\`\` winning over \`\`base\`\`."""
+    merged = copy.deepcopy(base)
     for key, value in override.items():
         if key in merged and isinstance(merged[key], dict) and isinstance(value, dict):
             merged[key] = merge_config(merged[key], value)
         else:
-            merged[key] = value
+            merged[key] = copy.deepcopy(value)
     return merged
 
 
-def flatten(mapping, prefix=''):
-    """Turn nested mappings into dotted keys."""
+def flatten(mapping, prefix=""):
+    """Turn nested mappings into dotted keys, e.g. \`\`log.level\`\`."""
     flat = {}
     for key, value in mapping.items():
-        name = prefix + key
+        name = f"{prefix}{key}"
         if isinstance(value, dict):
-            flat.update(flatten(value, name + '.'))
+            flat.update(flatten(value, name + "."))
+        elif isinstance(value, list):
+            for index, item in enumerate(value):
+                flat[f"{name}[{index}]"] = item
         else:
             flat[name] = value
     return flat
@@ -26,4 +35,5 @@ def flatten(mapping, prefix=''):
 
 def read_config(path):
     text = Path(path).read_text()
-    return merge_config(DEFAULTS, yaml.safe_load(text) or {})
+    config = merge_config(DEFAULTS, yaml.safe_load(text) or {})
+    return flatten(config)`,
)

const changelog = fixture(
  'docs/CHANGELOG.md',
  'added',
  `@@ -0,0 +1,10 @@
+# Changelog
+
+All notable changes to this project are documented in this file.
+
+## [0.1.0] - 2026-11-26
+
+### Added
+
+- Commit graph with lane layout for merges and rebases
+- Side by side and inline diffs with word level highlights
`,
)

const publish = fixture(
  'scripts/legacy/publish.sh',
  'deleted',
  `@@ -1,9 +0,0 @@
-#!/bin/sh
-# Publishes the desktop build. Replaced by \`release.sh\`.
-set -e
-npm run build
-cd out && zip -r ../opengit.zip . && cd ..
-gh release create --title "opengit" opengit.zip
-rm opengit.zip`,
)

const font: FileDiff = {
  path: 'apps/desktop/assets/fonts/InterVariable.woff2',
  oldPath: 'apps/desktop/assets/fonts/InterVariable.woff2',
  status: 'modified',
  binary: true,
  oldMode: '100644',
  newMode: '100644',
  oldSha: '1c7e3b9a5d2f4860b1a2c3d4e5f60718293a4b5d',
  newSha: '4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e',
  additions: 0,
  deletions: 0,
  hunks: [],
  isImage: false,
  truncated: false,
}

const logo: FileDiff = {
  ...font,
  path: 'apps/desktop/build/icon.svg',
  oldPath: 'apps/desktop/build/icon.svg',
  oldSha: '5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b',
  newSha: '0f1e2d3c4b5a69788796a5b4c3d2e1f00a9b8c7d',
  isImage: true,
}

const release: FileDiff = {
  ...font,
  path: 'scripts/release.sh',
  oldPath: 'scripts/release.sh',
  status: 'modified',
  binary: false,
  newMode: '100755',
}

/** A diff of many small hunks: long enough to show that only the lines around the viewport are rendered. */
function longDiff(path: string, status: number): FileDiff {
  const hunks: Hunk[] = []
  for (let i = 0; i < 1500; i++) {
    const first = i * 12 + 1
    const body = [
      `/** Handles request ${i + 1} of the batch and returns the session user. */`,
      `export async function handler${i + 1}(request: Request): Promise<Response> {`,
      '  const query = parseQuery(request.url)',
      "  const user = await session.load(query.get('token'))",
      `    throw new TokenRefreshError('unknown token', { status: ${status} })`,
      '  }',
      '  return json({ user, query })',
      '}',
      '',
    ]
    const lines = body.flatMap((text, j): DiffLine[] => {
      const number = j > 4 ? first + j - 1 : first + j
      if (j !== 4) return [{ type: 'context', text, oldLineNumber: number, newLineNumber: number, noNewline: false }]
      return [
        { type: 'delete', text, oldLineNumber: number, newLineNumber: null, noNewline: false },
        { type: 'insert', text: text.replace(String(status), String(status + 1)), oldLineNumber: null, newLineNumber: number, noNewline: false },
      ]
    })
    hunks.push({ oldStart: first, oldLines: 9, newStart: first, newLines: 9, lines })
  }
  return { ...release, path, oldPath: path, newMode: '100644', additions: 1500, deletions: 1500, hunks, truncated: true }
}

const handlers = [longDiff('src/api/handlers.ts', 401), longDiff('src/api/handlers.v2.ts', 403)]

const LOGO_OLD =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='360' height='220' viewBox='0 0 360 220'><rect width='360' height='220' rx='14' fill='%2321252d'/><circle cx='180' cy='110' r='62' fill='%233d9bf5'/><circle cx='180' cy='110' r='26' fill='%2321252d'/></svg>"
const LOGO_NEW =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='360' height='220' viewBox='0 0 360 220'><rect width='360' height='220' rx='14' fill='%2321252d'/><circle cx='180' cy='110' r='62' fill='%2358c26a'/><path d='M158 112l16 16 30-34' stroke='%2321252d' stroke-width='10' fill='none' stroke-linecap='round' stroke-linejoin='round'/></svg>"

const noImage = () => Promise.resolve<string | null>(null)
const loadLogo = (blob: string) => Promise.resolve(blob === logo.oldSha ? LOGO_OLD : blob === logo.newSha ? LOGO_NEW : null)

// ---------------------------------------------------------------------------
// The gallery
// ---------------------------------------------------------------------------

interface BoxProps {
  title: string
  note?: string
  /** What the last hunk or line action of the diff was. */
  status?: string
  /** A control shown at the right of the caption. */
  control?: ReactNode
  style: CSSProperties
  children: ReactNode
}

/** A labelled frame that gives its diff a fixed height to fill. */
function Box({ title, note, status, control, style, children }: BoxProps) {
  return (
    <section style={{ display: 'flex', flex: 'none', flexDirection: 'column', minHeight: 0, padding: 12, gap: 6, ...style }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '0 4px',
          fontSize: 'var(--font-size-sm)',
          color: 'var(--text-muted)',
        }}
      >
        <span>
          <strong style={{ color: 'var(--text-strong)', fontWeight: 600 }}>{title}</strong>
          {note && <span> — {note}</span>}
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          {status && <span data-testid="gallery-action">{status}</span>}
          {control}
        </span>
      </header>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          border: '1px solid var(--border-soft)',
          borderRadius: 'var(--radius-lg)',
          overflow: 'hidden',
          background: 'var(--bg-panel)',
        }}
      >
        {children}
      </div>
    </section>
  )
}

/**
 * Development gallery for the diff view: one example per layout and state,
 * each filling a frame of a known height. Launched with OPENGIT_GALLERY=diff.
 */
export function DiffGallery() {
  const [action, setAction] = useState('Hover a hunk to see its actions')
  const [handlerFile, setHandlerFile] = useState(0)

  // The app moves the highlighter to its theme; the gallery is shown without the app around it.
  useEffect(() => {
    const root = document.documentElement
    const follow = () => void setHighlightTheme(root.dataset.theme === 'light' ? 'light' : 'dark')
    const observer = new MutationObserver(follow)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  const formatSelections = (verb: string, file: string, selections: LineSelection[]) => {
    const total = selections.reduce((sum, item) => sum + item.lines.length, 0)
    const noun = total === 1 ? 'line' : 'lines'
    if (selections.length === 1) {
      const [{ hunk, lines }] = selections
      return `${verb} ${total} ${noun} of ${file}: hunk ${hunk + 1}, lines ${lines.join(', ')}`
    }
    const detail = selections.map(({ hunk, lines }) => `hunk ${hunk + 1} (${lines.join(', ')})`).join('; ')
    return `${verb} ${total} ${noun} of ${file}: ${detail}`
  }

  const actions = (mode: HunkActions['mode'], file: string, canDiscard = mode === 'stage'): HunkActions => {
    const verb = mode === 'unstage' ? 'Unstage' : 'Stage'
    return {
      mode,
      onHunk: (hunk) => setAction(`${verb} hunk ${hunk + 1} of ${file}`),
      onLines: (selections) => setAction(formatSelections(verb, file, selections)),
      ...(canDiscard
        ? {
            onDiscardHunk: (hunk) => setAction(`Discard hunk ${hunk + 1} of ${file}`),
            onDiscardLines: (selections) => setAction(formatSelections('Discard', file, selections)),
          }
        : {}),
    }
  }

  return (
    <div
      data-testid="gallery-ready"
      style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column' }}
    >
      <Box title="Split layout" note="TypeScript, word diff on, lines can be picked" status={action} style={{ height: '100%' }}>
        <DiffView
          file={tokenStore}
          layout="split"
          wordDiff
          oldLabel="HEAD"
          newLabel="Working tree"
          hunkActions={actions('stage', 'tokenStore.ts')}
          loadImage={noImage}
        />
      </Box>
      <Box title="Inline layout" note="Python, word diff on" style={{ height: '50%' }}>
        <DiffView file={config} layout="inline" wordDiff hunkActions={actions('stage', 'config.py')} loadImage={noImage} />
      </Box>
      <Box title="Binary file" note="no text to show" style={{ height: '50%' }}>
        <DiffView file={font} layout="split" wordDiff={false} loadImage={noImage} />
      </Box>
      <div
        style={{
          height: '100%',
          flex: 'none',
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gridTemplateRows: '1fr 1fr',
          gap: 4,
          padding: '0 12px 12px',
        }}
      >
        <Box title="Image" note="old and new blob" style={{ padding: 6 }}>
          <DiffView file={logo} layout="split" wordDiff={false} oldLabel="HEAD" newLabel="Working tree" loadImage={loadLogo} />
        </Box>
        <Box title="Added file" note="every line is new" style={{ padding: 6 }}>
          <DiffView file={changelog} layout="split" wordDiff loadImage={noImage} />
        </Box>
        <Box title="Deleted file" note="inline, without word diff" style={{ padding: 6 }}>
          <DiffView file={publish} layout="inline" wordDiff={false} loadImage={noImage} />
        </Box>
        <Box title="Mode change" note="no line changes" style={{ padding: 6 }}>
          <DiffView file={release} layout="split" wordDiff loadImage={noImage} />
        </Box>
      </div>
      <Box
        title="Long diff"
        note="13,500 lines in 1,500 hunks, cut off; another file opens at its first hunk"
        control={
          <Button size="sm" data-testid="gallery-switch-file" onClick={() => setHandlerFile((file) => 1 - file)}>
            Switch file
          </Button>
        }
        style={{ height: '100%' }}
      >
        <DiffView
          file={handlers[handlerFile] ?? handlers[0]}
          layout="split"
          wordDiff
          oldLabel="HEAD"
          newLabel="Working tree"
          hunkActions={actions('unstage', handlerFile === 0 ? 'handlers.ts' : 'handlers.v2.ts')}
          loadImage={noImage}
        />
      </Box>
    </div>
  )
}
