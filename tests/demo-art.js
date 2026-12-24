// Original illustrations for the disposable demo. No remote art or production lookups.
const palettes = [
  [
    '#432040',
    '#f9ad43',
    '#fffac8',
    '<circle cx="180" cy="182" r="65" stroke="#ffea8e" stroke-width="18" fill="#291427"/><ellipse cx="180" cy="182" rx="125" ry="21" stroke="#fffac8" stroke-width="4" transform="rotate(-23 180 182)" fill="none"/>',
  ],
  ['#3a144a', '#ef4b34', '#fff6aa', '<path d="M254 35 97 198 181 176 98 322 259 132 178 153Z"/>'],
  [
    '#2b2953',
    '#eabb87',
    '#fffcdd',
    '<circle cx="193" cy="160" r="55"/><path d="M36 333 Q293 277 150 246 T202 194 Q84 240 183 248 T248 334Z"/>',
  ],
  [
    '#051a50',
    '#368edc',
    '#99fff9',
    '<path d="M290 160C260 9 36 63 62 199S290 291 248 159 60 184 156 210 193 101 183 184" stroke="#99fff9" stroke-width="13" fill="none"/>',
  ],
  [
    '#142154',
    '#19bdbd',
    '#ffda9c',
    '<circle cx="128" cy="158" r="48"/><path d="M24 278Q160 247 332 265L45 287 313 296 17 312Z"/>',
  ],
];
export function sampleArt(n, back) {
  const [base, mid, light, glyph] = palettes[back ? 3 : n - 1];
  const title = back
    ? 'Moonlit Passage'
    : ['Sol Ring', 'Lightning Bolt', 'Path to Exile', 'Counterspell', 'Island'][n - 1];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="504" viewBox="0 0 360 504">
 <defs><radialGradient id="sky"><stop stop-color="${mid}"/><stop offset="1" stop-color="${base}"/></radialGradient></defs>
 <rect width="360" height="504" rx="23" fill="url(#sky)"/>
 <g fill="${light}">${Array.from({ length: 65 }, (_, i) => `<circle cx="${(i * i * 13 + 72) % 350}" cy="${(i * 77) % 270}" r="${(i % 3) + 0.6}"/>`).join('')}
 ${glyph}</g>
 <path d="M0 290 68 208 143 302 236 242 289 182 360 260V504H0Z" fill="#110f25" opacity=".65"/>
 <path d="M0 233 53 272 95 251 202 328 300 290 360 241V504H0Z" fill="#100e23" opacity=".9"/>
 <rect x="11" y="11" width="338" height="482" rx="17" fill="none" stroke="${light}" stroke-width="3"/>
 <g text-anchor="middle" fill="${light}" font-family="Georgia,serif"><text x="180" y="368" font-size="36">${title}</text>
 <path d="M55 404H305" stroke="${light}"/><text x="180" y="447" font-size="15" letter-spacing="4">WISHCLAW · DEMO</text></g></svg>`;
}
