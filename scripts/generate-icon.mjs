import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function renderIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4))
  const s = size

  // Normalized coordinate space [0..1] for crisp vector-like anti-aliased rendering at any resolution
  for (let py = 0; py < s; py++) {
    const rowStart = py * (1 + s * 4)
    raw[rowStart] = 0
    const ny = (py + 0.5) / s
    for (let px = 0; px < s; px++) {
      const idx = rowStart + 1 + px * 4
      const nx = (px + 0.5) / s

      // 1. Emerald status badge at bottom-right (cx=0.77, cy=0.77, r=0.16)
      const dBadge = Math.hypot(nx - 0.77, ny - 0.77)
      if (dBadge <= 0.145) {
        raw[idx] = 16
        raw[idx + 1] = 185
        raw[idx + 2] = 129
        raw[idx + 3] = 255
        continue
      }
      if (dBadge <= 0.175) {
        raw[idx] = 12
        raw[idx + 1] = 12
        raw[idx + 2] = 14
        raw[idx + 3] = 255
        continue
      }

      // 2. Rounded squircle background (0.06..0.90, corner radius 0.21)
      const minB = 0.06
      const maxB = 0.90
      const rad = 0.21
      const qx = Math.max(minB + rad - nx, 0, nx - (maxB - rad))
      const qy = Math.max(minB + rad - ny, 0, ny - (maxB - rad))
      const distSq = Math.hypot(qx, qy) - rad

      if (nx >= minB && nx <= maxB && ny >= minB && ny <= maxB && distSq <= 0.008) {
        const edgeAlpha = distSq > 0 ? Math.max(0, 1 - distSq / 0.008) : 1

        // Subtle border highlight on squircle rim
        const isRim = distSq > -0.022
        let r = isRim ? 46 : Math.round(20 + (1 - ny) * 12)
        let g = isRim ? 48 : Math.round(21 + (1 - ny) * 13)
        let b = isRim ? 56 : Math.round(27 + (1 - ny) * 16)

        // Terminal chevron `>` (from (0.27, 0.34) -> (0.44, 0.48) -> (0.27, 0.62))
        const thick = Math.max(0.036, 1.35 / s)
        // Distance to upper segment (0.27,0.34)->(0.44,0.48)
        const segDist = (ax, ay, bx, by) => {
          const vx = bx - ax
          const vy = by - ay
          const t = Math.max(0, Math.min(1, ((nx - ax) * vx + (ny - ay) * vy) / (vx * vx + vy * vy)))
          return Math.hypot(nx - (ax + t * vx), ny - (ay + t * vy))
        }
        const dChevron = Math.min(
          segDist(0.27, 0.34, 0.44, 0.48),
          segDist(0.44, 0.48, 0.27, 0.62),
        )
        // Underscore cursor `_` ((0.50, 0.61) -> (0.68, 0.61))
        const dCursor = segDist(0.50, 0.61, 0.67, 0.61)

        if (dChevron <= thick || dCursor <= thick) {
          r = 245
          g = 246
          b = 250
        }

        raw[idx] = r
        raw[idx + 1] = g
        raw[idx + 2] = b
        raw[idx + 3] = Math.round(255 * edgeAlpha)
      } else {
        raw[idx + 3] = 0
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(s, 0)
  ihdr.writeUInt32BE(s, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

export async function generateWindowsIcon(outFile = join(ROOT, 'build', 'icon.ico')) {
  const sizes = [256, 64, 48, 32, 16]
  const pngs = sizes.map(sz => ({ size: sz, data: renderIconPng(sz) }))

  // ICO Header: 6 bytes + 16 bytes per directory entry
  const header = Buffer.alloc(6 + 16 * pngs.length)
  header.writeUInt16LE(0, 0) // Reserved
  header.writeUInt16LE(1, 2) // Type 1 = ICO
  header.writeUInt16LE(pngs.length, 4)

  let offset = header.length
  for (let i = 0; i < pngs.length; i++) {
    const entryOffset = 6 + i * 16
    const { size, data } = pngs[i]
    header[entryOffset] = size === 256 ? 0 : size
    header[entryOffset + 1] = size === 256 ? 0 : size
    header[entryOffset + 2] = 0
    header[entryOffset + 3] = 0
    header.writeUInt16LE(1, entryOffset + 4) // Color planes
    header.writeUInt16LE(32, entryOffset + 6) // Bits per pixel
    header.writeUInt32LE(data.length, entryOffset + 8)
    header.writeUInt32LE(offset, entryOffset + 12)
    offset += data.length
  }

  const icoBuf = Buffer.concat([header, ...pngs.map(p => p.data)])
  await mkdir(dirname(outFile), { recursive: true })
  await writeFile(outFile, icoBuf)
  return outFile
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = await generateWindowsIcon()
  console.log(`Generated ${path}`)
}
