// ============================================================
// HTTP plumbing, including the widget's CORS story.
//
// The embed widget runs on the operator's own domain, so these
// endpoints must be cross-origin — but only for domains that tenant
// has actually authorised. tenants.allowed_origins is the list, and
// an unlisted origin gets no CORS headers at all, so the browser
// refuses the response.
// ============================================================
import { DbError, rpc } from './db.ts';

const BASE_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin',
};

export async function corsHeaders(request: Request, tenantSlug?: string): Promise<Record<string, string>> {
  const origin = request.headers.get('origin');
  if (!origin || !tenantSlug) return BASE_HEADERS;

  const config = await rpc<{ allowed_origins?: string[] } | null>('svc_tenant_config', {
    tenant_slug: tenantSlug,
  });
  const allowed = config?.allowed_origins ?? [];

  // An empty list means the tenant has not restricted embedding.
  // That is only sane in development, and onboarding says so.
  if (allowed.length === 0 || allowed.includes(origin)) {
    return { ...BASE_HEADERS, 'Access-Control-Allow-Origin': origin };
  }
  return BASE_HEADERS;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

export function fail(error: unknown, headers: Record<string, string> = {}): Response {
  if (error instanceof DbError) {
    return json({ error: error.code, detail: error.detail }, error.status, headers);
  }
  console.error('unhandled', error);
  // Never leak an internal message to a browser; the log has it.
  return json({ error: 'internal_error' }, 500, headers);
}

export function clientIp(request: Request): string | null {
  const forwarded = request.headers.get('x-forwarded-for');
  return forwarded ? forwarded.split(',')[0].trim() : null;
}

export function bearer(request: Request): string | null {
  const header = request.headers.get('authorization') ?? '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}
