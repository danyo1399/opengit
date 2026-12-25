import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const outDir = process.env.OPENGIT_REMOTE_WEB_OUT_DIR
  ? resolve(process.env.OPENGIT_REMOTE_WEB_OUT_DIR)
  : resolve(import.meta.dirname, 'out/remote-web')

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/remote-web'),
  base: '/',
  plugins: [react()],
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
