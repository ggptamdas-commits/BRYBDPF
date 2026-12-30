/** Tailwind v3 static build (Phase 5). Mirrors the old inline CDN config. */
/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './admin.html'],
  theme: {
    extend: {
      fontFamily: { sans: ['"Hind Siliguri"', '"Inter"', 'sans-serif'] },
      colors: {
        crimson: {
          50: '#FFF1F2', 100: '#FFE4E6', 200: '#FECDD3',
          500: '#F43F5E', 600: '#E11D48', 700: '#BE123C', 800: '#9F1239', 900: '#881337',
        },
      },
    },
  },
  plugins: [],
};
