/**
 * Quotes and on-chain payment checks for mid-cycle plan upgrades and extra-disk adds.
 * Downgrades and disk removals stay unpaid; the next renewal uses the lower monthly total.
 */

import { FieldValue, getDb } from "@/lib/db-store";
import {
  claimOrderPaymentTx,
  getOrder,
  getService,
  getSubscriptionByOrder,
  releaseOrderPaymentClaim,
  updateOrder,
  type Order,
  type Subscription,
  type VPSService,
} from "@/lib/db";
import {
  paypalSurchargeCents,
  paypalSurchargeConfig,
} from "@/lib/paypal-surcharge";
import { extraDisksAddonUsdCents } from "@/lib/extra-disk-pricing";
import {
  isAllowedExtraDiskTierGb,
  provisioningExtraDiskLimits,
} from "@/lib/extra-disks";
import { lookupOnchainPaymentWithRetry } from "@/lib/deso-onchain-payment";
import { getDesoPaymentRecipientPublicKey } from "@/lib/payment-public-key";
import {
  formatDusdcAmount,
  parsePaymentToken,
  usdCentsToDusdcHex,
  type PaymentToken,
} from "@/lib/deso-tokens";
import { getUsdPerDeso } from "@/lib/deso-usd-rate";
import {
  formatDesoFromNanos,
  formatUsdCents,
  usdCentsToNanos,
} from "@/lib/pricing";
import { monthlyTotalUsdCentsForOrder } from "@/lib/service-pricing";

const MS_PER_DAY = 1000 * 60 * 60 * 24;
const DEFAULT_PERIOD_MS = 30 * MS_PER_DAY;

export type HardwareChangeAction = "plan" | "disk_add" | "disk_remove";

export type PendingHardwareChange = {
  kind: "plan" | "disk_add";
  targetServiceId?: string;
  sizeGb?: number;
  txHash: string;
  paidUsdCents: number;
  paymentToken: "DESO" | "DUSDC";
  paidAt: string;
};

export type HardwareChangePaymentRecord = {
  txHash: string;
  paidAt: string;
  usdCents: number;
  paymentToken: "DESO" | "DUSDC";
  kind: "plan" | "disk_add";
};

export type HardwareChangeQuote = {
  orderId: string;
  action: HardwareChangeAction;
  currentMonthlyUsdCents: number;
  nextMonthlyUsdCents: number;
  monthlyDeltaUsdCents: number;
  dueUsdCents: number;
  dueUsdFormatted: string;
  amountNanos: number;
  desoFormatted: string;
  dusdcFormatted: string;
  dusdcAmountHex: string;
  remainingMs: number;
  remainingDays: number;
  periodMs: number;
  paymentRequired: boolean;
  alreadyPaid: boolean;
  usdPerDeso: number;
  rateSource: string;
  paypalOrder: boolean;
  currentServiceName: string;
  nextServiceName?: string;
  sizeGb?: number;
};

function remainingCycle(
  subscription: Subscription | undefined,
  nowMs: number
): { remainingMs: number; periodMs: number } {
  if (!subscription) {
    return { remainingMs: DEFAULT_PERIOD_MS, periodMs: DEFAULT_PERIOD_MS };
  }
  const next = new Date(subscription.nextPaymentAt).getTime();
  const last = new Date(subscription.lastPaymentAt).getTime();
  const periodMs =
    Number.isFinite(next) && Number.isFinite(last) && next > last
      ? next - last
      : DEFAULT_PERIOD_MS;
  if (!Number.isFinite(next)) {
    return { remainingMs: periodMs, periodMs };
  }
  return { remainingMs: Math.max(0, next - nowMs), periodMs };
}

export function proratedUpgradeUsdCents(
  monthlyDeltaUsdCents: number,
  remainingMs: number,
  periodMs: number
): number {
  const delta = Math.max(0, Math.round(monthlyDeltaUsdCents));
  if (delta <= 0) return 0;
  if (!(remainingMs > 0) || !(periodMs > 0)) return delta;
  const fraction = Math.min(1, remainingMs / periodMs);
  return Math.max(1, Math.ceil(delta * fraction));
}

export function pendingMatchesPlan(
  pending: PendingHardwareChange | null | undefined,
  targetServiceId: string
): boolean {
  return (
    !!pending &&
    pending.kind === "plan" &&
    pending.targetServiceId === targetServiceId &&
    !!pending.txHash
  );
}

export function pendingMatchesDiskAdd(
  pending: PendingHardwareChange | null | undefined,
  sizeGb: number
): boolean {
  return (
    !!pending &&
    pending.kind === "disk_add" &&
    pending.sizeGb === sizeGb &&
    !!pending.txHash
  );
}

async function loadOwnedActiveOrder(
  orderId: string,
  publicKey: string,
  isAdmin: boolean
): Promise<
  | { ok: true; order: Order; service: VPSService }
  | { ok: false; status: number; error: string }
> {
  const order = await getOrder(orderId);
  if (!order) return { ok: false, status: 404, error: "Order not found" };
  if (order.userId !== publicKey && !isAdmin) {
    return { ok: false, status: 403, error: "Unauthorized" };
  }
  if (order.status !== "active") {
    return {
      ok: false,
      status: 400,
      error: "Hardware changes are only allowed for an active VPS.",
    };
  }
  const service = await getService(order.serviceId);
  if (!service) {
    return { ok: false, status: 404, error: "Service not found" };
  }
  return { ok: true, order, service };
}

export async function buildHardwareChangeQuote(params: {
  orderId: string;
  publicKey: string;
  isAdmin: boolean;
  action: HardwareChangeAction;
  targetServiceId?: string;
  sizeGb?: number;
  diskIndex?: number;
}): Promise<
  | { ok: true; quote: HardwareChangeQuote }
  | { ok: false; status: number; error: string }
> {
  const loaded = await loadOwnedActiveOrder(
    params.orderId,
    params.publicKey,
    params.isAdmin
  );
  if (!loaded.ok) return loaded;
  const { order, service } = loaded;
  const rate = await getUsdPerDeso();
  const extras = order.extraDisksGb ?? [];
  const currentMonthlyUsdCents = monthlyTotalUsdCentsForOrder(
    service,
    rate.usdPerDeso,
    extras
  );

  let nextMonthlyUsdCents = currentMonthlyUsdCents;
  let nextServiceName: string | undefined;
  let sizeGb: number | undefined;

  if (params.action === "plan") {
    const targetServiceId = params.targetServiceId?.trim() ?? "";
    if (!targetServiceId) {
      return { ok: false, status: 400, error: "targetServiceId is required" };
    }
    const target = await getService(targetServiceId);
    if (!target?.active) {
      return {
        ok: false,
        status: 400,
        error: "That plan does not exist or is not orderable.",
      };
    }
    if (target.testing && !params.isAdmin) {
      return { ok: false, status: 404, error: "Service not found" };
    }
    if (target.id === order.serviceId) {
      return { ok: false, status: 400, error: "Already on this plan." };
    }
    nextMonthlyUsdCents = monthlyTotalUsdCentsForOrder(
      target,
      rate.usdPerDeso,
      extras
    );
    nextServiceName = target.name;
  } else if (params.action === "disk_add") {
    const gb = Math.floor(Number(params.sizeGb));
    if (!Number.isFinite(gb) || !isAllowedExtraDiskTierGb(gb)) {
      return {
        ok: false,
        status: 400,
        error:
          "sizeGb must be one of the allowed tiers: 100 GB, 200 GB, 500 GB, 1 TB, or 2 TB.",
      };
    }
    const { maxCount } = provisioningExtraDiskLimits();
    if (extras.length >= maxCount) {
      return {
        ok: false,
        status: 400,
        error: `At most ${maxCount} extra data disks.`,
      };
    }
    sizeGb = gb;
    nextMonthlyUsdCents =
      currentMonthlyUsdCents + extraDisksAddonUsdCents([gb]);
  } else {
    const idx = params.diskIndex;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) {
      return {
        ok: false,
        status: 400,
        error: "diskIndex (integer) is required when action is disk_remove",
      };
    }
    if (idx >= extras.length) {
      return { ok: false, status: 400, error: "Invalid extra disk index." };
    }
    const nextExtras = extras.filter((_, i) => i !== idx);
    nextMonthlyUsdCents = monthlyTotalUsdCentsForOrder(
      service,
      rate.usdPerDeso,
      nextExtras
    );
  }

  const subscription = await getSubscriptionByOrder(order.id);
  const { remainingMs, periodMs } = remainingCycle(subscription, Date.now());
  const monthlyDeltaUsdCents = nextMonthlyUsdCents - currentMonthlyUsdCents;
  const dueUsdCents = proratedUpgradeUsdCents(
    monthlyDeltaUsdCents,
    remainingMs,
    periodMs
  );
  const alreadyPaid =
    params.action === "plan"
      ? pendingMatchesPlan(order.pendingHardwareChange, params.targetServiceId ?? "")
      : params.action === "disk_add"
        ? pendingMatchesDiskAdd(order.pendingHardwareChange, sizeGb ?? -1)
        : false;
  const amountNanos = usdCentsToNanos(dueUsdCents, rate.usdPerDeso);

  return {
    ok: true,
    quote: {
      orderId: order.id,
      action: params.action,
      currentMonthlyUsdCents,
      nextMonthlyUsdCents,
      monthlyDeltaUsdCents,
      dueUsdCents,
      dueUsdFormatted: formatUsdCents(dueUsdCents),
      amountNanos,
      desoFormatted: formatDesoFromNanos(amountNanos),
      dusdcFormatted: formatDusdcAmount(dueUsdCents),
      dusdcAmountHex: usdCentsToDusdcHex(dueUsdCents),
      remainingMs,
      remainingDays: Math.max(0, Math.ceil(remainingMs / MS_PER_DAY)),
      periodMs,
      paymentRequired: dueUsdCents > 0 && !alreadyPaid,
      alreadyPaid,
      usdPerDeso: rate.usdPerDeso,
      rateSource: rate.source,
      paypalOrder:
        order.paymentProvider === "paypal" || order.paymentToken === "PAYPAL",
      currentServiceName: service.name,
      nextServiceName,
      sizeGb,
    },
  };
}

export async function collectHardwareChangePayment(params: {
  order: Order;
  publicKey: string;
  isAdmin: boolean;
  dueUsdCents: number;
  dueNanos: number;
  txHashRaw: unknown;
  paymentTokenRaw: unknown;
  pendingMatches: boolean;
}): Promise<
  | {
      ok: true;
      skipped: boolean;
      payment?: {
        txHash: string;
        paymentToken: "DESO" | "DUSDC";
        desoPaymentNanos: number;
      };
    }
  | { ok: false; status: number; error: string; releaseHash?: string }
> {
  if (params.pendingMatches) {
    return { ok: true, skipped: true };
  }
  if (params.dueUsdCents <= 0) {
    return { ok: true, skipped: true };
  }
  if (params.isAdmin && params.order.userId !== params.publicKey) {
    return { ok: true, skipped: true };
  }

  const txHash =
    typeof params.txHashRaw === "string" ? params.txHashRaw.trim() : "";
  if (!txHash) {
    return {
      ok: false,
      status: 400,
      error:
        "Pay the prorated upgrade before this hardware change. txHash is required.",
    };
  }

  const paymentToken: PaymentToken =
    parsePaymentToken(params.paymentTokenRaw) === "DUSDC" ? "DUSDC" : "DESO";
  const payee = getDesoPaymentRecipientPublicKey();
  if (!payee) {
    return {
      ok: false,
      status: 503,
      error: "Payment recipient not configured (DESO_PAYMENT_PUBLIC_KEY)",
    };
  }

  const paid = await lookupOnchainPaymentWithRetry(txHash);
  if (!paid.ok) {
    return { ok: false, status: 400, error: paid.reason };
  }
  if (paid.payment.senderPublicKey !== params.publicKey) {
    return {
      ok: false,
      status: 400,
      error: "Payment transaction was not sent by your account",
    };
  }
  if (paid.payment.recipientPublicKey !== payee) {
    return {
      ok: false,
      status: 400,
      error: "Payment transaction was not sent to the hosting wallet",
    };
  }
  if (paid.payment.token !== paymentToken) {
    return {
      ok: false,
      status: 400,
      error: `Payment transaction used ${paid.payment.token}, expected ${paymentToken}`,
    };
  }

  if (paymentToken === "DUSDC") {
    const requiredBaseUnits = BigInt(params.dueUsdCents) * 10n ** 16n;
    if (paid.payment.amountBaseUnits < requiredBaseUnits) {
      return {
        ok: false,
        status: 400,
        error: "Payment amount is less than the prorated upgrade price",
      };
    }
  } else if (paid.payment.amountNanos < params.dueNanos) {
    return {
      ok: false,
      status: 400,
      error: "Payment amount is less than the prorated upgrade price",
    };
  }

  const paymentTxHash = paid.payment.txHashHex;
  const claimed = await claimOrderPaymentTx({
    txHashHex: paymentTxHash,
    userId: params.publicKey,
  });
  if (!claimed.ok) {
    return { ok: false, status: 409, error: claimed.reason };
  }

  return {
    ok: true,
    skipped: false,
    payment: {
      txHash: paymentTxHash,
      paymentToken,
      desoPaymentNanos:
        paid.payment.token === "DESO" ? paid.payment.amountNanos : 0,
    },
  };
}

export async function releaseHardwareChangePaymentClaim(
  txHash: string | undefined
): Promise<void> {
  if (!txHash) return;
  await releaseOrderPaymentClaim(txHash).catch(() => undefined);
}

export async function recordPaidHardwareChange(params: {
  order: Order;
  kind: "plan" | "disk_add";
  targetServiceId?: string;
  sizeGb?: number;
  txHash: string;
  paidUsdCents: number;
  paymentToken: "DESO" | "DUSDC";
}): Promise<void> {
  const paidAt = new Date().toISOString();
  const pending: PendingHardwareChange = {
    kind: params.kind,
    targetServiceId: params.targetServiceId,
    sizeGb: params.sizeGb,
    txHash: params.txHash,
    paidUsdCents: params.paidUsdCents,
    paymentToken: params.paymentToken,
    paidAt,
  };
  const prior = params.order.hardwareChangePayments ?? [];
  const alreadyRecorded = prior.some(
    (row) => row.txHash.toLowerCase() === params.txHash.toLowerCase()
  );
  await updateOrder(params.order.id, {
    pendingHardwareChange: pending,
    hardwareChangePayments: alreadyRecorded
      ? prior
      : [
          ...prior,
          {
            txHash: params.txHash,
            paidAt,
            usdCents: params.paidUsdCents,
            paymentToken: params.paymentToken,
            kind: params.kind,
          },
        ],
  });
}

export async function clearPendingHardwareChange(orderId: string): Promise<void> {
  await getDb()
    .collection("orders")
    .doc(orderId)
    .update({ pendingHardwareChange: FieldValue.delete() });
}

export async function refreshPaypalMonthlySnapshot(
  orderId: string
): Promise<void> {
  const order = await getOrder(orderId);
  if (!order) return;
  if (order.paymentProvider !== "paypal" && order.paymentToken !== "PAYPAL") {
    return;
  }
  const service = await getService(order.serviceId);
  if (!service) return;
  const rate = await getUsdPerDeso();
  const baseUsdCents = monthlyTotalUsdCentsForOrder(
    service,
    rate.usdPerDeso,
    order.extraDisksGb
  );
  const paypalMonthlyUsdCents =
    baseUsdCents + paypalSurchargeCents(baseUsdCents, paypalSurchargeConfig());
  await updateOrder(orderId, { paypalMonthlyUsdCents });
}

export function pendingBlocksDifferentChange(
  pending: PendingHardwareChange | null | undefined,
  matches: boolean
): boolean {
  return !!pending?.txHash && !matches;
}
