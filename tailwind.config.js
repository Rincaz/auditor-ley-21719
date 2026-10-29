/** @type {import('tailwindcss').Config} */
module.exports = {
  // Tailwind lee las clases literales de estos archivos (incluidos los JS que crean HTML).
  content: ['./public/**/*.{html,js}'],
  // El modo oscuro sigue la preferencia del sistema; los colores cambian vía variables CSS.
  darkMode: 'media',
  theme: {
    extend: {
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
  plugins: [],
};
