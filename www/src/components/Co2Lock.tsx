import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  safePolygon,
  shift,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
  useRole,
} from '@floating-ui/react'
import { useState } from 'react'
import { useAccess } from '../contexts/AccessContext'
import { signIn } from '../lib/api'

/**
 * Shown in CO₂'s place for a viewer without access: its tooltip offers Log in
 * (straight to the broker) and Request access (the access modal); a click or
 * tap opens the modal. The tooltip stays open while the pointer crosses into
 * it (`safePolygon`), so its links can be clicked.
 */
export function Co2Lock() {
  const { openAccess } = useAccess()
  const [open, setOpen] = useState(false)
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'top',
    middleware: [offset(6), flip(), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  })
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useHover(context, { handleClose: safePolygon(), mouseOnly: true }),
    useFocus(context),
    useDismiss(context),
    useRole(context, { role: 'dialog' }),
  ])
  const request = () => {
    setOpen(false)
    openAccess()
  }
  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        className="co2-lock"
        aria-label="CO₂ is private: log in or request access"
        {...getReferenceProps({ onClick: request })}
      >
        🔒 CO₂
      </button>
      {open && (
        <FloatingPortal>
          <div ref={refs.setFloating} className="co2-lock-tip" style={floatingStyles} {...getFloatingProps()}>
            <span>CO₂ is private.</span>
            <button type="button" className="link" onClick={() => signIn()}>Log in</button>
            <span aria-hidden>·</span>
            <button type="button" className="link" onClick={request}>Request access</button>
          </div>
        </FloatingPortal>
      )}
    </>
  )
}
