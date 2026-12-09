import type { ReactNode } from "react";
import "./tokens.css";
import "./components.css";

/** A wrapping row of controls. */
export function Toolbar({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="toolbar" {...(label ? { role: "toolbar", "aria-label": label } : {})}>
      {children}
    </div>
  );
}

/** A list entry: a title line and an optional detail line, as one button. */
export function RowButton({
  label,
  detail,
  onClick,
  disabled,
  current,
}: {
  label: string;
  detail?: string | undefined;
  onClick(): void;
  disabled?: boolean;
  current?: boolean;
}) {
  return (
    <button
      className="row"
      disabled={disabled}
      aria-current={current}
      title={detail ? `${label}\n${detail}` : label}
      onClick={onClick}
    >
      <strong>{label}</strong>
      {detail && <small>{detail}</small>}
    </button>
  );
}

/** A modal dialog over the window; Escape calls `onClose` when given. */
export function Dialog({
  label,
  children,
  onClose,
  wide,
  as = "section",
  onSubmit,
}: {
  label: string;
  children: ReactNode;
  onClose?: (() => void) | undefined;
  wide?: boolean;
  as?: "section" | "form";
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void;
}) {
  const Panel = as;
  return (
    <div
      className={wide ? "dialog wide" : "dialog"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && onClose) onClose();
      }}
    >
      <Panel
        className="panel"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        {...(as === "form" && onSubmit ? { onSubmit } : {})}
      >
        {children}
      </Panel>
    </div>
  );
}
