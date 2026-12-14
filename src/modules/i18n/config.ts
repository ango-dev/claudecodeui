/**
 * i18n Configuration
 *
 * Configures i18next for internationalization support.
 * Features:
 * - Lazy-loading of translation namespaces
 * - Language detection from localStorage
 * - Fallback to English for missing translations
 * - Development mode warnings for missing keys
 */

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

// English is bundled: it is the fallback language and what most sessions use,
// so it must be there synchronously for the first render.
import enCommon from '@/modules/i18n/locales/en/common.json';
import enSettings from '@/modules/i18n/locales/en/settings.json';
import enAuth from '@/modules/i18n/locales/en/auth.json';
import enSidebar from '@/modules/i18n/locales/en/sidebar.json';
import enChat from '@/modules/i18n/locales/en/chat.json';
import enCodeEditor from '@/modules/i18n/locales/en/codeEditor.json';
import enTasks from '@/modules/i18n/locales/en/tasks.json';
import enGit from '@/modules/i18n/locales/en/git.json';

// Import supported languages configuration
import { languages } from '@/modules/i18n/languages';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

// The chosen language lives in auth.db so it follows the user between devices.
// It is read synchronously from the preference mirror because i18n has to be
// configured at module load, long before any request could resolve.
const getSavedLanguage = (): string => {
  const saved = readUserPreference<string | null>('userLanguage', null);
  // Validate that the saved language is supported
  if (saved && languages.some(lang => lang.value === saved)) {
    return saved;
  }
  return 'en';
};

type LocaleBundle = Record<string, unknown>;

// Every other locale's namespaces, one lazily loaded chunk per file. Bundling
// all fifteen languages put ~1.2 MB of JSON nobody reads into the entry chunk;
// a user now downloads only the language they picked.
const lazyLocaleModules = import.meta.glob<LocaleBundle>(
  ['@/modules/i18n/locales/*/*.json', '!@/modules/i18n/locales/en/*.json'],
  { import: 'default' },
);

// `<language>|<namespace>` -> loader. Keyed by the path's last two segments so
// the lookup does not depend on how Vite spells the glob's keys.
const lazyLocaleLoaders = new Map<string, () => Promise<LocaleBundle>>();
for (const [modulePath, loadModule] of Object.entries(lazyLocaleModules)) {
  const match = /\/locales\/([^/]+)\/([^/]+)\.json$/.exec(modulePath);
  if (match) {
    lazyLocaleLoaders.set(`${match[1]}|${match[2]}`, loadModule);
  }
}

// i18next backend for the non-English bundles. A namespace a locale has no file
// for (and the bare `zh`/`pt` codes i18next also asks for) resolves to null, so
// those keys fall back to English exactly as they did when bundled.
const lazyLocaleBackend = {
  type: 'backend' as const,
  init() {},
  read(language: string, namespace: string, callback: (error: unknown, data: LocaleBundle | null) => void) {
    const loadBundle = lazyLocaleLoaders.get(`${language}|${namespace}`);
    if (!loadBundle) {
      callback(null, null);
      return;
    }
    loadBundle().then(
      (bundle) => callback(null, bundle),
      (error: unknown) => callback(error, null),
    );
  },
};

// Initialize i18next. Resolves once the saved language's bundles are in, at
// once for English; main.tsx renders after it so a non-English user never sees
// an English first frame.
const i18nInitialization = i18n
  .use(initReactI18next) // Pass i18n instance to react-i18next
  .use(lazyLocaleBackend)
  .init({
    // English ships with the app; the other languages come from lazyLocaleBackend.
    partialBundledLanguages: true,
    // A chunk that fails to load is retried briefly, then the keys fall back
    // to English; the first render waits on this, so it must not stall long.
    maxRetries: 2,
    resources: {
      en: {
        common: enCommon,
        settings: enSettings,
        auth: enAuth,
        sidebar: enSidebar,
        chat: enChat,
        codeEditor: enCodeEditor,
        tasks: enTasks,
        git: enGit,
      },
    },

    // Default language
    lng: getSavedLanguage(),

    // Fallback language when a translation is missing
    fallbackLng: 'en',

    // Enable debug mode in development (logs missing keys to console)
    debug: false,

    // Namespaces - load only what's needed
    ns: ['common', 'settings', 'auth', 'sidebar', 'chat', 'codeEditor', 'tasks', 'git'],
    defaultNS: 'common',

    // Key separator for nested keys (default: '.')
    keySeparator: '.',

    // Namespace separator (default: ':')
    nsSeparator: ':',

    // Save missing translations (disabled - requires manual review)
    saveMissing: false,

    // Interpolation settings
    interpolation: {
      escapeValue: false, // React already escapes values
    },

    // React-specific settings
    react: {
      useSuspense: true, // Use Suspense for lazy-loading
      bindI18n: 'languageChanged', // Re-render on language change
      bindI18nStore: false, // Don't re-render on resource changes
    },
  });

// Save language preference when it changes
i18n.on('languageChanged', (lng: string) => {
  writeUserPreference('userLanguage', lng);
});

// A language chosen on another device arrives with the hydrated preferences,
// after i18n was already initialized with whatever the mirror held.
subscribeToUserPreferences(() => {
  const saved = readUserPreference<string | null>('userLanguage', null);
  if (saved && saved !== i18n.language && languages.some(lang => lang.value === saved)) {
    void i18n.changeLanguage(saved);
  }
});

/** Used by main.tsx to hold the first render until the saved language's translations have loaded. */
export const i18nReady: Promise<unknown> = i18nInitialization;

export default i18n;
