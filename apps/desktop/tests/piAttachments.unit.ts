import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_ATTACHMENTS, readAttachments } from '../src/main/piAttachments'
import { MAX_INLINE_FILE_BYTES } from '../src/shared/piAgent'

type Pi = typeof import('@earendil-works/pi-coding-agent')

// A 2×2 red PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64')

let sdk: Pi
let dir: string
const file = (name: string) => path.join(dir, name)

beforeAll(async () => {
  sdk = await import('@earendil-works/pi-coding-agent')
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-pi-attach-'))
  await fs.writeFile(file('notes.md'), '﻿# Notes\nsome text\n')
  await fs.writeFile(file('blob.bin'), Buffer.from([1, 2, 0, 3, 4]))
  await fs.writeFile(file('big.log'), 'x'.repeat(MAX_INLINE_FILE_BYTES + 1))
  await fs.writeFile(file('empty.txt'), '')
  await fs.writeFile(file('red.png'), PNG)
  // A PNG by its signature whose image data is damaged.
  await fs.writeFile(file('broken.png'), Buffer.concat([PNG.subarray(0, 40), Buffer.alloc(20, 7)]))
  await fs.mkdir(file('folder'))
}, 30_000)

afterAll(() => fs.rm(dir, { recursive: true, force: true }))

describe('attachments to the built-in agent', () => {
  it('puts a text file into the message whole', async () => {
    const read = await readAttachments(sdk, [{ path: file('notes.md') }])
    expect(read.text).toBe(`<file name="${file('notes.md')}">\n# Notes\nsome text\n\n</file>\n`)
    expect(read.images).toEqual([])
    expect(read.shown).toEqual([{ name: 'notes.md', path: file('notes.md') }])
  })

  it('names files it does not put in: not text, too long, empty, or a folder', async () => {
    const read = await readAttachments(sdk, ['blob.bin', 'big.log', 'empty.txt', 'folder'].map((name) => ({ path: file(name) })))
    expect(read.images).toEqual([])
    expect(read.text).toContain(`<file name="${file('blob.bin')}">\n[Not put in the message: it is not text`)
    expect(read.text).toContain(`<file name="${file('big.log')}">\n[Not put in the message: it is 195 KB.`)
    expect(read.text).toContain(`<file name="${file('empty.txt')}">\n[An empty file.]`)
    expect(read.text).toContain(`<file name="${file('folder')}">\n[A folder.`)
    expect(read.text).not.toContain('xxxx')
    expect(read.shown.map((item) => item.name)).toEqual(['blob.bin', 'big.log', 'empty.txt', 'folder'])
  })

  it('sends an image file and a pasted one as images', async () => {
    const read = await readAttachments(sdk, [{ path: file('red.png') }, { name: 'Pasted image 1.png', mimeType: 'image/png', data: PNG.toString('base64') }])
    expect(read.images).toHaveLength(2)
    expect(read.images[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(read.images[0]?.data.length).toBeGreaterThan(0)
    expect(read.text).toBe(`<file name="${file('red.png')}"></file>\n<file name="Pasted image 1.png"></file>\n`)
    expect(read.shown[0]).toMatchObject({ name: 'red.png', path: file('red.png') })
    expect(read.shown[0]?.image).toMatch(/^data:image\/png;base64,/)
    expect(read.shown[1]).toMatchObject({ name: 'Pasted image 1.png' })
  }, 30_000)

  it('says so when an image cannot be read', async () => {
    const read = await readAttachments(sdk, [{ path: file('broken.png') }])
    expect(read.images).toEqual([])
    expect(read.text).toContain('[Image left out:')
    expect(read.shown).toEqual([{ name: 'broken.png', path: file('broken.png') }])
  })

  it('refuses what it cannot send', async () => {
    await expect(readAttachments(sdk, [{ path: file('missing.txt') }])).rejects.toThrow('could not be found')
    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, () => ({ path: file('notes.md') }))
    await expect(readAttachments(sdk, many)).rejects.toThrow(`at most ${MAX_ATTACHMENTS}`)
  })
})
