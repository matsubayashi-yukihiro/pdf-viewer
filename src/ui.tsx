import { useLayoutEffect, useRef, type ReactNode } from "react"
import { X, type LucideIcon } from "lucide-react"

export { name as appName } from "../package.json"

export function Icon({
  name: Symbol,
  title,
  action,
  disabled = false,
  id,
}: {
  name: LucideIcon
  title: string
  action: () => void
  disabled?: boolean
  id?: string
}) {
  return (
    <button
      type="button"
      id={id}
      title={title}
      aria-label={title}
      className="icon"
      onClick={action}
      disabled={disabled}
    >
      <Symbol />
    </button>
  )
}
export function Modal({
  title,
  children,
  close,
  wide = false,
}: {
  title: string
  children: ReactNode
  close: () => void
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dlg = ref.current!
    dlg.showModal()
    return () => dlg.close()
  }, [])
  return (
    <dialog
      aria-label={title}
      className={wide ? "wide" : ""}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <div>
        <div className="dialoghead">
          {title}
          <Icon name={X} title="閉じる" action={close} />
        </div>
        {children}
      </div>
    </dialog>
  )
}
