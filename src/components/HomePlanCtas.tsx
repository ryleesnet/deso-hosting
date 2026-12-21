"use client";

import Link from "next/link";
import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";
import { useVpsCreationEnabled } from "@/components/useVpsCreationEnabled";
import { VpsCapacityNotice } from "@/components/VpsCapacityNotice";

export function HomePlanCtas() {
  const { creationEnabled } = useVpsCreationEnabled();

  return (
    <div className="mt-8 flex w-full flex-col items-center">
      <div className="flex w-full max-w-md flex-col items-stretch gap-3 px-2 sm:max-w-none sm:flex-row sm:items-center sm:justify-center sm:gap-4 sm:px-0">
        {creationEnabled ? (
          <Link
            href="/services"
            className="inline-flex min-h-12 items-center justify-center rounded-xl bg-[var(--accent)] px-6 py-3 text-base font-semibold text-[var(--background)] transition hover:bg-[var(--accent-muted)] sm:px-8 sm:py-4 sm:text-lg"
          >
            View Plans
          </Link>
        ) : (
          <span
            aria-disabled="true"
            title={NEW_VPS_CAPACITY_MESSAGE}
            className="inline-flex min-h-12 cursor-not-allowed items-center justify-center rounded-xl bg-[var(--accent)]/40 px-6 py-3 text-base font-semibold text-[var(--background)]/70 sm:px-8 sm:py-4 sm:text-lg"
          >
            View Plans
          </span>
        )}
        <Link
          href="/dashboard"
          className="inline-flex min-h-12 items-center justify-center rounded-xl border border-[var(--card-border)] px-6 py-3 text-base font-semibold transition hover:bg-[var(--card)] sm:px-8 sm:py-4 sm:text-lg"
        >
          Dashboard
        </Link>
      </div>
      {!creationEnabled ? (
        <VpsCapacityNotice className="mt-5 max-w-2xl text-left" />
      ) : null}
    </div>
  );
}
