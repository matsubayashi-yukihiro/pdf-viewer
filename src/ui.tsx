import { useEffect, useRef, type ReactNode } from "react"
import { X, type LucideIcon } from "lucide-react"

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
  useEffect(() => {
    const dlg = ref.current!
    dlg.showModal()
    return () => dlg.close()
  }, [])
  return (
    <dialog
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
export function Brand() {
  return (
    <div className="brand">
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <path fill="#ed5933" d="M2 6.5Q2 5 3.5 5.5L12 8.6Q14.4 9.5 14.4 12V29L3.8 25.2Q2 24.6 2 22.8Z" />
        <path fill="#ff9764" d="M17 9.5Q17 7 19 5.8L26 2V20.2Q26 21.4 24.6 22.2L17 27Z" />
        <path
          fill="#ed5933"
          d="M17 12Q17 9.6 19.8 8.6L28.8 5.4Q30.4 5 30.4 6.7V22.8Q30.4 24.5 28.6 25.1L17 29Z"
        />
        <path fill="#ffe2d5" d="M17 17L30.4 12.2V15.4L17 20.3Z" />
      </svg>
      <span>Folio</span>
    </div>
  )
}
