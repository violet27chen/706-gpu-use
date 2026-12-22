'use client'

import { useReducedMotion, type Transition } from 'motion/react'
import * as m from 'motion/react-m'

// Animate UI tokens applied to the console's React 18 components.
export const pressSpring = { type: 'spring', stiffness: 550, damping: 30, restSpeed: 10 } satisfies Transition
export const menuTransition = { duration: 0.22, ease: [0.215, 0.61, 0.355, 1] } satisfies Transition
export const fadeTransition = { duration: 0.2, ease: [0.23, 1, 0.32, 1] } satisfies Transition
export const menuScale = 0.9
export const pressScale = 0.97
const selectionSpring = { type: 'spring', stiffness: 300, damping: 30 } satisfies Transition

export function SelectionHighlight({ id, className }: { id: string; className: string }) {
  const reduced = useReducedMotion()
  return (
    <m.span
      aria-hidden="true"
      layoutId={reduced ? undefined : id}
      initial={false}
      transition={selectionSpring}
      className={`pointer-events-none absolute inset-0 ${className}`}
    />
  )
}
