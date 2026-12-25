/**
 * The `awair-serve` worker, and this browser's session with it.
 *
 * The worker lives on `api.air.rbw.sh`, same-site with `air.rbw.sh`, so its
 * session cookie (host-only, `SameSite=Lax`) rides along on credentialed
 * fetches. Sign-in is RAC's broker (auth.rbw.sh): `/api/auth/oa` sends the
 * browser there and its callback lands back on the dashboard.
 *
 * Only a browser that has signed in here sends credentials, marked by
 * `localStorage[HINT]`. Everyone else fetches exactly as an anonymous visitor
 * always has: no cookies, no `/whoami` round trip, and nothing that needs the
 * worker's credentialed CORS. With the hint and no session (it expired, or was
 * revoked), the dashboard tries one silent sign-in (`prompt=none`): someone
 * still signed in at the broker comes straight back, without a click.
 */

const env = import.meta.env as Record<string, string | undefined>

export const API_ORIGIN = (env.VITE_API_ORIGIN ?? 'https://api.air.rbw.sh').replace(/\/+$/, '')

const HINT = 'awair:signed-in'
/** The dashboard URL a sign-in left from: the callback's refusal lands on `/`, and this puts the person back. */
const RETURN = 'awair:sign-in-return'
/** When the last silent attempt left, so a browser whose attempts can't complete (cookies blocked) doesn't loop. */
const ATTEMPT = 'awair:sso-attempt'
const ATTEMPT_TTL_MS = 5 * 60 * 1000

function read(store: Storage | undefined, key: string): string | null {
  try {
    return store?.getItem(key) ?? null
  } catch {
    return null
  }
}

function write(store: Storage | undefined, key: string, value: string | null): void {
  try {
    if (value === null) store?.removeItem(key)
    else store?.setItem(key, value)
  } catch {
    // Storage disabled: the hint is an optimization, and its absence means anonymous.
  }
}

const local = typeof localStorage === 'undefined' ? undefined : localStorage
const session = typeof sessionStorage === 'undefined' ? undefined : sessionStorage

/** Whether this browser has signed in here (and may hold a session cookie). */
export const hasSessionHint = (): boolean => read(local, HINT) === '1'

export const setSessionHint = (on: boolean): void => write(local, HINT, on ? '1' : null)

/** Credentials for a worker fetch: the session cookie, only where there may be one. */
export const apiCredentials = (): RequestCredentials => (hasSessionHint() ? 'include' : 'same-origin')

/** `fetch`, with the session cookie where this browser has one. */
export const apiFetch: typeof fetch = (input, init) => fetch(input, { ...init, credentials: apiCredentials() })

/** Where `/api/auth/oa` starts a sign-in, returning to `next` (a path on the dashboard). */
export function signInUrl(next: string, { silent = false, chooseAccount = false } = {}): string {
  const u = new URL(`${API_ORIGIN}/api/auth/oa`)
  u.searchParams.set('next', next)
  if (silent) u.searchParams.set('prompt', 'none')
  if (chooseAccount) u.searchParams.set('account', 'choose')
  return u.toString()
}

const here = () => location.pathname + location.search

/** Leave for the broker. Back here signed in, or with `?denied=` / `?error=` (see `consumeAuthReturn`). */
export function signIn({ chooseAccount = false } = {}): void {
  write(session, RETURN, here())
  setSessionHint(true)
  location.assign(signInUrl(here(), { chooseAccount }))
}

/** One silent attempt per `ATTEMPT_TTL_MS`: true if it left (the page is navigating away). */
export function trySilentSignIn(now = Date.now()): boolean {
  const last = Number(read(session, ATTEMPT) ?? 0)
  if (now - last < ATTEMPT_TTL_MS) {
    setSessionHint(false)
    return false
  }
  write(session, ATTEMPT, String(now))
  write(session, RETURN, here())
  location.replace(signInUrl(here(), { silent: true }))
  return true
}

/** How the last sign-in came back, when it didn't succeed. */
export type AuthReturn =
  | { kind: 'denied', email: string }
  | { kind: 'error', reason: string }
  | { kind: 'sso', reason: string }

/**
 * Read and strip the callback's markers (`?denied=<email>`, `?error=oa:<why>`,
 * `?sso=<why>`), putting back the URL the sign-in left from. Call once, before
 * the app first reads the URL. Any marker means no session here: the hint goes.
 */
export function consumeAuthReturn(): AuthReturn | null {
  const url = new URL(location.href)
  const p = url.searchParams
  const denied = p.get('denied')
  const error = p.get('error')
  const sso = p.get('sso')
  const back = read(session, RETURN)
  write(session, RETURN, null)
  if (denied === null && error === null && sso === null) return null
  setSessionHint(false)
  for (const k of ['denied', 'error', 'sso']) p.delete(k)
  const stripped = url.pathname + (p.size ? `?${p}` : '') + url.hash
  history.replaceState(history.state, '', back ?? stripped)
  if (denied !== null) return { kind: 'denied', email: denied }
  if (error !== null) return { kind: 'error', reason: error.replace(/^oa:/, '') }
  return { kind: 'sso', reason: sso! }
}

/** Sign out here (the broker's own session stays, so "Sign in" is one click back). */
export async function signOut(): Promise<void> {
  await fetch(`${API_ORIGIN}/api/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => null)
  setSessionHint(false)
}
