/** A binary file cannot be merged line by line: pick a side, which is staged at once. */
import { useEffect, useState, type ReactNode } from 'react'
import { ImageOff } from 'lucide-react'
import type { MergeToolProps } from './mergeTypes'
import { Button } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'

type Side = 'base' | 'ours' | 'theirs'

function failure(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** One side's image, once `load` has produced it. */
function ImageSide({
  title,
  detail,
  blob,
  load,
}: {
  title: string
  detail: string
  blob: string | null
  load: (blob: string) => Promise<string | null>
}) {
  const [loaded, setLoaded] = useState<{ blob: string; url: string | null } | null>(null)

  useEffect(() => {
    if (blob === null) return
    let live = true
    load(blob).then(
      (url) => {
        if (live) setLoaded({ blob, url })
      },
      () => {
        if (live) setLoaded({ blob, url: null })
      },
    )
    return () => {
      live = false
    }
  }, [blob, load])

  let body: ReactNode
  if (blob === null) body = 'No such version'
  else if (!loaded || loaded.blob !== blob) body = <Spinner />
  else if (loaded.url === null) body = 'No preview available'
  else body = <img src={loaded.url} alt={`${title}: ${detail}`} />

  return (
    <figure className="og-merge__image">
      <figcaption>
        {title}
        <span className="og-merge-pane__label">{detail}</span>
      </figcaption>
      <div className="og-merge__image-frame">{body}</div>
    </figure>
  )
}

export function BinaryMerge({
  path,
  labels,
  hasBase,
  images,
  onTakeSide,
}: {
  path: string
  labels: MergeToolProps['labels']
  hasBase: boolean
  images: MergeToolProps['images']
  onTakeSide: MergeToolProps['onTakeSide']
}) {
  const [busy, setBusy] = useState<Side | null>(null)
  const [error, setError] = useState<string | null>(null)

  const take = async (side: Side) => {
    if (!onTakeSide || busy) return
    setBusy(side)
    setError(null)
    try {
      await onTakeSide(side)
    } catch (cause) {
      setError(failure(cause))
    } finally {
      setBusy(null)
    }
  }

  const sideButton = (side: Side, label: string) => (
    <Button data-testid={`use-${side}`} disabled={!onTakeSide || busy !== null} onClick={() => void take(side)}>
      {busy === side && <Spinner />}
      {label}
    </Button>
  )

  return (
    <div className="og-merge__binary">
      <div className="og-merge__binary-card">
        <ImageOff className="og-merge__binary-icon" aria-hidden />
        <h2 className="og-merge__binary-title">This file can't be merged line by line</h2>
        <p className="og-merge__binary-text">
          <code>{path}</code> is a binary file. Choose the version to keep: it is written and staged straight away.
        </p>
        <div className="og-merge__binary-actions">
          {sideButton('ours', 'Use ours')}
          {sideButton('theirs', 'Use theirs')}
          {hasBase && sideButton('base', 'Use base')}
        </div>
        {error && (
          <p className="og-error-text" role="alert">
            {error}
          </p>
        )}
      </div>
      {images && (
        <div className="og-merge__images">
          <ImageSide title="Base" detail="" blob={images.base} load={images.load} />
          <ImageSide title="Ours" detail={labels.ours} blob={images.ours} load={images.load} />
          <ImageSide title="Theirs" detail={labels.theirs} blob={images.theirs} load={images.load} />
        </div>
      )}
    </div>
  )
}
