import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { readEmulatorPorts } from './scripts/emulator-ports.mjs'

// AUD-042: emulator ports live in firebase.json and nowhere else. They are read
// here at config time and injected, so the browser client cannot drift from
// what the emulators actually bind. Changing a port means editing one file.
const emulatorPorts = readEmulatorPorts()

function emulatorAuthFrames(): Plugin {
  let useEmulators = false
  return {
    name: 'emulator-auth-frames',
    configResolved(config) {
      useEmulators = config.env.DEV === true || config.env.VITE_USE_FIREBASE_EMULATORS === 'true'
    },
    transformIndexHtml(html) {
      if (!useEmulators) return html
      return html.replace(
        /<meta\b(?=[^>]*\bhttp-equiv=["']Content-Security-Policy["'])[^>]*>/i,
        meta => meta.replace(
          /(\bframe-src\s+[^;]+);/i,
          `$1 http://127.0.0.1:${emulatorPorts.auth} http://localhost:${emulatorPorts.auth};`,
        ),
      )
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), emulatorAuthFrames()],
  server: {
    // Playwright writes HTML snapshots and locked trace files here. Watching
    // them reloads the app mid-test and can crash the Windows file watcher.
    watch: { ignored: ['**/_local/**'] },
  },
  define: {
    __EMULATOR_PORTS__: JSON.stringify(emulatorPorts),
  },
  build: {
    rollupOptions: {
      output: {
        // AUD-109 / Speed PR 2: split stable vendor libraries (firebase, router)
        // for repeat-visit caching. Recharts is intentionally NOT forced into a
        // manual chunk: forcing Recharts into a `charts` chunk caused Rollup to
        // hoist shared React modules into `charts`, making the entry chunk and
        // index.html modulepreload ~330 KB of charting code on every page
        // including login. Letting Rollup place Recharts inside the lazy
        // WeightChart chunk keeps it off login and initial Dashboard paint.
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('firebase') || id.includes('@firebase')) return 'firebase';
          if (id.includes('react-router')) return 'router';
          return undefined;
        },
      },
    },
  },
})
