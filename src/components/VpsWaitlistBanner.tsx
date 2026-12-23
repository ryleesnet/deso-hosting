"use client";

import { useAuth } from "@/contexts/AuthContext";
import { useVpsWaitlist } from "@/components/useVpsWaitlist";
import { VpsWaitlistNotice } from "@/components/VpsWaitlistNotice";

export function VpsWaitlistBanner() {
  const { user } = useAuth();
  const { view, busy, leave } = useVpsWaitlist();
  if (!user || !view?.entry) return null;
  return (
    <div className="border-b border-[var(--card-border)] bg-[var(--background)]">
      <div className="mx-auto max-w-7xl px-4 py-3 sm:px-6 lg:px-8">
        <VpsWaitlistNotice view={view} busy={busy} onLeave={() => void leave()} />
      </div>
    </div>
  );
}
