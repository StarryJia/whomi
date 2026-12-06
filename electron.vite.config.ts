import { defineConfig, externalizeDepsPlugin, type UserConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { desktopBuildId, strippedSourceMaps } from './scripts/desktop-build'

const root = resolve('.')
const output = { sourcemapExcludeSources: true }

// electron-vite removes its temporary configuration module before calling the factory.
export default defineConfig((): UserConfig => ({
  main: {
    define: { __WHOMI_BUILD_ID__: JSON.stringify(desktopBuildId(root)) },
    // Pure-ESM remark/unified defaults break under Rolldown CJS __toESM(require(esm), 1).
    plugins: [externalizeDepsPlugin({ exclude: [
      'unified', 'remark-parse', 'remark-gfm', 'remark-cjk-friendly', 'remark-cjk-friendly-gfm-strikethrough', 'remark-stringify',
    ] }), strippedSourceMaps(root)],
    build: { sourcemap: true, rollupOptions: { input: { index: resolve('electron/main/index.ts'), 'data/entry': resolve('electron/data/entry.ts'), 'agent/entry': resolve('electron/agent/entry.ts') }, output: { ...output, format: 'cjs', entryFileNames: '[name].cjs' } } },
  },
  preload: { plugins: [strippedSourceMaps(root)], build: { sourcemap: true, rollupOptions: { input: resolve('electron/preload/index.ts'), output: { ...output, format: 'cjs', entryFileNames: 'index.cjs' } } } },
  renderer: { root: '.', base: './', plugins: [react(), tailwind(), strippedSourceMaps(root)],
    define: { 'import.meta.env.VITE_WHOMI_PREVIEW_VERSION': JSON.stringify(JSON.parse(readFileSync(resolve('package.json'), 'utf8')).version) },
    resolve: {
      dedupe: ['react', 'react-dom', '@tiptap/core', '@tiptap/pm'],
      alias: {
        '@cherrystudio/ui/lib/utils': resolve('src/vendor/cherry-chat/shared/lib/utils.ts'),
        '@cherrystudio/ui': resolve('src/vendor/cherry-chat/shared/ui.ts'),
      },
    },
    build: { sourcemap: true, outDir: 'out/renderer', rollupOptions: { input: resolve('index.html'), output } } },
}))
