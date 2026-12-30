// The parts of a form.
import { cloneElement, isValidElement, useId, type ReactNode } from "react";
import { Icon } from "./icons.tsx";

// One control with its label, its help line and its error. The control is the child. The help and the error are
// tied to the control, so they stay out of its name and are still read with it.
export function Field({ label, help, error, children }: { label: string; help?: ReactNode; error?: string | null; children: ReactNode }): ReactNode {
  const id = useId();
  const notes = [help ? `${id}help` : "", error ? `${id}error` : ""].filter(Boolean).join(" ");
  const control =
    notes && isValidElement<Record<string, unknown>>(children)
      ? cloneElement(children, { "aria-describedby": notes, "aria-invalid": error ? true : undefined })
      : children;
  return (
    <div className="field">
      <label>
        <span className="label">{label}</span>
        {control}
      </label>
      {help ? (
        <div className="help" id={`${id}help`}>
          {help}
        </div>
      ) : null}
      {error ? (
        <div className="field-error" id={`${id}error`} role="alert">
          <Icon name="fail" size={13} />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );
}

export function Switch({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange(checked: boolean): void; disabled?: boolean }): ReactNode {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
    </label>
  );
}
