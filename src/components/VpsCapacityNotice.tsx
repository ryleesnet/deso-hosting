"use client";

import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";

export function VpsCapacityNotice({ className = "" }: { className?: string }) {
  return (
    <div
      role="status"
      className={`rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-sm leading-relaxed text-amber-100 ${className}`}
    >
      {NEW_VPS_CAPACITY_MESSAGE} Sign in to hold a plan at no charge. We will
      message you on DeSo when a machine is ready, and you pay only when you
      can finish creating the VPS.
    </div>
  );
}
