"use client";

import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";

export function VpsCapacityNotice({ className = "" }: { className?: string }) {
  return (
    <div
      role="status"
      className={`rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-sm leading-relaxed text-amber-100 ${className}`}
    >
      {NEW_VPS_CAPACITY_MESSAGE}
    </div>
  );
}
