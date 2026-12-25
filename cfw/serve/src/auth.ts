/**
 * oa/auth gating for `awair-serve`.
 *
 * Policy (v1): the dashboard (`air.rbw.sh`) is public, but the **CO₂ metric**
 * is gated — anon `/q` responses omit `co2_*`, and raw `/files/*` (which embed
 * CO₂ and can't be column-stripped) are anon-401. Full level = Ryan
 * (`ADMIN_EMAILS`) + the D1 allowlist; a signed-in but non-allowlisted email is
 * denied; the FE then offers "Request access" (`POST /api/auth/request`) with
 * that verified address.
 *
 * Sign-in is RAC's broker (`OA_LOGIN_ISSUER`, auth.rbw.sh) as the OIDC
 * provider, with this worker as its client `awair`: `/api/auth/oa` starts it,
 * `/api/auth/oa/callback` finishes it. The broker holds the Google sign-in, so
 * someone already signed in at auth.rbw.sh (from any rbw.sh site) comes
 * straight back, and `?prompt=none` makes that a silent attempt.
 *
 * Topology: the worker runs on the same-site custom domain `api.air.rbw.sh`, so
 * the session cookie it sets (host-only, `SameSite=Lax`) is sent on the FE's
 * same-site `fetch(…, { credentials: 'include' })` calls from `air.rbw.sh`.
 * The callback lands on the API origin; we retarget its redirect back to the
 * dashboard origin (`FE_ORIGIN`), since the adapter keeps `?next=` same-origin
 * to avoid an open redirect.
 */
import { adminPolicy, allowlistPolicy, authRoutes, createGate, firstMatch } from '@open-athena/auth'
import { d1AuditQuery, d1AuditSink, d1Allowlist, d1GrantStore, d1RequestStore } from '@open-athena/auth/d1'
import { type OaLoginEnv, oaCallback, oaLoginOptions, oaStart } from '@open-athena/auth/oa-login'

export interface AuthEnv extends OaLoginEnv {
  DB: D1Database
  /** Comma-separated; always admitted with every scope. */
  ADMIN_EMAILS?: string
  /** HMAC key for session cookies. Required off-localhost. */
  SESSION_SECRET?: string
  /** Dashboard origin to return to after sign-in. Default `https://air.rbw.sh`. */
  FE_ORIGIN?: string
}

export const COOKIE = 'awair_session'
/** The broker sign-in's start and callback; the callback is registered exactly at the broker. */
export const OA_START = '/api/auth/oa'
const OA_CALLBACK = `${OA_START}/callback`
const DEFAULT_FE_ORIGIN = 'https://air.rbw.sh'

export function isLocal(req: Request): boolean {
  const { hostname } = new URL(req.url)
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

/** A fixed secret only for localhost, so `wrangler dev` needs no setup while a deploy without one fails loudly. */
function secretFor(env: AuthEnv, req: Request): string {
  if (env.SESSION_SECRET) return env.SESSION_SECRET
  if (isLocal(req)) return 'dev-only-insecure-secret-do-not-ship'
  throw new Error('SESSION_SECRET is not configured')
}

const admins = (env: AuthEnv): string[] =>
  (env.ADMIN_EMAILS ?? '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean)

/** Build the per-request gate over the (cascade-shared) D1. Broker sign-in only; no email/share-link flows in v1. */
export function setupGate(env: AuthEnv, req: Request) {
  const db = env.DB
  const allowlist = d1Allowlist(db)
  const gate = createGate({
    store: d1GrantStore(db),
    requests: d1RequestStore(db),
    audit: d1AuditSink(db),
    secret: secretFor(env, req),
    cookieName: COOKIE,
    adminEmails: admins(env),
    // Admins → `*`; then the D1 allowlist, each row's own scopes. A signed-in
    // email in neither is denied (→ anon) and recorded as a pending request.
    policy: firstMatch(adminPolicy(admins(env)), allowlistPolicy(allowlist)),
    approvalGrant: { expiresInS: null },
  })
  return { gate, allowlist }
}

export type AuthLevel = 'full' | 'anon'

/**
 * `full` (CO₂ included) when the request carries a valid, admitted session;
 * `anon` otherwise. No-cookie requests — the overwhelming majority — short
 * out before building the gate, so anon traffic needs neither `SESSION_SECRET`
 * nor a D1 round-trip. Any failure degrades closed (to `anon`).
 */
export async function authLevel(env: AuthEnv, req: Request): Promise<AuthLevel> {
  const cookie = req.headers.get('cookie') ?? ''
  if (!cookie.includes(`${COOKIE}=`)) return 'anon'
  try {
    const { gate } = setupGate(env, req)
    const auth = await gate.authenticate(req, undefined, { logView: false })
    return auth ? 'full' : 'anon'
  } catch (e) {
    console.error('authLevel:', (e as Error).message)
    return 'anon'
  }
}

/** True when `pathname` is an auth route this module owns. */
export function isAuthPath(pathname: string): boolean {
  return pathname === '/api/auth' || pathname.startsWith('/api/auth/')
}

/**
 * The adapter keeps its post-sign-in redirect same-origin (the API host);
 * repoint it at the dashboard (`FE_ORIGIN`), preserving path + query (so
 * `?denied=<email>`, `?error=oa:<why>` and `?sso=<why>` reach the FE). Fixed
 * origin, so no open-redirect risk.
 */
function retargetRedirect(res: Response, env: AuthEnv, req: Request): Response {
  // Local dev with no explicit FE_ORIGIN: leave the same-origin redirect alone.
  if (isLocal(req) && !env.FE_ORIGIN) return res
  const loc = res.headers.get('location')
  if (loc === null) return res
  let target: URL
  try {
    target = new URL(loc, new URL(req.url).origin)
  } catch {
    return res
  }
  const dest = new URL(env.FE_ORIGIN ?? DEFAULT_FE_ORIGIN)
  dest.pathname = target.pathname
  dest.search = target.search
  const headers = new Headers(res.headers)
  headers.set('location', dest.toString())
  return new Response(res.body, { status: res.status, headers })
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data) + '\n', {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

/** The broker client for this request: failures and silent misses land on the dashboard's `/` (`?error=` / `?sso=`), never an API-host page. */
const oaCfg = (env: AuthEnv, req: Request) =>
  oaLoginOptions(setupGate(env, req).gate, env, req, {
    startPath: OA_START,
    callbackPath: OA_CALLBACK,
    signInPath: '/',
    home: '/',
  })

/**
 * Handle an `/api/auth/*` request: the broker sign-in (start, callback), then
 * oa/auth's built-in routes (whoami, logout, request-access, admin
 * allowlist/log). Broker unconfigured (`OA_LOGIN_*` unset): start and callback
 * answer 404.
 */
export async function handleAuth(req: Request, env: AuthEnv): Promise<Response> {
  const { pathname } = new URL(req.url)
  if (pathname === OA_START && req.method === 'GET') return oaStart(oaCfg(env, req), req)
  if (pathname === OA_CALLBACK && req.method === 'GET') return retargetRedirect(await oaCallback(oaCfg(env, req), req), env, req)
  const { gate, allowlist } = setupGate(env, req)
  const handle = authRoutes(gate, {
    basePath: '/api/auth',
    audit: d1AuditQuery(env.DB),
    allowlist,
  })
  return (await handle(req)) ?? json({ error: 'not found' }, 404)
}
