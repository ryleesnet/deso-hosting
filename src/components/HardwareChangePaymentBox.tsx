"use client";

import { useState } from "react";
import { payWithDeSo, payWithDUSDC } from "@/lib/deso";
import { getDesoPaymentRecipientPublicKey } from "@/lib/payment-public-key";
import type { PaymentToken } from "@/lib/deso-tokens";

export type HardwareChangeQuoteView = {
  dueUsdCents: number;
  dueUsdFormatted: string;
  amountNanos: number;
  desoFormatted: string;
  dusdcFormatted: string;
  remainingDays: number;
  paymentRequired: boolean;
  alreadyPaid: boolean;
  paypalOrder: boolean;
  currentMonthlyUsdCents?: number;
  nextMonthlyUsdCents?: number;
};

function formatUsdCents(cents: number): string {
  return (cents / 100).toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function HardwareChangePaymentBox(props: {
  quote: HardwareChangeQuoteView | null;
  loading: boolean;
  disabled?: boolean;
  memo: string;
  onPaid: (payment: { txHash: string; paymentToken: "DESO" | "DUSDC" }) => Promise<void>;
  onSkipPay: () => Promise<void>;
}) {
  const { quote, loading, disabled, memo, onPaid, onSkipPay } = props;
  const payee = getDesoPaymentRecipientPublicKey();
  const [paymentToken, setPaymentToken] = useState<PaymentToken>("DESO");
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handlePay() {
    if (!quote) return;
    setError(null);
    if (!quote.paymentRequired) {
      setPaying(true);
      try {
        await onSkipPay();
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not start the change");
      } finally {
        setPaying(false);
      }
      return;
    }
    if (!payee) {
      setError("Payment is not configured.");
      return;
    }
    setPaying(true);
    try {
      const paymentResult =
        paymentToken === "DUSDC"
          ? await payWithDUSDC(payee, quote.dueUsdCents, memo)
          : await payWithDeSo(payee, quote.amountNanos, memo);
      const txHash =
        (
          paymentResult as {
            submittedTransactionResponse?: { TxnHashHex?: string };
          }
        )?.submittedTransactionResponse?.TxnHashHex;
      if (!txHash) {
        throw new Error("No transaction hash returned from wallet");
      }
      await onPaid({
        txHash,
        paymentToken: paymentToken === "DUSDC" ? "DUSDC" : "DESO",
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Payment failed");
    } finally {
      setPaying(false);
    }
  }

  if (loading) {
    return <p className="text-sm text-[var(--muted)]">Loading upgrade quote…</p>;
  }
  if (!quote) return null;

  const busy = disabled || paying;

  return (
    <div className="space-y-3">
      {quote.alreadyPaid ? (
        <p className="text-sm text-[var(--muted)]">
          This upgrade is already paid. Confirm to apply the hardware change.
        </p>
      ) : quote.paymentRequired ? (
        <>
          <p className="text-sm text-[var(--muted)] leading-relaxed">
            Pay the prorated difference for the rest of this billing cycle
            {quote.remainingDays > 0
              ? ` (${quote.remainingDays} day${quote.remainingDays === 1 ? "" : "s"} left)`
              : ""}
            . The next renewal uses the new monthly total.
          </p>
          <dl className="space-y-1 text-sm">
            {quote.currentMonthlyUsdCents != null &&
            quote.nextMonthlyUsdCents != null ? (
              <>
                <div className="flex justify-between gap-4">
                  <dt className="text-[var(--muted)]">Current monthly</dt>
                  <dd>{formatUsdCents(quote.currentMonthlyUsdCents)}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-[var(--muted)]">New monthly</dt>
                  <dd>{formatUsdCents(quote.nextMonthlyUsdCents)}</dd>
                </div>
              </>
            ) : null}
            <div className="flex justify-between gap-4">
              <dt className="text-[var(--muted)]">Due now</dt>
              <dd className="font-medium text-[var(--accent)]">
                {quote.dueUsdFormatted}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-[var(--muted)]">
                {paymentToken === "DUSDC" ? "dUSDC" : "DESO"}
              </dt>
              <dd className="tabular-nums text-[var(--accent)]">
                {paymentToken === "DUSDC"
                  ? quote.dusdcFormatted
                  : `${quote.desoFormatted} DESO`}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Payment token">
            {(
              [
                { id: "DESO" as const, label: "DESO" },
                { id: "DUSDC" as const, label: "dUSDC" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={paymentToken === opt.id}
                disabled={busy}
                onClick={() => setPaymentToken(opt.id)}
                className={
                  paymentToken === opt.id
                    ? "rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--background)]"
                    : "rounded-lg border border-[var(--card-border)] bg-[var(--background)]/30 px-3 py-1.5 text-sm hover:bg-[var(--card)] disabled:opacity-50"
                }
              >
                {opt.label}
              </button>
            ))}
          </div>
          {quote.paypalOrder ? (
            <p className="text-xs text-[var(--muted)] leading-relaxed">
              This VPS renews through PayPal. Pay the prorated upgrade with DeSo
              or dUSDC, then re-approve PayPal from Renew so the next cycle
              charges the new monthly total.
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-[var(--muted)]">
          No extra charge is due now. The next renewal uses the new monthly total.
        </p>
      )}
      {error ? (
        <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        disabled={busy}
        onClick={() => void handlePay()}
        className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50"
      >
        {paying
          ? "Processing…"
          : quote.paymentRequired
            ? paymentToken === "DUSDC"
              ? "Pay with dUSDC & apply"
              : "Pay with DeSo & apply"
            : "Confirm"}
      </button>
    </div>
  );
}
