import Link from 'next/link';
import { requireStaff } from '@/lib/staff';
import { signOut } from '@/app/actions';

// Everything under this layout is per-user and per-tenant. Nothing
// here may be statically rendered or shared between requests.
export const dynamic = 'force-dynamic';

const TABS = [
  { href: '/', icon: '◉', label: 'Today' },
  { href: '/bookings', icon: '▤', label: 'Bookings' },
  { href: '/calendar', icon: '▦', label: 'Calendar' },
  { href: '/fleet', icon: '◈', label: 'Fleet' },
  { href: '/reports', icon: '◑', label: 'Reports' },
];

export default async function OperatorLayout({ children }: { children: React.ReactNode }) {
  const staff = await requireStaff();

  return (
    <>
      <header className="topbar">
        <div className="wrap topbar__in">
          <span className="topbar__word">{staff.tenant_name}</span>
          <div className="topbar__who">
            {staff.display_name}
            <br />
            <span className="topbar__role">{staff.role}</span>
          </div>
          <form action={signOut}>
            <button className="btn btn--ghost btn--sm" style={{ color: '#fff', borderColor: 'rgba(255,255,255,.3)' }}>
              Out
            </button>
          </form>
        </div>
      </header>

      <nav className="nav" aria-label="Sections">
        {TABS.map((tab) => (
          <Link key={tab.href} href={tab.href}>
            <b aria-hidden="true">{tab.icon}</b>
            {tab.label}
          </Link>
        ))}
      </nav>

      <main className="wrap" style={{ paddingBottom: 40 }}>{children}</main>
    </>
  );
}
