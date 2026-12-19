import { resolve } from 'node:path'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const r = (p: string): string => resolve(__dirname, p)

// round 3b: the canvas page's fonts ship with the app (served at swyr://canvas/excalidraw-assets/), never from a CDN
const EXCALIDRAW_FONTS = r('node_modules/@excalidraw/excalidraw/dist/prod/fonts')
// Excalidraw lists a CDN copy of every font after the asset path (EXCALIDRAW_ASSET_PATH), and makes its font faces
// when its module loads, which in the bundle is before the canvas page sets that path: the faces then held only the
// CDN address, which the page's Content-Security-Policy refuses. The CDN address becomes the app's own copy.
const EXCALIDRAW_CDN = /`https:\/\/esm\.sh\/\$\{[\s\S]*?\}\/dist\/(?:prod|dev)\/`/g
function excalidrawAssets(): Plugin {
  let outDir = ''
  return {
    name: 'swyr-excalidraw-assets',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    transform(code, id) {
      if (!id.split(/[\\/]/).join('/').includes('/node_modules/@excalidraw/') || !code.includes('esm.sh')) return null
      const out = code.replace(EXCALIDRAW_CDN, '(globalThis.location.origin + "/excalidraw-assets/")')
      if (out.includes('esm.sh')) throw new Error('Excalidraw still names its font CDN in ' + id)
      return { code: out, map: null }
    },
    configureServer(server) {
      server.middlewares.use('/excalidraw-assets/fonts', (req, res, next) => {
        const file = resolve(EXCALIDRAW_FONTS, '.' + decodeURIComponent((req.url ?? '/').split('?')[0]))
        if (!file.startsWith(EXCALIDRAW_FONTS) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return next()
        res.setHeader('content-type', file.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream')
        fs.createReadStream(file).pipe(res)
      })
    },
    closeBundle() {
      if (outDir && fs.existsSync(EXCALIDRAW_FONTS)) fs.cpSync(EXCALIDRAW_FONTS, resolve(outDir, 'excalidraw-assets/fonts'), { recursive: true })
    }
  }
}

// the ad blocker's page script is bundled into out/preload/adblock.js (a sandboxed preload cannot require it from
// node_modules), with its import of 'electron' pointed at src/preload/adblockIpc.ts: on pages that are not web pages it
// asks main for nothing
const ADBLOCK_PRELOAD = '@ghostery/adblocker-electron-preload'
function adblockPreloadIpc(): Plugin {
  const shim = JSON.stringify(r('src/preload/adblockIpc.ts'))
  return {
    name: 'swyr-adblock-preload-ipc',
    enforce: 'pre',
    transform(code, id) {
      if (!id.split(/[\\/]/).join('/').includes('/node_modules/' + ADBLOCK_PRELOAD + '/')) return null
      const out = code.replace(/from\s*['"]electron['"]/g, `from ${shim}`)
      if (out === code) throw new Error('the ad blocker page script no longer imports electron as expected')
      return { code: out, map: null }
    }
  }
}

// the commit a build was made from, for the local error log (src/main/util/errorLog.ts)
function buildSha(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

export default defineConfig({
  main: {
    define: { __SWYR_BUILD__: JSON.stringify(buildSha()) },
    build: {
      externalizeDeps: true,
      rollupOptions: { input: { index: r('src/main/index.ts') } }
    },
    resolve: { alias: { '@shared': r('src/shared') } }
  },
  preload: {
    plugins: [adblockPreloadIpc()],
    build: {
      externalizeDeps: { exclude: [ADBLOCK_PRELOAD] },
      rollupOptions: {
        input: {
          index: r('src/preload/index.ts'),
          page: r('src/preload/page.ts'),
          extension: r('src/preload/extension.ts'),
          extensionApis: r('src/preload/extensionApis.ts'),
          adblock: r('src/preload/adblock.ts')
        },
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    },
    resolve: { alias: { '@shared': r('src/shared') } }
  },
  renderer: {
    root: r('src/renderer'),
    base: '/',
    plugins: [react(), tailwindcss(), excalidrawAssets()],
    resolve: { alias: { '@shared': r('src/shared'), '@renderer': r('src/renderer') } },
    build: {
      rollupOptions: {
        input: {
          shell: r('src/renderer/shell/index.html'),
          overlay: r('src/renderer/overlay/index.html'),
          newtab: r('src/renderer/pages/newtab/index.html'),
          settings: r('src/renderer/pages/settings/index.html'),
          archive: r('src/renderer/pages/archive/index.html'),
          library: r('src/renderer/pages/library/index.html'),
          extensions: r('src/renderer/pages/extensions/index.html'),
          // round 3a
          history: r('src/renderer/pages/history/index.html'),
          styles: r('src/renderer/pages/styles/index.html'),
          // round 3b
          note: r('src/renderer/pages/note/index.html'),
          canvas: r('src/renderer/pages/canvas/index.html'),
          // round 3c
          onboarding: r('src/renderer/pages/onboarding/index.html'),
          error: r('src/renderer/pages/error/index.html')
        }
      }
    }
  }
})
