import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build as viteBuild, defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { SW_STATIC_SHELL_PATHS } from './src/remote-web/src/swPolicy.ts'

const outDir = process.env.OPENGIT_REMOTE_WEB_OUT_DIR
  ? resolve(process.env.OPENGIT_REMOTE_WEB_OUT_DIR)
  : resolve(import.meta.dirname, 'out/remote-web')

/**
 * Compile `src/remote-web/src/sw.ts` into a self-contained root `/sw.js` with
 * a deterministic build hash and precache list covering only the static app
 * shell and hashed `/assets/*` files.
 */
function remoteWebServiceWorker(): Plugin {
  let resolvedOutDir = outDir
  const builtAssetPaths = new Set<string>()

  return {
    name: 'opengit:remote-web-sw',
    apply: 'build',
    configResolved(config) {
      resolvedOutDir = resolve(config.root, config.build.outDir)
    },
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (fileName.startsWith('assets/')) {
          builtAssetPaths.add(`/${fileName}`)
        }
      }
    },
    async closeBundle() {
      const sortedAssets = [...builtAssetPaths].sort()
      const precacheUrls = [...SW_STATIC_SHELL_PATHS, ...sortedAssets]

      const hash = createHash('sha256')
      hash.update(JSON.stringify(precacheUrls))
      for (const rel of ['index.html', 'manifest.webmanifest']) {
        const full = join(resolvedOutDir, rel)
        if (existsSync(full)) {
          hash.update(readFileSync(full))
        }
      }
      const cacheVersion = hash.digest('hex').slice(0, 12)

      await viteBuild({
        configFile: false,
        logLevel: 'warn',
        define: {
          __OPENGIT_SW_CACHE_VERSION__: JSON.stringify(cacheVersion),
          __OPENGIT_SW_PRECACHE_URLS__: JSON.stringify(precacheUrls),
        },
        build: {
          outDir: resolvedOutDir,
          emptyOutDir: false,
          copyPublicDir: false,
          sourcemap: false,
          lib: {
            entry: resolve(import.meta.dirname, 'src/remote-web/src/sw.ts'),
            formats: ['iife'],
            name: 'OpenGitRemoteSW',
            fileName: () => 'sw.js',
          },
        },
      })
    },
  }
}

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/remote-web'),
  base: '/',
  plugins: [react(), remoteWebServiceWorker()],
  resolve: {
    alias: {
      '@shared': resolve(import.meta.dirname, 'src/shared'),
      '@renderer': resolve(import.meta.dirname, 'src/renderer/src'),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
  },
})
