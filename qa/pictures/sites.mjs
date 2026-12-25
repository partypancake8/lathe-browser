// The placeholder web sites in the README's pictures (qa/pictures.mjs serves them on this Mac only). Every name is made
// up and ends in .example; the landscapes, maps and icons are generated here from fixed numbers, so a new run draws the
// same pages.

/** a small repeatable random number generator */
function random(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** smooth noise in one or two dimensions, 0 to 1 */
function noise(seed) {
  const r = random(seed)
  const grid = Array.from({ length: 4096 }, r)
  const at = (x, y) => grid[((x & 63) + (y & 63) * 64) & 4095]
  const ease = (t) => t * t * (3 - 2 * t)
  return (x, y = 0) => {
    const xi = Math.floor(x)
    const yi = Math.floor(y)
    const u = ease(x - xi)
    const v = ease(y - yi)
    const top = at(xi, yi) * (1 - u) + at(xi + 1, yi) * u
    const low = at(xi, yi + 1) * (1 - u) + at(xi + 1, yi + 1) * u
    return top * (1 - v) + low * v
  }
}

const f = (n) => n.toFixed(1)

/** ridges behind each other in the evening */
function mountains({ seed, w = 1600, h = 900, sky, ridges, sun, trees = true }) {
  const out = []
  const r = random(seed)
  for (let i = 0; i < 70; i++) out.push(`<circle cx="${f(r() * w)}" cy="${f(r() * h * 0.4)}" r="${f(0.5 + r() * 0.9)}" fill="#fff" opacity="${(0.15 + r() * 0.5).toFixed(2)}"/>`)
  if (sun) out.push(`<circle cx="${sun.x * w}" cy="${sun.y * h}" r="${sun.r * 5}" fill="url(#glow${seed})"/><circle cx="${sun.x * w}" cy="${sun.y * h}" r="${sun.r}" fill="${sun.color}"/>`)
  ridges.forEach((color, i) => {
    const n = noise(seed * 31 + i * 7)
    const k = i / Math.max(1, ridges.length - 1)
    const base = h * (0.52 + 0.4 * k)
    const amp = h * (0.34 - 0.2 * k)
    const step = w / 320
    const y = (x) => {
      const t = (x / w) * (4 + i * 1.3) + i * 9
      const peak = 1 - Math.abs(2 * n(t) - 1)
      return base - amp * (peak * 0.75 + 0.3 * n(t * 3.1, 5) + 0.1 * n(t * 9, 9) + 0.045 * n(t * 27, 13)) + amp * 0.5
    }
    let d = `M0 ${h}`
    for (let x = 0; x <= w; x += step) d += `L${f(x)} ${f(y(x))}`
    d += `L${w} ${h}Z`
    if (trees && i >= ridges.length - 2) {
      const size = i === ridges.length - 1 ? 34 : 15
      for (let x = -10; x < w + 10; x += size * (0.22 + r() * 0.4)) {
        const top = size * (0.7 + r() * 0.9)
        const at = y(x) + 6
        d += `M${f(x - size * 0.24)} ${f(at + 8)}L${f(x)} ${f(at - top)}L${f(x + size * 0.24)} ${f(at + 8)}Z`
      }
    }
    out.push(`<path d="${d}" fill="${color}"/>`)
    if (i < ridges.length - 1) out.push(`<rect y="${f(base - amp * 0.2)}" width="${w}" height="${f(h * 0.3)}" fill="url(#mist${seed})" opacity="0.5"/>`)
  })
  const stops = sky.map((c, i) => `<stop offset="${(i / (sky.length - 1)).toFixed(2)}" stop-color="${c}"/>`).join('')
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs><linearGradient id="sky${seed}" x2="0" y2="1">${stops}</linearGradient><linearGradient id="mist${seed}" x2="0" y2="1"><stop stop-color="${sky.at(-1)}" stop-opacity="0"/><stop offset=".5" stop-color="${sky.at(-1)}" stop-opacity=".35"/><stop offset="1" stop-color="${sky.at(-1)}" stop-opacity="0"/></linearGradient><radialGradient id="glow${seed}"><stop stop-color="${sun?.color ?? '#fff'}" stop-opacity=".55"/><stop offset="1" stop-color="${sun?.color ?? '#fff'}" stop-opacity="0"/></radialGradient></defs><rect width="${w}" height="${h}" fill="url(#sky${seed})"/>${out.join('')}</svg>`
}

/** height lines of a made-up valley, with a marked trail */
function contours({ seed, w = 1200, h = 1200 }) {
  const n = noise(seed)
  const cell = 10
  const cols = w / cell
  const rows = h / cell
  const height = (x, y) => n(x / 34, y / 34) * 0.72 + n(x / 13 + 20, y / 13 + 8) * 0.22 + n(x / 6 + 3, y / 6 + 40) * 0.06
  const grid = Array.from({ length: rows + 1 }, (_, y) => Array.from({ length: cols + 1 }, (_, x) => height(x, y)))
  const paths = []
  for (let l = 0; l < 26; l++) {
    const level = 0.16 + l * 0.027
    let d = ''
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const c = [grid[y][x], grid[y][x + 1], grid[y + 1][x + 1], grid[y + 1][x]]
        const p = []
        const cut = (a, b, x1, y1, x2, y2) => {
          if (a < level === b < level) return
          const t = (level - a) / (b - a)
          p.push(`${f((x + x1 + (x2 - x1) * t) * cell)} ${f((y + y1 + (y2 - y1) * t) * cell)}`)
        }
        cut(c[0], c[1], 0, 0, 1, 0)
        cut(c[1], c[2], 1, 0, 1, 1)
        cut(c[2], c[3], 1, 1, 0, 1)
        cut(c[3], c[0], 0, 1, 0, 0)
        for (let i = 0; i + 1 < p.length; i += 2) d += `M${p[i]}L${p[i + 1]}`
      }
    }
    const main = l % 5 === 0
    paths.push(`<path d="${d}" fill="none" stroke="${main ? '#8fa79a' : '#5d7268'}" stroke-width="${main ? 1.7 : 0.9}" opacity="${main ? 0.75 : 0.6}"/>`)
  }
  const trail = 'M270 612C312 564 372 564 408 522S423 444 491 420 610 426 652 378 636 306 704 270 822 264 856 216 882 150 942 120'
  const stop = (x, y, name, dx = 18, dy = 34, anchor = 'start') =>
    `<circle cx="${x}" cy="${y}" r="10" fill="#10181a" stroke="#ffb35c" stroke-width="4"/><text x="${x + dx}" y="${y + dy}" text-anchor="${anchor}">${name}</text>`
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMin slice" aria-hidden="true"><rect width="${w}" height="${h}" fill="#17211f"/>${paths.join('')}<path d="M-20 700C160 640 220 760 420 780S760 860 860 780 1060 700 1220 740" fill="none" stroke="#3f7f96" stroke-width="7" opacity=".8" stroke-linecap="round"/><path d="${trail}" fill="none" stroke="#10181a" stroke-width="12" stroke-linecap="round" opacity=".7"/><path d="${trail}" fill="none" stroke="#ffb35c" stroke-width="5" stroke-linecap="round" stroke-dasharray="1 12"/><g font-family="-apple-system,system-ui" font-size="23" font-weight="650" fill="#f3efe6" stroke="#17211f" stroke-width="6" paint-order="stroke">${stop(270, 612, 'Lower Halden')}${stop(491, 420, 'Birch Hut')}${stop(704, 270, 'Grey Saddle')}${stop(942, 120, 'Lantern Hut', -20, 7, 'end')}</g></svg>`
}

/** the end grain of a log */
function rings({ seed, w = 1600, h = 760 }) {
  const n = noise(seed)
  const cx = w * 0.66
  const cy = h * 0.56
  const out = []
  const tones = ['#6f4526', '#875733', '#7a4c2a', '#9a6840', '#8b5a35']
  for (let i = 74; i > 0; i--) {
    const R = i * 15 + n(i * 0.7) * 11
    let d = ''
    for (let a = 0; a <= 120; a++) {
      const t = (a / 120) * Math.PI * 2
      const s = 1 + 0.17 * (n(Math.cos(t) * 1.6 + 8, Math.sin(t) * 1.6 + 8) - 0.5) + 0.02 * (n(Math.cos(t) * 7 + 20, Math.sin(t) * 7 + i * 0.12 + 20) - 0.5)
      d += `${a ? 'L' : 'M'}${f(cx + Math.cos(t) * R * s * 1.12)} ${f(cy + Math.sin(t) * R * s)}`
    }
    out.push(`<path d="${d}Z" fill="${tones[(i * 7) % 5]}" stroke="#3b2212" stroke-width="${f(0.8 + n(i * 1.9) * 2.6)}" stroke-opacity=".75"/>`)
  }
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs><linearGradient id="shade"><stop stop-color="#14100d" stop-opacity=".93"/><stop offset=".42" stop-color="#14100d" stop-opacity=".55"/><stop offset="1" stop-color="#14100d" stop-opacity=".1"/></linearGradient></defs>${out.join('')}<rect width="${w}" height="${h}" fill="url(#shade)"/></svg>`
}

const icon = (bg, art) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><rect width="64" height="64" rx="15" fill="${bg}"/>${art}</svg>`

/** site icons: plain shapes on a tile */
export const ICONS = {
  halden: icon('#d9743f', '<path d="M8 48 26 20l10 15 6-8 14 21Z" fill="#fff"/>'),
  contour: icon('#2f6b5b', '<g fill="none" stroke="#fff" stroke-width="4.5"><ellipse cx="32" cy="32" rx="21" ry="17"/><ellipse cx="34" cy="31" rx="10.5" ry="7.5"/></g>'),
  grain: icon('#8a5a34', '<g fill="none" stroke="#fff" stroke-width="4.5"><circle cx="32" cy="32" r="19"/><circle cx="32" cy="32" r="9"/></g>'),
  radio: icon('#5a55c9', '<g stroke="#fff" stroke-width="6" stroke-linecap="round"><path d="M16 27v10M27 18v28M38 24v16M49 29v6"/></g>'),
  purlombe: icon('#2a6fd1', '<path d="M25 20 13 32l12 12M39 20l12 12-12 12" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>'),
  planner: icon('#c9485b', '<path d="m17 33 10 10 20-22" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>'),
  tideline: icon('#17809a', '<path d="M8 38c8-14 16-14 24 0s16 14 24 0" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round"/>'),
  kiln: icon('#a8794a', '<path d="M25 14h14v7c10 6 12 24 3 30H22c-9-6-7-24 3-30Z" fill="#fff"/>'),
  almanac: icon('#d0a02c', '<circle cx="32" cy="32" r="13" fill="#fff"/>'),
  library: icon('#4c5a73', '<g fill="#fff"><rect x="15" y="15" width="9" height="34" rx="2"/><rect x="27.5" y="15" width="9" height="34" rx="2"/><rect x="40" y="21" width="9" height="28" rx="2"/></g>')
}

const page = (title, iconUrl, css, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="icon" href="${iconUrl}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0}html{-webkit-font-smoothing:antialiased}body{font:16px/1.55 -apple-system,system-ui,sans-serif}svg{display:block}a{color:inherit;text-decoration:none}::-webkit-scrollbar{display:none}${css}</style></head><body>${body}</body></html>`

const DUSK = { sky: ['#141a33', '#3a3560', '#8d5370', '#e08a62', '#f4bd83'], ridges: ['#8a5f78', '#63496c', '#43375a', '#292642', '#161729', '#0b0d18'], sun: { x: 0.7, y: 0.43, r: 30, color: '#ffe1ad' } }

function halden(at) {
  const card = (art, name, text, km, days) => `<a class="card" href="#"><div class="art">${art}</div><div class="txt"><b>${name}</b><p>${text}</p><span>${km} km</span><span>${days}</span></div></a>`
  return page(
    'Halden Trails',
    at('halden'),
    `body{background:#0b0d18;color:#f5efe8}.hero{position:relative;height:min(66vh,620px);min-height:400px;overflow:hidden}.hero>svg{position:absolute;inset:0;width:100%;height:100%}.hero:after{content:"";position:absolute;inset:0;background:linear-gradient(#0b0d1866,transparent 30%,transparent 62%,#0b0d18)}nav{position:relative;z-index:2;display:flex;gap:28px;align-items:center;padding:22px 40px;font-size:14.5px;font-weight:550}nav b{font-size:18px;letter-spacing:-.01em;margin-right:auto}.lead{position:absolute;z-index:2;left:40px;bottom:64px;max-width:560px}h1{font:600 clamp(40px,5.2vw,66px)/1.02 "New York",ui-serif,Georgia,serif;letter-spacing:-.02em;text-wrap:balance}.lead p{margin:14px 0 22px;font-size:18px;max-width:420px}.go{display:inline-block;background:#f5efe8;color:#17182a;font-weight:650;font-size:15px;padding:11px 20px;border-radius:99px}.cards{position:relative;z-index:3;display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:18px;padding:0 40px 40px;margin-top:-18px}.card{background:#171a2b;border-radius:14px;overflow:hidden}.art{height:128px}.art svg{width:100%;height:100%}.txt{padding:14px 16px 16px}.txt b{font-size:17px}.txt p{color:#c3bfca;font-size:14px;margin:2px 0 10px}.txt span{font-size:13px;font-weight:600;color:#f0b184;margin-right:14px}`,
    `<div class="hero">${mountains({ seed: 5, ...DUSK })}<nav><b>Halden Trails</b><a>Routes</a><a>Huts</a><a>Conditions</a><a>Packing</a></nav><div class="lead"><h1>Long walks between quiet huts</h1><p>Forty marked routes through the Halden valleys, with a warm stove at the end of each day.</p><a class="go" href="#">Plan a route</a></div></div><div class="cards">${card(mountains({ seed: 12, sky: ['#26455c', '#7fa9ae', '#e4d9b6'], ridges: ['#6f9399', '#47707a', '#27505a', '#122f38'], trees: false }), 'Lantern Ridge', 'High ground, wide views', 34, '3 days')}${card(mountains({ seed: 23, sky: ['#1b2f2c', '#4f7a63', '#c9d2a0'], ridges: ['#5f8a6c', '#3c6a52', '#224a3a', '#0f2a22'], trees: false }), 'Birch Hollow', 'Forest paths and a river', 18, '2 days')}${card(mountains({ seed: 41, sky: ['#2a2350', '#7a4f8c', '#efae9f'], ridges: ['#80608f', '#574577', '#352e58', '#1a1935'], trees: false }), 'Grey Saddle', 'The old pass to the coast', 52, '5 days')}</div>`
  )
}

function map(at) {
  const leg = (name, km, up, time) => `<li><b>${name}</b><span>${km} km</span><span>${up} m up</span><em>${time}</em></li>`
  return page(
    'Lantern Ridge map',
    at('contour'),
    `body{background:#17211f;color:#f3efe6;height:100vh;overflow:hidden}.map{position:absolute;inset:0}.map svg{width:100%;height:100%}.box{position:absolute;left:20px;right:20px;bottom:20px;max-width:460px;background:#101816;border-radius:16px;padding:18px 20px 14px}.box h1{font-size:19px;letter-spacing:-.01em}.box p{font-size:14px;color:#b7c4bc}ul{list-style:none;padding:0;margin-top:8px}li{display:flex;gap:14px;font-size:14px;padding:8px 0;border-top:1px solid #2b3834;font-variant-numeric:tabular-nums}li b{flex:1;font-weight:600}li span{color:#b7c4bc}li em{font-style:normal;color:#ffb35c;font-weight:600;width:52px;text-align:right}`,
    `<div class="map">${contours({ seed: 77 })}</div><div class="box"><h1>Lantern Ridge</h1><p>34 km in three days, Lower Halden to Lantern Hut</p><ul>${leg('To Birch Hut', 11, 420, '3 h 40')}${leg('To Grey Saddle', 10, 690, '4 h 10')}${leg('To Lantern Hut', 13, 510, '4 h 50')}</ul></div>`
  )
}

function article(at) {
  return page(
    'Turning a bowl from green ash',
    at('grain'),
    `body{background:#14100d;color:#ede3d8}.top{position:relative;height:400px;overflow:hidden}.top>svg{position:absolute;inset:0;width:100%;height:100%}nav{position:relative;display:flex;gap:26px;padding:22px 44px;font-size:14.5px;font-weight:550}nav b{margin-right:auto;font:600 19px "New York",ui-serif,Georgia,serif}.t{position:absolute;left:44px;right:44px;bottom:38px;max-width:560px}h1{font:600 52px/1.05 "New York",ui-serif,Georgia,serif;letter-spacing:-.02em;text-wrap:balance}.t p{margin-top:12px;font-size:17px;color:#e3d3c2}main{max-width:680px;margin:0 0 0 44px;padding:34px 24px 60px 0;font:19px/1.65 "New York",ui-serif,Georgia,serif}main p{margin-bottom:20px}h2{font-size:26px;margin:30px 0 10px;letter-spacing:-.01em}`,
    `<div class="top">${rings({ seed: 19 })}<nav><b>Slow Grain</b><a>Turning</a><a>Joinery</a><a>Finishes</a></nav><div class="t"><h1>Turning a bowl from green ash</h1><p>Fresh wood cuts like butter and moves like weather. Plan for both.</p></div></div><main><p>Start with a log that was standing last week. Green ash comes off the gouge in long wet ribbons, and the tool stays cool the whole way through.</p><p>Rough the outside first, then hollow the inside until the wall is a tenth as thick as the bowl is wide. A bowl of thirty centimetres wants a three centimetre wall.</p><h2>Let it move</h2><p>Pack the rough bowl in its own shavings and put it somewhere dull. In a few months it will be dry, slightly oval, and ready for a second visit to the lathe.</p></main>`
  )
}

function docs(at) {
  return page(
    'Drawing a chart - Purlombe',
    at('purlombe'),
    `body{background:#fff;color:#22262d}header{display:flex;gap:26px;align-items:center;padding:16px 36px;border-bottom:1px solid #8884;font-size:14.5px;font-weight:550}header b{font-size:17px;margin-right:auto}.w{display:grid;grid-template-columns:170px minmax(0,1fr);gap:30px;padding:34px 36px;max-width:980px}aside{font-size:14.5px;line-height:2.15}aside b{display:block}main{max-width:560px}h1{font-size:38px;line-height:1.15;letter-spacing:-.02em}h2{font-size:23px;margin:28px 0 8px}main p{margin:12px 0;font-size:17px}main a{text-decoration:underline;text-underline-offset:3px}pre{font:14px/1.7 ui-monospace,Menlo,monospace;border:1px solid #8885;border-radius:10px;padding:16px 18px;margin:16px 0;overflow:hidden}`,
    `<header><b>Purlombe</b><a href="#">Guide</a><a href="#">Stitches</a><a href="#">Patterns</a></header><div class="w"><aside><b>Guide</b><a href="#">Install</a><br><a href="#">First swatch</a><br><a href="#">Drawing a chart</a><br><a href="#">Changing yarn</a><br><a href="#">Printing</a></aside><main><h1>Drawing a chart</h1><p>A knitting chart is a grid with one square for each stitch. Write the rows as text and Purlombe draws the grid. See <a href="#">First swatch</a> for the setup.</p><pre>import { chart } from 'purlombe'

const scarf = chart({ stitches: 24 })
scarf.row('k2 p2', { repeat: 6 })

scarf.save('scarf.svg')</pre><h2>Repeating rows</h2><p>A block of rows can be used again. Give it a name, then say how many times to knit it.</p><pre>scarf.block('rib', (b) => {
  b.row('k2 p2').row('p2 k2')
})</pre><p>Charts are drawn in black and white. To add color, <a href="#">pick a yarn for each row</a>.</p></main></div>`
  )
}

/** a page that plays a quiet tone, so the browser has a playing tab */
function radio(at) {
  return page('Harbour Lights - Low Tide Radio', at('radio'), 'body{background:#15142b;color:#fff;padding:60px}', `<h1>Harbour Lights</h1><p>Low Tide Radio</p><audio src="/tone.wav" loop autoplay></audio>`)
}

/** 30 s of a very quiet tone as a WAV file */
export function tone() {
  const rate = 8000
  const samples = rate * 30
  const b = Buffer.alloc(44 + samples * 2)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + samples * 2, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 300), 44 + i * 2)
  return b
}

const PAGES = { 'haldentrails.example': halden, 'contour.example': map, 'slowgrain.example': article, 'purlombe.example': docs, 'lowtide.example': radio }

/** the page of a host; at(name) is the address of a site icon */
export const sitePage = (host, at) => (PAGES[host] ?? (() => page(host, '', '', '')))(at)
