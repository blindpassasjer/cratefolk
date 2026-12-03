# Running Cratefolk on Cloudflare (free)

Cratefolk runs on [Cloudflare Workers](https://developers.cloudflare.com/workers/) as well as on Docker. It is the same app
and the same API, and it fits in Cloudflare's **free plan**: no credit card, nothing that can start charging you.

| | Docker | Cloudflare |
|---|---|---|
| App | Node.js server | One Worker |
| Database | SQLite file in `data/` | [D1](https://developers.cloudflare.com/d1/) (SQLite, hosted by Cloudflare). The Worker creates its tables itself |
| Web app | served by the server | Workers static assets |
| Discogs covers | linked from Discogs | linked from Discogs |
| Photos of records added by hand | in the database | in the database |
| Requests to Discogs | made by the server | made by your browser, from your own internet address (Discogs limits requests per address, and Cloudflare's are shared with many other sites). Changes you make are sent to Discogs right away, from your browser |
| Discogs sync | runs in the background | runs in steps while Cratefolk is open in your browser (see [Limits](#free-plan-limits)); after the first sync, it starts by itself when you open Cratefolk and the last sync is over 6 hours old |
| Cleanup of old sessions | a timer | a cron trigger every 6 hours |
| Discogs cover links of imported records | looked up in the background | a cron trigger every minute, 15 at a time, until all are found |
| Key that encrypts users' Discogs tokens | `data/secret.key` | the `SECRET_KEY` secret, or a key the Worker makes and keeps in D1 |

The Docker setup is unchanged and keeps working. Everything for Cloudflare is in [`wrangler.jsonc`](../wrangler.jsonc) at the
repository root and [`apps/server/src/worker.ts`](../apps/server/src/worker.ts).

## 1. Create the Worker from GitHub

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and the Cratefolk repository on your GitHub account
(your fork or copy of it).

1. In the [dashboard](https://dash.cloudflare.com): **Workers & Pages → Create → Import a repository**, and pick the repository.
2. Leave the settings as they are: the root directory is the repository root, the build command is empty (`wrangler.jsonc`
   builds the web app itself) and the deploy command is `npx wrangler deploy`. The Worker name must be `cratefolk`, as in
   `wrangler.jsonc`.
3. Save and deploy.

   `wrangler.jsonc` names this installation's D1 database (`"database_id"`) and its address (`"routes"`, vinyl.manriquez.no).
   In your own copy, remove both lines, or set them to yours: without a `database_id` the first deploy creates the database
   itself, and without `routes` the Worker is served at its `*.workers.dev` address. A custom domain must be a zone on
   Cloudflare in the same account; the deploy then adds its DNS record and certificate.

From now on, every push to the connected branch deploys again.

## 2. Add your settings as secrets

Open the Worker → **Settings → Variables and Secrets** and add these as type **Secret**:

| Name | Value |
|---|---|
| `ADMIN_EMAIL` | the admin's email (when moving an installation: the same as before) |
| `ADMIN_PASSWORD` | the admin's password |
| `DISCOGS_TOKEN` | your Discogs personal access token, from [discogs.com/settings/developers](https://www.discogs.com/settings/developers). Optional, but without it Discogs allows fewer requests and may leave out cover images |
| `SECRET_KEY` | optional: any long passphrase. It encrypts the Discogs tokens people save. Without it, the Worker makes a random key and keeps it in the database |

Secrets are stored encrypted by Cloudflare and are never part of the repository. Don't put them in `wrangler.jsonc` or in the
build's variables.

Saving redeploys the Worker. Open its `*.workers.dev` address (or add your own domain under **Settings → Domains & Routes**)
and sign in. The address is always HTTPS, so the barcode scanner works.

## 3. Move an existing Docker installation (optional)

1. Update the Docker installation to this version and start it. On first start it looks up the Discogs links of your covers in
   the background; wait for `Finished looking up Discogs cover links` in `docker compose logs`, so the export has them all.
2. Sign in there as the admin, open **Account → Export and import**, and press **Export everything**. You get one `.json` file.
3. Sign in to the new Worker as the admin, open the same section, press **Import an export…** and choose the file.
   This only works while the Worker has no records yet. The file is sent in small pieces and a progress line shows where it is.
4. When it says the import is finished, sign in again.

What carries over: accounts and their passwords, records, copies with grades and notes, crates, wishlists, for-sale prices,
share links (shared links keep working), friends' settings and the activity feed, and photos of records added by hand.
What doesn't: sessions (everyone signs in once more) and Discogs connections, because those tokens are encrypted with the old
installation's key. Each person connects Discogs again under **Account → Discogs**; their records stay linked to it.

Your Docker installation is only read, never changed, so you can go back at any time. If an import stops halfway, press
**Import an export…** again: it starts over.

## Free plan limits

Cloudflare's free plan resets daily. For one person or a small group of friends these are far away, but it helps to know them:

| Limit (free plan) | What it means for Cratefolk |
|---|---|
| 100,000 requests a day | Each page load is a handful of API requests. The web app's files and the covers (loaded from Discogs) don't count |
| 10 ms of CPU per request | Normal requests use far less. Signing in with a password (not the admin's) briefly uses more; Cloudflare allows that now and then |
| 50 outside requests per request | Why a Discogs sync runs in steps of about 40 Discogs requests. Your browser asks for the next step until the sync is done, so **keep Cratefolk open while syncing** (any page). If you close it, the sync is shown as interrupted after a couple of minutes; press **Sync now** again and it carries on where it was |
| D1: 5 million rows read and 100,000 written a day, 500 MB per database | A collection of thousands of records is a few megabytes |

The Excel export is built in your browser, which keeps it well within these limits.

## Develop against the Worker locally

```sh
npm install
printf 'ADMIN_EMAIL=me@example.com\nADMIN_PASSWORD=change-me-please\nCOOKIE_SECURE=false\n' > .dev.vars
npm run cf:dev            # builds the web app, then runs the Worker with a local D1 on http://localhost:8787
```

`.dev.vars` and the local data in `.wrangler/` are git-ignored. `npm run cf:deploy` deploys from your own machine instead of
GitHub; it needs `npx wrangler login` first.
