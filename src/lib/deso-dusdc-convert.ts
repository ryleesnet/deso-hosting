/**
 * Convert newly received DESO payments into dUSDC in the hosting wallet.
 *
 * Runs after a DESO checkout or renewal is verified. Each payment tx is
 * converted at most once. Failures are logged and do not undo the order.
 */

import { getDb as getFirestoreDb } from "@/lib/db-store";
import { logApp } from "@/lib/app-log";
import { getPaymentSettings } from "@/lib/payment-settings";
import {
  getPaymentWalletDesoBalanceNanos,
  getPaymentWalletSigningStatus,
  swapDesoForDusdcFromPaymentWallet,
} from "@/lib/deso-payment-wallet";
import { normalizeOnchainTxId } from "@/lib/deso-onchain-payment";

const COL = "deso_dusdc_conversions";
/** Keep this much DESO in the wallet so later fees and DESO refunds can still send. */
const FEE_RESERVE_NANOS = 50_000_000;
/** Skip dust that would cost more in fees and slippage than it is worth. */
const MIN_CONVERT_NANOS = 1_000_000;

export type DesoDusdcConversionStatus =
  | "pending"
  | "completed"
  | "failed"
  | "skipped";

export type DesoDusdcConversionRecord = {
  id: string;
  paymentTxHash: string;
  amountNanos: number;
  convertedNanos: number;
  source: "order" | "renewal" | "renewal-batch";
  orderId?: string;
  status: DesoDusdcConversionStatus;
  swapTxHash?: string;
  soldDeso?: string;
  boughtDusdc?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
};

let convertChain: Promise<void> = Promise.resolve();

function enqueueConversion<T>(fn: () => Promise<T>): Promise<T> {
  const run = convertChain.then(fn, fn);
  convertChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function conversionDocId(paymentTxHash: string): string {
  return normalizeOnchainTxId(paymentTxHash).toLowerCase();
}

export async function listRecentDesoDusdcConversions(
  limit = 12
): Promise<DesoDusdcConversionRecord[]> {
  const snap = await getFirestoreDb().collection(COL).get();
  return snap.docs
    .map((d) => ({
      id: d.id,
      ...(d.data() as Omit<DesoDusdcConversionRecord, "id">),
    }))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, Math.max(1, limit));
}

export async function maybeConvertDesoPaymentToDusdc(params: {
  paymentTxHash: string;
  amountNanos: number;
  source: DesoDusdcConversionRecord["source"];
  orderId?: string;
}): Promise<void> {
  const settings = await getPaymentSettings();
  if (!settings.autoConvertDesoToDusdc) return;

  const paymentTxHash = conversionDocId(params.paymentTxHash);
  const amountNanos = Math.floor(params.amountNanos);
  if (!paymentTxHash || !(amountNanos > 0)) return;

  await enqueueConversion(() =>
    convertOne({
      paymentTxHash,
      amountNanos,
      source: params.source,
      orderId: params.orderId,
    })
  );
}

async function convertOne(params: {
  paymentTxHash: string;
  amountNanos: number;
  source: DesoDusdcConversionRecord["source"];
  orderId?: string;
}): Promise<void> {
  const ref = getFirestoreDb().collection(COL).doc(params.paymentTxHash);
  const now = new Date().toISOString();

  const claimed = await getFirestoreDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const data = snap.data() as DesoDusdcConversionRecord;
      if (data.status === "completed" || data.status === "skipped") {
        return "done";
      }
      if (data.status === "pending") {
        const started = Date.parse(data.updatedAt || data.createdAt);
        if (Number.isFinite(started) && Date.now() - started < 2 * 60 * 1000) {
          return "busy";
        }
      }
    }
    const pending: DesoDusdcConversionRecord = {
      id: params.paymentTxHash,
      paymentTxHash: params.paymentTxHash,
      amountNanos: params.amountNanos,
      convertedNanos: 0,
      source: params.source,
      ...(params.orderId ? { orderId: params.orderId } : {}),
      status: "pending",
      createdAt: snap.exists
        ? ((snap.data() as DesoDusdcConversionRecord).createdAt ?? now)
        : now,
      updatedAt: now,
    };
    tx.set(ref, pending);
    return "claimed";
  });

  if (claimed !== "claimed") return;

  const finish = async (
    patch: Partial<DesoDusdcConversionRecord>
  ): Promise<void> => {
    await ref.set(
      {
        ...patch,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  };

  const signing = await getPaymentWalletSigningStatus();
  if (!signing.canSign) {
    const error =
      signing.error ??
      "Payment wallet signing is not configured";
    await finish({ status: "failed", error });
    logApp("error", "Could not convert DESO payment to dUSDC", {
      category: "payment",
      details: { paymentTxHash: params.paymentTxHash, error },
      context: params.orderId ? { orderId: params.orderId } : undefined,
    });
    return;
  }

  try {
    const balance = await getPaymentWalletDesoBalanceNanos();
    const spendable = Math.max(0, balance - FEE_RESERVE_NANOS);
    const convertedNanos = Math.min(params.amountNanos, spendable);
    if (convertedNanos < MIN_CONVERT_NANOS) {
      await finish({
        status: "skipped",
        convertedNanos: 0,
        error:
          "Not enough DESO left after the fee reserve to convert this payment.",
      });
      logApp("warn", "Skipped DESO to dUSDC conversion", {
        category: "payment",
        details: {
          paymentTxHash: params.paymentTxHash,
          amountNanos: params.amountNanos,
          balance,
        },
        context: params.orderId ? { orderId: params.orderId } : undefined,
      });
      return;
    }

    let lastError = "Conversion failed";
    for (let attempt = 0; attempt < 3; attempt++) {
      const swapped = await swapDesoForDusdcFromPaymentWallet({
        amountNanos: convertedNanos,
      });
      if (swapped.ok) {
        await finish({
          status: "completed",
          convertedNanos,
          swapTxHash: swapped.txHashHex,
          soldDeso: swapped.soldDeso,
          boughtDusdc: swapped.boughtDusdc,
          error: "",
        });
        logApp("info", "Converted DESO payment to dUSDC", {
          category: "payment",
          details: {
            paymentTxHash: params.paymentTxHash,
            swapTxHash: swapped.txHashHex,
            convertedNanos,
            soldDeso: swapped.soldDeso,
            boughtDusdc: swapped.boughtDusdc,
          },
          context: params.orderId ? { orderId: params.orderId } : undefined,
        });
        return;
      }
      lastError = swapped.error;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    await finish({ status: "failed", convertedNanos, error: lastError });
    logApp("error", "Could not convert DESO payment to dUSDC", {
      category: "payment",
      details: { paymentTxHash: params.paymentTxHash, error: lastError },
      context: params.orderId ? { orderId: params.orderId } : undefined,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await finish({ status: "failed", error });
    logApp("error", "Could not convert DESO payment to dUSDC", {
      category: "payment",
      error,
      context: params.orderId ? { orderId: params.orderId } : undefined,
    });
  }
}
