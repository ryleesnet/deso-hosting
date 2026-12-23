"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { AdminAlert, AdminPageHeader } from "@/components/AdminUi";

type ConversionRow = {
  id: string;
  paymentTxHash: string;
  amountNanos: number;
  convertedNanos: number;
  status: string;
  swapTxHash?: string;
  soldDeso?: string;
  boughtDusdc?: string;
  error?: string;
  updatedAt: string;
  source?: string;
};

type PaymentSettingsState = {
  autoConvertDesoToDusdc?: boolean;
  updatedAt?: string;
  paymentPublicKey?: string;
  canSign?: boolean;
  signingError?: string | null;
  signingMode?: "owner" | "derived";
  derivedPublicKey?: string | null;
  desoBalanceNanos?: number | null;
  balanceError?: string | null;
  conversions?: ConversionRow[];
  error?: string;
};

function formatDesoFromNanos(nanos: number | null | undefined): string {
  if (typeof nanos !== "number" || !Number.isFinite(nanos)) return "—";
  return `${(nanos / 1e9).toFixed(4).replace(/\.?0+$/, "")} DESO`;
}

function shortHash(hash?: string): string {
  const t = hash?.trim() || "";
  if (t.length <= 16) return t || "—";
  return `${t.slice(0, 10)}…${t.slice(-6)}`;
}

export function AdminPaymentSettingsPanel() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [state, setState] = useState<PaymentSettingsState | null>(null);

  const apply = useCallback((data: PaymentSettingsState) => {
    setState(data);
    setEnabled(data.autoConvertDesoToDusdc === true);
    setSavedAt(data.updatedAt ?? null);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    const res = await apiFetch("/api/admin/payment-settings");
    const data = (await res.json().catch(() => ({}))) as PaymentSettingsState;
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    apply(data);
  }, [apply]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void load()
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [load]);

  async function save(next: boolean) {
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch("/api/admin/payment-settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoConvertDesoToDusdc: next }),
      });
      const data = (await res.json().catch(() => ({}))) as PaymentSettingsState;
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      apply(data);
    } catch (e) {
      setEnabled(!next);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <AdminPageHeader
        title="Payments"
        description="Choose whether new DeSo payments stay as DESO or are sold for dUSDC in the hosting wallet."
      />
      {error ? <AdminAlert onDismiss={() => setError(null)}>{error}</AdminAlert> : null}
      <section className="mt-6 rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/50 p-5">
        {loading ? (
          <p className="text-sm text-[var(--muted)]">Loading payment settings…</p>
        ) : (
          <div className="space-y-4">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={enabled}
                disabled={saving}
                onChange={(e) => {
                  const next = e.target.checked;
                  setEnabled(next);
                  void save(next);
                }}
              />
              <span>
                <span className="block text-sm font-semibold">
                  Convert new DeSo payments to dUSDC
                </span>
                <span className="mt-1 block text-sm leading-relaxed text-[var(--muted)]">
                  When this is on, each newly verified DESO checkout or renewal is
                  sold for dUSDC on the DeSo market. The dUSDC stays in the hosting
                  payment wallet. Existing DESO already in the wallet is left as-is.
                </span>
              </span>
            </label>

            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-[var(--muted)]">Payment wallet</dt>
                <dd className="mt-1 break-all font-mono text-xs">
                  {state?.paymentPublicKey || "Not configured"}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-[var(--muted)]">Wallet DESO balance</dt>
                <dd className="mt-1">
                  {state?.balanceError
                    ? state.balanceError
                    : formatDesoFromNanos(state?.desoBalanceNanos)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-[var(--muted)]">Automatic signing</dt>
                <dd className="mt-1">
                  {state?.canSign
                    ? state.signingMode === "derived"
                      ? `Ready — signing with derived key ${state.derivedPublicKey}.`
                      : "Ready — DESO_PAYMENT_SEED_HEX matches the payment wallet."
                    : state?.signingError ||
                      "DESO_PAYMENT_SEED_HEX is required to convert payments."}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-[var(--muted)]">Last saved</dt>
                <dd className="mt-1">{savedAt ? new Date(savedAt).toLocaleString() : "Never"}</dd>
              </div>
            </dl>

            {enabled && !state?.canSign ? (
              <AdminAlert tone="warn">
                Conversion is on, but the server cannot sign wallet transactions
                until DESO_PAYMENT_SEED_HEX is the owner seed or a spending
                derived seed authorized on the payment wallet.
              </AdminAlert>
            ) : null}
          </div>
        )}
      </section>

      <section className="mt-6 rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/50 p-5">
        <h3 className="text-sm font-semibold">Recent conversions</h3>
        <p className="mt-1 text-xs text-[var(--muted)]">
          Each incoming DESO payment is converted once. Failed conversions stay
          in DESO and are listed here.
        </p>
        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="text-[var(--muted)]">
              <tr>
                <th className="px-2 py-1.5 font-medium">Payment</th>
                <th className="px-2 py-1.5 font-medium">Sold</th>
                <th className="px-2 py-1.5 font-medium">Received</th>
                <th className="px-2 py-1.5 font-medium">Status</th>
                <th className="px-2 py-1.5 font-medium">Swap</th>
              </tr>
            </thead>
            <tbody>
              {(state?.conversions ?? []).length === 0 ? (
                <tr>
                  <td className="px-2 py-3 text-[var(--muted)]" colSpan={5}>
                    No conversions yet.
                  </td>
                </tr>
              ) : (
                (state?.conversions ?? []).map((row) => (
                  <tr key={row.id} className="border-t border-[var(--card-border)]">
                    <td className="px-2 py-2 font-mono">{shortHash(row.paymentTxHash)}</td>
                    <td className="px-2 py-2">
                      {row.soldDeso
                        ? `${row.soldDeso} DESO`
                        : formatDesoFromNanos(row.convertedNanos || row.amountNanos)}
                    </td>
                    <td className="px-2 py-2">
                      {row.boughtDusdc ? `${row.boughtDusdc} dUSDC` : "—"}
                    </td>
                    <td className="px-2 py-2">
                      {row.status}
                      {row.error ? (
                        <span className="mt-0.5 block text-[var(--muted)]">{row.error}</span>
                      ) : null}
                    </td>
                    <td className="px-2 py-2 font-mono">{shortHash(row.swapTxHash)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
