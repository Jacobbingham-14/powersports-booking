'use client';

// ============================================================
// The counter app's half of the dev view switcher.
//
// A deliberate second copy of apps/site/dev/view-switcher.js: that
// one is a plain script for two no-build HTML pages, this one is a
// component in a React app. Sharing them would mean adding a build
// step to apps/site, and not having one is the point of apps/site.
//
// SELF-DISABLING. Renders only when this deployment points at a
// loopback Supabase URL — i.e. the local dev backend. A real counter
// app never shows a link to a customer site.
// ============================================================

import { usePathname } from 'next/navigation';

const SITE = process.env.NEXT_PUBLIC_DEMO_SITE_URL ?? 'http://localhost:8080';

export function DevSwitcher() {
  const pathname = usePathname();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(supabaseUrl);
  if (!isLocal) return null;

  return (
    <div className="devsw" aria-label="Switch demo view">
      <span className="devsw__tag">Dev</span>
      <a href={`${SITE}/`}>Customer</a>
      <a href={`${SITE}/demo/adventourage.html`}>Widget</a>
      <a href="/" className="on" aria-current="page">Counter</a>
      {/* Which counter screen this is, so the control alone is
          enough to caption a screenshot. */}
      {pathname !== '/' && <span className="devsw__where">{pathname}</span>}
    </div>
  );
}
