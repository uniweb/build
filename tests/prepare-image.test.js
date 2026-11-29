/**
 * `prepareImage`: the one rule for a picture a site keeps — what a push uploads and what a static
 * build copies. Every input is made here with sharp, so each case says what it is.
 */
import { describe, it, expect } from 'vitest'
import { crc32 } from 'node:zlib'
import { readFileSync } from 'node:fs'
import sharp from 'sharp'
import { prepareImage, withoutPrivateMetadata, isPreparableImage, IMAGE_RULE } from '../src/prepare-image.js'

/** A photograph's worth of detail: noise, so lossy codecs have work to do. */
function noise(width, height, channels = 3, seed = 7) {
  const data = Buffer.alloc(width * height * channels)
  let x = seed
  for (let i = 0; i < data.length; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    data[i] = (x >> 16) & 0xff
  }
  return sharp(data, { raw: { width, height, channels } })
}

/** A phone's photo: orientation 6, a Display P3 profile, the camera and where it was taken. */
const phonePhoto = (options = {}) =>
  noise(64, 48)
    .withMetadata({ orientation: 6 })
    .withExif({
      IFD0: { Make: 'PhoneMaker', Model: 'Phone 15' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '45/1 25/1 0/1' },
    })
    .withIccProfile('p3')
    .jpeg({ quality: 95, ...options })
    .toBuffer()

const hasMarker = (jpeg, marker) => {
  for (let i = 2; i + 1 < jpeg.length; i++) if (jpeg[i] === 0xff && jpeg[i + 1] === marker) return true
  return false
}

/** A PNG with one more chunk, put before IEND, its CRC computed. */
function withChunk(png, type, data) {
  const iend = png.length - 12
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0)
  return Buffer.concat([png.subarray(0, iend), length, body, crc, png.subarray(iend)])
}

describe('prepareImage — what it makes', () => {
  it('⭐ a phone photo becomes a WebP, turned upright, its colour in sRGB, its camera and location gone', async () => {
    const input = await phonePhoto()
    const before = await sharp(input).metadata()
    expect(before.orientation).toBe(6)
    expect(input.includes(Buffer.from('PhoneMaker'))).toBe(true)

    const out = await prepareImage(input, 'jpg')
    expect(out.converted).toBe(true)
    expect(out.ext).toBe('webp')
    const after = await sharp(out.bytes).metadata()
    expect(after.format).toBe('webp')
    expect([after.width, after.height]).toEqual([48, 64]) // turned
    expect(after.orientation ?? 1).toBe(1)
    expect(after.exif).toBeUndefined()
    // Converted into sRGB with no profile embedded, as a host converting it would: equal to an
    // explicit transform to sRGB, and not the P3 values read as sRGB.
    expect(after.icc).toBeUndefined()
    const mean = async (b) => (await sharp(b).stats()).channels.slice(0, 3).map((c) => Math.round(c.mean))
    const toSrgb = await sharp(input).autoOrient().withIccProfile('srgb').webp({ quality: IMAGE_RULE.quality }).toBuffer()
    expect(await mean(out.bytes)).toEqual(await mean(toSrgb))
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
  })

  it('⭐ a file the WebP would not shrink by a tenth is kept, without its camera and location, its pixels untouched', async () => {
    // Already squeezed hard: WebP at the rule's quality comes out larger.
    const input = await noise(64, 48)
      .withIccProfile('p3')
      .withExif({ IFD0: { Make: 'PhoneMaker' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '45/1 25/1 0/1' } })
      .jpeg({ quality: 20 })
      .toBuffer()
    const out = await prepareImage(input, 'jpeg')
    expect(out.converted).toBe(false)
    expect(out.ext).toBe('jpeg')
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect(hasMarker(out.bytes, 0xe1)).toBe(false) // no EXIF, no XMP
    const after = await sharp(out.bytes).metadata()
    expect(after.icc).toBeDefined()
    // The image data itself is byte for byte the author's.
    const raw = (b) => sharp(b).raw().toBuffer()
    expect((await raw(out.bytes)).equals(await raw(input))).toBe(true)
  })

  it('a file that would be kept but needs turning is converted, so nothing stands on a tag', async () => {
    const input = await noise(64, 48)
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 20 })
      .toBuffer()
    const out = await prepareImage(input, 'jpg')
    expect(out.converted).toBe(true)
    const after = await sharp(out.bytes).metadata()
    expect([after.width, after.height]).toEqual([48, 64])
  })

  it('alpha is kept', async () => {
    const input = await noise(64, 64, 4).png().toBuffer()
    const out = await prepareImage(input, 'png')
    expect(out.converted).toBe(true)
    expect((await sharp(out.bytes).metadata()).hasAlpha).toBe(true)
  })

  it('a GIF keeps its frames', async () => {
    const frames = await Promise.all([1, 2, 3].map((s) => noise(32, 32, 3, s).raw().toBuffer()))
    const input = await sharp(Buffer.concat(frames), { raw: { width: 32, height: 96, channels: 3, pageHeight: 32 } })
      .gif({ loop: 0, delay: [100, 100, 100] })
      .toBuffer()
    expect((await sharp(input, { animated: true }).metadata()).pages).toBe(3)
    const out = await prepareImage(input, 'gif')
    expect(out.converted).toBe(true)
    expect((await sharp(out.bytes, { animated: true }).metadata()).pages).toBe(3)
  })

  it('an animated PNG is kept, since its frames would not survive, without its private chunks', async () => {
    const png = await noise(16, 16).png().toBuffer()
    // An acTL chunk before IDAT marks it animated. Put it right after IHDR.
    const ihdrEnd = 8 + 12 + png.readUInt32BE(8)
    const actl = withChunk(Buffer.concat([png.subarray(0, ihdrEnd), png.subarray(png.length - 12)]), 'acTL', Buffer.alloc(8))
    const animated = Buffer.concat([actl.subarray(0, actl.length - 12), png.subarray(ihdrEnd)])
    const tagged = withChunk(animated, 'tEXt', Buffer.from('Author\0Somebody', 'latin1'))
    const out = await prepareImage(tagged, 'png')
    expect(out.converted).toBe(false)
    expect(out.bytes.includes(Buffer.from('acTL'))).toBe(true)
    expect(out.bytes.includes(Buffer.from('Somebody'))).toBe(false)
  })

  it('a TIFF is converted whatever the sizes, since most browsers cannot draw one', async () => {
    const input = await noise(32, 32).tiff({ compression: 'jpeg', quality: 10 }).toBuffer()
    const out = await prepareImage(input, 'tif')
    expect(out.converted).toBe(true)
    expect(out.ext).toBe('webp')
  })

  it('a BMP, which nothing here decodes, is kept as it is and reported', async () => {
    const bmp = Buffer.from(
      '424d3a0000000000000036000000280000000100000001000000010018000000000004000000130b0000130b00000000000000000000ff000000',
      'hex',
    )
    const out = await prepareImage(bmp, 'bmp')
    expect(out).toMatchObject({ converted: false, ext: 'bmp', unreadable: true })
    expect(out.bytes.equals(bmp)).toBe(true)
  })

  it('SVG and ICO are left as they are', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
    for (const ext of ['svg', 'ico']) {
      expect(isPreparableImage(ext)).toBe(false)
      const out = await prepareImage(svg, ext)
      expect(out).toEqual({ bytes: svg, ext, converted: false })
    }
  })

  it('⭐ the same bytes give the same result, so a prepared file has one identity', async () => {
    const input = await phonePhoto()
    const [a, b] = await Promise.all([prepareImage(input, 'jpg'), prepareImage(input, 'jpg')])
    expect(a.bytes.equals(b.bytes)).toBe(true)
  })

  it('the WebP replaces the file at the keep ratio, and not above it', async () => {
    expect(IMAGE_RULE).toEqual({ quality: 85, keepRatio: 0.9 })
    const input = await noise(64, 48).jpeg({ quality: 95 }).toBuffer()
    const webp = await sharp(input).webp({ quality: IMAGE_RULE.quality }).toBuffer()
    expect(webp.length).toBeLessThanOrEqual(input.length * IMAGE_RULE.keepRatio)
    expect((await prepareImage(input, 'jpg')).converted).toBe(true)
  })
})

const XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Somebody</dc:creator>' +
  '</rdf:Description></rdf:RDF></x:xmpmeta>'

/** A WebP with an orientation, the camera, where it was taken, and who took it (XMP). */
const phoneWebp = (orientation = 1) =>
  noise(64, 48)
    .withMetadata({ orientation })
    .withExif({
      IFD0: { Make: 'PhoneMaker', Model: 'Phone 15' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '45/1 25/1 0/1' },
    })
    .withXmp(XMP)
    .webp({ quality: 80 })
    .toBuffer()

/** The flags of a WebP's `VP8X` chunk. */
const vp8xFlags = (webp) => webp[webp.indexOf(Buffer.from('VP8X')) + 8]

const sameRaw = async (a, b) => (await sharp(a).raw().toBuffer()).equals(await sharp(b).raw().toBuffer())

describe('prepareImage — a WebP', () => {
  it('⭐ is kept without its location, camera data and XMP, its pixels untouched', async () => {
    const input = await phoneWebp()
    expect(input.includes(Buffer.from('PhoneMaker')) && input.includes(Buffer.from('Somebody'))).toBe(true)
    const out = await prepareImage(input, 'webp')
    expect(out).toMatchObject({ ext: 'webp', converted: false })
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect(out.bytes.includes(Buffer.from('Somebody'))).toBe(false)
    const meta = await sharp(out.bytes).metadata()
    expect(meta.exif).toBeUndefined()
    expect(meta.xmp).toBeUndefined()
    expect(meta.icc).toBeDefined()
    expect(vp8xFlags(out.bytes) & 0x0c).toBe(0)
    expect(await sameRaw(out.bytes, input)).toBe(true)
  })

  it('one its EXIF says to turn is turned, like any picture a page draws', async () => {
    const out = await prepareImage(await phoneWebp(6), 'webp')
    expect(out).toMatchObject({ ext: 'webp', converted: true })
    expect(await sharp(out.bytes).metadata()).toMatchObject({ width: 48, height: 64 })
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
  })
})

/** An AVIF with a colour profile, the camera, where it was taken, and who took it (XMP). */
const phoneAvif = () =>
  noise(64, 48)
    .withExif({
      IFD0: { Make: 'PhoneMaker', Model: 'Phone 15' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '45/1 25/1 0/1' },
    })
    .withXmp(XMP)
    .withIccProfile('p3')
    .avif({ quality: 60 })
    .toBuffer()

describe('prepareImage — a HEIF file: an AVIF, or a HEIC this machine cannot decode', () => {
  it('⭐ an AVIF is kept, its EXIF and XMP zeroed in place: the same length, the same pixels, its profile kept', async () => {
    const input = await phoneAvif()
    expect(input.includes(Buffer.from('PhoneMaker')) && input.includes(Buffer.from('Somebody'))).toBe(true)
    const out = await prepareImage(input, 'avif')
    expect(out).toMatchObject({ ext: 'avif', converted: false })
    expect(out.bytes.length).toBe(input.length)
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect(out.bytes.includes(Buffer.from('Somebody'))).toBe(false)
    const meta = await sharp(out.bytes).metadata()
    // The items stay where they were, their bytes all zero.
    expect(meta.exif.every((b) => b === 0)).toBe(true)
    expect(meta.icc).toBeDefined()
    expect(await sameRaw(out.bytes, input)).toBe(true)
  })

  it('⭐ a HEIC with HEVC pixels, which sharp builds cannot decode, goes up without its private data', async () => {
    // Made by macOS `sips` from a JPEG with a camera and a location: the format a phone writes.
    const input = readFileSync(new URL('./fixtures/phone-hevc.heic', import.meta.url))
    expect(input.includes(Buffer.from('PhoneMaker'))).toBe(true)
    const out = await prepareImage(input, 'heic')
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    // Where sharp decodes HEVC it converts the HEIC; where it doesn't, the HEIC keeps its length.
    if (!out.converted) expect(out).toMatchObject({ ext: 'heic', unreadable: true })
    if (!out.converted) expect(out.bytes.length).toBe(input.length)
  })

  it('⭐ a HEIC named .jpg is stripped as the HEIC it is, and reported: by its name it kept everything', async () => {
    const input = readFileSync(new URL('./fixtures/phone-hevc.heic', import.meta.url))
    const out = await prepareImage(input, 'jpg')
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    if (!out.converted) expect(out).toMatchObject({ ext: 'jpg', unreadable: true })
    if (!out.converted) expect(out.bytes.equals(withoutPrivateMetadata(input, 'heic'))).toBe(true)
  })

  it('a JPEG named .png is stripped as a JPEG', async () => {
    const jpeg = await noise(32, 24).withExif({ IFD0: { Make: 'PhoneMaker' } }).jpeg().toBuffer()
    const out = withoutPrivateMetadata(jpeg, 'png')
    expect(out.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect(out.equals(withoutPrivateMetadata(jpeg, 'jpg'))).toBe(true)
  })

  it('a file that is not boxes is returned as it is', () => {
    const junk = Buffer.from('not a picture at all')
    expect(withoutPrivateMetadata(junk, 'heic')).toBe(junk)
    expect(withoutPrivateMetadata(junk, 'avif')).toBe(junk)
  })
})

describe('prepareImage — keepFormat: a picture other software fetches by its address', () => {
  it('⭐ stays in its format and loses its location and camera data, its orientation kept alone', async () => {
    const input = await phonePhoto()
    expect(input.includes(Buffer.from('PhoneMaker'))).toBe(true)
    const out = await prepareImage(input, 'jpg', { keepFormat: true })
    expect(out).toMatchObject({ ext: 'jpg', converted: false })
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    const meta = await sharp(out.bytes).metadata()
    expect(meta).toMatchObject({ format: 'jpeg', orientation: 6, width: 64, height: 48 })
    // The orientation alone: `Exif\0\0` and one entry.
    expect(meta.exif.length).toBeLessThanOrEqual(32)
    expect(meta.icc).toBeDefined()
    expect(await sameRaw(out.bytes, input)).toBe(true)
  })

  it('a picture with no orientation keeps no EXIF at all', async () => {
    const input = await noise(64, 48).withExif({ IFD0: { Make: 'PhoneMaker' } }).png().toBuffer()
    expect((await sharp(input).metadata()).exif).toBeDefined()
    const out = await prepareImage(input, 'png', { keepFormat: true })
    expect(out).toMatchObject({ ext: 'png', converted: false })
    expect((await sharp(out.bytes).metadata()).exif).toBeUndefined()
    expect(await sameRaw(out.bytes, input)).toBe(true)
  })

  it('a WebP keeps its orientation alone, announced by its flag, and loses its XMP', async () => {
    const out = await prepareImage(await phoneWebp(6), 'webp', { keepFormat: true })
    expect(out).toMatchObject({ ext: 'webp', converted: false })
    const meta = await sharp(out.bytes).metadata()
    expect(meta).toMatchObject({ orientation: 6, width: 64, height: 48 })
    expect(meta.xmp).toBeUndefined()
    expect(out.bytes.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect(vp8xFlags(out.bytes) & 0x0c).toBe(0x08)
  })
})

describe('withoutPrivateMetadata — a kept file keeps the parts that draw it, and nothing else', () => {
  it('a PNG keeps the orientation it states ahead of its image data, alone', async () => {
    const png = await noise(16, 8).withMetadata({ orientation: 6 }).withExif({ IFD0: { Make: 'PhoneMaker' } }).png().toBuffer()
    expect(png.indexOf(Buffer.from('eXIf'))).toBeLessThan(png.indexOf(Buffer.from('IDAT')))
    const out = withoutPrivateMetadata(png, 'png')
    expect(out.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect((await sharp(out).metadata()).orientation).toBe(6)
    expect(await sameRaw(out, png)).toBe(true)
  })

  it('a progressive JPEG: every scan kept, EXIF and comments gone, still the same picture', async () => {
    const input = await noise(64, 48)
      .withExif({ IFD0: { Make: 'PhoneMaker' } })
      .jpeg({ quality: 90, progressive: true })
      .toBuffer()
    const out = withoutPrivateMetadata(input, 'jpg')
    expect(out.length).toBeLessThan(input.length)
    expect(out.includes(Buffer.from('PhoneMaker'))).toBe(false)
    const raw = (b) => sharp(b).raw().toBuffer()
    expect((await raw(out)).equals(await raw(input))).toBe(true)
  })

  it('a JPEG loses what trails its image, such as a second picture a phone appends', async () => {
    const main = await noise(32, 32).jpeg().toBuffer()
    const trailing = await noise(16, 16).withExif({ IFD0: { Make: 'PhoneMaker' } }).jpeg().toBuffer()
    const out = withoutPrivateMetadata(Buffer.concat([main, trailing]), 'jpeg')
    expect(out.equals(withoutPrivateMetadata(main, 'jpeg'))).toBe(true)
    expect(out.includes(Buffer.from('PhoneMaker'))).toBe(false)
  })

  it('⭐ a PNG keeps only the chunks that draw it: text, a time, a manifest and a chunk nobody named go', async () => {
    let png = await noise(16, 16).withIccProfile('p3').png().toBuffer()
    png = withChunk(png, 'tEXt', Buffer.from('Author\0Somebody', 'latin1'))
    png = withChunk(png, 'tIME', Buffer.alloc(7))
    png = withChunk(png, 'caBX', Buffer.from('a content-credentials manifest, taken at 45N', 'latin1'))
    png = withChunk(png, 'prVt', Buffer.from('taken at 45N', 'latin1'))
    const out = withoutPrivateMetadata(png, 'png')
    for (const gone of ['Somebody', 'tIME', 'caBX', 'prVt', '45N']) expect(out.includes(Buffer.from(gone)), gone).toBe(false)
    expect(out.includes(Buffer.from('iCCP'))).toBe(true)
    expect((await sharp(out).raw().toBuffer()).equals(await sharp(png).raw().toBuffer())).toBe(true)
  })

  it('a PNG takes no turn from an eXIf after its image data, which no decoder applies, and drops it', async () => {
    const turned = await noise(16, 8).withMetadata({ orientation: 6 }).png().toBuffer()
    const at = turned.indexOf(Buffer.from('eXIf')) - 4
    const exif = turned.subarray(at, at + 12 + turned.readUInt32BE(at))
    const late = withChunk(Buffer.concat([turned.subarray(0, at), turned.subarray(at + exif.length)]), 'eXIf', exif.subarray(8, -4))
    expect((await sharp(late).metadata()).orientation).toBeUndefined() // the premise: a decoder ignores it there
    const out = withoutPrivateMetadata(late, 'png')
    expect(out.includes(Buffer.from('eXIf'))).toBe(false)
    expect(await sameRaw(out, late)).toBe(true)
  })

  it("⭐ a JPEG loses every APPn and comment but JFIF, its profile and Adobe's transform, wherever it lies", async () => {
    const segment = (marker, text) => {
      const head = Buffer.from([0xff, marker, 0, 0])
      head.writeUInt16BE(text.length + 2, 2)
      return Buffer.concat([head, Buffer.from(text, 'latin1')])
    }
    const input = await noise(64, 48).withIccProfile('p3').jpeg({ quality: 90, progressive: true }).toBuffer()
    const second = input.indexOf(Buffer.from([0xff, 0xda]), input.indexOf(Buffer.from([0xff, 0xda])) + 2)
    const marked = Buffer.concat([
      input.subarray(0, 2),
      segment(0xe0, 'NOTE\0Somebody'), // an APP0 that isn't JFIF
      segment(0xee, 'Other\0taken at 45N'), // an APP14 that isn't Adobe's
      input.subarray(2, second),
      segment(0xfe, 'between the scans: 45N'),
      input.subarray(second),
    ])
    const out = withoutPrivateMetadata(marked, 'jpg')
    for (const gone of ['Somebody', '45N']) expect(out.includes(Buffer.from(gone)), gone).toBe(false)
    expect(out.includes(Buffer.from('ICC_PROFILE'))).toBe(true)
    expect(out.equals(withoutPrivateMetadata(input, 'jpg'))).toBe(true)
    expect(await sameRaw(out, input)).toBe(true)
  })

  it('a JPEG cut off in its last scan still loses its EXIF', async () => {
    const whole = await noise(64, 48).withExif({ IFD0: { Make: 'PhoneMaker' } }).jpeg({ quality: 90 }).toBuffer()
    const cut = whole.subarray(0, whole.length - 40)
    const out = withoutPrivateMetadata(cut, 'jpg')
    expect(out.includes(Buffer.from('PhoneMaker'))).toBe(false)
    expect(out.length).toBeLessThan(cut.length)
  })

  it('a WebP keeps only the chunks that draw it, and a chunk nobody named goes', async () => {
    const webp = await noise(16, 16).withIccProfile('p3').webp({ quality: 80 }).toBuffer()
    const chunk = Buffer.concat([Buffer.from('PRIV', 'latin1'), Buffer.from([12, 0, 0, 0]), Buffer.from('taken at 45N', 'latin1')])
    const marked = Buffer.concat([webp, chunk])
    marked.writeUInt32LE(marked.length - 8, 4)
    const out = withoutPrivateMetadata(marked, 'webp')
    expect(out.includes(Buffer.from('45N'))).toBe(false)
    expect(out.includes(Buffer.from('ICCP'))).toBe(true)
    expect(out.readUInt32LE(4)).toBe(out.length - 8)
    expect(await sameRaw(out, webp)).toBe(true)
  })

  it('⭐ a GIF loses its comments and XMP, and keeps its frames and its loop', async () => {
    const frames = sharp(Buffer.concat([Buffer.alloc(8 * 8 * 3, 30), Buffer.alloc(8 * 8 * 3, 200)]), {
      raw: { width: 8, height: 16, channels: 3, pageHeight: 8 },
    })
    const gif = await frames.gif({ loop: 0 }).toBuffer()
    const head = 13 + (gif[10] & 0x80 ? 3 * (1 << ((gif[10] & 7) + 1)) : 0)
    const extension = (label, ...parts) =>
      Buffer.concat([Buffer.from([0x21, label]), ...parts.flatMap((p) => [Buffer.from([p.length]), p]), Buffer.from([0])])
    const marked = Buffer.concat([
      gif.subarray(0, head),
      extension(0xfe, Buffer.from('Somebody', 'latin1')),
      extension(0xff, Buffer.from('XMP DataXMP', 'latin1'), Buffer.from('<x:xmpmeta>taken at 45N</x:xmpmeta>', 'latin1')),
      gif.subarray(head),
    ])
    const out = withoutPrivateMetadata(marked, 'gif')
    for (const gone of ['Somebody', 'xmpmeta', '45N']) expect(out.includes(Buffer.from(gone)), gone).toBe(false)
    expect(out.includes(Buffer.from('NETSCAPE2.0'))).toBe(true)
    expect(out.equals(withoutPrivateMetadata(gif, 'gif'))).toBe(true)
    expect((await sharp(out, { animated: true }).metadata()).pages).toBe(2)
  })

  it('a file that does not parse as its format is returned as it is', () => {
    const junk = Buffer.from('not an image')
    expect(withoutPrivateMetadata(junk, 'jpg')).toBe(junk)
    expect(withoutPrivateMetadata(junk, 'png')).toBe(junk)
    expect(withoutPrivateMetadata(junk, 'gif')).toBe(junk)
  })
})
