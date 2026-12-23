"use client";

import Link from "next/link";
import type { VpsWaitlistView } from "@/components/useVpsWaitlist";

export function VpsWaitlistNotice({
  view,
  busy,
  onLeave,
  className = "",
}: {
  view: VpsWaitlistView | null;
  busy?: boolean;
  onLeave?: () => void;
  className?: string;
}) {
  const entry = view?.entry;
  if (!entry) return null;

  const plan = view.serviceName?.trim() || "VPS";
  const ready = entry.status === "ready";

  return (
    <div
      role="status"
      className={`rounded-2xl border px-4 py-3 text-sm leading-relaxed ${
        ready
          ? "border-green-500/35 bg-green-500/10 text-green-100"
          : "border-sky-500/35 bg-sky-500/10 text-sky-100"
      } ${className}`}
    >
      {ready ? (
        <p>
          Your {plan} hold is ready. Continue to checkout to create and pay for
          the VPS. You are not charged until you complete payment.
        </p>
      ) : (
        <p>
          You are holding a {plan}
          {view.queuePosition ? ` · position ${view.queuePosition} in line` : ""}.
          We will message you on DeSo when a machine is ready. You are not
          charged while you wait.
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {ready && view.continuePath ? (
          <Link
            href={view.continuePath}
            className="inline-flex rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--background)] hover:bg-[var(--accent-muted)]"
          >
            Continue to checkout
          </Link>
        ) : null}
        {onLeave ? (
          <button
            type="button"
            disabled={busy}
            onClick={onLeave}
            className="rounded-lg border border-[var(--card-border)] px-3 py-1.5 text-xs hover:bg-[var(--card)] disabled:opacity-50"
          >
            Leave hold
          </button>
        ) : null}
      </div>
    </div>
  );
}
