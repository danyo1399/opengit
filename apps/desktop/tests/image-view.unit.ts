import { describe, expect, it } from 'vitest'
import {
  clampZoom,
  dataUrlMeta,
  fitZoom,
  formatZoomPercent,
  imageFormatLabel,
  isImagePath,
  isRasterImagePath,
  isSvgPath,
  MAX_ZOOM,
  MIN_ZOOM,
  stepZoom,
  svgToDataUrl,
} from '../src/renderer/src/components/code/imageUtils'

describe('image path classification', () => {
  it('recognises raster image extensions case-insensitively', () => {
    for (const ext of ['png', 'PNG', 'apng', 'jpg', 'jpeg', 'JPEG', 'jfif', 'gif', 'webp', 'bmp', 'ico', 'avif']) {
      expect(isRasterImagePath(`assets/icon.${ext}`), ext).toBe(true)
      expect(isImagePath(`assets/icon.${ext}`), ext).toBe(true)
      expect(isSvgPath(`assets/icon.${ext}`), ext).toBe(false)
    }
  })

  it('distinguishes SVG from raster and ignores non-image extensions', () => {
    expect(isSvgPath('logo.svg')).toBe(true)
    expect(isSvgPath('assets/LOGO.SVG')).toBe(true)
    expect(isRasterImagePath('logo.svg')).toBe(false)
    expect(isImagePath('logo.svg')).toBe(true)

    for (const file of ['photo.tiff', 'photo.tif', 'README.md', 'src/app.ts', 'icon.png.bak', 'archive.bin', 'icon.svgz']) {
      expect(isRasterImagePath(file), file).toBe(false)
      expect(isSvgPath(file), file).toBe(false)
      expect(isImagePath(file), file).toBe(false)
    }
  })
})

describe('dataUrlMeta', () => {
  it('parses MIME type and decoded byte length across padding variants', () => {
    // 1 byte -> "AA==" (2 padding chars)
    expect(dataUrlMeta('data:image/png;base64,AA==')).toEqual({ mimeType: 'image/png', byteSize: 1 })
    // 2 bytes -> "AAA=" (1 padding char)
    expect(dataUrlMeta('data:image/jpeg;base64,AAA=')).toEqual({ mimeType: 'image/jpeg', byteSize: 2 })
    // 3 bytes -> "AAAA" (0 padding chars)
    expect(dataUrlMeta('data:image/webp;base64,AAAA')).toEqual({ mimeType: 'image/webp', byteSize: 3 })
    // Empty payload
    expect(dataUrlMeta('data:IMAGE/PNG;base64,')).toEqual({ mimeType: 'image/png', byteSize: 0 })
  })

  it('returns null for non-base64 or malformed URLs', () => {
    expect(dataUrlMeta('data:image/svg+xml;charset=utf-8,%3Csvg%3E')).toBeNull()
    expect(dataUrlMeta('https://example.com/a.png')).toBeNull()
    expect(dataUrlMeta('')).toBeNull()
  })
})

describe('imageFormatLabel', () => {
  it('maps known MIME types to crisp format names', () => {
    expect(imageFormatLabel('image/png', 'a.bin')).toBe('PNG')
    expect(imageFormatLabel('image/jpeg', 'a.jpg')).toBe('JPEG')
    expect(imageFormatLabel('image/gif')).toBe('GIF')
    expect(imageFormatLabel('image/webp')).toBe('WebP')
    expect(imageFormatLabel('image/bmp')).toBe('BMP')
    expect(imageFormatLabel('image/x-icon')).toBe('ICO')
    expect(imageFormatLabel('image/vnd.microsoft.icon')).toBe('ICO')
    expect(imageFormatLabel('image/avif')).toBe('AVIF')
    expect(imageFormatLabel('image/svg+xml')).toBe('SVG')
  })

  it('falls back to the file extension or generic label', () => {
    expect(imageFormatLabel(undefined, 'dir/picture.apng')).toBe('APNG')
    expect(imageFormatLabel(null, 'dir.with.dots/noext')).toBe('Image')
    expect(imageFormatLabel(null, '.hidden')).toBe('Image')
    expect(imageFormatLabel()).toBe('Image')
  })
})

describe('svgToDataUrl', () => {
  it('encodes SVG markup safely including reserved characters and Unicode', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#ff00aa" width="100%" /><text>★</text></svg>'
    const url = svgToDataUrl(svg)
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(url).not.toContain('#')
    expect(decodeURIComponent(url.slice('data:image/svg+xml;charset=utf-8,'.length))).toBe(svg)
  })
})

describe('zoom helpers', () => {
  it('clamps out-of-range and non-finite zoom values', () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM)
    expect(clampZoom(100)).toBe(MAX_ZOOM)
    expect(clampZoom(2.5)).toBe(2.5)
    expect(clampZoom(Number.NaN)).toBe(1)
  })

  it('steps smoothly up and down through preset zoom stops', () => {
    expect(stepZoom(1, 1)).toBe(1.5)
    expect(stepZoom(1, -1)).toBe(0.75)
    expect(stepZoom(0.6, 1)).toBe(0.75)
    expect(stepZoom(0.6, -1)).toBe(0.5)
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM)
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM)
  })

  it('fits large images inside the viewport without upscaling small ones', () => {
    // 1000x500 inside 532x432 (available 500x400 with 32px padding) -> 0.5
    expect(fitZoom(1000, 500, 532, 432)).toBeCloseTo(0.5, 5)
    // 100x100 inside 800x600 -> capped at 1 (100%)
    expect(fitZoom(100, 100, 800, 600)).toBe(1)
    // Zero dimensions fall back safely to 1
    expect(fitZoom(0, 100, 800, 600)).toBe(1)
    expect(fitZoom(100, 100, 0, 600)).toBe(1)
  })

  it('formats zoom scales as rounded percentages', () => {
    expect(formatZoomPercent(1)).toBe('100%')
    expect(formatZoomPercent(0.333)).toBe('33%')
    expect(formatZoomPercent(2.5)).toBe('250%')
  })
})
