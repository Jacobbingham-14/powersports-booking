// ============================================================
// The database, as the Edge Functions see it.
//
// Every mutation is a call to a `svc_*` function from migration
// 0013. There is no table write anywhere in supabase/functions/,
// and that is deliberate: if a capability is not in 0013, no server
// in this system can perform it.
//
// Errors raised by those functions carry a stable machine-readable
// MESSAGE and a jsonb DETAIL. Both are preserved here so callers can
// branch on the code and clients can render their own copy.
// ============================================================
import { env } from './env.ts';

export class DbError extends Error {
  code: string;
  detail: Record<string, unknown>;
  status: number;

  constructor(code: string, detail: Record<string, unknown> = {}, status = 400) {
    super(code);
    this.name = 'DbError';
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

function parseDetail(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'string') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { detail: raw };
  }
}

export async function rpc<T = unknown>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${env.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: env.serviceKey,
      Authorization: `Bearer ${env.serviceKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });

  const text = await response.text();
  if (!response.ok) {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
    throw new DbError(
      String(body.message ?? `rpc_failed:${fn}`),
      parseDetail(body.detail),
      response.status === 404 ? 500 : 400,
    );
  }

  return text ? JSON.parse(text) as T : (null as T);
}

/** A read through PostgREST with the service key. Reads only. */
export async function select<T = unknown>(path: string): Promise<T[]> {
  const response = await fetch(`${env.supabaseUrl}/rest/v1/${path}`, {
    headers: {
      apikey: env.serviceKey,
      Authorization: `Bearer ${env.serviceKey}`,
    },
  });
  if (!response.ok) {
    throw new DbError(`select_failed:${path}`, { body: await response.text() }, 500);
  }
  return await response.json();
}

/**
 * Identify the caller from their own Supabase JWT. Used where a
 * customer acts on their own booking: the function holds the service
 * key, so it must establish who is asking before it uses it.
 */
export async function userFromToken(token: string | null): Promise<{ id: string; email: string } | null> {
  if (!token) return null;
  const response = await fetch(`${env.supabaseUrl}/auth/v1/user`, {
    headers: { apikey: env.serviceKey, Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return null;
  const user = await response.json();
  return user?.id ? { id: user.id, email: user.email } : null;
}
