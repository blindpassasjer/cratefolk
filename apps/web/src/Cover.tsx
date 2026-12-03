import { useEffect, useState, type ReactNode } from 'react'
import { FallbackDisc } from './Art'
import { IS_DEMO } from './api'
import { lookUpCover, type CoverHints } from './coverLookup'
import { demoCover, realCover } from './demo/cover'
import { manualCover } from './demo/mockApi'

/**
 * A record's cover. Covers of Discogs releases load straight from Discogs (coverUrl); photos of records added by hand, and releases
 * saved before Cratefolk kept the link, come from the API (`src`, or the release's own cover endpoint). If the image can't be
 * loaded, and the release has no cover link, a cover is looked up on the Cover Art Archive (coverLookup.ts); failing that, the
 * generated disc is shown. `src` is set on pages of other people's records, where a cover that is found is shown but not saved.
 */
export default function Cover({ releaseId, hasCover, coverUrl, className = '', src, badge, masterId, barcode, artist, title }: { releaseId: number; hasCover: boolean; coverUrl?: string | null; className?: string; src?: string; badge?: ReactNode } & CoverHints) {
  const [found, setFound] = useState<string | null>(null)
  const url = IS_DEMO ? (manualCover(releaseId) ?? realCover(releaseId) ?? demoCover(releaseId)) : (coverUrl ?? found ?? src ?? `/api/releases/${releaseId}/cover`)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const missing = !hasCover || failedUrl === url
  const lookUp = !IS_DEMO && releaseId > 0 && !coverUrl && !found && missing
  useEffect(() => {
    if (!lookUp) return
    let live = true
    void lookUpCover(releaseId, { masterId, barcode, artist, title }, !src).then((u) => live && u && setFound(u))
    return () => {
      live = false
    }
  }, [lookUp, releaseId, masterId, barcode, artist, title, src])
  return (
    <div className={`relative aspect-square overflow-hidden bg-ink-800 ${className}`}>
      {(hasCover || found) && failedUrl !== url ? (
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
