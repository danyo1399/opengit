import { describe, expect, it } from 'vitest'
import {
  MAX_ISSUE_IMAGE_BYTES,
  defaultIssueImageAlt,
  detectIssueImageMimeType,
  embedUploadedIssueImages,
  escapeMarkdownAlt,
  formatImageSize,
  insertImagePlaceholders,
  issueImagePlaceholder,
  removeImagePlaceholder,
  sanitizeIssueImageFilename,
  uniqueIssueImageFilename,
  validateIssueImage,
} from '../src/shared/issueImages'

describe('issueImages', () => {
  it('detects supported image MIME types from declared type or filename extension', () => {
    expect(detectIssueImageMimeType('photo.png', 'image/png')).toBe('image/png')
    expect(detectIssueImageMimeType('photo.jpg', 'image/jpg')).toBe('image/jpeg')
    expect(detectIssueImageMimeType('anim.gif', '')).toBe('image/gif')
    expect(detectIssueImageMimeType('pic.webp', 'application/octet-stream')).toBe('image/webp')
    expect(detectIssueImageMimeType('diagram.svg', '')).toBe('image/svg+xml')
    expect(detectIssueImageMimeType('notes.txt', 'text/plain')).toBeNull()
    expect(detectIssueImageMimeType('video.mp4', 'video/mp4')).toBeNull()
  })

  it('validates image format, non-empty size, and 10 MB upper bound', () => {
    expect(validateIssueImage({ name: 'ok.png', mimeType: 'image/png', sizeBytes: 128 })).toBeNull()
    expect(validateIssueImage({ name: 'max.png', mimeType: 'image/png', sizeBytes: MAX_ISSUE_IMAGE_BYTES })).toBeNull()
    expect(validateIssueImage({ name: 'doc.pdf', mimeType: 'application/pdf', sizeBytes: 100 })).toMatch(/unsupported image format/i)
    expect(validateIssueImage({ name: 'empty.png', mimeType: 'image/png', sizeBytes: 0 })).toMatch(/empty/i)
    expect(validateIssueImage({ name: 'huge.png', mimeType: 'image/png', sizeBytes: MAX_ISSUE_IMAGE_BYTES + 1 })).toMatch(/10 MB limit/i)
    expect(formatImageSize(512)).toBe('512 B')
    expect(formatImageSize(2048)).toBe('2 KB')
    expect(formatImageSize(2.5 * 1024 * 1024)).toBe('2.5 MB')
  })

  it('derives alt text, escapes Markdown alt characters, and sanitizes/deduplicates filenames', () => {
    expect(defaultIssueImageAlt('/tmp/login.error.v2.png')).toBe('login error v2')
    expect(defaultIssueImageAlt('')).toBe('image')
    expect(escapeMarkdownAlt('a [b]\\c\nd')).toBe('a \\[b\\]\\\\c d')

    expect(sanitizeIssueImageFilename('../../evil path/my shot?.png', 'image/png')).toBe('my-shot-.png')
    expect(sanitizeIssueImageFilename('clipboard', 'image/jpeg')).toBe('clipboard.jpg')
    expect(sanitizeIssueImageFilename('weird.bin', 'image/webp')).toBe('weird.webp')

    const used = new Set<string>()
    expect(uniqueIssueImageFilename('shot.png', used)).toBe('shot.png')
    expect(uniqueIssueImageFilename('Shot.PNG', used)).toBe('Shot-2.png')
    expect(uniqueIssueImageFilename('shot.png', used)).toBe('shot-3.png')
  })

  it('inserts and removes placeholders cleanly without mangling surrounding text', () => {
    const p1 = issueImagePlaceholder('img-1', 'first')
    const p2 = issueImagePlaceholder('img-2', 'second')

    const emptyInsert = insertImagePlaceholders('', 0, 0, [p1])
    expect(emptyInsert.body).toBe('![first](attachment:img-1)')
    expect(emptyInsert.cursor).toBe(emptyInsert.body.length)

    const midInsert = insertImagePlaceholders('Before\nAfter', 6, 6, [p1, p2])
    expect(midInsert.body).toBe('Before\n\n![first](attachment:img-1)\n\n![second](attachment:img-2)\n\nAfter')

    expect(removeImagePlaceholder(midInsert.body, 'img-1')).toBe('Before\n\n![second](attachment:img-2)\n\nAfter')
    expect(removeImagePlaceholder('![first](attachment:img-1)', 'img-1')).toBe('')
  })

  it('embeds uploaded image URLs in-place preserving custom alt text and appends unreferenced images', () => {
    const body = 'Look here:\n\n![Custom screenshot alt](attachment:img-1)\n\nAnd details.'
    const embedded = embedUploadedIssueImages(body, [
      { id: 'img-1', alt: 'shot1', url: 'https://github.com/user-attachments/assets/uuid-1' },
      { id: 'img-2', alt: 'extra (diagram)', url: 'https://example.com/path(1).png' },
    ])
    expect(embedded).toBe(
      'Look here:\n\n![Custom screenshot alt](https://github.com/user-attachments/assets/uuid-1)\n\nAnd details.\n\n![extra (diagram)](https://example.com/path(1%29.png)',
    )
  })
})
