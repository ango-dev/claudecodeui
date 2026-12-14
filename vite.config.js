import { readdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { getConnectableHost, normalizeLoopbackHost } from './shared/networkHosts.js'

// The client shows the installed package version so it can be compared against the
// version the server process is actually running. Reading package.json here and
// injecting it keeps the frontend free of imports that reach outside src/.
const pkg = createRequire(import.meta.url)('./package.json')

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

// Text assets worth compressing; images and woff fonts are compressed already.
const PRECOMPRESSIBLE_ASSET = /\.(js|css|svg|json|ttf|eot|txt|map)$/
// Below this size the encoded copy saves less than its headers cost.
const PRECOMPRESS_MIN_BYTES = 1024

/**
 * Writes a maximum-quality `.br` and `.gz` copy beside every compressible file
 * in dist/assets, which the server sends to browsers that accept them.
 * Compressing at build time costs nothing per request and reaches Brotli's
 * best ratio (q11), which is far too slow to run per request.
 */
function precompressAssets() {
  let outDir = 'dist'
  return {
    name: 'cloudcli-precompress-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      const assetsDir = path.join(outDir, 'assets')
      const files = (await readdir(assetsDir)).filter((name) => PRECOMPRESSIBLE_ASSET.test(name))
      await Promise.all(files.map(async (name) => {
        const filePath = path.join(assetsDir, name)
        const source = await readFile(filePath)
        if (source.length < PRECOMPRESS_MIN_BYTES) return
        const [brotli, gzipped] = await Promise.all([
          brotliCompressAsync(source, {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
            },
          }),
          gzipAsync(source, { level: zlibConstants.Z_BEST_COMPRESSION }),
        ])
        if (brotli.length < source.length) await writeFile(`${filePath}.br`, brotli)
        if (gzipped.length < source.length) await writeFile(`${filePath}.gz`, gzipped)
      }))
    },
  }
}

export default defineConfig(({ mode }) => {
  // Load env file based on `mode` in the current working directory.
  const env = loadEnv(mode, process.cwd(), '')

  const configuredHost = env.HOST || '0.0.0.0'
  // if the host is not a loopback address, it should be used directly. 
  // This allows the vite server to EXPOSE all interfaces when the host 
  // is set to '0.0.0.0' or '::', while still using 'localhost' for browser 
  // URLs and proxy targets.
  const host = normalizeLoopbackHost(configuredHost)
  
  const proxyHost = getConnectableHost(configuredHost)
  // TODO: Remove support for legacy PORT variables in all locations in a future major release, leaving only SERVER_PORT.
  const serverPort = env.SERVER_PORT || env.PORT || 3001

  return {
    plugins: [react(), precompressAssets()],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version)
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url))
      }
    },
    server: {
      host,
      port: parseInt(env.VITE_PORT) || 5173,
      proxy: {
        '/api': `http://${proxyHost}:${serverPort}`,
        '/ws': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        '/shell': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        '/plugin-ws': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        }
      }
    },
    build: {
      outDir: 'dist',
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        output: {
          // Matched by path rather than listed by entry package: the listed form
          // also swept the packages' shared dependencies (react/jsx-runtime,
          // @babel/runtime) into vendor-codemirror, so the app entry imported
          // from it and the whole editor was preloaded on every page load.
          manualChunks(id) {
            if (!id.includes('/node_modules/')) return undefined
            // @babel/runtime helpers are shared by both groups; they live with React,
            // which every chunk already loads.
            if (/\/node_modules\/(react|react-dom|react-router|react-router-dom|@remix-run\/router|scheduler|@babel\/runtime)\//.test(id)) {
              return 'vendor-react'
            }
            if (/\/node_modules\/(@codemirror|@lezer|@uiw\/react-codemirror|@uiw\/codemirror-[^/]+|@replit\/codemirror-[^/]+|@marijn|style-mod|w3c-keyname|crelt)\//.test(id)) {
              return 'vendor-codemirror'
            }
            if (/\/node_modules\/@xterm\//.test(id)) {
              return 'vendor-xterm'
            }
            return undefined
          }
        }
      }
    }
  }
})
