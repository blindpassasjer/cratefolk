// On Cloudflare the server can't reach Discogs reliably (its addresses are shared with too many other sites), so it asks the browser
// to make the request instead: the API answers 428 with the request, the browser makes it from the person's own internet address,
// posts the answer back, and repeats the API call. See apps/server/src/discogsRelay.ts. On Docker this never happens.

export interface RelayRequest {
  key: string
  method: string
  url: string
  body?: string
  token?: string
}

// Discogs allows 60 requests a minute with a token and 25 without; stay a little under that.
let nextSlot = 0
async function slot(withToken: boolean): Promise<void> {
  const gap = withToken ? 1100 : 2500
  const now = Date.now()
  const at = Math.max(now, nextSlot)
  nextSlot = at + gap
  if (at > now) await new Promise((r) => setTimeout(r, at - now))
}

/** Makes one Discogs request for the server and hands it the answer. Throws (with a message for people) if Discogs can't be reached. */
export async function answerForServer(op: string, req: RelayRequest): Promise<void> {
  const url = new URL(req.url)
  // The token goes in the query rather than a header, which Discogs supports and which keeps simple requests free of a preflight.
  if (req.token) url.searchParams.set('token', req.token)
  let res: Response | null = null
  for (let attempt = 0; attempt < 4; attempt++) {
    await slot(!!req.token)
    res = await fetch(url, {
      method: req.method,
      ...(req.body ? { body: req.body, headers: { 'Content-Type': 'application/json' } } : {}),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }).catch(() => null)
    if (!res) throw new Error('Could not reach Discogs from this browser. Check your connection and try again.')
    if (res.status !== 429) break
    await new Promise((r) => setTimeout(r, (Number(res!.headers.get('retry-after')) || 10) * 1000))
  }
  const body = await res!.text()
  const saved = await fetch('/api/discogs-relay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op, key: req.key, status: res!.status, body }),
  }).catch(() => null)
  if (!saved?.ok) throw new Error('Could not pass the Discogs answer on to the server. Try again.')
}
