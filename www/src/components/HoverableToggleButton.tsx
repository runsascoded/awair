import { useState, useEffect, type ButtonHTMLAttributes, type ReactNode, type Ref } from 'react'

interface HoverableToggleButtonProps {
  value: boolean
  onChange: (value: boolean) => void
  onDisplayChange?: (displayValue: boolean) => void
  onDoubleClick?: () => void
  activeLabel?: string
  inactiveLabel?: string
  children: ReactNode
  className?: string
  title?: string
  ref?: Ref<HTMLButtonElement>
}

// Check if device supports hover (not a touch-only device)
const canHover = typeof window !== 'undefined' && window.matchMedia('(hover: hover)').matches

/**
 * A toggle button that shows a hover preview of the toggled state.
 *
 * Behavior:
 * - Hover shows preview of toggled state with reduced opacity (desktop only)
 * - Click/tap toggles the actual state
 * - After clicking while hovered, preview is disabled until mouseout/mousein
 * - On touch devices, hover preview is disabled entirely
 *
 * Visual states:
 * - Not active, not hovered: default styling
 * - Active, not hovered: 'active' class (100% opacity)
 * - Not active, hovered: 'active preview' classes (60% opacity)
 * - Active, hovered (before click): no classes (preview showing inactive)
 * - Active, hovered (after click): 'active' class (no preview, shows actual state)
 */
export function HoverableToggleButton({
  value,
  onChange,
  onDisplayChange,
  onDoubleClick,
  children,
  className = '',
  title,
  ref,
  ...rest
}: HoverableToggleButtonProps & Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof HoverableToggleButtonProps>) {
  const [isHovered, setIsHovered] = useState(false)
  const [clickedWhileHovered, setClickedWhileHovered] = useState(false)

  // Determine display state - only show preview on hover-capable devices
  const shouldShowPreview = canHover && isHovered && !clickedWhileHovered
  const displayValue = shouldShowPreview ? !value : value

  // Notify parent when display value changes (for plot preview)
  useEffect(() => {
    onDisplayChange?.(displayValue)
  }, [displayValue, onDisplayChange])

  const handleClick = () => {
    onChange(!value)
    if (isHovered) {
      setClickedWhileHovered(true)
    }
  }

  const handleMouseEnter = () => {
    setIsHovered(true)
    // Don't reset clickedWhileHovered here - it persists until mouseout
  }

  const handleMouseLeave = () => {
    setIsHovered(false)
    setClickedWhileHovered(false)
  }

  // Build class names
  const classes = [
    className,
    displayValue ? 'active' : '',
    shouldShowPreview ? 'preview' : ''
  ].filter(Boolean).join(' ')

  return (
    // (the rest, e.g. a tooltip's ref and handlers, reach the `<button>`; its own handlers run first)
    <button
      {...rest}
      ref={ref}
      className={classes}
      onClick={e => { handleClick(); rest.onClick?.(e) }}
      onDoubleClick={onDoubleClick}
      onMouseEnter={e => { handleMouseEnter(); rest.onMouseEnter?.(e) }}
      onMouseLeave={e => { handleMouseLeave(); rest.onMouseLeave?.(e) }}
      title={title}
    >
      {children}
    </button>
  )
}
