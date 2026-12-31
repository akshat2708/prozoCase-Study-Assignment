import React, { useState, useRef, useEffect, useCallback, memo } from 'react'
import { createWorker } from 'tesseract.js'

/* ───────────────────────── Field definitions ───────────────────────── */

const FIELDS = [
  { key: 'tracking', label: 'AWB No' },
  { key: 'length', label: 'Length' },
  { key: 'width', label: 'Width / Breadth' },
  { key: 'height', label: 'Height' },
  { key: 'weight', label: 'Weight' },
]

const STATUS = {
  pending: 'Pending',
  processing: 'Reading…',
  done: 'Extracted',
  incomplete: 'Missing info',
  invalid: 'Not a label',
  error: 'Error',
}

const DEFECTS_PER_PAGE = 10
const isDefective = (r) => ['incomplete', 'invalid', 'error'].includes(r.status)
const getMissingFields = (data) => FIELDS.filter((f) => !data[f.key]).map((f) => f.label)

/* ───────────────────────── Image preprocessing ───────────────────────── */

const luminance = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b

// Coloured (e.g. yellow) overlay text. White parcel labels are NOT matched.
const isColoredText = (r, g, b) => {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  return max > 140 && (max - min) / max > 0.55
}

const isWhiteText = (r, g, b) =>
  luminance(r, g, b) > 200 && Math.max(r, g, b) - Math.min(r, g, b) < 40

const loadImage = (file) =>
  new Promise((resolve, reject) => {
    const img = new Image()
    const url = URL.createObjectURL(file)
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = (err) => {
      URL.revokeObjectURL(url)
      reject(err)
    }
    img.src = url
  })

const makeCanvas = (width, height) => {
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(width)
  canvas.height = Math.round(height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  return { canvas, ctx }
}

// Bounding box of all pixels that pass `test`, ignoring isolated noise.
const findTextBounds = (img, test) => {
  const { width, height } = img
  const { ctx } = makeCanvas(width, height)
  ctx.drawImage(img, 0, 0)
  const data = ctx.getImageData(0, 0, width, height).data

  const cols = new Uint32Array(width)
  const rows = new Uint32Array(height)
  let total = 0
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 4
      if (test(data[i], data[i + 1], data[i + 2])) {
        cols[x]++
        rows[y]++
        total++
      }
    }
  }
  if (total < 150) return null

  const x0 = cols.findIndex((c) => c >= 3)
  const y0 = rows.findIndex((c) => c >= 3)
  if (x0 < 0 || y0 < 0) return null
  let x1 = width - 1
  let y1 = height - 1
  while (cols[x1] < 3) x1--
  while (rows[y1] < 3) y1--

  const pad = 24
  const x = Math.max(0, x0 - pad)
  const y = Math.max(0, y0 - pad)
  return { x, y, w: Math.min(width, x1 + pad) - x, h: Math.min(height, y1 + pad) - y }
}

// Crop to the overlay and turn it into clean black text on white.
const binarize = (img, box, test) => {
  const scale = Math.min(3, Math.max(1, 1400 / box.w))
  const { canvas, ctx } = makeCanvas(box.w * scale, box.h * scale)
  ctx.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, canvas.width, canvas.height)
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const d = image.data
  for (let i = 0; i < d.length; i += 4) {
    const v = test(d[i], d[i + 1], d[i + 2]) ? 0 : 255
    d[i] = d[i + 1] = d[i + 2] = v
    d[i + 3] = 255
  }
  ctx.putImageData(image, 0, 0)
  return canvas.toDataURL('image/png')
}

// Whole image in high-contrast grayscale (for printed labels / camera photos).
const enhance = (img) => {
  const longest = Math.max(img.width, img.height)
  const scale = longest < 1600 ? 2 : Math.min(1, 3000 / longest)
  const { canvas, ctx } = makeCanvas(img.width * scale, img.height * scale)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const d = image.data
  for (let i = 0; i < d.length; i += 4) {
    const v = (luminance(d[i], d[i + 1], d[i + 2]) - 128) * 1.35 + 128
    d[i] = d[i + 1] = d[i + 2] = v
  }
  ctx.putImageData(image, 0, 0)
  return canvas.toDataURL('image/png')
}

/* ───────────────────────── Text parsing ───────────────────────── */

// A number that contains at least one real digit and may include OCR look-alikes.
const NUMBER = /(?<![A-Za-z])[OoIl|]*\d[\dOoIl|SsZz]*(?:\s?[.,]\s?[\dOoIl|SsZz]+)?/

const fixDigits = (s) =>
  s
    .replace(/[Oo]/g, '0')
    .replace(/[Il|]/g, '1')
    .replace(/[Ss]/g, '5')
    .replace(/[Zz]/g, '2')
    .replace(/\s/g, '')
    .replace(',', '.')

const normalizeUnit = (unit, fallback) => {
  const u = (unit || '').toLowerCase()
  if (/^(kg|kgs|kq|kqs|k9|kilo|kilos|kilograms?)$/.test(u)) return 'kg'
  if (/^(g|gm|gms|gr|qm|grams?)$/.test(u)) return 'gm'
  if (/^(lb|lbs|pounds?)$/.test(u)) return 'lb'
  if (/^(oz|ounces?)$/.test(u)) return 'oz'
  if (/^(cm|cms|crn)$/.test(u)) return 'cm'
  if (/^(mm|mms)$/.test(u)) return 'mm'
  if (/^(in|inch|inches)$/.test(u)) return 'in'
  return fallback
}

// Full words match anywhere; single letters (L/W/H) only at line start with ":" or "=".
const LABELS = {
  length: /(?<![a-z])(?:len[gq9]th|len)(?![a-z])|^\W*l\s*[:=]/i,
  width: /(?<![a-z])(?:w[il1|]dth|wid)(?![a-z])|^\W*w\s*[:=]/i,
  height: /(?<![a-z])(?:he[il1|][gq9]ht|hgt|ht)(?![a-z])|^\W*h\s*[:=]/i,
  weight: /(?<![a-z])(?:we[il1|][gq9]ht|wght|wgt|wt|mass)(?![a-z])/i,
}

const readLabeled = (lines, label, defaultUnit) => {
  for (let i = 0; i < lines.length; i++) {
    const found = lines[i].match(label)
    if (!found) continue
    let rest = lines[i].slice(found.index + found[0].length)
    // Value sometimes wraps onto the next line.
    if (!NUMBER.test(rest) && /^\W*$/.test(rest)) rest = lines[i + 1] || ''
    const num = rest.match(NUMBER)
    if (!num) continue
    const value = fixDigits(num[0])
    if (!(parseFloat(value) > 0)) continue
    const unit = rest.slice(num.index + num[0].length).match(/^\s*([a-z0-9]{1,9})/i)
    return `${value} ${normalizeUnit(unit?.[1], defaultUnit)}`
  }
  return ''
}

const readTracking = (lines) => {
  const labeled =
    /\b(?:AWB|A\.W\.B\.?|TRACKING|BARCODE|WAYBILL|CONSIGNMENT|DOCKET)(?:[\s_]*(?:NO|NUMBER|ID))?\s*[.:#=-]*\s*([A-Z0-9-]{8,24})/i
  const clean = (v) => {
    const s = v.replace(/^-+|-+$/g, '')
    // Only repair look-alikes when the code is numeric (keeps prefixes such as "SF" intact).
    return /^[\dOoIl|]+$/.test(s) ? fixDigits(s) : s.toUpperCase()
  }
  for (const line of lines) {
    const m = line.match(labeled)
    if (m && (m[1].match(/\d/g) || []).length >= 6) return clean(m[1])
  }
  const text = lines.join('\n')
  const m = text.match(/\b([A-Z]{2,4}\d{8,14}[A-Z]{0,2})\b/) || text.match(/\b(\d{12,18})\b/)
  return m ? clean(m[1]) : ''
}

const parseLabelText = (rawText) => {
  const lines = (rawText || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

  const data = {
    tracking: readTracking(lines),
    length: readLabeled(lines, LABELS.length, 'cm'),
    width: readLabeled(lines, LABELS.width, 'cm'),
    height: readLabeled(lines, LABELS.height, 'cm'),
    weight: readLabeled(lines, LABELS.weight, 'gm'),
  }

  const text = lines.join(' ')
  const dims = text.match(
    /(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(cm|mm|in)?/i
  )
  if (dims) {
    const unit = (dims[4] || 'cm').toLowerCase()
    data.length = data.length || `${dims[1]} ${unit}`
    data.width = data.width || `${dims[2]} ${unit}`
    data.height = data.height || `${dims[3]} ${unit}`
  }
  if (!data.weight) {
    const w = text.match(/\b(\d+(?:\.\d+)?)\s*(kgs?|gms?|grams?|g|lbs?|oz)\b/i)
    if (w) data.weight = `${w[1]} ${normalizeUnit(w[2], 'gm')}`
  }
  return data
}

/* ───────────────────── Sorter overlay reader (fixed pixel font) ───────────────────── */

// Units printed by the sorter. The image shows bare numbers, so change these if yours differ.
const SORTER_DIM_UNIT = 'mm'
const SORTER_WEIGHT_UNIT = 'gm'

// Character shapes of the sorter font: [10x14 ink grid as hex, width, height, top offset].
const FONT = {
  "(": ["00000aaacd0007ffa00005ffffa00005ffc20000ffffa00000ffffa00000ffffa00000ffffa00000ffffa00000ffffa0000005ffa0000005ffffa000000affa00000000affff",0.43,1.01,0],
  ")": ["caaac30000330affd000000affff8000000aff5000000affff00000affff00000affff00000affff00000affff00000affff00000aff50000affff50000afda000dfffd30000",0.43,1.01,0],
  "-": ["affffffffadffffffffdffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",0.57,0.15,0.5],
  ".": ["fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffcfffffffffc",0.21,0.21,0.79],
  "0": ["015eeee5100ffffffff10fa0000af1fc00000afffc0000affffc0009f5cffc004d50cffc04d500cffc4e9000cfffea0000cfffa00000cf0fa0000af10ffffffff1016ffff510",0.78,1,0],
  "1": ["0001ff1000006fff1000ffffff1000ffffff10000001ff10000002ff10000002ff10000002ff10000002ff10000002ff10000002ff10000001ff1000fffffffffeeeeeeeeedd",0.57,1,0],
  "2": ["01ffffff100ffffffff0ffa0000afefc000000cffc00000aff000000aff0000006ef1000005ff5000005ff5000005ff5000001ff8000000ffa000000ffffffffffeeeeeeeeee",0.78,1,0],
  "3": ["01eeeeee100ffffffff0ffa0000afffc000000cf00000000cf0000000aff004bbbbdf1005fffff100000000ad000000000cefc000000cfffa0000aff0ffffffff003ffffff10",0.78,1,0],
  "4": ["000008ff1000005fff200005ffff20005ff5af2001ff80af200ff900af20cf9000af20fc0000af10ffffffffeeffffffffff000000af10000000af20000000af20000000ae10",0.78,1,0],
  "5": ["eeeeeeeeeffffffffffffd00000000fd00000000fd00000000efffffff101eeeeeefb00000000afd00000000df00000000dfed000000cfffa0000aff0ffffffff002ffffff20",0.79,1,0],
  "6": ["00005fff100005ffff10005ff5000001ff8000001ffa0000000fa0000000dfeccccc10ffeddddee1ffa0000afffb000000bffb000000bfffa0000aff0ffffffff102eeeeee10",0.78,1,0],
  "7": ["ceeeeeeeeedfffffffff0000000af00000000af0000000af00000000af00000004d500000006f50000004e500000005f50000005f500000005f50000005f800000005f800000",0.79,1,0],
  "8": ["006eeee50001ffffff101ffa00aff11fa0000af11fa0000af11efa00afe102feddef201eeccccee1efa0000afefa000000bffa000000bfffa0000aff1ffffffff102ffffff20",0.78,1,0],
  "9": ["01eeeeee100efffffff0efa0000affec000000cfec000000cfcfa0000aff0cfeeeefff00bbbbbefc0000000af00000009ff0000008ff0000005ff50001ffff500000fff50000",0.79,1,0],
  ":": ["ffffffffffffffffffffffffffffffffffffffff888888888800000000000000000000000000000000000000009999999999ffffffffffffffffffffffffffffffffffffffff",0.21,0.64,0.29],
  "A": ["0000fe00000000fd0000000ffff000000ffff000000feff00000ff00ff0000ff00ff0000fd00df000ff0000fe02ffffffff00ffffffff0ff000000ffff000000fffe000000fe",0.71,1,0],
  "B": ["fffffff100ffffffff00ff0000fff0ff00000ff0ff00000ff0ff0000ffd0ffffffff00ffaaaaaff0ff00000fffff000000ffff000000ffff00000ffffffffffff0ffffffff00",0.71,1,0],
  "D": ["eeeeeee000ffffffff00ff0000fff0ff00000ff0ff000000ffff000000ffff000000ffff000000ffff000000ffff000000ffff00000ff0ff0000fff0ffffffff00fffffff100",0.71,1,0],
  "G": ["000caaacd000ffffffff0dff0000ff0ff0000000ff00000000ff00000000ff000fffffff000fffffff000000ffff000000ff0ff00000ff0fff0000ff00ffffffff000fffffff",0.72,1.01,0],
  "H": ["cc000000acff000000ffff000000ffff000000ffff000000ffff000000ffffffffffffffffffffffff000000ffff000000ffff000000ffff000000ffff000000fdaa000000a7",0.72,1.01,0],
  "I": ["afffffffffafffffffff000afff000000afff000000afff000000afff000000afff000000afff000000afff000000afff000000afff000000afff000afffffffffafffffffff",0.43,1,0],
  "K": ["ff000000ffff00000fffff0000fff0ff000fff00ff00fff000ff0ff80000fffff00000ffaff00000ff0ffc0000ff00fff000ff000fff00ff0000fff0ff00000fffff000000ff",0.71,1,0.01],
  "L": ["ed00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ffffffffffffffffffff",0.71,1,0],
  "N": ["ff200000fffff00000fffff00000ffffff0000ffff0ff000ffff0cf000ffff00ff00ffff00af00ffff000ff0ffff000ff0ffff0000dfffff00000fffff00000ffffc000000fd",0.71,1,0],
  "S": ["00ffffff003ffffffff0fff0000fffff000000ffff00000000fff00000003ffffffd0000fffffff00000000fff00000000ffff000000fffff0000fff0ffffffff000ffffff00",0.71,1,0],
  "T": ["afffffffffcfffffffff0000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff00000000ff0000",0.57,1,0],
  "V": ["ff000000ffff000000ffff000000ff0ff0000ff03ff0000ff03ff0000ff000fa00af0000ff00ff0000ff00ff00000ffff000000ffff000000ffff0000000fa00000000fa0000",0.71,1,0],
  "W": ["cd000000cdff000000feff000000feff000000feff000000feff000000feff000000feff00cc00feff00fd00feff0effe0feffff00fffefff0000ffefff0000ffeff100001fd",0.71,1,0],
  "X": ["bc000000daef000000fe0ff0000ff00ff0000ff000ff00ff00000ffff0000000ff00000000ff0000000effe00000ef00ff000ff0000ff00ff0000ff0ef000000fdbc000000ca",0.72,1,0],
  "_": ["cbbbbbbbbbeeeeeeeeeeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",0.78,0.14,1],
  "a": ["00fffffff005fffffff50fffffffff02100001ff00555555ff00ffffffff0affffffff1faaaaaaffff000000ffff000000ffff555555ffffffffffff4fffffffff0efffffffe",0.72,0.65,0.36],
  "c": ["00ffffff0005ffffff500ffffffff0aff00000faff50000055ff00000000ff00000000ff00000000ff00000000ff800000a9aff55555fa0ffffffff004ffffff5000efffff00",0.71,0.65,0.36],
  "d": ["00000000ff00000000ff00000000ff00000000ff00000000ff00fffff0ff5ffaaaffffffa000aaffff000000ffff000000ffff000000fffff00000ff0fffffffff00ffffffff",0.71,1,0],
  "e": ["00ffffff0005ffffff601ffffffff0bff00001fbfff44444fffffffffffefffffffff3ffaaaaaaa0ff00000000ff90000000cff22222201ffffffff006ffffff5000ffffff00",0.71,0.64,0.36],
  "g": ["00ffffffff0affffffff6ff55555ffffa00000ffff000000ffffc0000cff6ff8888fff09fffffaff00fffff0ff00000000ff0000000aff0555555ff80fffffffb00effffff00",0.71,0.78,0.37],
  "h": ["ff30000000ff30000000ff30000000ff30000000ff30000000ff3afffa00ffddccdec0ffd4004dfcff300003ffff300003ffff300003ffff300003ffff300003ffef300003fe",0.65,1,0],
  "i": ["0009dda000000affa0000003553000025555400005ffffa00004aeffa000000affa000000affa000000affa000000affa000000affa000555cffc555ffffffffffffffffffff",0.42,0.86,0.14],
  "k": ["cc80000000ffa0000000ffa0000000ffa0000000ffa0000000ffa000afa0ffa00fffa0ffa0fff500ffffff0000ffffff0000ff80fff500ffa00fffa0ffa000afffdf800007fd",0.57,1.01,0],
  "l": ["08eeefa00009ffffa000000bffa000000affa000000bffa000000affa000000affa000000bffa000000bffa000000bffa000000bffa000000bffa000fffffffffffffffffffe",0.42,1,0],
  "m": ["a0ff00ff00d5ff55ff50fffffffff0fffffffffbff88ff88ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffed00dd00ed",0.7,0.64,0.37],
  "n": ["fffffffb00fffffffd50fffffffff0ff20005ffaff100027ffff100002ffff100002ffff100002ffff100002ffff100002ffff100002ffff100002ffff100002ffee100002ed",0.64,0.64,0.36],
  "o": ["00ffffff0005ffffff500ffffffff0bff1000ffbff700007ffff000000ffff000000ffff000000ffff000000ffff900009ffbff3333ffb0ffffffff006ffffff5000effffe00",0.71,0.64,0.36],
  "p": ["dfffffff00ffffffffa0ff55555ff3ff00000afaff000000faff000000faff500007fafff3555fdafffffffff0ff0fffff00ff05555500ff00000000ff00000000ff00000000",0.72,0.78,0.35],
  "r": ["ef2afffff0ff9cfffff6fffffffffffff50001ffff93000088ff30000000ff20000000ff30000000ff30000000ff30000000ff30000000ff20000000ff20000000df20000000",0.64,0.64,0.36],
  "s": ["0cffffffa05dffffffc5ffffffffffef72000020ef94444430efffffffa01cfffffffb07aaaaacff00000005ff00000006ff34444448ffffffffffff5dffffffc50aeeeeeea0",0.56,0.64,0.36],
  "t": ["006fe00000006ff00000006ff00000006ff000009acffaaa70ffffffffa0559ff55530006ff00000006ff00000006ff00000006ff00000006ff33332006fffffff0001fffffe",0.57,0.93,0.08],
  "u": ["fe000000ffff000000ffff000000ffff000000ffff000000ffff000000ffff000000ffff000000ffff000000ffff900008ffbff3333fff0fffffffff05fffff5ff00fffff0ff",0.71,0.64,0.36],
  "w": ["ff00fd00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff00ff00ffff0ffff0ff7f8ffff8f52fffaafff00fff00fff005f5005f5000f0000f00",0.71,0.65,0.37],
  "y": ["ff50000afcff50000afa7d83005cc30afa00ff800afa00ff8000adaaf500007ffff500005cffa3000005ff00000005ff0000005cf50000007ff00000008fc000000afa000000",0.57,0.78,0.37],
}
const GLYPHS = Object.entries(FONT).map(([char, [grid, ...shape]]) => ({
  char,
  cells: Array.from(grid, (c) => parseInt(c, 16) / 15),
  shape,
}))

// Finds text lines and characters in the white fixed-font overlay at the top-left.
const segmentOverlay = (img, scale, threshold) => {
  // The overlay sits in the top-left 30% of the image; enlarge it when the text is small.
  const sw = Math.round(img.width * 0.3)
  const sh = Math.round(img.height * 0.3)
  const { canvas, ctx } = makeCanvas(sw * scale, sh * scale)
  ctx.drawImage(img, 0, 0, sw, sh, 0, 0, canvas.width, canvas.height)
  const W = canvas.width
  const H = canvas.height
  const d = ctx.getImageData(0, 0, W, H).data
  const ink = new Uint8Array(W * H)
  for (let i = 0; i < ink.length; i++) ink[i] = Math.min(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]) > threshold ? 1 : 0

  // [start, end) ranges where `has(i)` is true
  const runs = (length, has) => {
    const out = []
    for (let i = 0, start = -1; i <= length; i++) {
      const on = i < length && has(i)
      if (on && start < 0) start = i
      if (!on && start >= 0) {
        out.push([start, i])
        start = -1
      }
    }
    return out
  }
  const rowHasInk = (y) => ink.subarray(y * W, (y + 1) * W).includes(1)

  return runs(H, rowHasInk)
    .filter(([a, b]) => b - a >= 10)
    .map(([top, bottom]) => {
      const glyphs = runs(W, (x) => {
        for (let y = top; y < bottom; y++) if (ink[y * W + x]) return true
        return false
      }).map(([x0, x1]) => {
        let y0 = bottom
        let y1 = top
        for (let y = top; y < bottom; y++)
          for (let x = x0; x < x1; x++)
            if (ink[y * W + x]) {
              y0 = Math.min(y0, y)
              y1 = Math.max(y1, y + 1)
            }
        return { x0, x1, y0, y1 }
      })
      const heights = glyphs.map((g) => g.y1 - g.y0).sort((a, b) => a - b)
      const tops = glyphs.map((g) => g.y0).sort((a, b) => a - b)
      const cap = heights[Math.floor(heights.length * 0.8)]
      const capTop = tops[Math.floor(tops.length * 0.1)]

      return glyphs.map((g) => {
        const gw = g.x1 - g.x0
        const gh = g.y1 - g.y0
        // Ink coverage of each cell in a 10 x 14 grid, plus the glyph's size and position.
        const cells = []
        for (let r = 0; r < 14; r++) {
          for (let c = 0; c < 10; c++) {
            let sum = 0
            for (let sy = 0; sy < 3; sy++)
              for (let sx = 0; sx < 3; sx++) {
                const x = g.x0 + Math.floor(((c + (sx + 0.5) / 3) * gw) / 10)
                const y = g.y0 + Math.floor(((r + (sy + 0.5) / 3) * gh) / 14)
                sum += ink[y * W + x]
              }
            cells.push(sum / 9)
          }
        }
        return { cells, shape: [gw / cap, gh / cap, (g.y0 - capTop) / cap] }
      })
    })
}

// Nearest known shape, or "?" when nothing is close enough (never guess a digit).
const matchGlyph = ({ cells, shape }) => {
  let best = '?'
  let bestScore = 0.17
  for (const g of GLYPHS) {
    let score = 0
    for (let i = 0; i < cells.length; i++) score += Math.abs(cells[i] - g.cells[i])
    score /= cells.length
    for (let i = 0; i < 3; i++) score += Math.abs(shape[i] - g.shape[i]) * 0.15
    if (score < bestScore) {
      bestScore = score
      best = g.char
    }
  }
  return best
}

const readOverlayFont = (img, scale, threshold) =>
  segmentOverlay(img, scale, threshold)
    .map((line) => line.map(matchGlyph).join(''))
    .join('\n')

// "Dimension:L0518XH0169XW0372" -> separate Length / Height / Width (W or B = breadth).
const parseSorterText = (text) => {
  if ((text.match(/^(Barcode|AWB_?No|Dimension|Weight)[:?]/gm) || []).length < 2) return null
  const data = { tracking: '', length: '', width: '', height: '', weight: '' }
  data.tracking = text.match(/^(?:Barcode|AWB_?No)[:?]([A-Z0-9]{8,24})$/m)?.[1] || ''

  const dims = text.match(/^Dimension[:?]((?:[LHWB]\d+X){2}[LHWB]\d+)$/m)?.[1]
  const keys = { L: 'length', H: 'height', W: 'width', B: 'width' }
  for (const part of dims ? dims.split('X') : []) {
    const value = Number(part.slice(1))
    if (value > 0) data[keys[part[0]]] = `${value} ${SORTER_DIM_UNIT}`
  }

  // Format without letters, "0218 X 0166 X 0142": read in Length x Width x Height order.
  const plain = text.match(/^Dimension[:?](\d+)X(\d+)X(\d+)$/m)
  if (plain) {
    ;['length', 'width', 'height'].forEach((key, i) => {
      const value = Number(plain[i + 1])
      if (value > 0) data[key] = `${value} ${SORTER_DIM_UNIT}`
    })
  }

  const weight = Number(text.match(/^Weight[:?](\d+)$/m)?.[1])
  if (weight > 0) data.weight = `${weight} ${SORTER_WEIGHT_UNIT}`
  return data
}

// [scale, threshold]: the original setting first, then enlarged ones for resized images and screenshots.
const OVERLAY_ATTEMPTS = [[1, 180], [2.5, 140], [3, 140], [4, 140], [2, 140], [1.5, 140]]

// Stops at the first attempt that reads every field, otherwise keeps the most complete one.
const readSorterOverlay = (img) => {
  let best = null
  for (const [scale, threshold] of OVERLAY_ATTEMPTS) {
    const rawText = readOverlayFont(img, scale, threshold)
    const data = parseSorterText(rawText)
    if (!data) continue
    const missing = getMissingFields(data).length
    if (!best || missing < best.missing) best = { data, rawText, missing }
    if (!missing) break
  }
  return best
}

/* ───────────────────────── OCR pipeline ───────────────────────── */

// Tries the most precise method first and only runs the next one if a field is still missing.
const readImage = async (worker, file) => {
  const img = await loadImage(file)

  // Sorter images are read by exact character shape; general OCR misreads their slashed zeros.
  const sorter = readSorterOverlay(img)
  if (sorter) return { data: sorter.data, rawText: sorter.rawText }

  const passes = []
  const colored = findTextBounds(img, isColoredText)
  if (colored) passes.push({ mode: '6', make: () => binarize(img, colored, isColoredText) })
  const white = findTextBounds(img, isWhiteText)
  if (white) passes.push({ mode: '11', make: () => binarize(img, white, isWhiteText) })
  passes.push({ mode: '3', make: () => enhance(img) })

  const data = { tracking: '', length: '', width: '', height: '', weight: '' }
  const texts = []
  for (const pass of passes) {
    await worker.setParameters({
      tessedit_pageseg_mode: pass.mode,
      preserve_interword_spaces: '1',
    })
    const result = await worker.recognize(pass.make())
    const text = result.data.text || ''
    texts.push(text.trim())
    const found = parseLabelText(text)
    // If a sorter overlay reaches this fallback, leave its numbers blank for manual entry.
    const unsafe = /dimens\s?ion\s*:/i.test(text)
    for (const { key } of FIELDS) {
      if (!unsafe || key === 'tracking') data[key] = data[key] || found[key]
    }
    if (!getMissingFields(data).length) break
  }
  return { data, rawText: texts.join('\n\n----- next pass -----\n\n') }
}

const toResult = ({ data, rawText }) => {
  const missing = getMissingFields(data)
  const found = FIELDS.length - missing.length
  const looksLikeLabel = found >= 2 || /\b(awb|waybill|consignment|docket)\b/i.test(rawText)
  if (!looksLikeLabel) {
    return {
      tracking: '', length: '', width: '', height: '', weight: '',
      rawText,
      status: 'invalid',
      warning: 'No shipping label or dimensioner overlay detected (wrong or unclear image).',
    }
  }
  return {
    ...data,
    rawText,
    status: missing.length ? 'incomplete' : 'done',
    warning: missing.length ? `Missing: ${missing.join(', ')}` : '',
  }
}

/* ───────────────────────── CSV ───────────────────────── */

const csvCell = (value) => {
  let s = String(value ?? '')
  // Stop Excel turning long AWB numbers into 3.1E+13.
  if (/^\d{11,}$/.test(s)) s = `="${s}"`
  else if (/^[=+\-@]/.test(s)) s = `'${s}`
  return `"${s.replace(/"/g, '""')}"`
}

const saveCsv = (name, rows) => {
  const header = ['File Name', ...FIELDS.map((f) => f.label), 'Status', 'Remarks']
  const body = rows.map((r) => [
    r.fileName,
    ...FIELDS.map((f) => r[f.key]),
    STATUS[r.status],
    r.warning,
  ])
  const csv = [header, ...body].map((line) => line.map(csvCell).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${name}-${new Date().toISOString().slice(0, 10)}.csv`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/* ───────────────────────── UI ───────────────────────── */

const newRow = (file, i = 0) => ({
  id: `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
  file,
  fileName: file.name,
  previewUrl: URL.createObjectURL(file),
  status: 'pending',
  tracking: '', length: '', width: '', height: '', weight: '',
  rawText: '',
  warning: '',
})

const Badge = ({ status }) => <span className={`pr-badge pr-${status}`}>{STATUS[status]}</span>

const ResultRow = memo(({ row, busy, onPreview, onUpdate, onRemove }) => (
  <tr>
    <td data-label="Image">
      <img className="pr-thumb" src={row.previewUrl} alt={row.fileName} onClick={() => onPreview(row.id)} />
    </td>
    <td data-label="File" className="pr-file">{row.fileName}</td>
    {FIELDS.map((f) => (
      <td key={f.key} data-label={f.label}>
        <input
          aria-label={f.label}
          className={isDefective(row) && !row[f.key] ? 'pr-missing' : ''}
          value={row[f.key]}
          placeholder="—"
          disabled={row.status === 'processing' || row.status === 'pending'}
          onChange={(e) => onUpdate(row.id, f.key, e.target.value)}
        />
      </td>
    ))}
    <td data-label="Status"><Badge status={row.status} /></td>
    <td data-label="">
      <button className="pr-x" disabled={busy} onClick={() => onRemove(row.id)} title="Remove">✕</button>
    </td>
  </tr>
))

function ParRead() {
  const [rows, setRows] = useState([])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0, name: '' })
  const [message, setMessage] = useState('')
  const [previewId, setPreviewId] = useState(null)
  const [dragging, setDragging] = useState(false)
  const [stream, setStream] = useState(null)
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(15)
  const [defectPage, setDefectPage] = useState(1)

  const inputRef = useRef(null)
  const videoRef = useRef(null)
  const workerRef = useRef(null)
  const busyRef = useRef(false)
  const rowsRef = useRef(rows)
  rowsRef.current = rows

  // One OCR worker is reused for the whole session (much faster than one per image).
  const getWorker = () => {
    if (!workerRef.current) {
      workerRef.current = createWorker('eng').catch((e) => {
        workerRef.current = null
        throw e
      })
    }
    return workerRef.current
  }

  useEffect(
    () => () => {
      workerRef.current?.then((w) => w.terminate())
      workerRef.current = null
      rowsRef.current.forEach((r) => URL.revokeObjectURL(r.previewUrl))
    },
    []
  )

  useEffect(() => {
    if (!stream) return undefined
    if (videoRef.current) videoRef.current.srcObject = stream
    return () => stream.getTracks().forEach((t) => t.stop())
  }, [stream])

  const patch = (id, values) =>
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...values } : r)))

  const runOcr = async (items) => {
    if (!items.length || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setMessage('')
    try {
      const worker = await getWorker()
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        setProgress({ done: i, total: items.length, name: item.fileName })
        patch(item.id, { status: 'processing', warning: '' })
        try {
          patch(item.id, toResult(await readImage(worker, item.file)))
        } catch {
          patch(item.id, { status: 'error', warning: 'Unsupported or corrupted image.' })
        }
      }
    } catch {
      setMessage('OCR engine failed to start. Check your connection and try again.')
    } finally {
      busyRef.current = false
      setBusy(false)
      setProgress({ done: 0, total: 0, name: '' })
    }
  }

  const addFiles = (list) => {
    const all = Array.from(list || [])
    const images = all.filter((f) => f.type.startsWith('image/'))
    setMessage(all.length > images.length ? `${all.length - images.length} non-image file(s) skipped.` : '')
    if (!images.length) return
    const added = images.map(newRow)
    setRows((prev) => [...prev, ...added])
    if (!busyRef.current) runOcr(added)
  }

  const openCamera = async () => {
    try {
      setStream(
        await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        })
      )
    } catch {
      setMessage('Unable to access the camera. Allow permission or upload an image.')
    }
  }

  const capture = () => {
    const video = videoRef.current
    if (!video?.videoWidth) return
    const { canvas, ctx } = makeCanvas(video.videoWidth, video.videoHeight)
    ctx.drawImage(video, 0, 0)
    canvas.toBlob((blob) => {
      setStream(null)
      if (blob) addFiles([new File([blob], `camera-${Date.now()}.png`, { type: 'image/png' })])
    }, 'image/png')
  }

  const updateField = useCallback((id, key, value) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r
        const next = { ...r, [key]: value }
        const missing = getMissingFields(next)
        next.status = missing.length ? 'incomplete' : 'done'
        next.warning = missing.length ? `Missing: ${missing.join(', ')}` : ''
        return next
      })
    )
  }, [])

  const removeRow = useCallback((id) => {
    const target = rowsRef.current.find((r) => r.id === id)
    if (target) URL.revokeObjectURL(target.previewUrl)
    setRows((prev) => prev.filter((r) => r.id !== id))
  }, [])

  const clearAll = () => {
    rows.forEach((r) => URL.revokeObjectURL(r.previewUrl))
    setRows([])
    setMessage('')
    setPage(1)
    setDefectPage(1)
  }

  const defective = rows.filter(isDefective)
  const extracted = rows.filter((r) => r.status === 'done')
  const waiting = rows.filter((r) => r.status === 'pending' || r.status === 'error')
  const readable = rows.filter((r) => r.status === 'done' || r.status === 'incomplete')
  const totalPages = Math.max(1, Math.ceil(rows.length / perPage))
  const current = Math.min(page, totalPages)
  const visible = rows.slice((current - 1) * perPage, current * perPage)
  const defectPages = Math.max(1, Math.ceil(defective.length / DEFECTS_PER_PAGE))
  const defectCurrent = Math.min(defectPage, defectPages)
  const visibleDefects = defective.slice((defectCurrent - 1) * DEFECTS_PER_PAGE, defectCurrent * DEFECTS_PER_PAGE)
  const preview = rows.find((r) => r.id === previewId)
  const percent = progress.total ? Math.round((progress.done / progress.total) * 100) : 0

  return (
    <div className="pr-app">
      <style>{CSS}</style>

      <header className="pr-header">
        <div>
          <h1>Parcel Label OCR</h1>
          <p>Extract AWB No, dimensions and weight from parcel and dimensioner images.</p>
        </div>
        <div className="pr-actions">
          <button className="pr-btn pr-ghost" onClick={openCamera} disabled={busy}>Camera</button>
          {waiting.length > 0 && (
            <button className="pr-btn pr-ghost" onClick={() => runOcr(waiting)} disabled={busy}>
              Read {waiting.length} pending
            </button>
          )}
          <button className="pr-btn" onClick={() => saveCsv('parcel-ocr', readable)} disabled={busy || !readable.length}>
            Download CSV ({readable.length})
          </button>
          {rows.length > 0 && (
            <button className="pr-btn pr-ghost" onClick={clearAll} disabled={busy}>Clear all</button>
          )}
        </div>
      </header>

      <section className="pr-stats">
        <div><span>Total images</span><strong>{rows.length}</strong></div>
        <div className="pr-good"><span>Extracted</span><strong>{extracted.length}</strong></div>
        <div className="pr-bad"><span>Defective</span><strong>{defective.length}</strong></div>
        <div><span>Waiting</span><strong>{rows.length - extracted.length - defective.length}</strong></div>
      </section>

      <div
        className={`pr-drop ${dragging ? 'pr-over' : ''}`}
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          if (!busy) addFiles(e.dataTransfer.files)
        }}
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          disabled={busy}
          onChange={(e) => { addFiles(e.target.files); e.target.value = '' }}
        />
        <strong>{busy ? 'Reading images…' : 'Click to upload or drag & drop parcel photos'}</strong>
        <span>Single or bulk. Reading starts automatically.</span>
      </div>

      {message && <div role="alert" className="pr-alert">{message}</div>}

      {busy && (
        <div className="pr-progress">
          <span>{progress.total ? `Reading ${progress.done + 1} of ${progress.total}: ${progress.name}` : 'Preparing OCR engine…'}</span>
          <progress max="100" value={percent} />
        </div>
      )}

      {rows.length > 0 && (
        <section className="pr-card">
          <h2>Results</h2>
          <table>
            <thead>
              <tr>
                <th>Image</th><th>File name</th>
                {FIELDS.map((f) => <th key={f.key}>{f.label}</th>)}
                <th>Status</th><th />
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => (
                <ResultRow key={row.id} row={row} busy={busy} onPreview={setPreviewId} onUpdate={updateField} onRemove={removeRow} />
              ))}
            </tbody>
          </table>
          <footer className="pr-pager">
            <label>
              Rows per page{' '}
              <select value={perPage} onChange={(e) => { setPerPage(Number(e.target.value)); setPage(1) }}>
                {[15, 25, 50, 100].map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
            <div>
              <button className="pr-btn pr-ghost" disabled={current === 1} onClick={() => setPage(current - 1)}>Prev</button>
              <span>Page {current} of {totalPages}</span>
              <button className="pr-btn pr-ghost" disabled={current === totalPages} onClick={() => setPage(current + 1)}>Next</button>
            </div>
          </footer>
        </section>
      )}

      {defective.length > 0 && (
        <section className="pr-card pr-defects">
          <div className="pr-defect-head">
            <h2>Defective images ({defective.length})</h2>
            <button className="pr-btn pr-ghost" disabled={busy} onClick={() => saveCsv('defective-images', defective)}>
              Download defective list
            </button>
          </div>
          <ul>
            {visibleDefects.map((r) => (
              <li key={r.id}>
                <img className="pr-thumb" src={r.previewUrl} alt={r.fileName} onClick={() => setPreviewId(r.id)} />
                <div>
                  <b>{r.fileName}</b>
                  <small>{r.warning}</small>
                </div>
                <Badge status={r.status} />
              </li>
            ))}
          </ul>
          <footer className="pr-pager pr-defect-pager">
            <span>
              Showing {(defectCurrent - 1) * DEFECTS_PER_PAGE + 1}–{Math.min(defectCurrent * DEFECTS_PER_PAGE, defective.length)} of {defective.length}
            </span>
            <div>
              <button className="pr-btn pr-ghost" disabled={defectCurrent === 1} onClick={() => setDefectPage(defectCurrent - 1)}>Prev</button>
              <span>Page {defectCurrent} of {defectPages}</span>
              <button className="pr-btn pr-ghost" disabled={defectCurrent === defectPages} onClick={() => setDefectPage(defectCurrent + 1)}>Next</button>
            </div>
          </footer>
        </section>
      )}

      {stream && (
        <div className="pr-overlay" onClick={() => setStream(null)}>
          <div className="pr-modal" onClick={(e) => e.stopPropagation()}>
            <video ref={videoRef} autoPlay playsInline muted />
            <div className="pr-actions">
              <button className="pr-btn" onClick={capture} disabled={busy}>Capture & scan</button>
              <button className="pr-btn pr-ghost" onClick={() => setStream(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div className="pr-overlay" onClick={() => setPreviewId(null)}>
          <div className="pr-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pr-defect-head">
              <b className="pr-file">{preview.fileName}</b>
              <button className="pr-x" onClick={() => setPreviewId(null)}>✕</button>
            </div>
            <img src={preview.previewUrl} alt={preview.fileName} />
            {preview.warning && <div className="pr-alert">{preview.warning}</div>}
            {preview.rawText && <pre>{preview.rawText}</pre>}
          </div>
        </div>
      )}
    </div>
  )
}

const CSS = `
/* Let the page use the full width (overrides the default Vite / CRA root limits). */
html, body { margin: 0; overflow-x: hidden; }
body:has(.pr-app) { display: block; }
#root:has(.pr-app) { max-width: none; width: 100%; margin: 0; padding: 0; text-align: left; }

.pr-app, .pr-app * { box-sizing: border-box; }
.pr-app { container-type: inline-size; width: 100%; min-height: 100vh; padding: 24px; background: #f4f6fb; color: #0f172a; font: 14px/1.45 Inter, system-ui, sans-serif; }
.pr-app h1 { margin: 0; font-size: 24px; color: inherit; }
.pr-app h2 { margin: 0; font-size: 16px; color: inherit; }
.pr-app p { margin: 4px 0 0; color: #64748b; }
.pr-header, .pr-defect-head, .pr-pager { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
.pr-actions, .pr-pager > div { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.pr-btn { border: 1px solid #4f46e5; background: #4f46e5; color: #fff; border-radius: 8px; padding: 9px 16px; font-weight: 600; cursor: pointer; }
.pr-ghost { background: #fff; color: #334155; border-color: #cbd5e1; }
.pr-app button:disabled { opacity: .45; cursor: not-allowed; }
.pr-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 20px 0; }
.pr-stats div { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; }
.pr-stats span { display: block; color: #64748b; font-size: 12px; }
.pr-stats strong { font-size: 26px; }
.pr-good strong { color: #15803d; }
.pr-bad strong { color: #b91c1c; }
.pr-drop { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 28px 16px; border: 2px dashed #a5b4fc; border-radius: 14px; background: #fff; cursor: pointer; text-align: center; }
.pr-drop span { color: #64748b; font-size: 13px; }
.pr-over { background: #eef2ff; border-color: #4f46e5; }
.pr-alert { margin-top: 12px; padding: 10px 14px; border-radius: 8px; background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; }
.pr-progress { margin-top: 12px; overflow-wrap: anywhere; }
.pr-progress progress { display: block; width: 100%; accent-color: #4f46e5; }
.pr-card { margin-top: 20px; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 16px; }
.pr-card table { width: 100%; table-layout: fixed; border-collapse: collapse; margin: 12px 0; }
.pr-card th { padding: 8px 6px; text-align: left; font-size: 11px; text-transform: uppercase; color: #64748b; border-bottom: 1px solid #e2e8f0; }
.pr-card td { padding: 8px 6px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
.pr-card th:first-child { width: 72px; }
.pr-card th:nth-child(3) { width: 17%; }
.pr-card th:nth-child(8) { width: 118px; }
.pr-card th:last-child { width: 44px; }
.pr-app input { width: 100%; min-width: 0; padding: 7px 8px; border: 1px solid #cbd5e1; border-radius: 7px; background: #fff; color: #0f172a; font-size: 13px; }
.pr-app input.pr-missing { border-color: #fca5a5; background: #fef2f2; }
.pr-file { overflow-wrap: anywhere; font-size: 13px; }
.pr-thumb { width: 56px; height: 56px; object-fit: cover; border-radius: 8px; cursor: zoom-in; display: block; }
.pr-badge { display: inline-block; padding: 3px 10px; border-radius: 99px; font-size: 12px; font-weight: 600; background: #f1f5f9; color: #475569; }
.pr-done { background: #dcfce7; color: #166534; }
.pr-processing { background: #dbeafe; color: #1d4ed8; }
.pr-incomplete { background: #ffedd5; color: #9a3412; }
.pr-invalid, .pr-error { background: #fee2e2; color: #991b1b; }
.pr-x { border: 1px solid #e2e8f0; background: #fff; color: #b91c1c; border-radius: 6px; width: 30px; height: 30px; cursor: pointer; }
.pr-defects { border-color: #fecaca; }
.pr-defects ul { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); }
.pr-defects li { display: flex; align-items: center; gap: 12px; padding: 10px; border: 1px solid #f1f5f9; border-radius: 10px; }
.pr-defects li > div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.pr-defect-pager { margin-top: 12px; }
.pr-defects small { display: block; color: #b45309; }
.pr-overlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(15, 23, 42, .75); }
.pr-modal { width: min(900px, 100%); max-height: 92vh; overflow-y: auto; background: #fff; border-radius: 14px; padding: 16px; }
.pr-modal img, .pr-modal video { width: 100%; max-height: 60vh; object-fit: contain; margin: 10px 0; }
.pr-modal pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }

/* Narrow containers: each row becomes a card, so there is never a horizontal scroll. */
@container (max-width: 1000px) {
  .pr-card thead { display: none; }
  .pr-card table, .pr-card tbody { display: block; }
  .pr-card tr { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; padding: 12px 0; border-bottom: 1px solid #e2e8f0; }
  .pr-card td { display: block; min-width: 0; padding: 0; border: 0; }
  .pr-card td::before { content: attr(data-label); display: block; font-size: 11px; text-transform: uppercase; color: #64748b; }
}
@container (max-width: 520px) {
  .pr-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`

export default ParRead