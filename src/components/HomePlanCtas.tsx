"use client";

import Link from "next/link";

export function HomePlanCtas() {
  return (
    <div className="mt-8 flex w-full max-w-md flex-col items-stretch gap-3 px-2 sm:mx-auto sm:mt-10 sm:max-w-none sm:flex-row sm:items-center sm:justify-center sm:gap-4 sm:px-0">
      <Link
        href="/services"
        className="inline-flex min-h-12 items-center justify-center rounded-xl bg-[var(--accent)] px-6 py-3 text-base font-semibold text-[var(--background)] transition hover:bg-[var(--accent-muted)] sm:px-8 sm:py-4 sm:text-lg"
      >
        View Plans
      </Link>
      <Link
        href="/dashboard"
        className="inline-flex min-h-12 items-center justify-center rounded-xl border border-[var(--card-border)] px-6 py-3 text-base font-semibold transition hover:bg-[var(--card)] sm:px-8 sm:py-4 sm:text-lg"
      >
        Dashboard
      </Link>
    </div>
  );
}
