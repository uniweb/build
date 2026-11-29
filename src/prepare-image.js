/**
 * AN IMAGE MADE READY BEFORE IT IS STORED OR SHIPPED — one rule for every picture a site keeps:
 * what `uniweb push` and `uniweb publish` upload, and what a static build copies into `dist/`. So a
 * picture is the same wherever the site is served.
 *
 * The rule:
 *
 * 1. **WebP, lossy, at one quality** (`IMAGE_RULE.quality`).
 * 2. **The keep test.** The WebP replaces the file only when it is at most `IMAGE_RULE.keepRatio` of
 *    its size. Otherwise the file stays as it is. A format some browsers can't draw (TIFF, HEIC) is
 *    converted whatever the sizes.
 * 3. **Alpha is kept**, and so is animation (a GIF's frames; an animated PNG is kept as it is, since
 *    its frames don't survive the conversion).
 * 4. **Orientation is applied**: the pixels are turned as the photo's EXIF says. A file that would be
 *    kept but needs turning is converted instead, so no picture a page draws depends on a tag to
 *    stand up.
 * 5. **Location and camera data are dropped**, from a kept file too, which keeps only the parts that
 *    draw it and is not re-encoded (`withoutPrivateMetadata`), a HEIC this machine can't decode and an
 *    AVIF included. Its orientation stays, alone, since that is what turns it. **A WebP's colour is converted to sRGB, with no profile embedded**, as a host converting a
 *    picture that wasn't prepared does, so the two agree: a phone's Display P3 photo keeps its
 *    colours, managed into sRGB, and loses the wider gamut. A kept file keeps its own profile, since
 *    it isn't re-encoded and dropping the profile alone would shift its colours.
 * 6. **No size cap.** A prepared file is the only copy kept, so it keeps its pixels.
 * 7. **Which files.** JPEG, PNG, GIF, TIFF, HEIC and BMP are converted under the keep test. A WebP is
 *    kept without its location and camera data, unless its EXIF says to turn it, and so is an AVIF.
 *    SVG and ICO are left as they are. A file this machine can't decode (HEIC with HEVC, and BMP,
 *    which sharp's builds don't read) is kept without its private data and reported `unreadable`,
 *    for its caller to say so.
 * 8. **A picture other software fetches by its address** (`keepFormat`: a favicon, a touch icon, a
 *    social image) stays in its format, since a home screen takes a PNG and a link preview a JPEG or
 *    PNG. It only loses its location and camera data.
 *
 * Deterministic: the same bytes give the same result, so a prepared file has one identity wherever
 * it is prepared with the same sharp. The quality and the keep ratio are starting points; changing
 * either changes what new uploads become, and a caller that keeps what it prepared (`uniweb push`
 * does, in `sync.json`) never prepares an unchanged file again because of it.
 *
 * @module @uniweb/build/images
 */
import { crc32 } from 'node:zlib'
import sharp from 'sharp'

/** The rule's two numbers. */
export const IMAGE_RULE = Object.freeze({
  /** WebP quality, lossy. */
  quality: 85,
  /** The WebP replaces the file only at or below this share of its size: at least 10% smaller. */
  keepRatio: 0.9,
})

/** Formats the rule prepares, by extension. */
const PREPARED = new Set(['jpg', 'jpeg', 'png', 'gif', 'tif', 'tiff', 'heic', 'heif', 'bmp', 'webp', 'avif'])

/** Formats every browser draws: kept when the WebP saves too little. */
const DRAWN_EVERYWHERE = new Set(['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'])

const extOf = (ext) => String(ext || '').toLowerCase().replace(/^\./, '')

/**
 * Whether the rule prepares a file with this extension.
 *
 * @param {string} ext - `png`, `.png` or `PNG`
 * @returns {boolean}
 */
export function isPreparableImage(ext) {
  return PREPARED.has(extOf(ext))
}

/**
 * Prepare an image under the rule.
 *
 * @param {Buffer} bytes - the file as its author has it
 * @param {string} ext - its extension
 * @param {{ quality?: number, keepFormat?: boolean }} [options] - `quality` overrides the rule's, for
 *   a static build whose site asks for another. `keepFormat`: a picture other software fetches by its
 *   address (rule 8), which only loses its private data.
 * @returns {Promise<{ bytes: Buffer, ext: string, converted: boolean, unreadable?: boolean }>}
 *   `converted`: `bytes` is the WebP the rule made, `ext` `webp`. Otherwise `bytes` is the file as
 *   kept, without its location and camera data, in its own format.
 */
export async function prepareImage(bytes, ext, { quality = IMAGE_RULE.quality, keepFormat = false } = {}) {
  const kind = extOf(ext)
  if (!PREPARED.has(kind)) return { bytes, ext: kind, converted: false }
  const kept = () => ({ bytes: withoutPrivateMetadata(bytes, kind), ext: kind, converted: false })
  // An AVIF is drawn everywhere already, and its turn is a property of the image, not a tag.
  if (keepFormat || kind === 'avif' || (kind === 'png' && isAnimatedPng(bytes))) return kept()

  let meta
  let webp
  try {
    meta = await sharp(bytes, { animated: true }).metadata()
    // A WebP is drawn everywhere as it is: only one its EXIF says to turn is made again.
    if (kind === 'webp' && (meta.orientation || 1) === 1) return kept()
    // sharp's default output: colour managed into sRGB, and every profile and tag dropped.
    webp = await sharp(bytes, { animated: true })
      .autoOrient()
      .webp({ quality })
      .toBuffer()
  } catch {
    // Not decodable here (HEIC with HEVC, BMP), or too large for WebP (over 16383 px a side). A
    // file every browser draws is still kept without its private data; one that isn't, or that
    // nothing here could read, is reported, since a page may not show it. What a file is comes from
    // its bytes where they say, so a HEIC named `.jpg` is reported too.
    const actual = formatOfBytes(bytes)
    const drawn = actual ? DRAWN_FORMATS.has(actual) : DRAWN_EVERYWHERE.has(kind)
    return {
      bytes: withoutPrivateMetadata(bytes, kind),
      ext: kind,
      converted: false,
      ...(drawn && meta ? {} : { unreadable: true }),
    }
  }

  const turned = (meta.orientation || 1) !== 1
  const smaller = webp.length <= bytes.length * IMAGE_RULE.keepRatio
  if (!DRAWN_EVERYWHERE.has(kind) || turned || smaller) return { bytes: webp, ext: 'webp', converted: true }
  return kept()
}


const FORMATS = { jpg: 'jpeg', jpeg: 'jpeg', jpe: 'jpeg', jfif: 'jpeg', png: 'png', apng: 'png', gif: 'gif', webp: 'webp', heic: 'heif', heif: 'heif', avif: 'heif' }

/**
 * A kept file without its private data, its pixels untouched. Each format keeps the parts that draw
 * the picture, named, never a list of what to drop, so data a camera or an editor puts in a part
 * nobody named goes with the rest. Its orientation, the one tag that turns the picture, stays, alone.
 *
 * - **JPEG:** every APPn and COM segment goes, wherever it lies, but JFIF (APP0 `JFIF` or `JFXX`), the
 *   colour profile (APP2 `ICC_PROFILE`) and Adobe's colour transform (APP14 `Adobe`), and so does
 *   whatever trails the image (a second picture a phone appends, with EXIF of its own). The
 *   orientation is written back right after SOI, or after JFIF's APP0.
 * - **PNG:** only the chunks that make the picture, its colour and its animation stay. The orientation
 *   an `eXIf` states ahead of the image data is written back right after the header; an `eXIf` after
 *   the image data turns nothing, and goes with its orientation.
 * - **WebP:** only the chunks that make the picture and its colour stay, and its flags say so. The
 *   orientation is written back as an `EXIF` chunk after the image data, with the `Exif\0\0` the
 *   file's own EXIF began with, if it did.
 * - **GIF:** comments and application extensions go, but the loop count and a colour profile.
 * - **HEIC, AVIF:** the bytes of its EXIF and XMP items are zeroed where they lie, every size and
 *   offset unchanged, its colour profile and turn untouched.
 * - Anything else, or a file that doesn't parse as its format, is returned as it is.
 *
 * A file is stripped as what its bytes are, and as its extension says only when the bytes don't say:
 * a phone's HEIC saved as `photo.jpg` is a HEIC, and stripped as a JPEG it would keep everything.
 * `@uniweb/sdk/media` holds the same rule for what a member uploads in the browser, and gives the
 * same bytes for the same file.
 *
 * @param {Buffer} bytes
 * @param {string} ext
 * @returns {Buffer}
 */
export function withoutPrivateMetadata(bytes, ext) {
  let out = null
  switch (FORMATS[formatOfBytes(bytes)] ?? FORMATS[extOf(ext)]) {
    case 'jpeg':
      out = stripJpeg(bytes, { orientation: jpegOrientation(bytes) })
      break
    case 'png':
      out = stripPng(bytes, { orientation: pngOrientation(bytes) })
      break
    case 'webp':
      out = stripWebp(bytes, { orientation: webpOrientation(bytes) })
      break
    case 'gif':
      out = stripGif(bytes)
      break
    case 'heif':
      out = zeroHeifItems(bytes)
      break
  }
  return out ?? bytes
}

// ── Bytes ────────────────────────────────────────────────────────────────────────────────────────
// A number read past the end reads as zero, never as an error, so a file cut short walks as one that
// doesn't parse: every walker here moves forward by at least a header each step.

const at = (buf, i) => buf[i] ?? 0

function latin1(buf, from, length) {
  let text = ''
  for (let i = 0; i < length && from + i < buf.length; i++) text += String.fromCharCode(buf[from + i])
  return text
}

const holds = (buf, from, text) => latin1(buf, from, text.length) === text
const u16be = (buf, i) => (at(buf, i) << 8) | at(buf, i + 1)
const u32be = (buf, i) => ((at(buf, i) << 24) >>> 0) + (at(buf, i + 1) << 16) + (at(buf, i + 2) << 8) + at(buf, i + 3)
const u32le = (buf, i) => at(buf, i) + (at(buf, i + 1) << 8) + (at(buf, i + 2) << 16) + ((at(buf, i + 3) << 24) >>> 0)
const u64be = (buf, i) => u32be(buf, i) * 2 ** 32 + u32be(buf, i + 4)

// ── What a picture is ───────────────────────────────────────────────────────────────────────────

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'])
const AVIF_BRANDS = new Set(['avif', 'avis'])

/** The format of a picture's first bytes, or null for one this doesn't strip (a TIFF, a BMP, an SVG…). */
function formatOfBytes(buf) {
  if (!buf || buf.length < 4) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (buf[0] === 0x89 && holds(buf, 1, 'PNG\r\n\x1a\n')) return 'png'
  if (holds(buf, 0, 'GIF87a') || holds(buf, 0, 'GIF89a')) return 'gif'
  if (holds(buf, 0, 'RIFF') && holds(buf, 8, 'WEBP')) return 'webp'
  if (holds(buf, 4, 'ftyp')) {
    // The `ftyp` box's brands: the major one, then the compatible ones. An AVIF names `mif1` too.
    const end = Math.min(u32be(buf, 0) || buf.length, buf.length, 64)
    const brands = [latin1(buf, 8, 4)]
    for (let i = 16; i + 4 <= end; i += 4) brands.push(latin1(buf, i, 4))
    if (brands.some((b) => AVIF_BRANDS.has(b))) return 'avif'
    if (brands.some((b) => HEIF_BRANDS.has(b))) return 'heic'
  }
  return null
}

/** The formats every browser draws, as `formatOfBytes` names them. */
const DRAWN_FORMATS = new Set(['jpeg', 'png', 'gif', 'webp'])

// ── EXIF: the orientation, kept alone ────────────────────────────────────────────────────────────

const ORIENTATION = 0x0112
const EXIF_ID = Buffer.from('Exif\0\0', 'latin1')

/** The TIFF structure in a block of EXIF, past the `Exif\0\0` that JPEG and some writers put first. */
const tiffOf = (payload) => (holds(payload, 0, 'Exif\0\0') ? payload.subarray(6) : payload)

/** The orientation a block of EXIF's first directory states: 1–8, and 1 when it states none. */
function orientationIn(tiff) {
  if (!tiff || tiff.length < 8) return 1
  const little = tiff[0] === 0x49 && tiff[1] === 0x49
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return 1
  const u16 = (i) => (little ? tiff[i] | (tiff[i + 1] << 8) : (tiff[i] << 8) | tiff[i + 1])
  const u32 = (i) => (little ? u16(i) + u16(i + 2) * 65536 : u16(i) * 65536 + u16(i + 2))
  if (u16(2) !== 42) return 1
  const directory = u32(4)
  if (directory + 2 > tiff.length) return 1
  for (let k = 0, count = u16(directory); k < count; k++) {
    const entry = directory + 2 + k * 12
    if (entry + 12 > tiff.length) return 1
    if (u16(entry) !== ORIENTATION) continue
    // A SHORT, as the standard has it, or a LONG, as some writers put it.
    const value = u16(entry + 2) === 4 ? u32(entry + 8) : u16(entry + 8)
    return value >= 1 && value <= 8 ? value : 1
  }
  return 1
}

/** A block of EXIF (its TIFF structure) that states an orientation and nothing else: 26 bytes. */
function orientationOnly(orientation) {
  const tiff = Buffer.alloc(26)
  tiff.write('MM\0*', 0, 'latin1')
  tiff.writeUInt32BE(8, 4) // the first directory
  tiff.writeUInt16BE(1, 8) // one entry
  tiff.writeUInt16BE(ORIENTATION, 10)
  tiff.writeUInt16BE(3, 12) // a SHORT
  tiff.writeUInt32BE(1, 14) // one value
  tiff.writeUInt16BE(orientation, 18)
  return tiff // the next directory, at 22, is 0: there is none
}

// ── JPEG ─────────────────────────────────────────────────────────────────────────────────────────

const SOI = 0xd8
const EOI = 0xd9
const SOS = 0xda
const APP0 = 0xe0
const APP1 = 0xe1
const APP2 = 0xe2
const APP14 = 0xee
const COM = 0xfe

/** Markers with no length: TEM, RST0–7, SOI and EOI. */
const standalone = (marker) => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)

/**
 * The segments up to and including EOI, each `{ marker, start, end, payload }`, or null when the bytes
 * are not a JPEG this can walk. A scan's segment runs on through its entropy-coded data, to the next
 * marker. A JPEG cut off in its last scan ends there, as a decoder reads it.
 */
function jpegSegments(buf) {
  if (buf[0] !== 0xff || buf[1] !== SOI) return null
  const out = [{ marker: SOI, start: 0, end: 2, payload: 2 }]
  let i = 2
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null
    let m = i
    while (m < buf.length && buf[m] === 0xff) m++ // fill bytes before a marker
    if (m >= buf.length) return null
    const marker = buf[m]
    if (marker === EOI) {
      out.push({ marker, start: i, end: m + 1, payload: m + 1 })
      return out
    }
    if (standalone(marker)) {
      out.push({ marker, start: i, end: m + 1, payload: m + 1 })
      i = m + 1
      continue
    }
    if (m + 2 >= buf.length) return null
    const length = (buf[m + 1] << 8) | buf[m + 2]
    let end = m + 1 + length
    if (length < 2 || end > buf.length) return null
    if (marker === SOS) {
      // The scan's data ends at the first 0xFF followed by neither a stuffed 0x00 nor a restart marker.
      let k = end
      while (k < buf.length) {
        if (buf[k] === 0xff) {
          const next = buf[k + 1]
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { k += 2; continue }
          if (next === 0xff) { k += 1; continue }
          break
        }
        k++
      }
      end = k
    }
    out.push({ marker, start: i, end, payload: m + 3 })
    if (end >= buf.length) return out // a scan cut off before EOI
    i = end
  }
  return out
}

const isJfif = (buf, s) => holds(buf, s.payload, 'JFIF\0') || holds(buf, s.payload, 'JFXX\0')

/** Whether a segment stays: anything but APPn and COM, and the three APPn that change how it looks. */
function keepsJpegSegment(buf, s) {
  if (s.marker === APP0) return isJfif(buf, s)
  if (s.marker === APP2) return holds(buf, s.payload, 'ICC_PROFILE\0')
  if (s.marker === APP14) return holds(buf, s.payload, 'Adobe')
  if (s.marker >= 0xe0 && s.marker <= 0xef) return false
  return s.marker !== COM
}

/** The orientation a JPEG's EXIF states ahead of its image data. */
function jpegOrientation(buf) {
  for (const s of jpegSegments(buf) ?? []) {
    if (s.marker === SOS) break
    if (s.marker === APP1 && holds(buf, s.payload, 'Exif\0')) return orientationIn(tiffOf(buf.subarray(s.payload, s.end)))
  }
  return 1
}

/** An APP1 segment holding an EXIF block that states only `orientation`. */
function orientationSegment(orientation) {
  const payload = Buffer.concat([EXIF_ID, orientationOnly(orientation)])
  const length = payload.length + 2
  return Buffer.concat([Buffer.from([0xff, APP1, length >> 8, length & 0xff]), payload])
}

/** The JPEG without its private data, its picture byte for byte, or null when it can't be walked. */
function stripJpeg(buf, { orientation = 1 } = {}) {
  const list = jpegSegments(buf)
  if (!list) return null
  const parts = []
  let placed = orientation === 1
  for (const s of list) {
    if (!placed && s.marker !== SOI && !(s.marker === APP0 && isJfif(buf, s))) {
      parts.push(orientationSegment(orientation))
      placed = true
    }
    if (keepsJpegSegment(buf, s)) parts.push(buf.subarray(s.start, s.end))
  }
  return Buffer.concat(parts)
}

// ── PNG ──────────────────────────────────────────────────────────────────────────────────────────

/** The chunks a kept PNG keeps: the picture's own, its colour, and an animated PNG's frames. */
const PNG_KEPT = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'bKGD', 'hIST', 'pHYs', 'sBIT',
  // colour
  'cHRM', 'gAMA', 'iCCP', 'sRGB', 'cICP', 'mDCv', 'cLLi',
  // animation
  'acTL', 'fcTL', 'fdAT',
])

/** Every chunk up to IEND, each `{ type, start, data, end }`, or null when the bytes don't parse. */
function pngChunks(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || latin1(buf, 1, 3) !== 'PNG') return null
  const out = []
  let i = 8
  while (i + 12 <= buf.length) {
    const length = u32be(buf, i)
    const type = latin1(buf, i + 4, 4)
    const end = i + 12 + length
    if (end > buf.length) return null
    out.push({ type, start: i, data: i + 8, end })
    if (type === 'IEND') return out
    i = end
  }
  return null
}

/** Whether a PNG is animated: an `acTL` before its first `IDAT`. */
function isAnimatedPng(buf) {
  for (const c of pngChunks(buf) ?? []) {
    if (c.type === 'IDAT') return false
    if (c.type === 'acTL') return true
  }
  return false
}

/**
 * The orientation a PNG's `eXIf` states ahead of its image data. A decoder reads the orientation
 * before it decodes the picture, so an `eXIf` after the image data turns nothing (sharp's libvips
 * ignores one), and its orientation is not kept: keeping it would turn a picture drawn upright.
 */
function pngOrientation(buf) {
  for (const c of pngChunks(buf) ?? []) {
    if (c.type === 'IDAT') return 1
    if (c.type === 'eXIf') return orientationIn(tiffOf(buf.subarray(c.data, c.end - 4)))
  }
  return 1
}

/** A PNG chunk: its length, its type, its data and their CRC. */
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  out.set(data, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length)
  return out
}

/** The PNG with only the chunks it keeps, or null when it doesn't parse. */
function stripPng(buf, { orientation = 1 } = {}) {
  const list = pngChunks(buf)
  if (!list) return null
  const parts = [buf.subarray(0, 8)]
  for (const c of list) {
    if (!PNG_KEPT.has(c.type)) continue
    parts.push(buf.subarray(c.start, c.end))
    // An `eXIf` must come before the image data: right after the header.
    if (c.type === 'IHDR' && orientation !== 1) parts.push(pngChunk('eXIf', orientationOnly(orientation)))
  }
  return Buffer.concat(parts)
}

// ── WebP ─────────────────────────────────────────────────────────────────────────────────────────

/** The chunks a kept WebP keeps: the picture's own and its colour. */
const WEBP_KEPT = new Set(['VP8X', 'ICCP', 'ANIM', 'ANMF', 'ALPH', 'VP8 ', 'VP8L'])

/** The flags in a `VP8X` chunk that say an `EXIF` and an `XMP ` chunk follow. */
const WEBP_EXIF = 0x08
const WEBP_XMP = 0x04

/** Every chunk, each `{ fourcc, start, data, size, end }`, or null when the bytes don't parse. */
function webpChunks(buf) {
  if (buf.length < 12 || latin1(buf, 0, 4) !== 'RIFF' || latin1(buf, 8, 4) !== 'WEBP') return null
  const end = Math.min(buf.length, 8 + u32le(buf, 4))
  const out = []
  let i = 12
  while (i + 8 <= end) {
    const fourcc = latin1(buf, i, 4)
    const size = u32le(buf, i + 4)
    if (i + 8 + size > buf.length) return null
    const next = i + 8 + size + (size & 1) // a chunk is padded to an even length
    out.push({ fourcc, start: i, data: i + 8, size, end: Math.min(next, buf.length) })
    i = next
  }
  return out
}

/** The orientation a WebP's EXIF states. */
function webpOrientation(buf) {
  const exif = (webpChunks(buf) ?? []).find((c) => c.fourcc === 'EXIF')
  return exif ? orientationIn(tiffOf(buf.subarray(exif.data, exif.data + exif.size))) : 1
}

/** A WebP chunk: its type, its size, its data and the byte that pads it to an even length. */
function webpChunk(fourcc, data) {
  const out = Buffer.alloc(8 + data.length + (data.length & 1))
  out.write(fourcc, 0, 'latin1')
  out.writeUInt32LE(data.length, 4)
  out.set(data, 8)
  return out
}

/**
 * The WebP with only the chunks it keeps, its flags saying so, or null when it doesn't parse. An
 * orientation other than 1 is written back after the image data, as metadata chunks go, in an `EXIF`
 * chunk that states only it, with the `Exif\0\0` the file's own EXIF began with, if it did: writers
 * differ on it, so the form is kept for whatever turned the picture by it.
 */
function stripWebp(buf, { orientation = 1 } = {}) {
  const list = webpChunks(buf)
  if (!list) return null
  const addExif = orientation !== 1 && list.some((c) => c.fourcc === 'VP8X')
  const exif = list.find((c) => c.fourcc === 'EXIF')
  const prefixed = Boolean(exif) && holds(buf, exif.data, 'Exif\0\0')
  const parts = []
  for (const c of list) {
    if (!WEBP_KEPT.has(c.fourcc)) continue
    if (c.fourcc === 'VP8X') {
      const copy = Buffer.from(buf.subarray(c.start, c.end)) // a copy: its flags change
      copy[8] = (copy[8] & ~(WEBP_EXIF | WEBP_XMP)) | (addExif ? WEBP_EXIF : 0)
      parts.push(copy)
      continue
    }
    parts.push(buf.subarray(c.start, c.end))
  }
  if (addExif) {
    const tiff = orientationOnly(orientation)
    parts.push(webpChunk('EXIF', prefixed ? Buffer.concat([EXIF_ID, tiff]) : tiff))
  }
  const body = Buffer.concat(parts)
  const riff = Buffer.alloc(12)
  riff.write('RIFF', 0, 'latin1')
  riff.writeUInt32LE(4 + body.length, 4)
  riff.write('WEBP', 8, 'latin1')
  return Buffer.concat([riff, body])
}

// ── GIF ──────────────────────────────────────────────────────────────────────────────────────────

/** The application extensions that change what is drawn: the loop count, and a colour profile. */
const GIF_KEPT_APPLICATIONS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'])

const gifTableSize = (packed) => (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0)

/** The GIF's header length and its blocks, or null when the bytes don't parse. */
function gifBlocks(buf) {
  if (buf.length < 13 || (latin1(buf, 0, 6) !== 'GIF87a' && latin1(buf, 0, 6) !== 'GIF89a')) return null
  const head = 13 + gifTableSize(buf[10])
  const blocks = []
  let i = head
  while (i < buf.length) {
    const kind = buf[i]
    if (kind === 0x3b) {
      blocks.push({ kind: 'trailer', start: i, end: i + 1 })
      return { head, blocks }
    }
    if (kind === 0x21) {
      const label = buf[i + 1]
      let j = i + 2
      const identifier = label === 0xff && j < buf.length ? latin1(buf, j + 1, Math.min(buf[j], 11)) : ''
      while (j < buf.length && buf[j] !== 0) j += 1 + buf[j]
      if (j >= buf.length) return null
      blocks.push({ kind: 'extension', label, identifier, start: i, end: j + 1 })
      i = j + 1
      continue
    }
    if (kind === 0x2c) {
      if (i + 10 > buf.length) return null
      let j = i + 10 + gifTableSize(buf[i + 9]) + 1 // and the LZW minimum code size
      while (j < buf.length && buf[j] !== 0) j += 1 + buf[j]
      if (j >= buf.length) return null
      blocks.push({ kind: 'image', start: i, end: j + 1 })
      i = j + 1
      continue
    }
    return null
  }
  return { head, blocks } // no trailer: as a decoder reads it
}

/** Whether a GIF block stays: frames, the graphic-control and plain-text extensions, and the kept applications. */
function keepsGifBlock(block) {
  if (block.kind !== 'extension') return true
  if (block.label === 0xf9 || block.label === 0x01) return true // graphic control, plain text
  if (block.label === 0xff) return GIF_KEPT_APPLICATIONS.has(block.identifier)
  return false // comments, and extensions this doesn't name
}

/** The GIF without its comments and the application extensions that don't change what is drawn. */
function stripGif(buf) {
  const walked = gifBlocks(buf)
  if (!walked) return null
  return Buffer.concat([buf.subarray(0, walked.head), ...walked.blocks.filter(keepsGifBlock).map((b) => buf.subarray(b.start, b.end))])
}

// ── HEIF: HEIC and AVIF ──────────────────────────────────────────────────────────────────────────

/** The boxes from `start` to `end`, each `{ type, start, header, end }`; the walk stops at the first that doesn't fit. */
function isoBoxes(buf, start, end) {
  const out = []
  let i = start
  while (i + 8 <= end) {
    let size = u32be(buf, i)
    let header = 8
    if (size === 1) {
      if (i + 16 > end) break
      size = u64be(buf, i + 8)
      header = 16
    } else if (size === 0) size = end - i // to the end
    if (size < header || i + size > end) break
    out.push({ type: latin1(buf, i + 4, 4), start: i, header, end: i + size })
    i += size
  }
  return out
}

/** An unsigned field of 0, 2, 4 or 8 bytes, as `iloc` sizes them; NaN for any other size. */
function sized(buf, i, size) {
  if (size === 0) return 0
  if (size === 2) return u16be(buf, i)
  if (size === 4) return u32be(buf, i)
  if (size === 8) return u64be(buf, i)
  return NaN
}

/** The ids of the EXIF items `iinf` names, and of its XMP, a `mime` item. */
function privateHeifItems(buf, iinf) {
  const ids = new Set()
  const version = buf[iinf.start + iinf.header]
  const first = iinf.start + iinf.header + 4 + (version === 0 ? 2 : 4)
  for (const infe of isoBoxes(buf, first, iinf.end)) {
    if (infe.type !== 'infe') continue
    const v = buf[infe.start + infe.header]
    if (v < 2) continue // an item is typed from version 2
    let p = infe.start + infe.header + 4
    const id = v === 2 ? u16be(buf, p) : u32be(buf, p)
    p += (v === 2 ? 2 : 4) + 2 // its id, then its protection index
    const type = latin1(buf, p, 4)
    p += 4
    if (type === 'Exif') ids.add(id)
    if (type === 'mime') {
      // The item's name comes first, then its content type, each ending in a zero.
      let name = p
      while (name < infe.end && buf[name] !== 0) name++
      let end = name + 1
      while (end < infe.end && buf[end] !== 0) end++
      if (/xmp|rdf\+xml/i.test(latin1(buf, name + 1, end - name - 1))) ids.add(id)
    }
  }
  return ids
}

/** Where `iloc` places each wanted item's bytes: `[{ method, start, length }]`. */
function heifItemExtents(buf, iloc, wanted) {
  const out = []
  const version = buf[iloc.start + iloc.header]
  let p = iloc.start + iloc.header + 4
  const offsetSize = buf[p] >> 4
  const lengthSize = buf[p] & 15
  const baseSize = buf[p + 1] >> 4
  const indexSize = version === 1 || version === 2 ? buf[p + 1] & 15 : 0
  p += 2
  const count = version < 2 ? u16be(buf, p) : u32be(buf, p)
  p += version < 2 ? 2 : 4
  for (let n = 0; n < count && p < iloc.end; n++) {
    const id = version < 2 ? u16be(buf, p) : u32be(buf, p)
    p += version < 2 ? 2 : 4
    let method = 0
    if (version === 1 || version === 2) {
      method = u16be(buf, p) & 15
      p += 2
    }
    p += 2 // the data reference index
    const base = sized(buf, p, baseSize)
    p += baseSize
    const extents = u16be(buf, p)
    p += 2
    for (let e = 0; e < extents; e++) {
      p += indexSize
      const offset = sized(buf, p, offsetSize)
      p += offsetSize
      const length = sized(buf, p, lengthSize)
      p += lengthSize
      if (!Number.isFinite(base + offset + length)) return out // a field size `iloc` can't have
      if (wanted.has(id)) out.push({ method, start: base + offset, length })
    }
  }
  return out
}

/**
 * Where a HEIF file's EXIF and XMP bytes lie, as offsets in the file: in the file itself
 * (construction method 0, usually in `mdat`), or in `meta`'s own `idat` (method 1). An item this
 * can't place safely, inside another item (method 2) or in an extent of length 0 ("to the end"), is
 * left as it is rather than guessed at.
 */
function privateHeifPlaces(meta, at) {
  const root = isoBoxes(meta, 0, meta.length)[0]
  if (!root || root.type !== 'meta') return []
  const children = isoBoxes(meta, root.start + root.header + 4, root.end) // `meta` is a full box
  const iinf = children.find((b) => b.type === 'iinf')
  const iloc = children.find((b) => b.type === 'iloc')
  const idat = children.find((b) => b.type === 'idat')
  if (!iinf || !iloc) return []
  const wanted = privateHeifItems(meta, iinf)
  if (!wanted.size) return []
  const places = []
  for (const { method, start, length } of heifItemExtents(meta, iloc, wanted)) {
    if (!(length > 0)) continue
    if (method === 0) places.push({ start, length })
    else if (method === 1 && idat && idat.start + idat.header + start + length <= idat.end) {
      places.push({ start: at + idat.start + idat.header + start, length })
    }
  }
  return places
}

/**
 * A HEIF file (a HEIC or an AVIF) with its EXIF and XMP zeroed where they lie, so no size or offset
 * moves. The picture's colour profile (`colr`) and turn (`irot`) are properties of the image item,
 * which this leaves alone, and an item's EXIF is not what turns a HEIF picture. The same bytes when
 * there is nothing to zero; null when the file holds no `meta` to read.
 */
function zeroHeifItems(buf) {
  const meta = isoBoxes(buf, 0, buf.length).find((b) => b.type === 'meta')
  if (!meta) return null
  const places = privateHeifPlaces(buf.subarray(meta.start, meta.end), meta.start).filter((p) => p.start + p.length <= buf.length)
  if (!places.length) return buf
  const out = Buffer.from(buf) // a copy: the caller's bytes stay as they are
  for (const p of places) out.fill(0, p.start, p.start + p.length)
  return out
}
