/**
 * Native-parity remote session image gallery mirroring DSH's MessageImage:
 * - Single image uses DeepSeek Chat's 240px long-edge `singleFit` crop rule.
 * - Multi-image galleries render compact 64px rounded square tiles.
 * - Click opens the native DSH `ImageLightbox` modal preview.
 * - Failed loads expose a clean one-click retry control.
 */

import { type ReactNode, useCallback, useMemo, useState } from 'react'
import {
  IconLoadingOutlineRegular,
  IconRefreshOutlineRegular,
  ImageLightbox,
  type ImageLightboxLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteSessionImage } from '../../protocol.ts'
import { buildRemoteImageUrl } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import css from './remote-projects.module.css'

function singleFit(
  dimensions: { readonly width: number; readonly height: number },
): { width: number; height: number; objectPosition: string } {
  const natural = dimensions.width / dimensions.height
  const ratio = Math.min(4, Math.max(0.25, natural))
  const box = ratio >= 1 ? { width: 240, height: 240 / ratio } : { width: 240 * ratio, height: 240 }
  const scale = Math.min(1, dimensions.width / box.width, dimensions.height / box.height)
  return {
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
    objectPosition: natural < 0.25 ? 'center top' : natural > 4 ? 'left center' : 'center',
  }
}

function appendRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}_r=${attempt}`
}

function RemoteImageItem({
  alias,
  sessionId,
  cwd,
  image,
  variant,
  lightboxLabels,
}: {
  alias: string
  sessionId: string | null
  cwd: string
  image: RemoteSessionImage
  variant: 'single' | 'tile'
  lightboxLabels: ImageLightboxLabels
}): ReactNode {
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading')
  const [naturalDims, setNaturalDims] = useState<{ width: number; height: number } | undefined>(() => (
    image.width !== undefined && image.width > 0 && image.height !== undefined && image.height > 0
      ? { width: image.width, height: image.height }
      : undefined
  ))
  const [open, setOpen] = useState(false)

  const baseUrl = useMemo(
    () => buildRemoteImageUrl({ alias, image, sessionId, cwd }),
    [alias, image, sessionId, cwd],
  )
  const src = baseUrl !== undefined ? appendRetryParam(baseUrl, attempt) : undefined
  const label = image.name || tt('projects.session.image')

  const fit = useMemo(() => {
    if (variant !== 'single' || naturalDims === undefined) return undefined
    return singleFit(naturalDims)
  }, [variant, naturalDims])

  const handleRetry = useCallback(() => {
    setStatus('loading')
    setAttempt(a => a + 1)
  }, [])

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  if (src === undefined || status === 'error') {
    return (
      <button
        type="button"
        className={css.imageError}
        data-variant={variant}
        data-ssh-image-error=""
        title={tt('projects.session.imageLoadFailed')}
        aria-label={tt('projects.session.imageLoadFailed')}
        onClick={handleRetry}
      >
        {variant === 'tile'
          ? <span aria-hidden="true"><IconRefreshOutlineRegular size={16} /></span>
          : <span>{tt('projects.session.imageLoadFailed')}</span>}
      </button>
    )
  }

  return (
    <>
      <button
        type="button"
        className={css.imageFrame}
        data-variant={variant}
        data-ssh-remote-image=""
        style={fit !== undefined ? { width: fit.width, height: fit.height } : undefined}
        title={tt('projects.session.imageOpen')}
        aria-label={`${tt('projects.session.imageOpen')}: ${label}`}
        aria-busy={status === 'loading' || undefined}
        onClick={() => {
          if (status === 'loaded') setOpen(true)
        }}
      >
        {status === 'loading' && (
          <span className={css.imageLoading} aria-hidden="true">
            <IconLoadingOutlineRegular size={16} className={css.imageSpinner} />
          </span>
        )}
        <img
          key={src}
          ref={(el) => {
            if (el !== null && el.complete && el.naturalWidth > 0 && status === 'loading') {
              if (naturalDims === undefined) {
                setNaturalDims({ width: el.naturalWidth, height: el.naturalHeight })
              }
              setStatus('loaded')
            }
          }}
          src={src}
          alt={label}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className={status === 'loading' ? css.imageElPending : css.imageEl}
          style={fit !== undefined ? { objectPosition: fit.objectPosition } : undefined}
          onLoad={(event) => {
            const img = event.currentTarget
            if (img.naturalWidth > 0 && img.naturalHeight > 0 && naturalDims === undefined) {
              setNaturalDims({ width: img.naturalWidth, height: img.naturalHeight })
            }
            setStatus('loaded')
          }}
          onError={() => {
            setStatus('error')
          }}
        />
      </button>
      {open && (
        <ImageLightbox
          src={src}
          alt={label}
          labels={lightboxLabels}
          onClose={handleClose}
        />
      )}
    </>
  )
}

export interface RemoteImageGalleryProps {
  alias: string
  sessionId: string | null
  cwd: string
  images: readonly RemoteSessionImage[]
  align: 'start' | 'end'
}

export function RemoteImageGallery({
  alias,
  sessionId,
  cwd,
  images,
  align,
}: RemoteImageGalleryProps): ReactNode {
  const dialogLabel = tt('projects.session.imageDialog')
  const closeLabel = tt('projects.session.imageClose')
  const lightboxLabels = useMemo<ImageLightboxLabels>(() => ({
    dialog: dialogLabel,
    close: closeLabel,
  }), [dialogLabel, closeLabel])

  if (images.length === 0) return null
  const variant = images.length > 1 ? 'tile' : 'single'

  return (
    <div
      className={css.imageGallery}
      data-align={align}
      data-ssh-image-gallery=""
    >
      {images.map((image, idx) => (
        <RemoteImageItem
          key={`${alias}:${sessionId ?? ''}:${image.source}:${image.attachmentId ?? image.path ?? image.url ?? `${image.seq ?? ''}-${image.partIndex ?? idx}`}-${idx}`}
          alias={alias}
          sessionId={sessionId}
          cwd={cwd}
          image={image}
          variant={variant}
          lightboxLabels={lightboxLabels}
        />
      ))}
    </div>
  )
}
