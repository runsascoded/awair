import { useQuery } from '@tanstack/react-query'
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { API_ORIGIN, type AuthReturn, hasSessionHint, trySilentSignIn } from '../lib/api'

/** What the access modal shows. */
export type AccessModalState =
  | { mode: 'locked' }
  | { mode: 'denied', email: string }
  | { mode: 'requested', email: string }
  | { mode: 'error', reason: string }

export interface Whoami {
  email: string
  admin: boolean
  scopes: string[]
}

interface Access {
  /** CO₂ is available: signed in here, and (for a browser that signed in before) optimistically so while `/whoami` is in flight. */
  co2: boolean
  /** The signed-in address, once `/whoami` has answered. */
  email: string | null
  modal: AccessModalState | null
  openAccess: (state?: AccessModalState) => void
  closeAccess: () => void
}

const AccessContext = createContext<Access | null>(null)

/** `/whoami`: the session's identity, or null without one. */
async function fetchWhoami(): Promise<Whoami | null> {
  const res = await fetch(`${API_ORIGIN}/api/auth/whoami`, { credentials: 'include', cache: 'no-store' })
  if (res.status === 401) return null
  if (!res.ok) throw new Error(`whoami: HTTP ${res.status}`)
  return res.json() as Promise<Whoami>
}

function initialModal(ret: AuthReturn | null): AccessModalState | null {
  if (ret?.kind === 'denied') return { mode: 'denied', email: ret.email }
  if (ret?.kind === 'error') return { mode: 'error', reason: ret.reason }
  // A silent attempt that found no broker session is no error: the person just isn't signed in.
  return null
}

/**
 * Who's viewing, as far as CO₂ goes. Every change of session (sign-in, sign-out)
 * is a page load, so this is read once per load: a browser without the sign-in
 * hint is anonymous at once, with no request.
 */
export function AccessProvider({ authReturn, children }: { authReturn: AuthReturn | null, children: ReactNode }) {
  const [hinted] = useState(hasSessionHint)
  const whoami = useQuery({ queryKey: ['whoami'], queryFn: fetchWhoami, enabled: hinted, staleTime: Infinity, retry: 1 })
  const [modal, setModal] = useState<AccessModalState | null>(() => initialModal(authReturn))

  // Signed in here before, and the session is gone: try the broker once, silently.
  useEffect(() => {
    if (hinted && whoami.data === null) trySilentSignIn()
  }, [hinted, whoami.data])

  const openAccess = useCallback((state: AccessModalState = { mode: 'locked' }) => setModal(state), [])
  const closeAccess = useCallback(() => setModal(null), [])

  const value = useMemo<Access>(() => ({
    co2: hinted && !whoami.isError && whoami.data !== null,
    email: whoami.data?.email ?? null,
    modal,
    openAccess,
    closeAccess,
  }), [hinted, whoami.isError, whoami.data, modal, openAccess, closeAccess])

  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>
}

export function useAccess(): Access {
  const access = useContext(AccessContext)
  if (!access) throw new Error('useAccess outside <AccessProvider>')
  return access
}
