import { mkdtempSync, promises as fs, rmSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLiveServerApi, injectLiveReloadScript, mimeTypeForPath } from '../src/main/liveServer'

const tempDirs: string[] = []
const controllers: Array<{ stopAll: () => Promise<void>; shutdown: () => void }> = []
const extraServers: http.Server[] = []

function makeTempDir(prefix = 'opengit-live-server-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function rawRequest(
  port: number,
  requestPath: string,
  method = 'GET',
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

afterEach(async () => {
  await Promise.all(controllers.splice(0).map((controller) => controller.stopAll()))
  await Promise.all(
    extraServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.()
          server.close(() => resolve())
        }),
    ),
  )
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('liveServer helpers', () => {
  it('maps standard web extensions to MIME types', () => {
    expect(mimeTypeForPath('index.html')).toBe('text/html; charset=utf-8')
    expect(mimeTypeForPath('STYLE.CSS')).toBe('text/css; charset=utf-8')
    expect(mimeTypeForPath('app.mjs')).toBe('text/javascript; charset=utf-8')
    expect(mimeTypeForPath('manifest.webmanifest')).toBe('application/manifest+json; charset=utf-8')
    expect(mimeTypeForPath('logo.svg')).toBe('image/svg+xml')
    expect(mimeTypeForPath('module.wasm')).toBe('application/wasm')
    expect(mimeTypeForPath('archive.bin')).toBe('application/octet-stream')
  })

  it('injects SSE live reload script before closing body, closing html, or at end', () => {
    const withBody = injectLiveReloadScript('<html><body><h1>Hi</h1></body></html>')
    expect(withBody).toContain('/__opengit_live_reload')
    expect(withBody.indexOf('/__opengit_live_reload')).toBeLessThan(withBody.indexOf('</body>'))

    const withHtmlOnly = injectLiveReloadScript('<html><h1>Hi</h1></html>')
    expect(withHtmlOnly).toContain('/__opengit_live_reload')
    expect(withHtmlOnly.indexOf('/__opengit_live_reload')).toBeLessThan(withHtmlOnly.indexOf('</html>'))

    const fragment = injectLiveReloadScript('<h1>Fragment</h1>')
    expect(fragment).toContain('/__opengit_live_reload')
  })
})

describe('createLiveServerApi', () => {
  it('serves static files, MIME types, HEAD requests, 405 on POST, index.html, and directory listings', async () => {
    const root = makeTempDir()
    await fs.mkdir(path.join(root, '.git'), { recursive: true })
    await fs.writeFile(path.join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
    await fs.writeFile(path.join(root, 'index.html'), '<html><body><h1>Root</h1></body></html>')
    await fs.writeFile(path.join(root, 'styles.css'), 'h1 { color: red; }\n')
    await fs.writeFile(path.join(root, 'app.js'), 'console.log("ok")\n')
    await fs.mkdir(path.join(root, 'sub'))
    await fs.writeFile(path.join(root, 'sub', 'page.htm'), '<html><body>Sub</body></html>')
    await fs.mkdir(path.join(root, 'auto'))
    await fs.writeFile(path.join(root, 'auto', 'index.htm'), '<html><body>Auto HTM</body></html>')

    const controller = createLiveServerApi()
    controllers.push(controller)
    const info = await controller.api.start(root)
    expect(info.host).toBe('127.0.0.1')
    expect(info.url).toBe(`http://127.0.0.1:${info.port}`)

    const rootRes = await rawRequest(info.port, '/')
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers['content-type']).toContain('text/html')
    expect(rootRes.headers['cache-control']).toBe('no-store')
    expect(rootRes.body).toContain('<h1>Root</h1>')
    expect(rootRes.body).toContain('/__opengit_live_reload')

    const cssRes = await rawRequest(info.port, '/styles.css')
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(cssRes.body).toContain('color: red')

    const jsHead = await rawRequest(info.port, '/app.js', 'HEAD')
    expect(jsHead.status).toBe(200)
    expect(jsHead.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(jsHead.body).toBe('')

    const postRes = await rawRequest(info.port, '/index.html', 'POST')
    expect(postRes.status).toBe(405)

    // Directory without trailing slash redirects to trailing slash; with trailing slash serves index.htm or listing.
    const redirectRes = await rawRequest(info.port, '/auto')
    expect(redirectRes.status).toBe(302)
    expect(redirectRes.headers.location).toBe('/auto/')

    const autoIndex = await rawRequest(info.port, '/auto/')
    expect(autoIndex.status).toBe(200)
    expect(autoIndex.body).toContain('Auto HTM')

    const listingRes = await rawRequest(info.port, '/sub/')
    expect(listingRes.status).toBe(200)
    expect(listingRes.body).toContain('Index of /sub/')
    expect(listingRes.body).toContain('page.htm')
    expect(listingRes.body).not.toContain('.git')
  })

  it('blocks .git access, traversal, malformed URIs, and symlink escapes', async () => {
    const root = makeTempDir()
    const outsideDir = makeTempDir('opengit-outside-')
    await fs.mkdir(path.join(root, '.git'), { recursive: true })
    await fs.writeFile(path.join(root, '.git', 'config'), 'secret-git-config')
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'outside-secret')
    await fs.writeFile(path.join(root, 'ok.txt'), 'ok')
    await fs.symlink(path.join(outsideDir, 'secret.txt'), path.join(root, 'escape-link.txt'))
    await fs.symlink(path.join(root, '.git', 'config'), path.join(root, 'git-link.txt'))

    const controller = createLiveServerApi()
    controllers.push(controller)
    const info = await controller.api.start(root)

    expect((await rawRequest(info.port, '/ok.txt')).status).toBe(200)
    expect((await rawRequest(info.port, '/.git')).status).toBe(403)
    expect((await rawRequest(info.port, '/.git/config')).status).toBe(403)
    expect((await rawRequest(info.port, '/%2e%67%69%74/config')).status).toBe(403)
    expect((await rawRequest(info.port, '/../outside.txt')).status).toBe(403)
    expect((await rawRequest(info.port, '/sub/../../outside.txt')).status).toBe(403)
    expect((await rawRequest(info.port, '/%2e%2e/outside.txt')).status).toBe(403)
    expect((await rawRequest(info.port, '/escape-link.txt')).status).toBe(403)
    expect((await rawRequest(info.port, '/git-link.txt')).status).toBe(403)
    expect((await rawRequest(info.port, '/bad%E0%A4%Apath')).status).toBe(400)
    expect((await rawRequest(info.port, '/null%00byte')).status).toBe(400)
    expect((await rawRequest(info.port, '/missing.txt')).status).toBe(404)
  })

  it('supports preview-only vs Live Server lifecycle, upgrade, port fallback, and SSE teardown', async () => {
    const root = makeTempDir()
    await fs.writeFile(path.join(root, 'index.html'), '<html><body>Hello</body></html>')

    // Occupy an arbitrary port on 127.0.0.1 to force fallback to preferredPort + 1.
    const blocker = http.createServer((_req, res) => res.end('busy'))
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    extraServers.push(blocker)
    const occupiedPort = (blocker.address() as { port: number }).port

    const onChange = vi.fn()
    const controller = createLiveServerApi({ onChange, preferredPort: occupiedPort, debounceMs: 30 })
    controllers.push(controller)

    // Preview-only mode serves HTML without injecting live reload script and does not emit liveServer:changed.
    const preview = await controller.api.acquirePreview(root)
    expect(onChange).not.toHaveBeenCalled()
    expect(await controller.api.status()).toEqual([])
    const previewHtml = await rawRequest(preview.port, '/index.html')
    expect(previewHtml.status).toBe(200)
    expect(previewHtml.body).not.toContain('/__opengit_live_reload')
    expect((await rawRequest(preview.port, '/__opengit_live_reload')).status).toBe(404)

    // Upgrading preview server to Live Server emits onChange and enables SSE script injection.
    const upgraded = await controller.api.start(root)
    expect(upgraded.port).toBe(preview.port)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect((await controller.api.status(root)).length).toBe(1)

    // Releasing the preview ref must NOT stop an active Live Server.
    await controller.api.releasePreview(root)
    expect((await controller.api.status(root)).length).toBe(1)

    const liveHtml = await rawRequest(upgraded.port, '/index.html')
    expect(liveHtml.body).toContain('/__opengit_live_reload')

    // Stop Live Server, then test port fallback on a fresh start().
    await controller.api.stop(root)
    expect((await controller.api.status()).length).toBe(0)

    const fallback = await controller.api.start(root)
    expect(fallback.port).toBe(occupiedPort + 1)

    // Connect an SSE client and verify disk change pushes `event: reload` and stop() closes cleanly without hanging.
    const sseEvents: string[] = []
    const sseConnected = new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: fallback.port, path: '/__opengit_live_reload' }, (res) => {
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          sseEvents.push(chunk)
          if (chunk.includes(': connected')) resolve()
        })
      })
      req.on('error', () => undefined)
      setTimeout(() => reject(new Error('SSE did not connect')), 3000)
    })
    await sseConnected

    // Writing to .git or node_modules should be ignored, while styles.css triggers cssOnly reload.
    // On macOS, FSEvents can coalesce delayed temp-dir creation events into the first reload batch,
    // so retry the CSS write until a clean cssOnly reload arrives.
    await fs.mkdir(path.join(root, '.git'), { recursive: true })
    await fs.writeFile(path.join(root, '.git', 'index'), 'ignored')
    let cssAttempt = 0
    await expect
      .poll(
        async () => {
          cssAttempt += 1
          await fs.writeFile(path.join(root, 'styles.css'), `body { color: blue; /* ${cssAttempt} */ }\n`)
          await new Promise((resolve) => setTimeout(resolve, 120))
          return sseEvents.join('')
        },
        { timeout: 5_000, interval: 100 },
      )
      .toContain('"cssOnly":true')
    expect(sseEvents.join('')).not.toContain('.git')

    // Stopping with an active SSE client completes quickly and frees the port.
    await controller.api.stop(root)
    await expect(rawRequest(fallback.port, '/index.html')).rejects.toThrow()

    // Preview-only acquire + release tears down server automatically.
    const preview2 = await controller.api.acquirePreview(root)
    await controller.api.releasePreview(root)
    await expect(rawRequest(preview2.port, '/index.html')).rejects.toThrow()
  })

  it('binds an ephemeral port by default without scanning 5500 and keeps preview servers ephemeral', async () => {
    const root = makeTempDir()
    await fs.writeFile(path.join(root, 'index.html'), '<html><body>Default</body></html>')

    const listenSpy = vi.spyOn(http.Server.prototype, 'listen')
    try {
      const controller = createLiveServerApi()
      controllers.push(controller)
      const info = await controller.api.start(root)
      expect(info.port).toBeGreaterThan(0)
      expect(info.url).toBe(`http://127.0.0.1:${info.port}`)
      const defaultPorts = listenSpy.mock.calls.map((call) => call[0])
      expect(defaultPorts).toEqual([0])
      expect(defaultPorts).not.toContain(5500)

      // Preview servers must still bind an ephemeral port even when a preferred port is configured.
      listenSpy.mockClear()
      const preferredController = createLiveServerApi({ preferredPort: 5500 })
      controllers.push(preferredController)
      const preview = await preferredController.api.acquirePreview(root)
      expect(preview.port).toBeGreaterThan(0)
      expect(listenSpy.mock.calls.map((call) => call[0])).toEqual([0])
    } finally {
      listenSpy.mockRestore()
    }
  })

  it('falls back to an ephemeral port when preferred-port attempts are exhausted or invalid', async () => {
    const root = makeTempDir()
    await fs.writeFile(path.join(root, 'index.html'), '<html><body>Fallback</body></html>')

    const blocker = http.createServer((_req, res) => res.end('busy'))
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    extraServers.push(blocker)
    const occupiedPort = (blocker.address() as { port: number }).port

    const listenSpy = vi.spyOn(http.Server.prototype, 'listen')
    try {
      const exhausted = createLiveServerApi({ preferredPort: occupiedPort, maxPortAttempts: 1 })
      controllers.push(exhausted)
      const info = await exhausted.api.start(root)
      expect(info.port).toBeGreaterThan(0)
      expect(info.port).not.toBe(occupiedPort)
      expect(listenSpy.mock.calls.map((call) => call[0])).toEqual([occupiedPort, 0])
      await exhausted.api.stop(root)

      for (const invalidPort of [0, -1, 65536, 5500.5, Number.NaN]) {
        listenSpy.mockClear()
        const invalidController = createLiveServerApi({ preferredPort: invalidPort })
        controllers.push(invalidController)
        const started = await invalidController.api.start(root)
        expect(started.port).toBeGreaterThan(0)
        expect(listenSpy.mock.calls.map((call) => call[0])).toEqual([0])
        await invalidController.api.stop(root)
      }
    } finally {
      listenSpy.mockRestore()
    }
  })

  it('applies setPreferredPort to subsequent starts without restarting running servers', async () => {
    const root1 = makeTempDir('opengit-live-1-')
    const root2 = makeTempDir('opengit-live-2-')
    await fs.writeFile(path.join(root1, 'index.html'), '<html><body>One</body></html>')
    await fs.writeFile(path.join(root2, 'index.html'), '<html><body>Two</body></html>')

    const listenSpy = vi.spyOn(http.Server.prototype, 'listen')
    try {
      const controller = createLiveServerApi()
      controllers.push(controller)

      const first = await controller.api.start(root1)
      expect(listenSpy.mock.calls.map((call) => call[0])).toEqual([0])

      // Enabling a preferred port (pointing at the already-running server's port) leaves it running on its existing port.
      controller.setPreferredPort(first.port)
      expect((await controller.api.status(root1))[0]?.port).toBe(first.port)

      // The next fresh start probes sequentially starting at the updated preferred port (skipping busy ports).
      listenSpy.mockClear()
      const second = await controller.api.start(root2)
      const attempted = listenSpy.mock.calls.map((call) => call[0] as number)
      expect(attempted[0]).toBe(first.port)
      expect(second.port).toBeGreaterThan(0)
      expect(second.port).not.toBe(first.port)
      if (attempted.at(-1) !== 0) {
        expect(attempted).toEqual(Array.from({ length: attempted.length }, (_, i) => first.port + i))
        expect(second.port).toBe(attempted.at(-1))
      }

      // Clearing the preferred port returns subsequent fresh starts to ephemeral binding.
      await controller.api.stop(root2)
      controller.setPreferredPort(undefined)
      listenSpy.mockClear()
      const third = await controller.api.start(root2)
      expect(third.port).toBeGreaterThan(0)
      expect(listenSpy.mock.calls.map((call) => call[0])).toEqual([0])
    } finally {
      listenSpy.mockRestore()
    }
  })

  it('runs multiple concurrent instances per repository rooted at arbitrary folders with selective and repo-wide stop', async () => {
    const repo = makeTempDir('opengit-live-multi-')
    await fs.writeFile(path.join(repo, 'index.html'), '<html><body>Repo Root</body></html>')
    await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
    await fs.writeFile(path.join(repo, 'dist', 'index.html'), '<html><body>Dist Site</body></html>')
    await fs.mkdir(path.join(repo, 'docs'), { recursive: true })
    await fs.writeFile(path.join(repo, 'docs', 'index.html'), '<html><body>Docs Site</body></html>')

    const blocker = http.createServer((_req, res) => res.end('busy'))
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    extraServers.push(blocker)
    const occupiedPort = (blocker.address() as { port: number }).port

    const controller = createLiveServerApi({ preferredPort: occupiedPort, debounceMs: 30 })
    controllers.push(controller)

    const rootInfo = await controller.api.start(repo)
    const distInfo = await controller.api.start(repo, 'dist/')
    const docsInfo = await controller.api.start(repo, './docs')

    expect(rootInfo.root).toBe('')
    expect(distInfo.root).toBe('dist')
    expect(docsInfo.root).toBe('docs')
    expect(new Set([rootInfo.port, distInfo.port, docsInfo.port]).size).toBe(3)

    // Repeated start with equivalent path forms reuses the existing instance.
    const distReused = await controller.api.start(repo, 'dist')
    expect(distReused.port).toBe(distInfo.port)

    const allForRepo = await controller.api.status(repo)
    expect(allForRepo.map((s) => s.root)).toEqual(['', 'dist', 'docs'])
    expect((await controller.api.status(repo, 'dist')).map((s) => s.port)).toEqual([distInfo.port])

    // Each server serves its own document root.
    expect((await rawRequest(rootInfo.port, '/')).body).toContain('Repo Root')
    expect((await rawRequest(distInfo.port, '/')).body).toContain('Dist Site')
    expect((await rawRequest(docsInfo.port, '/')).body).toContain('Docs Site')

    // Stopping a single subfolder leaves sibling instances running.
    await controller.api.stop(repo, 'dist')
    expect((await controller.api.status(repo)).map((s) => s.root)).toEqual(['', 'docs'])
    await expect(rawRequest(distInfo.port, '/')).rejects.toThrow()
    expect((await rawRequest(docsInfo.port, '/')).status).toBe(200)
    expect((await rawRequest(rootInfo.port, '/')).status).toBe(200)

    // Stopping without a root stops every remaining instance for the repository.
    await controller.api.stop(repo)
    expect(await controller.api.status(repo)).toEqual([])
    await expect(rawRequest(docsInfo.port, '/')).rejects.toThrow()
    await expect(rawRequest(rootInfo.port, '/')).rejects.toThrow()
  })

  it('enforces subfolder root containment, rejects invalid/missing roots, and isolates preview lifecycle', async () => {
    const repo = makeTempDir('opengit-live-contain-')
    const outsideDir = makeTempDir('opengit-live-outside-')
    await fs.writeFile(path.join(repo, 'secret-in-repo.txt'), 'repo-secret')
    await fs.writeFile(path.join(outsideDir, 'outside.txt'), 'outside')
    await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
    await fs.writeFile(path.join(repo, 'dist', 'ok.txt'), 'dist-ok')
    await fs.symlink(path.join(repo, 'secret-in-repo.txt'), path.join(repo, 'dist', 'escape-to-repo.txt'))
    await fs.symlink(outsideDir, path.join(repo, 'external-link'))

    const controller = createLiveServerApi()
    controllers.push(controller)

    // Missing folder, file path, traversal, .git, and external symlink root all fail fast.
    await expect(controller.api.start(repo, 'does-not-exist')).rejects.toThrow(/does not exist/i)
    await expect(controller.api.start(repo, 'secret-in-repo.txt')).rejects.toThrow(/does not exist/i)
    await expect(controller.api.start(repo, '../escape')).rejects.toThrow(/invalid/i)
    await expect(controller.api.start(repo, '.git')).rejects.toThrow(/invalid/i)
    await expect(controller.api.start(repo, 'external-link')).rejects.toThrow(/outside/i)
    expect(await controller.api.status(repo)).toEqual([])

    // Subfolder server blocks traversal and symlinks pointing outside the subfolder (even into the same repo).
    const distInfo = await controller.api.start(repo, 'dist')
    expect((await rawRequest(distInfo.port, '/ok.txt')).status).toBe(200)
    expect((await rawRequest(distInfo.port, '/../secret-in-repo.txt')).status).toBe(403)
    expect((await rawRequest(distInfo.port, '/escape-to-repo.txt')).status).toBe(403)

    // Preview server uses repo root "" independently of running subfolder servers.
    const preview = await controller.api.acquirePreview(repo)
    expect(preview.root).toBe('')
    expect(preview.port).not.toBe(distInfo.port)
    await controller.api.releasePreview(repo)
    expect((await controller.api.status(repo)).map((s) => s.root)).toEqual(['dist'])
  })

  it('scopes file watcher to the instance root and keeps running instances alive across root deletion and recreation', async () => {
    const repo = makeTempDir('opengit-live-watch-')
    const outsideDir = makeTempDir('opengit-live-swap-')
    await fs.writeFile(path.join(outsideDir, 'evil.txt'), 'evil')
    await fs.writeFile(path.join(repo, 'outside.css'), 'body { color: black; }\n')
    await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
    await fs.writeFile(path.join(repo, 'dist', 'index.html'), '<html><body>v1</body></html>')

    const controller = createLiveServerApi({ debounceMs: 30, watchRecoveryMs: 40 })
    controllers.push(controller)

    const distInfo = await controller.api.start(repo, 'dist')

    const sseEvents: string[] = []
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: distInfo.port, path: '/__opengit_live_reload' }, (res) => {
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          sseEvents.push(chunk)
          if (chunk.includes(': connected')) resolve()
        })
      })
      req.on('error', () => undefined)
      setTimeout(() => reject(new Error('SSE did not connect')), 3000)
    })

    // Editing a file outside dist/ must NOT trigger reload events on the dist/ instance.
    await new Promise((resolve) => setTimeout(resolve, 80))
    sseEvents.length = 0
    await fs.writeFile(path.join(repo, 'outside.css'), 'body { color: green; }\n')
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(sseEvents.join('')).not.toContain('event: reload')

    // Editing inside dist/ triggers reload.
    await expect
      .poll(
        async () => {
          await fs.writeFile(path.join(repo, 'dist', 'app.css'), `body { color: red; /* ${Date.now()} */ }\n`)
          await new Promise((resolve) => setTimeout(resolve, 100))
          return sseEvents.join('')
        },
        { timeout: 5_000, interval: 100 },
      )
      .toContain('event: reload')

    // Deleting dist/ (clean build) keeps the server alive and serves 404 until dist/ returns.
    rmSync(path.join(repo, 'dist'), { recursive: true, force: true })
    expect((await controller.api.status(repo, 'dist'))[0]?.port).toBe(distInfo.port)
    expect((await rawRequest(distInfo.port, '/index.html')).status).toBe(404)
    expect((await rawRequest(distInfo.port, '/')).status).toBe(404)

    // Replacing deleted dist/ with a symlink pointing outside the repo is blocked with 403.
    await fs.symlink(outsideDir, path.join(repo, 'dist'))
    expect((await rawRequest(distInfo.port, '/evil.txt')).status).toBe(403)
    await fs.unlink(path.join(repo, 'dist'))

    // Recreating dist/ resumes serving 200 and live reload notifications.
    sseEvents.length = 0
    await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
    await fs.writeFile(path.join(repo, 'dist', 'index.html'), '<html><body>v2</body></html>')
    const recovered = await rawRequest(distInfo.port, '/')
    expect(recovered.status).toBe(200)
    expect(recovered.body).toContain('v2')

    // Subsequent edits inside the recreated dist/ still trigger SSE reloads.
    await expect
      .poll(
        async () => {
          await fs.writeFile(path.join(repo, 'dist', 'style2.css'), `h1 { color: purple; /* ${Date.now()} */ }\n`)
          await new Promise((resolve) => setTimeout(resolve, 100))
          return sseEvents.join('')
        },
        { timeout: 5_000, interval: 100 },
      )
      .toContain('event: reload')
  })
})
