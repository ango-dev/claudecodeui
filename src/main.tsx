import React from 'react'
import ReactDOM from 'react-dom/client'

import App from '@/App'
import '@/index.css'
import 'katex/dist/katex.min.css'

// Initialize i18n
import { i18nReady } from '@/modules/i18n'

// React Scan is a render-diagnostics overlay, and an expensive one: measured on
// this app it roughly halves the dev frame rate, adds ~14 MB of heap and injects
// a few thousand DOM nodes of its own. It is worth all of that while hunting a
// render bug and worth none of it the rest of the time, so it is opt-in —
// `localStorage.setItem('react-scan', 'on')` and reload. It is imported only
// behind that check: a static import shipped all of it (~400 KB with its
// dependencies) in the production entry chunk even though it never ran there.
// The `import.meta.env.DEV` guard is replaced at build time, so the production
// bundle drops this block and the import with it.
if (import.meta.env.DEV && localStorage.getItem('react-scan') === 'on') {
  const { scan } = await import('react-scan')
  scan({ enabled: true })
}

// Register service worker for PWA + Web Push support
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(err => {
    console.warn('Service worker registration failed:', err);
  });
}

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Unable to mount the app: #root is missing from the document')
}

// English resolves at once; another saved language first loads its own
// translation chunks, so the first frame is already in that language.
void i18nReady.then(() => {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
})
