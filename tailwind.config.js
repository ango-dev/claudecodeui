// Personal theme: warm neutrals with a clay accent. Overriding the stock
// palettes below re-tints every existing `blue-*` / `gray-*` utility in the
// components, so the look changes without touching component class names.
const clay = {
  // The tints behind notes and selected chips: nearer to cream than to clay,
  // so a whole panel in one does not compete with the buttons on it.
  50: '#f8f1e9',
  100: '#f3e5d9',
  200: '#e8cdbc',
  300: '#e2a88c',
  400: '#d98a69',
  500: '#c96442',
  600: '#ae4f2e',
  700: '#8f3f24',
  800: '#733420',
  900: '#5d2d1d',
  950: '#33160c',
};

// Warm gray, from cream to charcoal, in step with the variables in
// src/index.css: 50-200 are light surfaces/chips, 700-950 the dark surfaces.
// Step 500 keeps 4.5:1 on white and gray-100; step 400 keeps 4.5:1 on gray-800/900.
const warmNeutral = {
  50: '#faf7f1',
  100: '#f5f0e8',
  200: '#e6dfd8',
  300: '#d3cbc1',
  400: '#a5a097',
  500: '#67655f',
  600: '#55524c',
  700: '#3a3631',
  800: '#252320',
  900: '#181715',
  950: '#141311',
};

// Reply text (the typography plugin's own colours are cool slate grays): body
// text a step softer than headings, on the theme's variables otherwise.
const replyText = {
  '--tw-prose-body': '#3d3d3a',
  '--tw-prose-headings': 'hsl(var(--foreground))',
  '--tw-prose-lead': '#3d3d3a',
  '--tw-prose-bold': 'hsl(var(--foreground))',
  '--tw-prose-counters': 'hsl(var(--muted-foreground))',
  '--tw-prose-bullets': 'hsl(var(--muted-foreground))',
  '--tw-prose-hr': 'hsl(var(--border))',
  '--tw-prose-quotes': '#3d3d3a',
  '--tw-prose-captions': 'hsl(var(--muted-foreground))',
  '--tw-prose-th-borders': 'hsl(var(--input))',
  '--tw-prose-td-borders': 'hsl(var(--border))',
  '--tw-prose-invert-body': '#dedbd2',
  '--tw-prose-invert-headings': 'hsl(var(--foreground))',
  '--tw-prose-invert-lead': '#dedbd2',
  '--tw-prose-invert-bold': 'hsl(var(--foreground))',
  '--tw-prose-invert-counters': 'hsl(var(--muted-foreground))',
  '--tw-prose-invert-bullets': 'hsl(var(--muted-foreground))',
  '--tw-prose-invert-hr': 'hsl(var(--border))',
  '--tw-prose-invert-quotes': '#dedbd2',
  '--tw-prose-invert-captions': 'hsl(var(--muted-foreground))',
  '--tw-prose-invert-th-borders': 'hsl(var(--input))',
  '--tw-prose-invert-td-borders': 'hsl(var(--border))',
};

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ["class"],
  // Hover styles only on devices with a real pointer. On an iPad, iOS turns the
  // first tap on an element whose hover style reveals something into a hover
  // instead of a click, so rows took two taps and kept a stale hover state.
  future: {
    hoverOnlyWhenSupported: true,
  },
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      fontFamily: {
        sans: ['Geist', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'Roboto', '"Helvetica Neue"', 'Arial', 'sans-serif'],
        serif: ['"Source Serif 4"', 'Georgia', 'Cambria', '"Times New Roman"', 'serif'],
        mono: ['"Geist Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', '"Liberation Mono"', 'monospace'],
        // Chat messages. The variable carries the font the user chose in
        // Settings (src/shared/chatFont.ts). Without one, the agent's messages
        // are the serif stack and the user's own the sans.
        chat: ['var(--chat-font-family, "Source Serif 4")', 'Georgia', 'Cambria', '"Times New Roman"', 'serif'],
        'chat-own': ['var(--chat-font-family, Geist)', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'Roboto', '"Helvetica Neue"', 'Arial', 'sans-serif'],
      },
      colors: {
        blue: clay,
        clay,
        // Logo tile colors: the orange and off-white of the Claude mark used
        // elsewhere in the app (ClaudeLogo), for every CloudCLI logo surface.
        brand: {
          DEFAULT: '#d77655',
          foreground: '#faf9f5',
        },
        gray: warmNeutral,
        slate: warmNeutral,
        zinc: warmNeutral,
        neutral: warmNeutral,
        sidebar: "hsl(var(--sidebar))",
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
      },
      borderRadius: {
        xl: "calc(var(--radius) + 4px)",
        "2xl": "calc(var(--radius) + 8px)",
        lg: "var(--radius)",
        md: "calc(var(--radius) - 4px)",
        sm: "calc(var(--radius) - 6px)",
      },
      // Soft, warm-tinted shadows; --shadow-color is set per theme in index.css.
      boxShadow: {
        sm: '0 1px 2px 0 hsl(var(--shadow-color) / 0.05)',
        DEFAULT: '0 1px 3px 0 hsl(var(--shadow-color) / 0.07), 0 1px 2px -1px hsl(var(--shadow-color) / 0.05)',
        md: '0 4px 12px -2px hsl(var(--shadow-color) / 0.08), 0 2px 4px -2px hsl(var(--shadow-color) / 0.05)',
        lg: '0 12px 28px -6px hsl(var(--shadow-color) / 0.12), 0 4px 8px -4px hsl(var(--shadow-color) / 0.06)',
        xl: '0 20px 40px -8px hsl(var(--shadow-color) / 0.16), 0 8px 16px -8px hsl(var(--shadow-color) / 0.08)',
        '2xl': '0 28px 56px -12px hsl(var(--shadow-color) / 0.22)',
      },
      // Buttons press in with the standalone `scale` property (`motion-press`
      // in src/index.css); these two utilities must not switch its transition off.
      transitionProperty: {
        colors: 'color, background-color, border-color, text-decoration-color, fill, stroke, scale',
        transform: 'transform, scale',
      },
      spacing: {
        'safe-area-inset-bottom': 'env(safe-area-inset-bottom)',
        'mobile-nav': 'var(--mobile-nav-total)',
      },
      // `prose-gray` as well: it sets the same variables again.
      typography: { DEFAULT: { css: replyText }, gray: { css: replyText } },
      keyframes: {
        shimmer: {
          '0%': { backgroundPosition: '200% 0' },
          '100%': { backgroundPosition: '-200% 0' },
        },
      },
      animation: {
        shimmer: 'shimmer 2s linear infinite',
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
    // `touch:` styles touch-only screens, where hover-revealed controls must be
    // shown some other way.
    ({ addVariant }) => addVariant('touch', '@media (hover: none)'),
  ],
}
