import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type HTMLAttributes,
} from "react"

// A cached reader stays mounted. Notify other sidebars in this window,
// where writes to localStorage don't fire a native storage event.
const widths = new EventTarget()
function subscribe(notify: () => void) {
  widths.addEventListener("change", notify)
  return () => widths.removeEventListener("change", notify)
}

type Props = HTMLAttributes<HTMLElement> & {
  as: "nav" | "aside"
  label: string
  gripId?: string
} & (
    | { storageKey: string; width?: never; save?: never }
    | { storageKey?: never; width?: number; save: (width?: number) => void }
  )

// Both workspaces have a navigation pane, a flexible center and a chat pane.
// Use the rendered sizes so dragging starts at the grip even after a window resize.
export function Sidebar({
  as: Panel,
  label,
  gripId,
  storageKey,
  width,
  save,
  children,
  ...props
}: Props) {
  const pane = useRef<HTMLElement>(null)
  const start = useRef({ x: 0, width: 0 })
  const stored = useSyncExternalStore(subscribe, () => {
    const n = storageKey && Number(localStorage.getItem(storageKey))
    return n && Number.isFinite(n) && n > 0 ? n : undefined
  })
  const [drag, setDrag] = useState<number>()
  const [limits, setLimits] = useState({ min: 0, max: 0, now: 0 })
  const size = drag ?? width ?? stored
  const direction = Panel === "nav" ? 1 : -1
  const clamp = (value: number) => Math.max(limits.min, Math.min(limits.max, value))
  const dragWidth = (x: number) => clamp(start.current.width + (x - start.current.x) * direction)
  useLayoutEffect(() => {
    const el = pane.current!
    const center = el.parentElement!.querySelector<HTMLElement>(
      ":scope > .catalog, :scope > .reader",
    )!
    const observer = new ResizeObserver(() => {
      if (!el.offsetWidth) return
      const css = getComputedStyle(el)
      const available =
        css.position === "absolute"
          ? el.parentElement!.clientWidth - 40
          : el.offsetWidth + center.offsetWidth - parseFloat(getComputedStyle(center).minWidth)
      setLimits({
        min: parseFloat(css.minWidth),
        max: Math.min(parseFloat(css.maxWidth), available),
        now: el.offsetWidth,
      })
    })
    observer.observe(el)
    observer.observe(center)
    return () => observer.disconnect()
  }, [])

  function commit(next?: number) {
    if (save) return save(next)
    if (next === undefined) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, String(next))
    widths.dispatchEvent(new Event("change"))
  }

  return (
    <Panel
      {...props}
      ref={pane}
      style={size ? ({ "--sidebar-width": size + "px" } as CSSProperties) : undefined}
    >
      <div
        id={gripId}
        className="sidebar-grip"
        role="separator"
        aria-label={label}
        aria-orientation="vertical"
        aria-valuemin={limits.min}
        aria-valuemax={limits.max}
        aria-valuenow={limits.now}
        aria-valuetext={limits.now + " px"}
        title={label + "をドラッグで変更、ダブルクリックで初期幅に戻す"}
        tabIndex={0}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary) return
          e.preventDefault()
          start.current = { x: e.clientX, width: pane.current!.getBoundingClientRect().width }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
          setDrag(dragWidth(e.clientX))
        }}
        onPointerUp={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId) && e.clientX !== start.current.x)
            commit(dragWidth(e.clientX))
        }}
        onLostPointerCapture={() => setDrag(undefined)}
        onDoubleClick={() => commit()}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
          e.preventDefault()
          commit(clamp(limits.now + (e.key === "ArrowRight" ? 24 : -24) * direction))
        }}
      />
      {children}
    </Panel>
  )
}
