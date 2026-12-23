"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export const ADMIN_FIELD =
  "w-full rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)]";

export const ADMIN_FIELD_SM =
  "w-full rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-2 py-1.5 text-xs text-[var(--foreground)] placeholder:text-[var(--muted)]";

export const ADMIN_BTN =
  "inline-flex items-center justify-center rounded-lg border border-[var(--card-border)] px-3 py-1.5 text-sm hover:bg-[var(--card)] disabled:opacity-50";

export const ADMIN_BTN_PRIMARY =
  "inline-flex items-center justify-center rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50";

export function AdminPageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
        {description ? (
          <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-[var(--muted)]">
            {description}
          </p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function AdminAlert({
  children,
  onDismiss,
  tone = "error",
}: {
  children: ReactNode;
  onDismiss?: () => void;
  tone?: "error" | "success" | "warn";
}) {
  const cls =
    tone === "success"
      ? "border-green-500/40 bg-green-500/10 text-green-300"
      : tone === "warn"
        ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
        : "border-red-500/50 bg-red-500/10 text-red-400";
  return (
    <div className={`mt-4 rounded-xl border px-4 py-2.5 text-sm ${cls}`} role="alert">
      {children}
      {onDismiss ? (
        <button type="button" onClick={onDismiss} className="ml-2 underline">
          Dismiss
        </button>
      ) : null}
    </div>
  );
}

export function AdminRadioGroup<T extends string>({
  name,
  label,
  value,
  onChange,
  options,
}: {
  name: string;
  label?: string;
  value: T;
  onChange: (next: T) => void;
  options: { value: T; label: string; count?: number }[];
}) {
  return (
    <fieldset className="min-w-0">
      {label ? (
        <legend className="mb-1.5 text-xs font-medium text-[var(--muted)]">{label}</legend>
      ) : null}
      <div
        role="radiogroup"
        aria-label={label}
        className="flex flex-wrap gap-1 rounded-xl border border-[var(--card-border)] bg-[var(--background)]/50 p-1"
      >
        {options.map((opt) => {
          const selected = opt.value === value;
          return (
            <label
              key={opt.value === "" ? "__empty__" : opt.value}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                selected
                  ? "bg-[var(--accent)] text-[var(--background)]"
                  : "text-[var(--muted)] hover:bg-[var(--card)] hover:text-[var(--foreground)]"
              }`}
            >
              <input
                type="radio"
                name={name}
                value={opt.value}
                checked={selected}
                onChange={() => onChange(opt.value)}
                className="sr-only"
              />
              {opt.label}
              {typeof opt.count === "number" ? (
                <span
                  className={`tabular-nums ${
                    selected ? "text-[var(--background)]/80" : "text-[var(--muted)]"
                  }`}
                >
                  {opt.count}
                </span>
              ) : null}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function AdminSubnav<T extends string>({
  value,
  onChange,
  items,
}: {
  value: T;
  onChange: (next: T) => void;
  items: { id: T; label: string }[];
}) {
  return (
    <div
      role="tablist"
      className="mt-5 flex flex-wrap gap-1 rounded-xl border border-[var(--card-border)] bg-[var(--card)]/40 p-1"
    >
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(item.id)}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
              selected
                ? "bg-[var(--background)] text-[var(--foreground)] shadow-sm"
                : "text-[var(--muted)] hover:text-[var(--foreground)]"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export function AdminMenu({
  label = "Actions",
  children,
  align = "right",
}: {
  label?: string;
  children: ReactNode;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState({ top: 0, left: 0 });
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const close = useCallback(() => setOpen(false), []);

  const placeMenu = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setCoords({
      top: rect.bottom + 4,
      left: align === "right" ? rect.right : rect.left,
    });
  }, [align]);

  useEffect(() => {
    if (!open) return;
    placeMenu();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open, close, placeMenu]);

  return (
    <div className="relative inline-flex" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--card-border)] bg-[var(--card)]/50 px-2.5 py-1 text-xs font-medium hover:bg-[var(--card)]"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls={menuId}
        onClick={() => {
          if (!open) placeMenu();
          setOpen((v) => !v);
        }}
      >
        {label}
        <svg
          className={`h-3.5 w-3.5 text-[var(--muted)] transition-transform ${open ? "rotate-180" : ""}`}
          viewBox="0 0 20 20"
          fill="currentColor"
          aria-hidden
        >
          <path
            fillRule="evenodd"
            d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
            clipRule="evenodd"
          />
        </svg>
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              role="menu"
              className="fixed z-[80] min-w-[12.5rem] rounded-xl border border-[var(--card-border)] bg-[var(--background)] py-1 shadow-xl"
              style={{
                top: coords.top,
                left: coords.left,
                transform: align === "right" ? "translateX(-100%)" : undefined,
              }}
              onClick={close}
            >
              {children}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}

export function AdminMenuItem({
  children,
  onClick,
  disabled,
  tone = "default",
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  tone?: "default" | "danger" | "warn" | "accent";
}) {
  const toneCls =
    tone === "danger"
      ? "text-red-400 hover:bg-red-500/10"
      : tone === "warn"
        ? "text-amber-400 hover:bg-amber-500/10"
        : tone === "accent"
          ? "text-[var(--accent)] hover:bg-[var(--accent)]/10"
          : "text-[var(--foreground)] hover:bg-[var(--card)]";
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center px-3 py-2 text-left text-xs font-medium disabled:opacity-50 ${toneCls}`}
    >
      {children}
    </button>
  );
}

export function AdminStatusPill({
  status,
}: {
  status: string;
}) {
  const cls =
    status === "active" || status === "available"
      ? "border-green-500/30 bg-green-500/10 text-green-400"
      : status === "pending"
        ? "border-yellow-500/30 bg-yellow-500/10 text-yellow-400"
        : status === "provisioning"
          ? "border-orange-500/30 bg-orange-500/10 text-orange-400"
      : status === "suspended" || status === "reserved" || status === "held" || status === "checkout"
        ? "border-amber-500/30 bg-amber-500/10 text-amber-400"
            : status === "cancelled"
              ? "border-red-500/30 bg-red-500/10 text-red-400"
              : status === "assigned"
                ? "border-[var(--accent)]/30 bg-[var(--accent)]/10 text-[var(--accent)]"
                : "border-[var(--card-border)] bg-[var(--card)] text-[var(--muted)]";
  return (
    <span
      className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${cls}`}
    >
      {status}
    </span>
  );
}

export function AdminStatCard({
  label,
  value,
  hint,
  onClick,
  tone = "default",
}: {
  label: string;
  value: string | number;
  hint?: string;
  onClick?: () => void;
  tone?: "default" | "warn" | "accent" | "danger";
}) {
  const valueCls =
    tone === "warn"
      ? "text-amber-400"
      : tone === "danger"
        ? "text-red-400"
        : tone === "accent"
          ? "text-[var(--accent)]"
          : "text-[var(--foreground)]";
  const inner = (
    <>
      <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">{label}</p>
      <p className={`mt-2 text-2xl font-semibold tabular-nums ${valueCls}`}>{value}</p>
      {hint ? <p className="mt-1 text-xs text-[var(--muted)]">{hint}</p> : null}
    </>
  );
  const cls =
    "rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/60 p-4 text-left transition";
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={`${cls} hover:border-[var(--accent)]/40 hover:bg-[var(--card)]`}>
        {inner}
      </button>
    );
  }
  return <div className={cls}>{inner}</div>;
}
