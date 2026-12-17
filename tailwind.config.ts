import type { Config } from 'tailwindcss';

/**
 * Tailwind 只在组件里用语义类名；原型的 Apple 风格设计令牌集中在
 * src/index.css 的 :root（由原型样式抽取而来），这里把它们映射成 Tailwind theme。
 */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: 'var(--bg)',
        panel: 'var(--panel)',
        surface: { warm: 'var(--surface-warm)' },
        ink: { DEFAULT: 'var(--text)', 2: 'var(--text-2)', muted: 'var(--muted)', meta: 'var(--meta)' },
        line: { DEFAULT: 'var(--border)', soft: 'var(--border-soft)' },
        accent: { DEFAULT: 'var(--primary)', hover: 'var(--primary-hover)', active: 'var(--primary-active)', soft: 'var(--primary-soft)' },
        ok: { DEFAULT: 'var(--success)', bg: 'var(--success-bg)' },
        bad: { DEFAULT: 'var(--danger)', bg: 'var(--danger-bg)' },
        warn: { DEFAULT: 'var(--warn)', bg: 'var(--warn-bg)' },
      },
      fontFamily: {
        sans: ['var(--font)'],
        display: ['var(--font-display)'],
        mono: ['var(--mono)'],
      },
      borderRadius: {
        sm: 'var(--radius-sm)',
        md: 'var(--radius)',
        lg: 'var(--radius)',
        pill: 'var(--radius-pill)',
      },
      transitionTimingFunction: { apple: 'var(--ease)' },
    },
  },
  plugins: [],
} satisfies Config;
