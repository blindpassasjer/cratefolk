import { useState, type ReactNode } from 'react'
import { FallbackDisc } from './Art'
import { IS_DEMO } from './api'
import { demoCover, realCover } from './demo/cover'
import { manualCover } from './demo/mockApi'

/**
 * A record's cover. Covers of Discogs releases load straight from Discogs (coverUrl); photos of records added by hand, and releases
 * saved before Cratefolk kept the link, come from the API (`src`, or the release's own cover endpoint). If the image can't be
 * loaded, the generated disc is shown instead.
 */
export default function Cover({ releaseId, hasCover, coverUrl, className = '', src, badge }: { releaseId: number; hasCover: boolean; coverUrl?: string | null; className?: string; src?: string; badge?: ReactNode }) {
  const url = IS_DEMO ? (manualCover(releaseId) ?? realCover(releaseId) ?? demoCover(releaseId)) : (coverUrl ?? src ?? `/api/releases/${releaseId}/cover`)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  return (
    <div className={`relative aspect-square overflow-hidden bg-ink-800 ${className}`}>
      {hasCover && failedUrl !== url ? (
        <img
          src={url}
          onError={IS_DEMO ? (e) => { e.currentTarget.onerror = null; e.currentTarget.src = demoCover(releaseId) } : () => setFailedUrl(url)}
          alt=""
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          className="size-full object-cover"
        />
      ) : (
        <FallbackDisc seed={releaseId} />
      )}
      {badge && <div className="absolute bottom-2 left-2">{badge}</div>}
    </div>
  )
}
