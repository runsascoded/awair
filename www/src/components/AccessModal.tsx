import {
  FloatingFocusManager,
  FloatingOverlay,
  FloatingPortal,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { useAccess } from '../contexts/AccessContext'
import { API_ORIGIN, signIn } from '../lib/api'

/** The broker's and adapter's refusal codes, said plainly. */
function reasonText(reason: string): string {
  switch (reason) {
    case 'access_denied': return 'Sign-in was cancelled.'
    case 'state': case 'nonce': return 'The sign-in expired or was started in another tab. Try again.'
    default: return `The sign-in didn't complete (${reason}).`
  }
}

/** `POST /api/auth/request`: the worker records a pending request for the owner to approve. */
async function requestAccess({ email, note }: { email: string, note: string }): Promise<void> {
  const res = await fetch(`${API_ORIGIN}/api/auth/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, ...(note.trim() ? { note: note.trim() } : {}) }),
  })
  if (res.ok) return
  const body = await res.json().catch(() => ({})) as { error?: string }
  throw new Error(body.error ?? `HTTP ${res.status}`)
}

function DeniedBody({ email }: { email: string }) {
  const { openAccess } = useAccess()
  const [note, setNote] = useState('')
  const request = useMutation({
    mutationFn: requestAccess,
    onSuccess: () => openAccess({ mode: 'requested', email }),
  })
  return (
    <>
      <h2>No CO₂ access yet</h2>
      <p>Your Google account <strong>{email}</strong> doesn't have access to CO₂.</p>
      <label className="access-note">
        Note (optional)
        <textarea
          value={note}
          onChange={e => setNote(e.target.value)}
          placeholder="Who you are, and why you'd like access"
          maxLength={500}
          rows={3}
        />
      </label>
      {request.isError && <p className="access-error">Couldn't send the request: {request.error.message}</p>}
      <div className="access-actions">
        <button className="primary" disabled={request.isPending} onClick={() => request.mutate({ email, note })}>
          {request.isPending ? 'Sending…' : 'Request access'}
        </button>
        <button className="link" onClick={() => signIn({ chooseAccount: true })}>Use a different account</button>
      </div>
    </>
  )
}

/**
 * The one place to get CO₂: reached from the locked CO₂ control's tooltip, a
 * CO₂ hotkey, or a sign-in that came back refused. Signing in happens at the
 * broker; a refused but verified address can then request access.
 */
export function AccessModal() {
  const { modal, closeAccess } = useAccess()
  const { refs, context } = useFloating({ open: modal !== null, onOpenChange: open => { if (!open) closeAccess() } })
  const { getFloatingProps } = useInteractions([useDismiss(context, { outsidePressEvent: 'mousedown' }), useRole(context, { role: 'dialog' })])
  if (!modal) return null
  return (
    <FloatingPortal>
      <FloatingOverlay className="access-overlay" lockScroll>
        <FloatingFocusManager context={context}>
          <div ref={refs.setFloating} className="access-modal" aria-label="CO₂ access" {...getFloatingProps()}>
            <button className="access-close" aria-label="Close" onClick={closeAccess}>×</button>
            <div className="access-body">
              {modal.mode === 'locked' && (
                <>
                  <h2>CO₂ is private</h2>
                  <p>CO₂ levels show when someone's home, so only people the owner has given access can see them. Every other metric here is public.</p>
                  <p>Sign in with Google to see CO₂. If your account doesn't have access yet, you can request it.</p>
                  <div className="access-actions">
                    <button className="primary" onClick={() => signIn()}>Sign in</button>
                    <button onClick={closeAccess}>Not now</button>
                  </div>
                </>
              )}
              {modal.mode === 'denied' && <DeniedBody email={modal.email} />}
              {modal.mode === 'requested' && (
                <>
                  <h2>Request sent</h2>
                  <p>The owner will review your request for <strong>{modal.email}</strong>. Once it's approved, sign in again to see CO₂.</p>
                  <div className="access-actions">
                    <button className="primary" onClick={closeAccess}>Done</button>
                  </div>
                </>
              )}
              {modal.mode === 'error' && (
                <>
                  <h2>Sign-in didn't finish</h2>
                  <p>{reasonText(modal.reason)}</p>
                  <div className="access-actions">
                    <button className="primary" onClick={() => signIn()}>Try again</button>
                    <button onClick={closeAccess}>Close</button>
                  </div>
                </>
              )}
            </div>
          </div>
        </FloatingFocusManager>
      </FloatingOverlay>
    </FloatingPortal>
  )
}
