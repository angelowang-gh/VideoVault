import { useEffect, useState } from 'react'

// Touch-primary detection for the whole app: devices where hover never
// happens (phones, tablets) need hover-revealed controls made persistent,
// since there is no pointer to reveal them. "(hover: none) and (pointer:
// coarse)" is the standard signal; touch-screen laptops (fine pointer +
// hover) intentionally keep the desktop behavior.
let query: MediaQueryList | null = null
function touchQuery(): MediaQueryList {
  if (!query) query = window.matchMedia('(hover: none) and (pointer: coarse)')
  return query
}

export function useIsTouchDevice(): boolean {
  const [isTouch, setIsTouch] = useState(() => touchQuery().matches)
  useEffect(() => {
    const mq = touchQuery()
    const onChange = (event: MediaQueryListEvent) => setIsTouch(event.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return isTouch
}
