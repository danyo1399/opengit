import type { Gallery } from '@shared/types'
import { DiffGallery } from './diffGallery'
import { GraphGallery } from './graphGallery'
import { MergeGallery } from './mergeGallery'

/**
 * Development gallery: shows one heavy component with fixture data, so it can
 * be screenshotted and checked in isolation. Launched with OPENGIT_GALLERY.
 */
export function GalleryView({ gallery }: { gallery: Gallery }) {
  return (
    <div
      data-testid={`gallery-${gallery}`}
      style={{ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg-app)' }}
    >
      {gallery === 'graph' ? <GraphGallery /> : gallery === 'diff' ? <DiffGallery /> : <MergeGallery />}
    </div>
  )
}
