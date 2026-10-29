const plugin = require('tailwindcss/plugin');

/** @type {import('tailwindcss').Config} */
module.exports = {
  // Tailwind lee las clases literales de estos archivos (incluidos los JS que crean HTML).
  content: ['./public/**/*.{html,js}'],
  // El modo oscuro sigue la preferencia del sistema; los colores cambian vía variables CSS.
  darkMode: 'media',
  theme: {
    extend: {
      keyframes: {
        'fade-up': { from: { opacity: '0', transform: 'translateY(16px)' }, to: { opacity: '1', transform: 'translateY(0)' } },
        'scale-in': { from: { opacity: '0', transform: 'scale(.96) translateY(10px)' }, to: { opacity: '1', transform: 'scale(1) translateY(0)' } },
        float: { '0%,100%': { transform: 'translate3d(0,0,0)' }, '50%': { transform: 'translate3d(24px,-28px,0)' } },
        shake: { '0%,100%': { transform: 'translateX(0)' }, '20%,60%': { transform: 'translateX(-6px)' }, '40%,80%': { transform: 'translateX(6px)' } },
        shimmer: { from: { transform: 'translateX(-100%)' }, to: { transform: 'translateX(250%)' } },
      },
      animation: {
        'fade-up': 'fade-up .65s cubic-bezier(.2,.7,.2,1) both',
        'scale-in': 'scale-in .55s cubic-bezier(.2,.7,.2,1) both',
        float: 'float 10s ease-in-out infinite',
        'float-slow': 'float 14s ease-in-out infinite reverse',
        shake: 'shake .4s ease-in-out',
        shimmer: 'shimmer 1.6s ease-in-out infinite',
      },
      colors: {
        bg: 'var(--bg)',
        card: 'var(--card)',
        ink: 'var(--ink)',
        muted: 'var(--muted)',
        line: 'var(--line)',
        brand: 'var(--brand)',
        accent: 'var(--accent)',
        'accent-ink': 'var(--accent-ink)',
        ok: 'var(--ok)',
        'ok-bg': 'var(--ok-bg)',
        partial: 'var(--partial)',
        'partial-bg': 'var(--partial-bg)',
        fail: 'var(--fail)',
        'fail-bg': 'var(--fail-bg)',
        na: 'var(--na)',
        'na-bg': 'var(--na-bg)',
        'hero-from': 'var(--hero-from)',
        'hero-to': 'var(--hero-to)',
      },
    },
  },
  plugins: [
    // Retraso de animación (adelay-100 = 100 ms) para escalonar entradas sin estilos en línea (la CSP los bloquea).
    plugin(({ matchUtilities }) => {
      matchUtilities({ adelay: (v) => ({ 'animation-delay': v }) }, { values: { 0: '0ms', 80: '80ms', 160: '160ms', 240: '240ms', 320: '320ms', 400: '400ms' } });
    }),
  ],
};
