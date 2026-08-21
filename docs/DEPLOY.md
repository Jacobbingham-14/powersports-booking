# Deploying

Three things deploy separately, because they have genuinely different
security postures:

| | What | Where |
|---|---|---|
| **Booking site + widget** | plain files, no build | a static Vercel project — `vercel.json` at the repo root configures it |
| **Counter app** | Next.js, sessions, holds the service-role key | its own Vercel project, Root Directory `apps/operator` |
| **Database + Edge Functions** | Supabase | `npm run db:push`, `supabase functions deploy` |

Keeping the counter app in a separate project is deliberate. It holds a
service-role key; the booking site must never be able to reach one. Two
projects means that separation is enforced by infrastructure rather than by
remembering.

---

## 1. The booking site

`vercel.json` sets `outputDirectory` to `apps/site`. Nothing else is needed —
there is no build step, which is the point of that app.

> **If you are seeing `404: NOT_FOUND`,** this is why. The prototype had
> `index.html` at the repo root and the Vercel project was configured for it.
> The rebuild moved the site to `apps/site`, so a project without this
> `vercel.json` finds nothing to serve.
>
> If the project has a **Root Directory** or **Output Directory** set in the
> Vercel dashboard, that overrides `vercel.json`. Clear both, or set Output
> Directory to `apps/site`.

### It will load, and then say it cannot reach the booking system

Expected, until you point it at a real Supabase project. `apps/site/core/config.js`
ships with placeholders, and the local dev-backend fallback only fires on
localhost — by design, so a deployed site can never silently talk to somebody's
laptop.

Edit `apps/site/core/config.js` and commit it:

```js
window.SITE_CONFIG = {
  url: 'https://<ref>.supabase.co',
  key: '<publishable key>',
  tenant: 'adventourage',
  demo: { enabled: true, operator: 'https://<counter-app>.vercel.app' }
};
```

The publishable key belongs in the repo — it is public by design and RLS is the
boundary. The service-role key never does; `npm run check:secrets` fails the
build if one appears in `apps/site`.

Set `demo.enabled` only for a demo deployment. On an operator's real site leave
it out: their customers must never be offered a link to the counter app.

### Widget CORS

The widget runs on operators' own domains and fetches the design system across
origins. `vercel.json` sets `Access-Control-Allow-Origin: *` on `styles.css`,
`core/*` and `embed/*` for exactly that reason — without it the widget works on
localhost and breaks the moment it is on a real partner site, which is the one
case it exists for.

Then authorise each partner domain, which is what actually gates embedding:

```sql
update tenants
set allowed_origins = array['https://partner.example.com']
where slug = 'adventourage';
```

---

## 2. The counter app

A second Vercel project from the same repository:

- **Root Directory**: `apps/operator`
- **Framework**: Next.js (detected)

Environment variables:

```
NEXT_PUBLIC_SUPABASE_URL=https://<ref>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<publishable key>
SUPABASE_SERVICE_ROLE_KEY=<service role key>     # server only, never NEXT_PUBLIC_
OPERATOR_TENANT_SLUG=adventourage
STRIPE_SECRET_KEY=sk_...                          # deposits at the counter
```

Optional, for a demo deployment only:

```
NEXT_PUBLIC_DEMO_SWITCHER=true
NEXT_PUBLIC_DEMO_SITE_URL=https://<booking-site>.vercel.app
```

Every page is `force-dynamic` and scoped to the signed-in staff member, so
nothing is prerendered or shared between users.

---

## 3. Database and Edge Functions

See [OPERATIONS.md](OPERATIONS.md). In short:

```bash
export DATABASE_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres'
npm run db:push
npm run db:seed-remote     # demo data — never on a real operator's project
supabase functions deploy
```

---

## Checklist for a demo everyone can open

1. Supabase project created, `npm run db:push`, `npm run db:seed-remote`
2. `apps/site/core/config.js` pointed at it, with `demo.enabled: true`
3. Booking site deployed — check the fleet loads, not the "can't reach" panel
4. Counter app deployed as a second project with Root Directory `apps/operator`
5. `demo.operator` and `NEXT_PUBLIC_DEMO_SITE_URL` pointed at each other, so
   the corner switcher works in both directions
6. `allowed_origins` includes the booking site's own origin, or the widget
   refuses to mount on the demo page
7. **Change the seeded staff passwords.** `seed-password` is fine on a laptop
   and is not fine on a public URL.
