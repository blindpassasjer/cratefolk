import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, CURRENCIES, IS_DEMO } from "../api";
import { useAuth } from "../auth";
import { useDialog, useToast } from "../notify";
import { SHOPS, parseShops } from "../Market";
import AdminUsers from "./AdminUsers";
import MoveData from "./MoveData";

const input =
  "w-full rounded-md border border-ink-700 bg-ink-900 px-3 py-2 text-sm outline-none transition-colors focus:border-wax disabled:opacity-60";
const button =
  "rounded-md bg-wax px-4 py-2 text-sm font-medium text-on-wax transition-colors hover:bg-wax-hover disabled:opacity-60";

function Card({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="mb-6 break-inside-avoid space-y-4 rounded-xl border border-ink-800 bg-ink-900/60 p-5">
      <div>
        <h2 className="font-medium">{title}</h2>
        {hint && <p className="mt-1 text-xs text-ink-500">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

interface SyncStatus {
  running: boolean;
  phase: string;
  done: number;
  total: number;
  imported: number;
  linked: number;
  pushed: number;
  updated: number;
  removed: number;
  skipped: number;
  error?: string;
  /** On Cloudflare a sync runs in steps that this page asks for, one after another, while it is open. */
  more?: boolean;
}

/** Shown once Discogs is connected: sync now, and whether changes made here are sent to Discogs. */
function DiscogsSync() {
  const toast = useToast();
  const { confirm } = useDialog();
  const [push, setPush] = useState(true);
  const [deletes, setDeletes] = useState(false);
  const [sync, setSync] = useState<SyncStatus | null>(null);

  const load = useCallback(async () => {
    const r = await api<{ push: boolean; syncDeletes: boolean; sync: SyncStatus | null }>("/auth/discogs");
    setPush(r.push);
    setDeletes(r.syncDeletes);
    setSync(r.sync);
    return r.sync;
  }, []);

  useEffect(() => {
    void load().catch(() => {});
  }, [load]);

  // Poll while a sync runs.
  useEffect(() => {
    if (!sync?.running) return;
    const t = setInterval(() => void load().catch(() => {}), 2000);
    return () => clearInterval(t);
  }, [sync?.running, load]);

  // On Cloudflare, ask for the next step of the sync until it is done (each step does a few dozen Discogs requests).
  const stepping = useRef(false);
  const stepsWanted = !!sync?.running && !!sync.more;
  useEffect(() => {
    if (!stepsWanted || stepping.current) return;
    stepping.current = true;
    void (async () => {
      try {
        for (;;) {
          const { sync: next } = await api<{ sync: SyncStatus | null }>("/auth/discogs/sync/step", { method: "POST" });
          setSync(next);
          if (!next?.running || !next.more) break;
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "The sync stopped");
      } finally {
        stepping.current = false;
      }
    })();
  }, [stepsWanted, toast]);

  async function start() {
    const ok = await confirm({
      title: "Sync with Discogs?",
      message:
        (push
          ? "Cratefolk will add what is on your Discogs collection and wantlist but not here, add what is here but not on Discogs, and bring grades and notes in line (whichever side changed since the last sync wins; Cratefolk wins if both did). "
          : "Cratefolk will add what is on your Discogs collection and wantlist but not here, and bring in grades and notes you changed on Discogs. Nothing is sent to Discogs. ") +
        (deletes
          ? "Deletions are on: records you removed on one side are removed on the other too. "
          : "Nothing is deleted on either side. ") +
        "Large collections take a while.",
      confirmLabel: "Start sync",
    });
    if (!ok) return;
    try {
      const r = await api<{ sync: SyncStatus | null }>("/auth/discogs/sync", { method: "POST" });
      setSync(r.sync);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start the sync");
    }
  }

  async function savePush(on: boolean) {
    setPush(on);
    try {
      await api("/auth/discogs", { method: "PATCH", json: { push: on } });
    } catch (err) {
      setPush(!on);
      toast.error(err instanceof Error ? err.message : "Could not save this setting");
    }
  }

  async function saveDeletes(on: boolean) {
    setDeletes(on);
    try {
      await api("/auth/discogs", { method: "PATCH", json: { syncDeletes: on } });
    } catch (err) {
      setDeletes(!on);
      toast.error(err instanceof Error ? err.message : "Could not save this setting");
    }
  }

  const summary = (s: SyncStatus) =>
    [
      s.imported && `${s.imported} added from Discogs`,
      s.linked && `${s.linked} matched`,
      s.pushed && `${s.pushed} sent to Discogs`,
      s.updated && `${s.updated} updated`,
      s.removed && `${s.removed} removed`,
      s.skipped && `${s.skipped} skipped`,
    ]
      .filter(Boolean)
      .join(", ") || "Everything was already in sync";

  return (
    <div className="space-y-4 border-t border-ink-800 pt-4">
      <label className="flex items-start gap-2 text-sm text-ink-300">
        <input
          type="checkbox"
          className="mt-0.5 accent-wax"
          checked={push}
          onChange={(e) => void savePush(e.target.checked)}
        />
        <span>
          Send changes to Discogs
          <span className="block text-xs text-ink-500">
            New records, wishlist items, grades and notes are sent to your Discogs account as you make them. Without this, Sync only brings changes in.
          </span>
        </span>
      </label>

      <label className="flex items-start gap-2 text-sm text-ink-300">
        <input
          type="checkbox"
          className="mt-0.5 accent-wax"
          checked={deletes}
          onChange={(e) => void saveDeletes(e.target.checked)}
        />
        <span>
          Also sync deletions
          <span className="block text-xs text-ink-500">
            A record you remove here is removed from Discogs at the next sync, and one you remove on Discogs is removed here. Off by default. Either way, a record you delete won't come back at the next sync.
          </span>
        </span>
      </label>

      <div className="space-y-2">
        <button
          type="button"
          className={button}
          disabled={sync?.running}
          onClick={() => void start()}
        >
          {sync?.running ? "Syncing…" : "Sync now"}
        </button>
        {sync?.running && (
          <p className="text-xs text-ink-300">
            {sync.phase}
            {sync.total > 0 && ` (${sync.done} of ${sync.total})`}
            {sync.more && ". Keep this page open until the sync is done."}
          </p>
        )}
        {sync && !sync.running && (
          <p className={`text-xs ${sync.error ? "text-danger" : "text-ink-300"}`}>
            {sync.error ? `Sync stopped: ${sync.error}` : `Last sync: ${summary(sync)}.`}
          </p>
        )}
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5 text-sm text-ink-300">
      {label}
      {children}
    </label>
  );
}

export default function Account() {
  const { user, refresh, setCurrency } = useAuth();
  const toast = useToast();
  const isAdmin = user?.role === "admin";

  const [name, setName] = useState(user?.name ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [emailPassword, setEmailPassword] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);

  const [discogsToken, setDiscogsToken] = useState("");
  const [connecting, setConnecting] = useState(false);

  async function connectDiscogs(e: FormEvent) {
    e.preventDefault();
    setConnecting(true);
    try {
      const { discogsUsername } = await api<{ discogsUsername: string }>(
        "/auth/discogs",
        { method: "PUT", json: { token: discogsToken } },
      );
      await refresh();
      setDiscogsToken("");
      toast.success(`Connected to Discogs as ${discogsUsername}`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not connect to Discogs",
      );
    } finally {
      setConnecting(false);
    }
  }

  async function disconnectDiscogs() {
    try {
      await api("/auth/discogs", { method: "DELETE" });
      await refresh();
      toast.success("Disconnected from Discogs");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not disconnect from Discogs",
      );
    }
  }

  const emailChanged = !!user && email.trim().toLowerCase() !== user.email;

  async function saveProfile(e: FormEvent) {
    e.preventDefault();
    setSavingProfile(true);
    try {
      await api("/auth/me", {
        method: "PATCH",
        json: {
          name,
          ...(emailChanged
            ? { email: email.trim(), currentPassword: emailPassword }
            : {}),
        },
      });
      await refresh();
      setEmailPassword("");
      toast.success(
        emailChanged
          ? "Profile saved. Use your new email next time you sign in."
          : "Profile saved",
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not save your profile",
      );
    } finally {
      setSavingProfile(false);
    }
  }

  async function saveSharing(patch: {
    shareCollection?: boolean;
    shareWishlist?: boolean;
    shareActivity?: boolean;
  }) {
    try {
      await api("/auth/me", { method: "PATCH", json: patch });
      await refresh();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not save your sharing settings",
      );
    }
  }

  async function saveShops(id: string, on: boolean) {
    const current = parseShops(user?.shops);
    const shops = on ? [...current, id] : current.filter((s) => s !== id);
    try {
      await api("/auth/me", {
        method: "PATCH",
        json: {
          shops: SHOPS.filter((s) => shops.includes(s.id)).map((s) => s.id),
        },
      });
      await refresh();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not save your shops",
      );
    }
  }

  async function savePassword(e: FormEvent) {
    e.preventDefault();
    if (next !== confirm) return toast.error("The new passwords don't match");
    setSavingPassword(true);
    try {
      await api("/auth/password", {
        method: "POST",
        json: { currentPassword: current, newPassword: next },
      });
      setCurrent("");
      setNext("");
      setConfirm("");
      toast.success(
        "Password changed. Your other devices have been signed out.",
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not change your password",
      );
    } finally {
      setSavingPassword(false);
    }
  }

  return (
    <div className="space-y-10">
      <div className="space-y-8">
        <h1 className="text-2xl font-semibold tracking-tight">Account</h1>

        <div className="columns-1 gap-6 md:columns-2">

            <Card
              title="Profile"
              hint={
                isAdmin
                  ? "The admin email is set with ADMIN_EMAIL in your environment, so only the name can be changed here."
                  : undefined
              }
            >
              <form onSubmit={saveProfile} className="space-y-4">
                <Field label="Name">
                  <input
                    className={input}
                    required
                    maxLength={80}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
                <Field label="Email address">
                  <input
                    className={input}
                    type="email"
                    required
                    disabled={isAdmin}
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </Field>
                {emailChanged && (
                  <Field label="Current password (needed to change your email)">
                    <input
                      className={input}
                      type="password"
                      required
                      autoComplete="current-password"
                      value={emailPassword}
                      onChange={(e) => setEmailPassword(e.target.value)}
                    />
                  </Field>
                )}
                <div className="flex items-center gap-4">
                  <button className={button} disabled={savingProfile}>
                    {savingProfile ? "Saving…" : "Save changes"}
                  </button>
                </div>
              </form>
            </Card>

            <Card
              title="Password"
              hint={
                isAdmin
                  ? "The admin password is set with ADMIN_PASSWORD in your environment. Change it there and restart."
                  : "Changing it signs you out of your other devices."
              }
            >
              {!isAdmin && (
                <form onSubmit={savePassword} className="space-y-4">
                  <Field label="Current password">
                    <input
                      className={input}
                      type="password"
                      required
                      autoComplete="current-password"
                      value={current}
                      onChange={(e) => setCurrent(e.target.value)}
                    />
                  </Field>
                  <Field label="New password (8+ characters)">
                    <input
                      className={input}
                      type="password"
                      required
                      minLength={8}
                      autoComplete="new-password"
                      value={next}
                      onChange={(e) => setNext(e.target.value)}
                    />
                  </Field>
                  <Field label="Repeat new password">
                    <input
                      className={input}
                      type="password"
                      required
                      minLength={8}
                      autoComplete="new-password"
                      value={confirm}
                      onChange={(e) => setConfirm(e.target.value)}
                    />
                  </Field>
                  <div className="flex items-center gap-4">
                    <button className={button} disabled={savingPassword}>
                      {savingPassword ? "Changing…" : "Change password"}
                    </button>
                  </div>
                </form>
              )}
            </Card>

            <Card
              title="Discogs"
              hint="Connect your own Discogs account so Cratefolk can work with your Discogs collection and wantlist. Cratefolk never asks for your Discogs password."
            >
              {user?.discogsUsername ? (
                <>
                <div className="flex items-center justify-between gap-4 text-sm">
                  <p className="text-ink-300">
                    Connected as{" "}
                    <a
                      href={`https://www.discogs.com/user/${encodeURIComponent(user.discogsUsername)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-ink-100 hover:text-wax"
                    >
                      {user.discogsUsername}
                    </a>
                  </p>
                  <button
                    type="button"
                    onClick={() => void disconnectDiscogs()}
                    className="rounded-md border border-ink-700 px-3 py-1.5 text-sm hover:border-ink-500"
                  >
                    Disconnect
                  </button>
                </div>
                <DiscogsSync />
                </>
              ) : (
                <form onSubmit={connectDiscogs} className="space-y-4">
                  <ol className="list-decimal space-y-1 pl-5 text-sm text-ink-300">
                    <li>
                      Open{" "}
                      <a
                        href="https://www.discogs.com/settings/developers"
                        target="_blank"
                        rel="noreferrer"
                        className="text-ink-100 underline hover:text-wax"
                      >
                        Discogs → Settings → Developers
                      </a>
                    </li>
                    <li>Click "Generate new token" and copy it</li>
                    <li>Paste it below</li>
                  </ol>
                  <Field label="Personal access token">
                    <input
                      className={input}
                      type="password"
                      required
                      autoComplete="off"
                      value={discogsToken}
                      onChange={(e) => setDiscogsToken(e.target.value)}
                    />
                  </Field>
                  <p className="text-xs text-ink-500">
                    The token is checked with Discogs, then stored encrypted on
                    this server. You can disconnect here or revoke it on
                    Discogs at any time.
                  </p>
                  <button className={button} disabled={connecting}>
                    {connecting ? "Checking…" : "Connect"}
                  </button>
                </form>
              )}
            </Card>

            <Card
              title="Currency"
              hint="Marketplace prices on your wishlist are shown in this currency. NOK is used for your asking prices, but Discogs does not offer it, so marketplace prices show in EUR."
            >
              <Field label="Currency">
                <select
                  className={input}
                  value={user?.currency ?? "USD"}
                  onChange={(e) => void setCurrency(e.target.value)}
                >
                  {CURRENCIES.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </Field>
            </Card>

            <Card
              title="Shop links"
              hint="Shops to show quick search links for on your wishlist and record pages. These open the shop's own search, so no prices are shown."
            >
              {(["Global", "Nordic", "Europe", "UK & US"] as const).map(
                (region) => (
                  <fieldset key={region} className="space-y-2">
                    <legend className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-500">
                      {region}
                    </legend>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-2">
                      {SHOPS.filter((s) => s.region === region).map((shop) => (
                        <label
                          key={shop.id}
                          className="flex items-center gap-2 text-sm text-ink-300"
                        >
                          <input
                            type="checkbox"
                            className="accent-wax"
                            checked={parseShops(user?.shops).includes(shop.id)}
                            onChange={(e) =>
                              void saveShops(shop.id, e.target.checked)
                            }
                          />
                          {shop.name}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ),
              )}
            </Card>

          <Card
            title="Sharing"
            hint="Friends on this Cratefolk can browse what you allow here. They only see which records you have, never your grades, notes or prices. Activity only shows for the parts of your Cratefolk you share."
          >
            {(
              [
                ["shareCollection", "Let friends browse my collection"],
                ["shareWishlist", "Let friends see my wishlist"],
                [
                  "shareActivity",
                  "Show what I add, wishlist and sell in friends' activity feeds",
                ],
              ] as const
            ).map(([field, label]) => (
              <label
                key={field}
                className="flex items-center gap-2 text-sm text-ink-300"
              >
                <input
                  type="checkbox"
                  className="accent-wax"
                  checked={!!user?.[field]}
                  onChange={(e) =>
                    void saveSharing({ [field]: e.target.checked })
                  }
                />
                {label}
              </label>
            ))}
          </Card>
          {isAdmin && (
            <AdminUsers />
          )}
          {isAdmin && !IS_DEMO && <MoveData />}
        </div>
      </div>
    </div>
  );
}
