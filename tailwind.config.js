// Personal theme: warm neutrals with a clay accent. Overriding the stock
// palettes below re-tints every existing `blue-*` / `gray-*` utility in the
// components, so the look changes without touching component class names.
const clay = {
  50: '#fbf4f0',
  100: '#f6e5dc',
  200: '#edcab9',
  300: '#e2a88c',
  400: '#d98a69',
  500: '#c96442',
  600: '#ae4f2e',
  700: '#8f3f24',
  800: '#733420',
  900: '#5d2d1d',
  950: '#33160c',
};

// Near-neutral gray with a faint warm cast, sampled from the reference
// screenshots: 50-200 are light surfaces/chips, 700-950 the dark surfaces.
// Step 500 keeps 4.5:1 on white and gray-100; step 400 keeps 4.5:1 on gray-800/900.
const warmNeutral = {
  50: '#f7f7f5',
  100: '#f0f0ef',
  200: '#e3e3e2',
  300: '#cfcecb',
  400: '#a3a19c',
  500: '#6b6a65',
  600: '#55534e',
  700: '#373635',
  800: '#212121',
  900: '#151515',
  950: '#111111',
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
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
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
      keyframes: {
        shimmer: {
          '0%': { backgroundPosition: '200% 0' },
          '100%': { backgroundPosition: '-200% 0' },
        },
        'dialog-overlay-show': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        // Opaque well before it lands, so the spring's settle is seen, not faded.
        'dialog-content-show': {
          from: { opacity: '0', transform: 'translate(-50%, -48%) scale(0.95)' },
          '45%': { opacity: '1' },
          to: { opacity: '1', transform: 'translate(-50%, -50%) scale(1)' },
        },
        'bottom-sheet-content-show': {
          from: { opacity: '0', transform: 'translateY(100%)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
      },
      animation: {
        shimmer: 'shimmer 2s linear infinite',
        // Curves and durations are the motion tokens in src/index.css.
        'dialog-overlay-show': 'dialog-overlay-show var(--motion-base) ease-out',
        'dialog-content-show': 'dialog-content-show var(--motion-slow) var(--motion-spring)',
        'bottom-sheet-content-show': 'bottom-sheet-content-show var(--motion-slow) var(--motion-ease)',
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
