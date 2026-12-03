# Serving the demo at omkarkhadilkar.dev/werkbank

The public demo runs on the Vercel project `werkbank` and is shown at `https://omkarkhadilkar.dev/werkbank`
through a rewrite in the portfolio project. Local development does not use a base path.

Do the steps in this order, so the old address never points at a page that does not exist yet.

## 1. Portfolio project: rewrite the path

In the project that serves omkarkhadilkar.dev, send `/werkbank` and everything under it to the Werkbank
deployment. With a `vercel.json`:

```json
{
  "rewrites": [
    { "source": "/werkbank", "destination": "https://werkbank-gamma.vercel.app/werkbank" },
    { "source": "/werkbank/:path*", "destination": "https://werkbank-gamma.vercel.app/werkbank/:path*" }
  ]
}
```

If the portfolio is a Next.js app, put the same two entries in `rewrites()` in its `next.config`. The
portfolio must not have its own page at `/werkbank` (a project page at `/work/werkbank/` is fine).

## 2. Werkbank project: base path and public address

Vercel → project `werkbank` → Settings → Environment Variables (Production):

| Variable | Value |
| --- | --- |
| `NEXT_PUBLIC_BASE_PATH` | `/werkbank` |
| `APP_URL` | `https://omkarkhadilkar.dev/werkbank` |

Redeploy. The base path is fixed at build time, so a redeploy is required after changing it.
With both set, any old link to the root of werkbank-gamma.vercel.app (for example `/` or `/app`) redirects to
the same page under `https://omkarkhadilkar.dev/werkbank`. Paths under `/werkbank` on werkbank-gamma are not
redirected, because the portfolio rewrite fetches them there; so `werkbank-gamma.vercel.app/werkbank` also serves the
demo, with its own cookies. Share only the omkarkhadilkar.dev address. The redirect is temporary (307); switch it to
permanent in `next.config.ts` once the new address is confirmed working.

## 3. Google Cloud: redirect URI

Add `https://omkarkhadilkar.dev/werkbank/api/auth/google/callback` to the OAuth client's authorised redirect
URIs (see [google-auth-setup.md](google-auth-setup.md)). Keep the old one until the new address works.

## 4. Check by hand

- `https://omkarkhadilkar.dev/werkbank` shows the landing page with styles, icons and fonts.
- *Open the demo shop* signs in and the board loads; open an order, change its status, export CSV.
- `https://werkbank-gamma.vercel.app/` and `/app` redirect to the new address.
- Sign out, then reload `/werkbank/app`: it must ask you to sign in again.
- Google sign-in (if configured) comes back to the new address.
