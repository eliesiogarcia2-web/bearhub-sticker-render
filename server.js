'use strict';
/**
 * Bear Hub — microserviço de figurinhas animadas (Video Stickers do Telegram).
 * Sem dependências npm: Node >= 18 (fetch nativo) + ffmpeg com librsvg e libvpx-vp9.
 *
 *   GET  /health      -> { ok: true } (GET / tambem)
 *   POST /animate-one -> 1 figurinha ilustrada animada: { type, imageBase64 }
 *   POST /render-pack -> header X-Sticker-Secret obrigatório (env STICKER_RENDER_SECRET)
 *        entrada:  { symbol, logoUrl, brandName }   (logoBase64 opcional, p/ testes)
 *        saída:    { symbol, stickers: [{ emoji, name, bytes, webmBase64 }] }
 *
 * Cada figurinha: WebM VP9, yuva420p (transparente), 512x512, 30fps, 2.5s, sem áudio, < 256 KB.
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.PORT || 10000);
const SECRET = process.env.STICKER_RENDER_SECRET || '';
const SIZE = 512, FPS = 30, DURATION = 2.5, FRAMES = Math.round(FPS * DURATION);
const MAX_BYTES = 240 * 1024;              // margem abaixo do limite de 256 KB do Telegram
const NEON = '#52FA32', INK = '#030605', GOLD = '#FFC93C';

const TEMPLATES = [
  { name: 'gm',          label: 'GM',          emoji: '☀️', accent: '#FFD93C' },
  { name: 'lfg',         label: 'LFG!',        emoji: '🔥', accent: NEON },
  { name: 'pump',        label: 'PUMP',        emoji: '📈', accent: NEON },
  { name: 'to-the-moon', label: 'TO THE MOON', emoji: '🚀', accent: '#7EE7FF' },
  { name: 'vote',        label: 'VOTE',        emoji: '🐻', accent: NEON },
  { name: 'hold',        label: 'HOLD',        emoji: '💎', accent: '#9BE7FF' },
  { name: 'bullish',     label: 'BULLISH',     emoji: '🐂', accent: NEON },
  { name: '100x',        label: '100X',        emoji: '💯', accent: GOLD },
];

/* ---------- utilidades ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f = (n) => Math.round(n * 100) / 100;
const TAU = Math.PI * 2;
// curvas suaves e periódicas (loop sem salto)
const wave = (p, cycles = 1, phase = 0) => Math.sin(TAU * (cycles * p + phase));
const pulse = (p, cycles = 1, phase = 0) => 0.5 - 0.5 * Math.cos(TAU * (cycles * p + phase));
const easeInOut = (x) => (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2);
// pseudo-aleatório determinístico (mesma arte em todo render)
const rnd = (seed) => { const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

/* ---------- elementos decorativos por template (v2: figurinha de verdade) ---------- */
const FONT = "'Noto Sans Display','Noto Sans',sans-serif";
function aura(cx, cy, r, grad, opacity = 1) {
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#${grad})" opacity="${opacity}"/>`;
}
function sparkles(p, n = 14, seed = 7, color = '#FFFFFF', ymax = 360) {
  let s = '';
  for (let i = 0; i < n; i++) {
    const x = 30 + rnd(seed + i) * 452, y = 24 + rnd(seed + 50 + i) * ymax;
    const tw = 0.3 + 0.7 * pulse(p, 2, rnd(seed + 90 + i));
    const r = (4 + rnd(seed + 130 + i) * 7) * tw;
    s += `<path d="M ${f(x)} ${f(y - r * 2.1)} Q ${f(x + r * 0.32)} ${f(y - r * 0.32)} ${f(x + r * 2.1)} ${f(y)} Q ${f(x + r * 0.32)} ${f(y + r * 0.32)} ${f(x)} ${f(y + r * 2.1)} Q ${f(x - r * 0.32)} ${f(y + r * 0.32)} ${f(x - r * 2.1)} ${f(y)} Q ${f(x - r * 0.32)} ${f(y - r * 0.32)} ${f(x)} ${f(y - r * 2.1)} Z" fill="${color}" opacity="${f(0.9 * tw)}"/>`;
  }
  return s;
}
function particles(p, color, n = 22, seed = 1, ymax = 480) {
  let s = '';
  for (let i = 0; i < n; i++) {
    const q = (p + rnd(seed + i)) % 1;
    const x = 40 + rnd(seed + 100 + i) * 432 + wave(q, 1, rnd(i)) * 16;
    const y = ymax - q * (ymax - 30);
    const r = 2 + rnd(seed + 200 + i) * 4.5;
    s += `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="${color}" opacity="${f(0.9 * Math.sin(Math.PI * q))}"/>`;
  }
  return s;
}
// explosão de cunhas grossas atrás do logo (LFG / 100X) — nada de risquinho
function burst(cx, cy, r, color, p, wedges = 12, opacity = 0.5) {
  const step = 360 / wedges, rot = step * p;
  let s = `<g transform="rotate(${f(rot)} ${cx} ${cy})" opacity="${opacity}" mask="url(#burstMask)">`;
  for (let i = 0; i < wedges; i += 2) {
    const a1 = (TAU * i) / wedges, a2 = (TAU * (i + 1)) / wedges;
    s += `<path d="M ${cx} ${cy} L ${f(cx + r * Math.cos(a1))} ${f(cy + r * Math.sin(a1))} L ${f(cx + r * Math.cos(a2))} ${f(cy + r * Math.sin(a2))} Z" fill="${color}"/>`;
  }
  return s + '</g>';
}
function speedlines(p, color) {
  let s = '';
  for (let i = 0; i < 9; i++) {
    const y = 60 + i * 46 + rnd(i * 3) * 18;
    const len = 70 + rnd(i * 7) * 110;
    const x = ((rnd(i * 11) + p * (0.7 + rnd(i) * 0.6)) % 1.25) * 620 - 90;
    s += `<line x1="${f(x)}" y1="${f(y)}" x2="${f(x + len)}" y2="${f(y)}" stroke="${color}" stroke-width="${5 + rnd(i * 5) * 6}" stroke-linecap="round" opacity="${f(0.16 + rnd(i * 13) * 0.3)}"/>`;
  }
  return s;
}
function lensFlare(p) {
  const t = 0.5 + 0.5 * wave(p, 1);
  const cx = 120 + t * 60, cy = 110 + t * 34;
  let s = `<circle cx="${f(cx)}" cy="${f(cy)}" r="90" fill="url(#flareGrad)"/>`;
  const spots = [[0, 0, 26, 0.5], [70, 44, 13, 0.4], [150, 94, 34, 0.22], [238, 150, 17, 0.3], [330, 208, 46, 0.14]];
  for (const [dx, dy, r, op] of spots) {
    s += `<circle cx="${f(cx + dx)}" cy="${f(cy + dy)}" r="${r}" fill="none" stroke="#FFE9A8" stroke-width="3" opacity="${op}"/>`;
  }
  return s;
}
function candles(p) {
  const data = [[26, 300, 150], [86, 262, 188], [146, 286, 164], [372, 238, 212], [432, 196, 254]];
  let s = '';
  data.forEach(([x, top, h], i) => {
    const bob = wave(p, 1, i * 0.17) * 7;
    s += `<g transform="translate(0 ${f(bob)})">
      <line x1="${x + 21}" y1="${top - 34}" x2="${x + 21}" y2="${top + h + 26}" stroke="${NEON}" stroke-width="7" stroke-linecap="round" opacity="0.85"/>
      <rect x="${x}" y="${top}" width="42" height="${h}" rx="9" fill="url(#candleGrad)" stroke="#050A07" stroke-width="5"/>
      <rect x="${x + 6}" y="${top + 8}" width="11" height="${h - 20}" rx="5" fill="#FFFFFF" opacity="0.35"/></g>`;
  });
  return s;
}
function thickArrow(p) {
  const slide = pulse(p, 1) * 16;
  return `<g transform="translate(${f(20 + slide)} ${f(46 - slide * 0.62)}) scale(0.92)">
    <path d="M 40 392 L 330 208 L 306 168 L 478 150 L 452 322 L 414 282 L 118 452 Z"
      fill="#020403" opacity="0.55" transform="translate(7 12)"/>
    <path d="M 40 392 L 330 208 L 306 168 L 478 150 L 452 322 L 414 282 L 118 452 Z"
      fill="url(#arrowGrad)" stroke="#050A07" stroke-width="9" stroke-linejoin="round"/>
    <path d="M 78 380 L 322 224" stroke="#FFFFFF" stroke-width="13" stroke-linecap="round" opacity="0.4" fill="none"/>
  </g>`;
}
function holoTrail(p) {
  const dash = -p * 420;
  const d = 'M 36 470 C 150 420 190 330 262 268 C 340 200 420 150 486 62';
  return `<path d="${d}" fill="none" stroke="url(#trailGrad)" stroke-width="46" stroke-linecap="round" opacity="0.16"/>
    <path d="${d}" fill="none" stroke="url(#trailGrad)" stroke-width="15" stroke-linecap="round" stroke-dasharray="46 30" stroke-dashoffset="${f(dash)}" opacity="0.95"/>
    <path d="${d}" fill="none" stroke="#FFFFFF" stroke-width="4" stroke-linecap="round" stroke-dasharray="46 30" stroke-dashoffset="${f(dash)}" opacity="0.8"/>`;
}
function planet(p) {
  const dy = wave(p, 1, 0.4) * 9;
  return `<g transform="translate(92 ${f(128 + dy)}) rotate(-14)">
    <circle r="46" fill="url(#planetGrad)" stroke="#050A07" stroke-width="6"/>
    <path d="M -46 -12 Q 0 8 46 -16" fill="none" stroke="#FFFFFF" stroke-width="7" opacity="0.35"/>
    <path d="M -40 16 Q 0 34 42 12" fill="none" stroke="#2B1B69" stroke-width="8" opacity="0.4"/>
    <ellipse rx="78" ry="20" fill="none" stroke="#9BE7FF" stroke-width="9" opacity="0.9"/>
    <ellipse rx="78" ry="20" fill="none" stroke="#FFFFFF" stroke-width="3" opacity="0.7"/>
    <circle cx="-16" cy="-20" r="13" fill="#FFFFFF" opacity="0.35"/>
  </g>`;
}
function holoCard(p) {
  const sheen = -320 + easeInOut(p) * 900;
  return `<g transform="rotate(-4 256 256)">
    <rect x="52" y="52" width="408" height="408" rx="52" fill="#04120A" opacity="0.72"/>
    <rect x="52" y="52" width="408" height="408" rx="52" fill="url(#cardGrad)"/>
    <g clip-path="url(#cardClip)">
      <rect x="${f(sheen)}" y="-80" width="170" height="680" fill="url(#holoGrad)" transform="rotate(20 256 256)"/>
      <circle cx="430" cy="90" r="150" fill="${NEON}" opacity="0.14"/>
      <circle cx="70" cy="440" r="130" fill="#7EE7FF" opacity="0.10"/>
    </g>
    <rect x="52" y="52" width="408" height="408" rx="52" fill="none" stroke="${NEON}" stroke-width="7"/>
    <rect x="66" y="66" width="380" height="380" rx="42" fill="none" stroke="#FFFFFF" stroke-width="2.5" opacity="0.35"/>
  </g>`;
}
function checkBadge(x, y, p) {
  const s = 1 + 0.1 * pulse(p, 2);
  return `<g transform="translate(${x} ${y}) scale(${f(s)})">
    <circle r="52" fill="#020403" opacity="0.5" transform="translate(4 8)"/>
    <circle r="50" fill="url(#checkGrad)" stroke="#050A07" stroke-width="9"/>
    <circle r="40" fill="none" stroke="#FFFFFF" stroke-width="3" opacity="0.55"/>
    <path d="M -24 2 L -7 20 L 27 -19" fill="none" stroke="#FFFFFF" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M -24 2 L -7 20 L 27 -19" fill="none" stroke="#0B3D1E" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" opacity="0.35" transform="translate(0 3)"/>
  </g>`;
}
function facets(p) {
  const polys = [
    '256,26 356,92 330,196 256,150 182,196 156,92',
    '66,150 156,92 182,196 128,308 44,268',
    '446,150 356,92 330,196 384,308 468,268',
    '128,308 256,368 384,308 356,420 156,420',
  ];
  let s = '';
  polys.forEach((pts, i) => {
    const op = 0.2 + 0.18 * pulse(p, 1, i * 0.25);
    s += `<polygon points="${pts}" fill="#9BE7FF" opacity="${f(op)}" stroke="#DFF7FF" stroke-width="3" stroke-opacity="${f(op + 0.25)}"/>`;
  });
  s += `<g opacity="0.95">
    <polygon points="62,120 104,74 146,120 104,196" fill="url(#diamondGrad)" stroke="#050A07" stroke-width="6" stroke-linejoin="round"/>
    <polygon points="62,120 146,120 104,196" fill="#38B6E8" opacity="0.45"/>
    <polygon points="62,120 104,74 104,196" fill="#FFFFFF" opacity="0.35"/>
    <polygon points="392,86 424,50 456,86 424,144" fill="url(#diamondGrad)" stroke="#050A07" stroke-width="6" stroke-linejoin="round"/>
    <polygon points="392,86 456,86 424,144" fill="#38B6E8" opacity="0.45"/>
  </g>`;
  return s;
}
function flames(p) {
  const grow = 1 + 0.05 * wave(p, 2);
  const flame = (cx, w, h, color, op, sway) => {
    const tip = cx + sway;
    return `<path d="M ${cx - w} 448
      C ${cx - w * 1.02} ${448 - h * 0.3} ${cx - w * 0.55} ${448 - h * 0.38} ${cx - w * 0.62} ${448 - h * 0.62}
      C ${cx - w * 0.66} ${448 - h * 0.78} ${cx - w * 0.3} ${448 - h * 0.82} ${tip} ${448 - h}
      C ${cx + w * 0.34} ${448 - h * 0.8} ${cx + w * 0.3} ${448 - h * 0.66} ${cx + w * 0.58} ${448 - h * 0.52}
      C ${cx + w * 0.92} ${448 - h * 0.36} ${cx + w * 1.02} ${448 - h * 0.24} ${cx + w} 448 Z" fill="${color}" opacity="${op}"/>`;
  };
  return `<g transform="translate(256 448) scale(1 ${f(grow)}) translate(-256 -448)">
    ${flame(256, 238, 448, '#0E5A24', 0.8, wave(p, 2) * 16)}
    ${flame(74, 82, 372, '#149A3C', 0.85, wave(p, 2, 0.8) * 12)}
    ${flame(438, 82, 388, '#149A3C', 0.85, wave(p, 2, 0.2) * 12)}
    ${flame(150, 104, 320, '#149A3C', 0.8, wave(p, 2, 0.3) * 13)}
    ${flame(362, 104, 340, '#149A3C', 0.8, wave(p, 2, 0.6) * 13)}
    ${flame(256, 138, 372, NEON, 0.85, wave(p, 2, 0.15) * 12)}
    ${flame(256, 80, 282, '#C6FFB0', 0.9, wave(p, 2, 0.45) * 9)}
  </g>`;
}

/* ---------- moeda protagonista + tipografia 3D ---------- */
function coin(cx, cy, r, p, logoDataUri, opts = {}) {
  const rot = opts.rot || 0, scale = opts.scale || 1, dy = opts.dy || 0;
  const shineX = cx - r * 1.9 + easeInOut(p) * r * 3.8;
  return `<g transform="translate(0 ${f(dy)}) translate(${cx} ${cy}) rotate(${f(rot)}) scale(${f(scale)}) translate(${-cx} ${-cy})">
    <circle cx="${cx + 9}" cy="${cy + 20}" r="${r + 38}" fill="url(#shadowGrad)"/>
    <circle cx="${cx}" cy="${cy}" r="${r + 16}" fill="#050A07"/>
    <circle cx="${cx}" cy="${cy}" r="${r + 16}" fill="none" stroke="${NEON}" stroke-width="3.5" opacity="0.9"/>
    <circle cx="${cx}" cy="${cy}" r="${r + 7}" fill="url(#ringGrad)"/>
    <circle cx="${cx}" cy="${cy}" r="${r - 7}" fill="#0A140E"/>
    <image x="${f(cx - (r - 7) * 1.24)}" y="${f(cy - (r - 7) * 1.24)}" width="${f((2 * r - 14) * 1.24)}" height="${f((2 * r - 14) * 1.24)}"
      preserveAspectRatio="xMidYMid slice" clip-path="url(#coinClip)" href="${logoDataUri}"/>
    <g clip-path="url(#coinClip)">
      <rect x="${f(shineX)}" y="${cy - r - 40}" width="${f(r * 0.62)}" height="${2 * r + 80}"
        fill="url(#shineGrad)" transform="rotate(18 ${cx} ${cy})"/>
      <ellipse cx="${cx - r * 0.36}" cy="${cy - r * 0.58}" rx="${f(r * 0.52)}" ry="${f(r * 0.24)}"
        fill="#FFFFFF" opacity="0.16" transform="rotate(-24 ${cx - r * 0.36} ${cy - r * 0.58})"/>
      <circle cx="${cx}" cy="${cy}" r="${r - 7}" fill="none" stroke="#000000" stroke-width="16" opacity="0.28"/>
    </g>
    <circle cx="${cx}" cy="${cy}" r="${r - 7}" fill="none" stroke="#FFFFFF" stroke-width="3" opacity="0.5"/>
    <path d="M ${f(cx - r * 0.72)} ${f(cy - r * 0.62)} A ${r + 7} ${r + 7} 0 0 1 ${f(cx + r * 0.55)} ${f(cy - r * 0.82)}"
      fill="none" stroke="#FFFFFF" stroke-width="7" stroke-linecap="round" opacity="0.75"/>
  </g>`;
}
function bigText(lines, cx, baseY, rot = -5, scale = 1) {
  // lines: [{text, size, grad, dy, dx}]
  let s = `<g transform="translate(${cx} ${baseY}) rotate(${rot}) scale(${f(scale)})">`;
  for (const ln of lines) {
    const x = ln.dx || 0, y = ln.dy || 0;
    const common = `x="${x}" text-anchor="middle" font-family="${FONT}" font-size="${ln.size}" font-weight="900" letter-spacing="-1"`;
    s += `<text ${common} y="${y + 11}" fill="#020403" stroke="#020403" stroke-width="15" stroke-linejoin="round" paint-order="stroke">${esc(ln.text)}</text>`;
    s += `<text ${common} y="${y + 6}" fill="${ln.extrude || '#0B3D1E'}" stroke="#050A07" stroke-width="13" stroke-linejoin="round" paint-order="stroke">${esc(ln.text)}</text>`;
    s += `<text ${common} y="${y}" fill="url(#${ln.grad})" stroke="#050A07" stroke-width="12" stroke-linejoin="round" paint-order="stroke">${esc(ln.text)}</text>`;
  }
  return s + '</g>';
}
function seal(x, y, rot, symbol, brandName) {
  const label = `${symbol ? '$' + symbol + ' · ' : ''}${(brandName || 'Bear Hub').toUpperCase()}`;
  const w = 52 + label.length * 12.2;
  return `<g transform="translate(${x} ${y}) rotate(${rot})">
    <rect x="${f(-w / 2)}" y="-19" width="${f(w)}" height="38" rx="19" fill="#050A07" opacity="0.92"/>
    <rect x="${f(-w / 2)}" y="-19" width="${f(w)}" height="38" rx="19" fill="none" stroke="${NEON}" stroke-width="3"/>
    <circle cx="${f(-w / 2 + 21)}" cy="0" r="7" fill="${NEON}"/>
    <text x="13" y="7" text-anchor="middle" font-family="${FONT}" font-size="17.5" font-weight="900" letter-spacing="2" fill="${NEON}">${esc(label)}</text>
  </g>`;
}

/* ---------- um frame SVG ---------- */
const PALETTES = {
  gm:            { text: ['#FFF7D6', '#FFD93C', '#F59E0B'], extrude: '#7A4A00', ring: ['#FFF3C4', '#FFC93C', '#B97A06', '#FFE9A8'], aura: '#FFB020' },
  lfg:           { text: ['#E9FFD9', '#52FA32', '#12A150'], extrude: '#0B3D1E', ring: ['#D9FFC9', '#52FA32', '#0E7A34', '#B6FF9E'], aura: '#52FA32' },
  pump:          { text: ['#E9FFD9', '#52FA32', '#0E9A44'], extrude: '#0B3D1E', ring: ['#D9FFC9', '#52FA32', '#0E7A34', '#B6FF9E'], aura: '#52FA32' },
  'to-the-moon': { text: ['#FFFFFF', '#9BE7FF', '#7C5CFF'], extrude: '#2B1B69', ring: ['#E6F7FF', '#7EE7FF', '#7C5CFF', '#C9B8FF'], aura: '#7C5CFF' },
  vote:          { text: ['#FFFFFF', '#B6FF9E', '#52FA32'], extrude: '#0B3D1E', ring: ['#D9FFC9', '#52FA32', '#0E7A34', '#B6FF9E'], aura: '#52FA32' },
  hold:          { text: ['#FFFFFF', '#CDEFFF', '#38B6E8'], extrude: '#0B3A52', ring: ['#FFFFFF', '#BFE9FF', '#5E7C8C', '#EAF9FF'], aura: '#38B6E8' },
  bullish:       { text: ['#F2FFD9', '#52FA32', '#0E9A44'], extrude: '#0B3D1E', ring: ['#D9FFC9', '#52FA32', '#0E7A34', '#B6FF9E'], aura: '#52FA32' },
  '100x':        { text: ['#FFF7D6', '#FFC93C', '#E8890C'], extrude: '#7A4A00', ring: ['#FFF3C4', '#FFC93C', '#B97A06', '#FFE9A8'], aura: '#FFB020' },
};

function frameSVG(tpl, p, logoDataUri, symbol, brandName) {
  const pal = PALETTES[tpl.name];
  const bounce = pulse(p, 2), breathe = wave(p, 1);
  let behind = '', front = '', coinSvg = '', textSvg = '', sealSvg = '';
  let cx = 256, cy = 202, r = 162;

  if (tpl.name === 'gm') {
    behind = aura(256, 205, 252, 'auraGrad') + lensFlare(p) + particles(p, '#FFD93C', 16, 5, 430);
    coinSvg = coin(cx, cy, r, p, logoDataUri, { dy: -12 * bounce, rot: breathe * 1.6 });
    textSvg = bigText([{ text: 'GM', size: 168, grad: 'textGrad', extrude: pal.extrude }], 256, 462, -5, 1 + 0.02 * bounce);
    sealSvg = seal(128, 38, -4, symbol, brandName);
  }
  if (tpl.name === 'lfg') {
    behind = aura(256, 208, 256, 'auraGrad') + burst(256, 208, 330, NEON, p, 12, 0.52) + speedlines(p, NEON) + particles(p, '#FFFFFF', 18, 40, 470);
    coinSvg = coin(cx, cy, 158, p, logoDataUri, { scale: 1 + 0.05 * wave(p, 2), rot: wave(p, 2) * 2 });
    textSvg = bigText([{ text: 'LFG!', size: 148, grad: 'textGrad', extrude: pal.extrude }], 256, 466, -6, 1 + 0.035 * wave(p, 2));
    sealSvg = seal(384, 38, 4, symbol, brandName);
  }
  if (tpl.name === 'pump') {
    behind = aura(220, 200, 240, 'auraGrad') + candles(p);
    coinSvg = coin(212, 196, 150, p, logoDataUri, { dy: -9 * pulse(p, 1), rot: -2 + breathe * 1.4 });
    front = thickArrow(p) + particles(p, NEON, 14, 9, 420);
    textSvg = bigText([{ text: 'PUMP', size: 132, grad: 'textGrad', extrude: pal.extrude }], 262, 472, -5, 1 + 0.02 * bounce);
    sealSvg = seal(128, 38, -4, symbol, brandName);
  }
  if (tpl.name === 'to-the-moon') {
    behind = aura(300, 190, 238, 'auraGrad') + sparkles(p, 20, 7, '#FFFFFF', 380) + planet(p) + holoTrail(p);
    coinSvg = coin(302, 188, 152, p, logoDataUri, { dy: breathe * 13, rot: -6 + breathe * 2.6 });
    textSvg = bigText([
      { text: 'TO THE', size: 72, grad: 'textGrad', extrude: pal.extrude, dy: -98, dx: -66 },
      { text: 'MOON', size: 118, grad: 'textGrad', extrude: pal.extrude, dx: -66 },
    ], 256, 484, -5);
    sealSvg = seal(128, 38, -4, symbol, brandName);
  }
  if (tpl.name === 'vote') {
    behind = aura(256, 240, 262, 'auraGrad') + holoCard(p);
    coinSvg = coin(256, 198, 148, p, logoDataUri, { scale: 1 + 0.03 * bounce });
    front = checkBadge(392, 306, p);
    const tick = symbol ? '$' + symbol : '';
    textSvg = bigText([
      { text: 'VOTE', size: 104, grad: 'textGrad', extrude: pal.extrude, dx: tick ? -86 : 0 },
      ...(tick ? [{ text: tick, size: 66, grad: 'textGrad', extrude: pal.extrude, dx: 128, dy: -6 }] : []),
    ], 256, 468, -5);
    sealSvg = seal(256, 36, -2, '', brandName);
  }
  if (tpl.name === 'hold') {
    behind = aura(256, 205, 250, 'auraGrad') + sparkles(p, 12, 21, '#DFF7FF', 360);
    front = facets(p);
    coinSvg = coin(cx, cy, r, p, logoDataUri, { scale: 1 + 0.02 * breathe });
    textSvg = bigText([{ text: 'HOLD', size: 136, grad: 'textGrad', extrude: pal.extrude }], 256, 466, -5);
    sealSvg = seal(384, 38, 4, symbol, brandName);
  }
  if (tpl.name === 'bullish') {
    behind = aura(256, 250, 256, 'auraGrad') + flames(p) + particles(p, '#C6FFB0', 20, 60, 470);
    coinSvg = coin(256, 208, 156, p, logoDataUri, { dy: -7 * pulse(p, 1), scale: 1 + 0.03 * pulse(p, 1) });
    textSvg = bigText([{ text: 'BULLISH', size: 100, grad: 'textGrad', extrude: pal.extrude }], 256, 474, -5, 1 + 0.02 * bounce);
    sealSvg = seal(128, 38, -4, symbol, brandName);
  }
  if (tpl.name === '100x') {
    behind = aura(256, 200, 256, 'auraGrad') + burst(256, 200, 322, '#FFC93C', p, 16, 0.46) + sparkles(p, 18, 33, '#FFE9A8', 400);
    coinSvg = coin(256, 182, 144, p, logoDataUri, { dy: -8 * bounce, rot: breathe * 2 });
    textSvg = bigText([{ text: '100X', size: 176, grad: 'textGrad', extrude: pal.extrude }], 256, 476, -6, 1 + 0.045 * bounce);
    sealSvg = seal(384, 38, 4, symbol, brandName);
  }

  // clip da moeda acompanha a posição/tamanho de cada composição
  const coinPos = {
    gm: [256, 202, 162], lfg: [256, 202, 158], pump: [212, 196, 150],
    'to-the-moon': [302, 188, 152], vote: [256, 198, 148], hold: [256, 202, 162],
    bullish: [256, 208, 156], '100x': [256, 182, 144],
  }[tpl.name];

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <clipPath id="coinClip"><circle cx="${coinPos[0]}" cy="${coinPos[1]}" r="${coinPos[2] - 7}"/></clipPath>
    <clipPath id="cardClip"><rect x="52" y="52" width="408" height="408" rx="52"/></clipPath>
    <radialGradient id="auraGrad" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${pal.aura}" stop-opacity="0.68"/>
      <stop offset="55%" stop-color="${pal.aura}" stop-opacity="0.26"/>
      <stop offset="100%" stop-color="${pal.aura}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="flareGrad" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#FFF7D6" stop-opacity="0.85"/>
      <stop offset="40%" stop-color="#FFD93C" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#FFD93C" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.ring[0]}"/><stop offset="38%" stop-color="${pal.ring[1]}"/>
      <stop offset="72%" stop-color="${pal.ring[2]}"/><stop offset="100%" stop-color="${pal.ring[3]}"/>
    </linearGradient>
    <linearGradient id="textGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.text[0]}"/><stop offset="52%" stop-color="${pal.text[1]}"/>
      <stop offset="100%" stop-color="${pal.text[2]}"/>
    </linearGradient>
    <linearGradient id="shineGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0"/>
      <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="candleGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#B6FF9E"/><stop offset="45%" stop-color="${NEON}"/><stop offset="100%" stop-color="#0E7A34"/>
    </linearGradient>
    <linearGradient id="arrowGrad" x1="0" y1="1" x2="1" y2="0">
      <stop offset="0%" stop-color="#0E9A44"/><stop offset="55%" stop-color="${NEON}"/><stop offset="100%" stop-color="#D9FFC9"/>
    </linearGradient>
    <linearGradient id="trailGrad" x1="0" y1="1" x2="1" y2="0">
      <stop offset="0%" stop-color="#38B6E8"/><stop offset="55%" stop-color="#7C5CFF"/><stop offset="100%" stop-color="#FF7EE2"/>
    </linearGradient>
    <linearGradient id="cardGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0B2A18" stop-opacity="0.92"/>
      <stop offset="55%" stop-color="#04120A" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#0A1F33" stop-opacity="0.92"/>
    </linearGradient>
    <linearGradient id="holoGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#52FA32" stop-opacity="0"/>
      <stop offset="35%" stop-color="#52FA32" stop-opacity="0.28"/>
      <stop offset="55%" stop-color="#7EE7FF" stop-opacity="0.34"/>
      <stop offset="75%" stop-color="#FF7EE2" stop-opacity="0.26"/>
      <stop offset="100%" stop-color="#FF7EE2" stop-opacity="0"/>
    </linearGradient>
    <radialGradient id="planetGrad" cx="36%" cy="30%" r="85%">
      <stop offset="0%" stop-color="#E6F7FF"/><stop offset="48%" stop-color="#7EE7FF"/>
      <stop offset="82%" stop-color="#7C5CFF"/><stop offset="100%" stop-color="#2B1B69"/>
    </radialGradient>
    <linearGradient id="diamondGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FFFFFF"/><stop offset="55%" stop-color="#9BE7FF"/><stop offset="100%" stop-color="#38B6E8"/>
    </linearGradient>
    <radialGradient id="checkGrad" cx="38%" cy="32%" r="80%">
      <stop offset="0%" stop-color="#C6FFB0"/><stop offset="55%" stop-color="${NEON}"/><stop offset="100%" stop-color="#0E9A44"/>
    </radialGradient>
    <radialGradient id="burstFade" cx="50%" cy="42%" r="52%">
      <stop offset="0%" stop-color="#FFFFFF"/><stop offset="74%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <mask id="burstMask"><rect width="512" height="512" fill="url(#burstFade)"/></mask>
    <radialGradient id="shadowGrad" cx="50%" cy="50%" r="50%">
      <stop offset="62%" stop-color="#000000" stop-opacity="0.5"/>
      <stop offset="84%" stop-color="#000000" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <filter id="blur12" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="12"/></filter>
    <filter id="blur14" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="14"/></filter>
  </defs>
  ${behind}
  ${coinSvg}
  ${front}
  ${textSvg}
  ${sealSvg}
</svg>`;
}


/* ---------- render ---------- */
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} saiu ${code}: ${err.slice(-600)}`))));
  });
}

async function encodeSticker(tpl, logoDataUri, symbol, brandName, dir) {
  const frameDir = path.join(dir, tpl.name);
  fs.mkdirSync(frameDir, { recursive: true });
  for (let i = 0; i < FRAMES; i++) {
    const svg = frameSVG(tpl, i / FRAMES, logoDataUri, symbol, brandName);
    fs.writeFileSync(path.join(frameDir, `f${String(i).padStart(3, '0')}.svg`), svg);
  }
  const out = path.join(dir, `${tpl.name}.webm`);
  // tenta qualidade alta e reduz (crf maior) até caber com margem no limite do Telegram
  for (const crf of [40, 46, 52, 58]) {
    await run('ffmpeg', ['-y', '-filter_threads', '1', '-filter_complex_threads', '1',
      '-threads', '1', '-framerate', String(FPS),
      '-i', path.join(frameDir, 'f%03d.svg'),
      '-an', '-c:v', 'libvpx-vp9', '-threads', '1', '-pix_fmt', 'yuva420p',
      '-b:v', '0', '-crf', String(crf), '-deadline', 'realtime', '-cpu-used', '6',
      '-row-mt', '1', '-auto-alt-ref', '0', '-t', String(DURATION), out]);
    const bytes = fs.statSync(out).size;
    if (bytes <= MAX_BYTES) return { file: out, bytes, crf };
  }
  throw new Error(`figurinha ${tpl.name} passou de 256 KB mesmo com crf alto`);
}

async function normalizeLogo(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bearhub-logo-'));
  try {
    const src = path.join(dir, 'logo-in'), dst = path.join(dir, 'logo.png');
    fs.writeFileSync(src, buf);
    await run('ffmpeg', ['-y', '-filter_threads', '1', '-filter_complex_threads', '1', '-threads', '1', '-i', src, '-threads', '1', '-frames:v', '1',
      '-vf', "scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease", dst]);
    return `data:image/png;base64,${fs.readFileSync(dst).toString('base64')}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function fetchLogo({ logoUrl, logoBase64 }) {
  if (logoBase64) {
    const buf = Buffer.from(logoBase64, 'base64');
    if (!buf.length || buf.length > 8 * 1024 * 1024) throw new Error('logoBase64 inválido');
    return normalizeLogo(buf);
  }
  if (!logoUrl || !/^https?:\/\//i.test(logoUrl)) throw new Error('logoUrl http(s) obrigatório');
  const res = await fetch(logoUrl, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
  if (!res.ok) throw new Error(`logo respondeu HTTP ${res.status}`);
  const type = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
  if (!/^image\/(png|jpe?g|webp|gif)$/.test(type)) throw new Error(`tipo de logo não suportado: ${type}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > 8 * 1024 * 1024) throw new Error('logo vazio ou maior que 8 MB');
  return normalizeLogo(buf);
}

async function renderPack(input) {
  const symbol = String(input.symbol || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toUpperCase();
  const brandName = String(input.brandName || 'Bear Hub').slice(0, 24);
  const logoDataUri = await fetchLogo(input);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bearhub-stickers-'));
  try {
    const stickers = new Array(TEMPLATES.length);
    let next = 0;
    async function worker() {
      while (next < TEMPLATES.length) {
        const i = next++;
        const tpl = TEMPLATES[i];
        const { file, bytes } = await encodeSticker(tpl, logoDataUri, symbol, brandName, dir);
        stickers[i] = {
          emoji: tpl.emoji, name: tpl.name, bytes,
          webmBase64: fs.readFileSync(file).toString('base64'),
        };
      }
    }
    await Promise.all(Array.from({ length: 1 }, worker));
    return { symbol, stickers };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------- /animate-pack: anima as 10 artes ilustradas do /stickers ---------- */
const ANIMATE_TYPES = ['gm', 'gn', 'lfg', 'hodl', 'wagmi', 'pump', 'rekt', 'dyor', 'fud', 'moon'];
const ANIMATE_EMOJI = { gm: '☀️', gn: '🌙', lfg: '🔥', hodl: '💎', wagmi: '🎉',
  pump: '📈', rekt: '💀', dyor: '🔍', fud: '✋', moon: '🚀' };

async function animatePack(input) {
  // entrada: { stickers: [{ type, imageBase64 }] } ou { images: { gm: "<base64>", ... } }
  const images = {};
  if (Array.isArray(input.stickers)) {
    for (const s of input.stickers) if (s && s.type) images[String(s.type)] = s.imageBase64;
  }
  if (input.images && typeof input.images === 'object') Object.assign(images, input.images);
  const missing = ANIMATE_TYPES.filter((k) => !images[k]);
  if (missing.length) throw new Error(`faltam artes: ${missing.join(', ')}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bearhub-animate-'));
  try {
    const inDir = path.join(dir, 'in'), outDir = path.join(dir, 'out');
    fs.mkdirSync(inDir); fs.mkdirSync(outDir);
    for (const kind of ANIMATE_TYPES) {
      const buf = Buffer.from(String(images[kind]).replace(/^data:image\/\w+;base64,/, ''), 'base64');
      if (!buf.length || buf.length > 4 * 1024 * 1024) throw new Error(`arte ${kind} inválida`);
      fs.writeFileSync(path.join(inDir, `${kind}.png`), buf);
    }
    // motor 2D em animate.py (Pillow+numpy+ffmpeg): preserva a arte, só anima
    await run('python3', [path.join(__dirname, 'animate.py'),
      '--input-dir', inDir, '--output-dir', outDir]);
    const stickers = ANIMATE_TYPES.map((kind) => {
      const file = path.join(outDir, `${kind}.webm`);
      return { emoji: ANIMATE_EMOJI[kind], name: kind,
        bytes: fs.statSync(file).size,
        webmBase64: fs.readFileSync(file).toString('base64') };
    });
    return { stickers };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------- /animate-one: anima 1 arte por chamada (Render Free, 0.1 CPU) ---------- */
// entrada: { type: "<kind>", imageBase64: "<base64 PNG>" }
// saida:   { sticker: { emoji, name, bytes, webmBase64 } }
// 1 figurinha por requisicao termina bem antes do timeout HTTP; o bot
// chama 10 vezes (1 por tipo) e guarda o progresso entre as chamadas.
async function animateOne(input) {
  const raw = String((input && input.type) || '').trim().toLowerCase();
  const kind = raw === 'pump-it' ? 'pump' : raw === 'to-the-moon' ? 'moon' : raw;
  if (!ANIMATE_TYPES.includes(kind)) throw new Error(`tipo inválido: ${raw || '(vazio)'}`);
  if (!input.imageBase64 || typeof input.imageBase64 !== 'string') throw new Error(`arte ${kind} inválida`);
  const buf = Buffer.from(input.imageBase64.replace(/^data:image\/[\w.+-]+;base64,/, ''), 'base64');
  if (!buf.length || buf.length > 4 * 1024 * 1024) throw new Error(`arte ${kind} inválida`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bearhub-animate-one-'));
  try {
    const inDir = path.join(dir, 'in'), outDir = path.join(dir, 'out');
    fs.mkdirSync(inDir); fs.mkdirSync(outDir);
    fs.writeFileSync(path.join(inDir, `${kind}.png`), buf);
    await run('python3', [path.join(__dirname, 'animate.py'),
      '--input-dir', inDir, '--output-dir', outDir, '--only', kind]);
    const file = path.join(outDir, `${kind}.webm`);
    return { sticker: { emoji: ANIMATE_EMOJI[kind], name: kind,
      bytes: fs.statSync(file).size,
      webmBase64: fs.readFileSync(file).toString('base64') } };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------- HTTP ---------- */
let busy = Promise.resolve(); // 1 render por vez: protege o free tier
function enqueue(job) {
  const runJob = busy.then(job, job);
  busy = runJob.catch(() => {});
  return runJob;
}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/* ---------- proxy GeckoTerminal estrito (alertas de compra do bot) ---------- */
const GT_PATH_RE = /^networks\/(solana|eth|base|bsc|robinhood|chiliz-chain|xrpl)\/(?:tokens\/[A-Za-z0-9._:-]{1,128}\/pools|pools\/[A-Za-z0-9._:-]{1,128}\/trades(?:\?trade_volume_in_usd_greater_than=\d{1,12}(?:\.\d{1,8})?)?)$/;
async function handleGtProxy(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  if (!SECRET) return sendJson(res, 503, { error: 'STICKER_RENDER_SECRET não configurado' });
  if (req.headers['x-sticker-secret'] !== SECRET) return sendJson(res, 401, { error: 'unauthorized' });
  const raw = String(req.url || '');
  const qIndex = raw.indexOf('?');
  const params = new URLSearchParams(qIndex >= 0 ? raw.slice(qIndex + 1) : '');
  const gtPath = params.get('path') || '';
  if (!GT_PATH_RE.test(gtPath)) return sendJson(res, 400, { error: 'invalid path' });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const upstream = await fetch('https://api.geckoterminal.com/api/v2/' + gtPath, {
      headers: {
        accept: 'application/json',
        'user-agent': 'Mozilla/5.0 (compatible; BearHubTrackerBot/1.0; +https://t.me/BearHubTrackerBot)',
      },
      signal: ctl.signal,
      redirect: 'manual',
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (err) {
    return sendJson(res, 502, { error: 'upstream failed' });
  } finally {
    clearTimeout(timer);
  }
}
/* ---------- proxy DexScreener estrito (varredura em lote do bot) ---------- */
const DEX_PATH_RE = /^tokens\/v1\/(solana|ethereum|base|bsc|robinhood|chiliz|xrpl)\/[A-Za-z0-9._:-]+(?:,[A-Za-z0-9._:-]+){0,29}$/;
async function handleDexProxy(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  if (!SECRET) return sendJson(res, 503, { error: 'STICKER_RENDER_SECRET não configurado' });
  if (req.headers['x-sticker-secret'] !== SECRET) return sendJson(res, 401, { error: 'unauthorized' });
  const raw = String(req.url || '');
  const qIndex = raw.indexOf('?');
  const params = new URLSearchParams(qIndex >= 0 ? raw.slice(qIndex + 1) : '');
  const dexPath = params.get('path') || '';
  if (!DEX_PATH_RE.test(dexPath)) return sendJson(res, 400, { error: 'invalid path' });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const upstream = await fetch('https://api.dexscreener.com/' + dexPath, {
      headers: {
        accept: 'application/json',
        'user-agent': 'Mozilla/5.0 (compatible; BearHubTrackerBot/1.0; +https://t.me/BearHubTrackerBot)',
      },
      signal: ctl.signal,
      redirect: 'manual',
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (err) {
    return sendJson(res, 502, { error: 'upstream failed' });
  } finally {
    clearTimeout(timer);
  }
}
const server = http.createServer(async (req, res) => {
  try {
    const pathname = String(req.url || '').split('?')[0];
    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) return sendJson(res, 200, { ok: true });
    if (pathname === '/gt-proxy') return handleGtProxy(req, res);
    if (pathname === '/dex-proxy') return handleDexProxy(req, res);
    if (req.method !== 'POST' || !['/render-pack', '/animate-pack', '/animate-one'].includes(pathname)) return sendJson(res, 404, { error: 'not found' });
    if (!SECRET) return sendJson(res, 503, { error: 'STICKER_RENDER_SECRET não configurado' });
    if (req.headers['x-sticker-secret'] !== SECRET) return sendJson(res, 401, { error: 'unauthorized' });

    const chunks = []; let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 24 * 1024 * 1024) return sendJson(res, 413, { error: 'body muito grande' });
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const result = await enqueue(() =>
      pathname === '/animate-one' ? animateOne(input)
        : pathname === '/animate-pack' ? animatePack(input) : renderPack(input));
    return sendJson(res, 200, result);
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { error: String(err.message || err) });
  }
});

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => console.log(`sticker render ouvindo na porta ${PORT}`));
}
module.exports = { renderPack, animatePack, animateOne, TEMPLATES, frameSVG };
