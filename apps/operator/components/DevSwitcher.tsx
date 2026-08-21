'use client';

// ============================================================
// The counter app's half of the demo view switcher.
//
// A deliberate second copy of apps/site/dev/view-switcher.js: that
// one is a plain script for two no-build HTML pages, this one is a
// component in a React app. Sharing them would mean adding a build
// step to apps/site, and not having one is the point of apps/site.
//
// OPT-IN, NEVER AUTOMATIC. Against a loopback Supabase URL it shows
// by itself — unambiguously a developer's machine. On a deployment
// it stays hidden unless NEXT_PUBLIC_DEMO_SWITCHER says otherwise:
//
//   NEXT_PUBLIC_DEMO_SWITCHER=true
//   NEXT_PUBLIC_DEMO_SITE_URL=https://book.yourdomain.com
//
// A real counter app should not be able to grow a link to a customer
// site by accident, and vice versa.
// ============================================================

import { usePathname } from 'next/navigation';

const SITE = process.env.NEXT_PUBLIC_DEMO_SITE_URL ?? '';
const MODE = process.env.NEXT_PUBLIC_DEMO_SWITCHER ?? 'auto';

const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/;

export function DevSwitcher() {
  const pathname = usePathname();
  const isLoopback = LOOPBACK.test(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '');

  const enabled = MODE === 'true' ? true : MODE === 'false' ? false : isLoopback;
  if (!enabled) return null;

  // No sensible default off-loopback: the booking site is a separate
  // deployment and only this config knows where. Without it the two
  // customer links are omitted rather than left dangling.
  const site = SITE || (isLoopback ? 'http://localhost:8080' : '');
  const base = site.replace(/\/$/, '');

  return (
    <div className="devsw" aria-label="Switch demo view">
      <span className="devsw__tag">{isLoopback ? 'Dev' : 'Demo'}</span>
      {base && (
        <>
          <a href={`${base}/`}>Customer</a>
          <a href={`${base}/demo/adventourage.html`}>Widget</a>
        </>
      )}
      <a href="/" className="on" aria-current="page">Counter</a>
      {/* Which counter screen this is, so the control alone is
          enough to caption a screenshot. */}
      {pathname !== '/' && <span className="devsw__where">{pathname}</span>}
    </div>
  );
}
