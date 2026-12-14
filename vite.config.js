import { createRequire } from 'node:module'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { getConnectableHost, normalizeLoopbackHost } from './shared/networkHosts.js'

// The client shows the installed package version so it can be compared against the
// version the server process is actually running. Reading package.json here and
// injecting it keeps the frontend free of imports that reach outside src/.
const pkg = createRequire(import.meta.url)('./package.json')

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
    plugins: [react()],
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
