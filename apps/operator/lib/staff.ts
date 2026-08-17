// ============================================================
// Who is asking, and what may they do.
//
// The Supabase session says which auth user this is. The DATABASE
// says which staff membership that user holds at this tenant and
// with what role — this app never infers a role from a cookie, a
// claim, or a form field.
//
// Every server action starts with requireStaff(). The staff id it
// returns is passed to the SQL function, which checks it AGAIN
// against the tenant. A bug here is therefore not a privilege
// escalation.
// ============================================================
import { redirect } from 'next/navigation';
import { serviceClient, TENANT_SLUG, userClient } from './supabase';

export type StaffRole = 'owner' | 'manager' | 'staff';

export interface Staff {
  staff_id: string;
  role: StaffRole;
  display_name: string;
  tenant_id: string;
  tenant_slug: string;
  tenant_name: string;
  timezone: string;
  currency: string;
}

const RANK: Record<StaffRole, number> = { owner: 3, manager: 2, staff: 1 };

export async function currentStaff(): Promise<Staff | null> {
  const supabase = await userClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  // Resolved through a service function because staff_memberships
  // is RLS-protected in a way that would otherwise recurse.
  const { data, error } = await serviceClient().rpc('svc_resolve_staff', {
    tenant_slug: TENANT_SLUG,
    user_id: user.id,
  });
  if (error || !data) return null;
  return data as Staff;
}

/** Use at the top of every page and every server action. */
export async function requireStaff(minimum: StaffRole = 'staff'): Promise<Staff> {
  const staff = await currentStaff();
  if (!staff) redirect('/login');
  if (RANK[staff.role] < RANK[minimum]) {
    throw new Error(
      `This needs the ${minimum} role. You are signed in as ${staff.role}.`,
    );
  }
  return staff;
}

export function can(staff: Staff, minimum: StaffRole): boolean {
  return RANK[staff.role] >= RANK[minimum];
}
