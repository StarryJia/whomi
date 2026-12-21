import { useLayoutEffect, useRef } from 'react'

// Only move the list, never the page behind it or the user's keyboard focus.
export function useRevealSelection(selector: string, active: string | number | undefined) {
  const viewport = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = viewport.current
    if (!list || active === undefined) return
    const reveal = () => {
      const bounds = list.getBoundingClientRect()
      const item = list.querySelector(selector)?.getBoundingClientRect()
      if (!bounds.height || !item?.height) return
      if (item.top < bounds.top) list.scrollTop += Math.floor(item.top - bounds.top)
      else if (item.bottom > bounds.bottom) list.scrollTop += Math.ceil(item.bottom - bounds.bottom)
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [selector, active])
  return viewport
}
