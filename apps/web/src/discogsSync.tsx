import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, IS_DEMO } from './api'
import { useAuth } from './auth'

// Keeps Cratefolk and Discogs in step while the app is open, for the signed-in person's connected Discogs account:
//  - Sync: started from Account, or by itself when the app is opened and the last sync is older than AUTO_SYNC_AFTER. On Cloudflare a
//    sync runs in steps that the browser asks for, so this provider (which lives as long as the app does) asks for them.
//  - Changes: on Cloudflare the server can't send changes to Discogs on its own, so after each change (api.ts fires
//    'cratefolk:changed') this asks the server to send what Discogs doesn't have yet. On Docker the server does that itself.
// All of it runs one thing at a time, and every Discogs request goes through discogsRelay.ts, which keeps under 60 a minute.

export interface SyncStatus {
  running: boolean
  phase: string
  done: number
  total: number
  imported: number
  linked: number
  pushed: number
  updated: number
  removed: number
  skipped: number
  error?: string
  startedAt?: number
  finishedAt?: number
  /** On Cloudflare a sync runs in steps that the browser asks for, one after another, while the app is open. */
  more?: boolean
}

interface DiscogsInfo {
  connected: boolean
  push: boolean
  syncDeletes: boolean
  pushFromBrowser?: boolean
  sync: SyncStatus | null
}

interface DiscogsSyncState {
  sync: SyncStatus | null
  /** Changes are being sent to Discogs right now. */
  pushing: boolean
  /** Starts a sync; throws with a message for people if it can't. */
  startSync: () => Promise<void>
  /** Loads the settings and the sync status again. */
  reload: () => Promise<DiscogsInfo | null>
}

const AUTO_SYNC_AFTER = 6 * 60 * 60_000
/** How long to wait after a change before sending it, so a burst of edits goes in one go. */
const PUSH_DELAY = 1500

const Ctx = createContext<DiscogsSyncState | null>(null)

export function DiscogsSyncProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const linked = !!user?.discogsUsername
  const [info, setInfo] = useState<DiscogsInfo | null>(null)
  const [sync, setSync] = useState<SyncStatus | null>(null)
  const [pushing, setPushing] = useState(false)

  // One lane for everything that talks to Discogs, so a push never runs alongside a sync (it could add a record twice).
  const lane = useRef<Promise<unknown>>(Promise.resolve())
  const inLane = useCallback(<T,>(job: () => Promise<T>): Promise<T> => {
    const run = lane.current.then(job, job)
    lane.current = run.catch(() => {})
    return run
  }, [])

  const reload = useCallback(async () => {
    try {
      const r = await api<DiscogsInfo>('/auth/discogs')
      setInfo(r)
      setSync(r.sync)
      return r
    } catch {
      return null
    }
  }, [])

  // ---- sending changes ----

  const pushWanted = useRef(false)
  const pushQueued = useRef(false)
  const push = useCallback(() => {
    if (!info?.connected || !info.push || !info.pushFromBrowser) return
    pushWanted.current = true
    if (pushQueued.current) return
    pushQueued.current = true
    void inLane(async () => {
      pushQueued.current = false
      if (!pushWanted.current) return
      pushWanted.current = false
      setPushing(true)
      try {
        let skip: string[] = []
        // Each call sends a few dozen requests' worth; a long list of changes takes a few calls.
        for (let i = 0; i < 100; i++) {
          const r = await api<{ more: boolean; skip: string[] }>('/auth/discogs/push', { method: 'POST', json: { skip } })
          skip = r.skip
          if (!r.more) break
        }
      } catch (err) {
        // Nothing is lost: the change is saved here, and the next push or sync sends it.
        console.warn('Could not send changes to Discogs:', err)
      } finally {
        setPushing(false)
      }
    })
  }, [info, inLane])

  const pushTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    const onChange = () => {
      clearTimeout(pushTimer.current)
      pushTimer.current = setTimeout(push, PUSH_DELAY)
    }
    window.addEventListener('cratefolk:changed', onChange)
    return () => window.removeEventListener('cratefolk:changed', onChange)
  }, [push])

  // ---- sync ----

  const stepping = useRef(false)
  const runSteps = useCallback(() => {
    if (stepping.current) return
    stepping.current = true
    void inLane(async () => {
      try {
        for (;;) {
          const { sync: next } = await api<{ sync: SyncStatus | null }>('/auth/discogs/sync/step', { method: 'POST' })
          setSync(next)
          if (!next?.running || !next.more) break
        }
      } catch (err) {
        setSync((s) => (s ? { ...s, running: false, more: false, error: err instanceof Error ? err.message : 'The sync stopped' } : s))
      } finally {
        stepping.current = false
      }
    })
  }, [inLane])

  const startSync = useCallback(
    () =>
      inLane(async () => {
        const r = await api<{ sync: SyncStatus | null }>('/auth/discogs/sync', { method: 'POST' })
        setSync(r.sync)
      }),
    [inLane],
  )

  // On Cloudflare, ask for the next step until the sync is done.
  const stepsWanted = !!sync?.running && !!sync.more
  useEffect(() => {
    if (stepsWanted) runSteps()
  }, [stepsWanted, runSteps])

  // On Docker the sync runs on the server: follow its progress.
  const serverRunning = !!sync?.running && !sync.more
  useEffect(() => {
    if (!serverRunning) return
    const t = setInterval(() => void reload(), 2000)
    return () => clearInterval(t)
  }, [serverRunning, reload])

  // Changes made while a sync was running may have come after it passed them: send them once it is done.
  const wasRunning = useRef(false)
  useEffect(() => {
    if (wasRunning.current && !sync?.running) {
      push()
      if (sync && (sync.imported || sync.linked || sync.updated || sync.removed)) window.dispatchEvent(new Event('cratefolk:synced'))
    }
    wasRunning.current = !!sync?.running
  }, [sync, push])

  // ---- on opening the app ----

  useEffect(() => {
    if (!linked) {
      setInfo(null)
      setSync(null)
      return
    }
    void reload()
  }, [linked, reload])

  // Sync by itself when the last one is old (only once the person has run a first sync, which they confirm on Account), and otherwise
  // send anything an earlier visit didn't get to. Checked on opening and whenever the app comes back to the foreground.
  const latest = useRef({ sync, startSync, push })
  latest.current = { sync, startSync, push }
  const check = useCallback(() => {
    const { sync: s, startSync: start, push: send } = latest.current
    if (s?.running) return
    const last = s?.finishedAt ?? s?.startedAt ?? 0
    if (s && Date.now() - last > AUTO_SYNC_AFTER) void start().catch(() => {})
    else send()
  }, [])
  const connected = !IS_DEMO && !!info?.connected
  useEffect(() => {
    if (!connected) return
    check()
    const onVisible = () => {
      if (document.visibilityState === 'visible') check()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [connected, check])

  return <Ctx.Provider value={{ sync, pushing, startSync, reload }}>{children}</Ctx.Provider>
}

export function useDiscogsSync(): DiscogsSyncState {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useDiscogsSync outside DiscogsSyncProvider')
  return ctx
}
