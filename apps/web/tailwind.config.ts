import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './src/app/**/*.{ts,tsx}',
    './src/components/**/*.{ts,tsx}',
    './src/lib/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        canvas: {
          DEFAULT: '#0f0f0f',
          deep: '#000000',
        },
        surface: {
          card: '#161616',
          panel: '#181818',
          elevated: '#202020',
          control: '#222222',
          strong: '#2a2a2a',
        },
        hairline: {
          soft: '#1f1f1f',
          DEFAULT: '#222222',
          strong: '#333333',
        },
        brand: {
          DEFAULT: '#0007cd',
          hover: '#0c14e6',
          active: '#0005a3',
          cobalt: '#4d6bff',
          glow: '#1a26ff',
        },
        ink: {
          DEFAULT: '#ffffff',
          body: '#a8a8a8',
          muted: '#737373',
          subtle: '#888888',
          faint: '#525252',
        },
        semantic: {
          error: '#e5484d',
          warning: '#c99738',
        },
      },
      fontFamily: {
        sans: [
          'var(--font-inter)',
          'Inter',
          'ui-sans-serif',
          'system-ui',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'Roboto',
          'sans-serif',
        ],
        mono: [
          'var(--font-jetbrains-mono)',
          'JetBrains Mono',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          'monospace',
        ],
      },
    },
  },
  plugins: [],
};

export default config;
