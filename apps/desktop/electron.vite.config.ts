import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { build as viteBuild, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { buildIdentity } from './build/buildIdentity'

/**
 * node-pty, which the built-in terminal needs, is native code: it cannot be
 * bundled, and the package as published holds tens of megabytes of binaries for
 * every platform. Copy only what runs to `out/node_modules/node-pty`, where
 * Node looks for it next to the main bundle.
 */
function nodePty(): Plugin {
  let outDir = ''
  return {
    name: 'opengit:node-pty',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      const from = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))
      const to = join(outDir, '..', 'node_modules', 'node-pty')
      rmSync(to, { recursive: true, force: true })
      mkdirSync(to, { recursive: true })
      for (const name of ['package.json', 'LICENSE']) copyFileSync(join(from, name), join(to, name))
      const code = (file: string) => statSync(file).isDirectory() || (file.endsWith('.js') && !file.endsWith('.test.js'))
      cpSync(join(from, 'lib'), join(to, 'lib'), { recursive: true, filter: code })
      // The native module: a prebuilt binary, or else the one compiled when the package was installed.
      const prebuilt = join(from, 'prebuilds', `${process.platform}-${process.arch}`)
      if (existsSync(prebuilt)) {
        cpSync(prebuilt, join(to, 'prebuilds', `${process.platform}-${process.arch}`), { recursive: true })
      } else {
        const native = (file: string) => statSync(file).isDirectory() || file.endsWith('.node') || file.endsWith('spawn-helper')
        cpSync(join(from, 'build/Release'), join(to, 'build/Release'), { recursive: true, filter: native })
      }
    },
  }
}

/**
 * Packages that cannot be bundled (such as the pi SDK, which resolves assets and
 * extensions relative to its package folder, and electron-updater, which loads
 * platform updaters dynamically via CommonJS). Copy them to `out/node_modules`,
 * with every package they need to run, laid out as Node looks for them: each
 * package at the top, unless another version of it is there already, in which
 * case it goes in the `node_modules` of the package that needs it.
 *
 * A single `placed` map is shared across all root packages so shared transitive
 * dependencies (e.g. `semver`, `debug`) are deduplicated cleanly without
 * clobbering each other.
 *
 * Left out: source maps and type declarations, pi's own prebundled command line,
 * and the native code of other platforms.
 */
function runtimePackages(names: readonly string[]): Plugin {
  let outDir = ''
  return {
    name: 'opengit:runtime-packages',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      const top = join(outDir, '..', 'node_modules')
      const readPackage = (dir: string): { name: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } =>
        JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      // Where a package is installed, found as Node finds it: in `node_modules` beside it or above it.
      const locate = (from: string, dependency: string): string | null => {
        for (let dir = from; ; dir = dirname(dir)) {
          const candidate = join(dir, 'node_modules', dependency)
          if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
          if (dirname(dir) === dir) return null
        }
      }
      // What is placed where in the copy, by the folder it is placed in: the installed folder it is a copy of.
      const placed = new Map<string, string>()
      // Where Node, resolving `dependency` from the package placed at `at`, would find it in the copy.
      const found = (at: string, dependency: string): string | null => {
        for (let dir = at; dir.startsWith(top) && dir !== dirname(top); dir = dirname(dir)) {
          const candidate = dir === top ? join(top, dependency) : join(dir, 'node_modules', dependency)
          if (placed.has(candidate)) return candidate
          if (dir === top) break
        }
        return null
      }
      const platform = `${process.platform}-${process.arch}`
      const wanted = (file: string) => {
        if (/\.(map|d\.ts|d\.mts|d\.cts)$/.test(file)) return false
        if (/[\\/]pi-coding-agent[\\/]dist[\\/]bundle$/.test(file)) return false
        const prebuild = /[\\/]prebuilds[\\/]([^\\/]+)$/.exec(file)
        if (prebuild && !prebuild[1].startsWith(platform)) return false
        const native = /[\\/]pi-tui[\\/]native[\\/]([^\\/]+)$/.exec(file)
        return !native || native[1] === process.platform
      }

      // Breadth first across all roots, so that the packages needed nearest the top get the places at the top.
      const queue: { installed: string; at: string }[] = []
      for (const name of names) {
        // Found by its folder: a package's `exports` can keep its package.json from `require.resolve`.
        const root = locate(import.meta.dirname, name)
        if (!root) throw new Error(`${name} is not installed`)
        queue.push({ installed: root, at: join(top, name) })
      }
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { installed, at } = next
        if (placed.has(at)) continue
        placed.set(at, installed)
        // Only what this copy places is cleared: node-pty is copied into the same folder at the same time.
        rmSync(at, { recursive: true, force: true })
        cpSync(installed, at, { recursive: true, dereference: true, filter: (file) => !/[\\/]node_modules$/.test(file) && wanted(file) })
        const pkg = readPackage(installed)
        const required = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})]
        for (const dependency of required) {
          const source = locate(installed, dependency)
          // An optional dependency for another platform is not installed.
          if (!source) continue
          const existing = found(at, dependency)
          if (existing && placed.get(existing) === source) continue
          const pending = queue.find((item) => item.at === join(top, dependency))
          const atTop = !existing && (!pending || pending.installed === source)
          queue.push({ installed: source, at: atTop ? join(top, dependency) : join(at, 'node_modules', dependency) })
        }
      }
    },
  }
}

function remoteWebBundle(): Plugin {
  let outDir = ''
  return {
    name: 'opengit:remote-web',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      const targetOutDir = join(outDir, '..', 'remote-web')
      await viteBuild({
        configFile: resolve(import.meta.dirname, 'vite.remote-web.config.ts'),
        logLevel: 'warn',
        build: {
          outDir: targetOutDir,
          emptyOutDir: true,
        },
      })
    },
  }
}

function alias(): { alias: Record<string, string> } {
  return {
    alias: {
      '@renderer': resolve(import.meta.dirname, 'src/renderer/src'),
      '@shared': resolve(import.meta.dirname, 'src/shared'),
    },
  }
}

const appName = process.env.OPENGIT_APP_NAME?.trim() || 'opengit'
const appId = process.env.OPENGIT_APP_ID?.trim() || 'ai.opengit.desktop'
const localBuild = process.env.OPENGIT_LOCAL_BUILD === '1' ? '1' : ''

export default defineConfig(() => ({
  main: {
    // The core is TypeScript source, so it must be bundled rather than externalized.
    plugins: [externalizeDepsPlugin({ exclude: ['@opengit/core'] }), runtimePackages(['@earendil-works/pi-coding-agent', 'electron-updater', 'prettier', 'quickjs-wasi']), nodePty()],
    // Which commit the app was built from, shown next to the version unless the commit is tagged.
    define: {
      'process.env.OPENGIT_GIT_BUILD': JSON.stringify(buildIdentity({ root: resolve(import.meta.dirname, '../..') })),
      'process.env.OPENGIT_APP_NAME': JSON.stringify(appName),
      'process.env.OPENGIT_APP_ID': JSON.stringify(appId),
      'process.env.OPENGIT_LOCAL_BUILD': JSON.stringify(localBuild),
    },
    resolve: alias(),
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: alias(),
    build: {
      // A sandboxed preload script must be CommonJS even though the package is ESM.
      rollupOptions: { output: { format: 'cjs' as const, entryFileNames: '[name].js' } },
    },
  },
  renderer: {
    plugins: [react(), remoteWebBundle()],
    resolve: alias(),
  },
}))
