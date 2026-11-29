/**
 * The files and images sent with a message to the built-in agent, made into
 * what pi takes, as pi's own `@file` does: a text file goes into the message
 * whole, an image goes with it (made small enough for a model first), and a
 * file that is neither is named for the agent to look at with its tools.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { PromptOptions } from '@earendil-works/pi-coding-agent'
import { fileBlock, looksBinary, MAX_INLINE_FILE_BYTES, MODEL_IMAGE_TYPES, type PiAttachment, type PiAttachmentInfo } from '../shared/piAgent'

type Pi = typeof import('@earendil-works/pi-coding-agent')
type ImageContent = NonNullable<PromptOptions['images']>[number]

/** Attachments, as pi takes them. */
export interface ReadAttachments {
  /** What is put into the message ahead of what the user wrote. */
  text: string
  images: ImageContent[]
  /** What the message shows of them. */
  shown: PiAttachmentInfo[]
}

/** The most that one message takes. */
export const MAX_ATTACHMENTS = 20

/** The largest image read. pi makes it smaller before it is sent. */
const MAX_IMAGE_BYTES = 50 * 1024 * 1024

export async function readAttachments(sdk: Pi, attachments: PiAttachment[]): Promise<ReadAttachments> {
  if (attachments.length > MAX_ATTACHMENTS) throw new Error(`A message can take at most ${MAX_ATTACHMENTS} files.`)
  const read: ReadAttachments = { text: '', images: [], shown: [] }

  /** An image, made small enough for a model; told as left out when it cannot be. The message names it by its path, if it has one. */
  const addImage = async (bytes: Uint8Array, mimeType: string, name: string, file?: string) => {
    const label = file ?? name
    let data = Buffer.from(bytes).toString('base64')
    let type = mimeType
    if (!MODEL_IMAGE_TYPES.has(type)) {
      const png = await sdk.convertToPng(data, type)
      if (!png) {
        read.text += fileBlock(label, '[Image left out: it could not be made into a PNG.]')
        read.shown.push({ name, path: file })
        return
      }
      ;({ data, mimeType: type } = png)
    }
    const resized = await sdk.resizeImage(Buffer.from(data, 'base64'), type)
    if (!resized) {
      read.text += fileBlock(label, '[Image left out: it could not be made small enough to send.]')
      read.shown.push({ name, path: file })
      return
    }
    read.images.push({ type: 'image', data: resized.data, mimeType: resized.mimeType })
    read.text += fileBlock(label, sdk.formatDimensionNote(resized) ?? '')
    read.shown.push({ name, path: file, image: `data:${resized.mimeType};base64,${resized.data}` })
  }

  for (const attachment of attachments) {
    if (!('path' in attachment)) {
      const bytes = Buffer.from(attachment.data, 'base64')
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${attachment.name} is too large to send.`)
      await addImage(bytes, attachment.mimeType, attachment.name)
      continue
    }
    const file = path.resolve(attachment.path)
    const name = path.basename(file)
    const info = await stat(file).catch(() => null)
    if (!info) throw new Error(`${file} could not be found.`)
    if (info.isDirectory()) {
      read.text += fileBlock(file, '[A folder. Look in it with your tools if you need to.]')
      read.shown.push({ name, path: file })
      continue
    }
    const imageType = await sdk.detectSupportedImageMimeTypeFromFile(file)
    if (imageType) {
      if (info.size > MAX_IMAGE_BYTES) throw new Error(`${name} is too large to send.`)
      await addImage(await readFile(file), imageType, name, file)
      continue
    }
    read.shown.push({ name, path: file })
    if (info.size === 0) {
      read.text += fileBlock(file, '[An empty file.]')
      continue
    }
    if (info.size > MAX_INLINE_FILE_BYTES) {
      read.text += fileBlock(file, `[Not put in the message: it is ${sizeText(info.size)}. Read it with your tools if you need it.]`)
      continue
    }
    const bytes = await readFile(file)
    if (looksBinary(bytes)) {
      read.text += fileBlock(file, `[Not put in the message: it is not text (${sizeText(info.size)}). Look at it with your tools if you need to.]`)
      continue
    }
    read.text += fileBlock(file, bytes.toString('utf8').replace(/^﻿/, ''))
  }
  return read
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
