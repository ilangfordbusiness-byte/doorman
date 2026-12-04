import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2';

// Service-role client: bypasses RLS. Env vars are auto-injected by the edge runtime.
export function serviceClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  );
}

// PostgREST returns at most max_rows (1000) rows for one request and gives no
// error for the rows it drops. Use this for any list that can pass 1000 rows
// (the guests of a large event). `page` must apply a stable order (end with a
// unique column) and `.range(from, to)`. Throws if a page fails, so a caller
// never continues with part of a list.
export async function selectAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; from <= 200_000; from += pageSize) {
    const { data, error } = await page(from, from + pageSize - 1);
    if (error) throw new Error(`selectAll: ${error.message}`);
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

// Split a list for `.in(...)` filters: the values go in the URL, and a few
// hundred UUIDs is as long as a request line can safely be.
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Resolve the calling user (profile row) from the request's JWT, or null.
// The functions gateway has already verified the JWT signature for every
// function with verify_jwt=true (all callers of this helper), so decoding the
// payload for `sub` is safe here; do NOT use this in a verify_jwt=false function.
// deno-lint-ignore no-explicit-any
export async function getCaller(req: Request, svc: SupabaseClient): Promise<any | null> {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  let sub: string | undefined;
  try {
    const payload = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')),
          (c) => c.charCodeAt(0)),
      ),
    );
    sub = payload.sub;
  } catch {
    return null;
  }
  if (!sub) return null;
  const { data: profile, error } = await svc.from('profiles').select('*').eq('id', sub).single();
  if (error) console.log('getCaller profile fetch failed:', error.message);
  return profile ?? null;
}

// Like getCaller, but for verify_jwt=false functions: the gateway has not
// checked the token, so Auth verifies it (signature, expiry, revoked session)
// before the profile is loaded. Returns null for a missing or invalid token.
// deno-lint-ignore no-explicit-any
export async function getVerifiedCaller(req: Request, svc: SupabaseClient): Promise<any | null> {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const { data, error } = await svc.auth.getUser(token);
  if (error || !data?.user) return null;
  const { data: profile, error: pErr } = await svc.from('profiles').select('*').eq('id', data.user.id).single();
  if (pErr) console.log('getVerifiedCaller profile fetch failed:', pErr.message);
  return profile ?? null;
}

// Resolve the caller and require the admin role. Returns the admin's profile
// row, or null if the caller is missing or not an admin (callers return 403).
// deno-lint-ignore no-explicit-any
export async function requireAdmin(req: Request, svc: SupabaseClient): Promise<any | null> {
  const user = await getCaller(req, svc);
  if (!user || user.role !== 'admin') return null;
  return user;
}

// Append a row to admin_audit_log. Service-role only; never throws the caller's
// action away — log failures are swallowed so the action still reports success.
// deno-lint-ignore no-explicit-any
export async function auditAdmin(
  svc: SupabaseClient, admin: any, action: string,
  target_type: string, target_id: string, metadata: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await svc.from('admin_audit_log').insert({
    admin_id: admin.id, admin_email: admin.email, action, target_type, target_id, metadata,
  });
  if (error) console.log('auditAdmin insert failed:', error.message);
}

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-door-link',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

// Preflight response, or null if this isn't a preflight.
export function preflight(req: Request): Response | null {
  return req.method === 'OPTIONS' ? new Response('ok', { headers: corsHeaders }) : null;
}

// Shared-secret gate for automation endpoints (db triggers, cron).
export function hasAutomationSecret(req: Request): boolean {
  const secret = Deno.env.get('AUTOMATION_SECRET') || '';
  return secret.length > 0 && req.headers.get('x-automation-secret') === secret;
}

export function randomSecret(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}
