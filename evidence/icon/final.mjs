// The chosen Aico icon (option 1, Lantern, quieter): writes the SVG sources into packages/web-frontend/public/icons
// and the Android vector drawables. PNGs and favicon.ico are rendered from these SVGs (headless Chromium).
import { writeFileSync } from 'node:fs'
const root = new URL('../../', import.meta.url).pathname
const ICONS = `${root}packages/web-frontend/public/icons/`
const RES = `${root}native/android/app/src/main/res/drawable/`
const INK = '#0B0D11', A = '#E5A647', B = '#B47A2A', G = '#FFE3A3'

// Marks in a 100x100 box. full: ring, cap, dome with glow, base. small: heavier, no base, for 16-48px and the tray.
const DOME_FULL = 'M20 80V64a30 30 0 0 1 60 0V80a7 7 0 0 1-7 7H27a7 7 0 0 1-7-7ZM50 50a12 12 0 1 0 0 24a12 12 0 1 0 0-24Z'
const DOME_SMALL = 'M14 84V70a36 36 0 0 1 72 0V84a10 10 0 0 1-10 10H24a10 10 0 0 1-10-10ZM50 55a15 15 0 1 0 0 30a15 15 0 1 0 0-30Z'
const full = (c = { ring: A, body: A, glow: G, base: B }) =>
  `<circle cx="50" cy="12" r="7" fill="none" stroke="${c.ring}" stroke-width="6"/><rect x="31" y="24" width="38" height="7" rx="3.5" fill="${c.ring}"/><path fill-rule="evenodd" fill="${c.body}" d="${DOME_FULL}"/>${c.glow ? `<circle cx="50" cy="62" r="12" fill="${c.glow}"/>` : ''}<rect x="34" y="90" width="32" height="6" rx="3" fill="${c.base}"/>`
const small = (c = { ring: A, body: A, glow: G }) =>
  `<circle cx="50" cy="13" r="8.5" fill="none" stroke="${c.ring}" stroke-width="9"/><rect x="25" y="26" width="50" height="9" rx="4.5" fill="${c.ring}"/><path fill-rule="evenodd" fill="${c.body}" d="${DOME_SMALL}"/>${c.glow ? `<circle cx="50" cy="70" r="15" fill="${c.glow}"/>` : ''}`

const svg = (t, d, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-labelledby="t d">\n  <title id="t">${t}</title>\n  <desc id="d">${d}</desc>\n${body}</svg>\n`
const tile = (rx, mark, s, off) => `  <rect width="512" height="512"${rx ? ` rx="${rx}"` : ''} fill="${INK}"/>\n  <g transform="translate(${off} ${off}) scale(${s})">${mark}</g>\n`
const DESC = 'An amber lantern, a ring, a cap and a dome with its light cut out, on a dark rounded square.'
writeFileSync(`${ICONS}icon.svg`, svg('Aico lantern icon', DESC, tile(112, full(), 3.8, 66)))
writeFileSync(`${ICONS}icon-maskable.svg`, svg('Aico lantern icon, maskable', `${DESC} Full-bleed; the lantern sits inside the central 60%.`, tile(0, full(), 3, 106)))
writeFileSync(`${ICONS}icon-small.svg`, svg('Aico lantern icon, small sizes', 'A heavier lantern without its base, for 16 to 48 px.', tile(112, small(), 4.2, 46)))
writeFileSync(`${ICONS}icon-apple.svg`, svg('Aico lantern icon, full-bleed', 'Square tile for apple-touch; iOS rounds it.', tile(0, full(), 3.6, 76)))

// Aico Alerts has its own silhouette, including on launchers that supply the colours.
// 108 dp adaptive canvas, centred on (54,54) within the 66 dp safe circle.
const bell = 'M50,33a4,4 0,0 1,8 0v1a17,17 0,0 1,13 17v6q0,6 5,10q3,5 -3,5H35q-6,0 -3,-5q5,-4 5,-10v-6a17,17 0,0 1,13 -17zM47,76h14a7,7 0,0 1,-14 0z'
const waves = 'M26,50Q26,39 35,31M82,50Q82,39 73,31'
function alertIcon(name, color, size, viewport) {
  writeFileSync(`${RES}${name}.xml`, `<?xml version="1.0" encoding="utf-8"?>
<!-- Aico Alerts. Source: evidence/icon/final.mjs -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="${size}dp" android:height="${size}dp" android:viewportWidth="${viewport}" android:viewportHeight="${viewport}">
    <group android:translateX="${(viewport - 108) / 2}" android:translateY="${(viewport - 108) / 2}">
        <path android:fillColor="${color}" android:pathData="${bell}" />
        <path android:strokeColor="${color}" android:strokeWidth="5" android:strokeLineCap="round" android:pathData="${waves}" />
    </group>
</vector>
`)
}
alertIcon('ic_launcher_fg', INK, 108, 108)
alertIcon('ic_launcher_mono', '#FFFFFF', 108, 108)
alertIcon('ic_stat', '#FFFFFF', 24, 72)
