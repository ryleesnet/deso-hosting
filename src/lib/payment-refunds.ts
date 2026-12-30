/**
 * Admin refunds for DeSo and dUSDC hosting payments.
 *
 * Each original payment can be refunded once. The server sends the refund from
 * the hosting wallet when DESO_PAYMENT_SEED_HEX is configured; otherwise the
 * admin can send it from that wallet and record the refund transaction.
 */

import { getDb } from "@/lib/db-store";
import { logApp } from "@/lib/app-log";
import {
  getOrder,
  getOrdersByUser,
  getRenewalTxByHash,
  getService,
  listRenewalTxs,
  normalizeRenewalTxHashHex,
  updateOrder,
  type Order,
  type RenewalTxRecord,
} from "@/lib/db";
import {
  formatOnchainPaymentAmount,
  listPaymentsFromUser,
  lookupOnchainPaymentWithRetry,
  lookupOnchainTransfer,
  matchInitialPaymentForOrder,
  type OnchainPayment,
  type OnchainPaymentToken,
} from "@/lib/deso-onchain-payment";
import {
  getPaymentWalletSigningStatus,
  sendDesoFromPaymentWallet,
  sendDusdcFromPaymentWallet,
} from "@/lib/deso-payment-wallet";
import { getDesoPaymentRecipientPublicKey } from "@/lib/payment-public-key";
import { getUsdPerDeso } from "@/lib/deso-usd-rate";
import {
  monthlyAmountNanosForOrder,
  monthlyTotalUsdCentsForOrder,
} from "@/lib/service-pricing";
import {
  finalizeOrderCancellation,
  OrderCancelError,
} from "@/lib/order-cancel";

const COL_REFUNDS = "payment_refunds";

export type RefundKind = "order" | "renewal";

export type PaymentRefundRecord = {
  id: string;
  kind: RefundKind;
  orderId: string;
  paymentTxHash: string;
  refundTxHash: string;
  token: OnchainPaymentToken;
  recipientPublicKey: string;
  amountNanos: number;
  amountBaseUnits: string;
  cancelVps: boolean;
  refundedBy: string;
  refundedAt: string;
  status: "pending" | "completed";
};

export type RefundPreview = {
  kind: RefundKind;
  orderId: string;
  paymentTxHash: string;
  token: OnchainPaymentToken;
  recipientPublicKey: string;
  amountLabel: string;
  amountNanos: number;
  amountBaseUnits: string;
  canAutoSend: boolean;
  autoSendError: string | null;
  alreadyRefunded: boolean;
  refundTxHash?: string;
  orderStatus: Order["status"];
};

export class PaymentRefundError extends Error {
  readonly status: number;
  readonly preview?: RefundPreview;
  readonly needsManualRefund?: boolean;

  constructor(
    message: string,
    status = 400,
    extra?: { preview?: RefundPreview; needsManualRefund?: boolean }
  ) {
    super(message);
    this.name = "PaymentRefundError";
    this.status = status;
    this.preview = extra?.preview;
    this.needsManualRefund = extra?.needsManualRefund;
  }
}

function refundDocId(kind: RefundKind, orderId: string, paymentTxHash: string): string {
  if (kind === "order") return `order:${orderId}`;
  return `renewal:${normalizeRenewalTxHashHex(paymentTxHash)}:${orderId}`;
}

function isOnchainOrder(order: Order): boolean {
  return order.paymentProvider !== "paypal" && order.paymentToken !== "PAYPAL";
}

function renewalOrderIds(tx: RenewalTxRecord): string[] {
  if (tx.orderIds && tx.orderIds.length > 0) return tx.orderIds;
  if (tx.orderId) return [tx.orderId];
  return [];
}

async function readRefund(
  id: string
): Promise<PaymentRefundRecord | undefined> {
  const doc = await getDb().collection(COL_REFUNDS).doc(id).get();
  if (!doc.exists) return undefined;
  return { id: doc.id, ...(doc.data() as Omit<PaymentRefundRecord, "id">) };
}

export async function listPaymentRefunds(): Promise<PaymentRefundRecord[]> {
  const snap = await getDb().collection(COL_REFUNDS).get();
  return snap.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<PaymentRefundRecord, "id">),
  }));
}

export async function getRefundForAccountingEntry(params: {
  kind: string;
  orderId: string;
  reference?: string;
}): Promise<PaymentRefundRecord | undefined> {
  if (params.kind === "order") {
    return readRefund(refundDocId("order", params.orderId, ""));
  }
  if (params.kind === "renewal" && params.reference) {
    return readRefund(
      refundDocId("renewal", params.orderId, params.reference)
    );
  }
  return undefined;
}

async function resolveInitialPayment(order: Order): Promise<OnchainPayment> {
  if (order.paymentTxHash?.trim()) {
    const found = await lookupOnchainPaymentWithRetry(order.paymentTxHash);
    if (!found.ok) {
      throw new PaymentRefundError(found.reason, 502);
    }
    if (found.payment.senderPublicKey !== order.userId) {
      throw new PaymentRefundError(
        "Stored checkout transaction was not sent by this customer",
        409
      );
    }
    return found.payment;
  }

  const payments = await listPaymentsFromUser(order.userId);
  const used = new Set<string>();
  const siblingOrders = (await getOrdersByUser(order.userId))
    .filter((o) => o.paymentProvider !== "paypal" && o.paymentToken !== "PAYPAL")
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  for (const sibling of siblingOrders) {
    if (sibling.paymentTxHash?.trim()) {
      used.add(sibling.paymentTxHash.trim());
    }
    for (const payment of sibling.hardwareChangePayments ?? []) {
      if (payment.txHash.trim()) used.add(payment.txHash.trim());
    }
  }
  const refunds = await listPaymentRefunds();
  for (const refund of refunds) {
    if (refund.kind === "order") used.add(refund.paymentTxHash);
  }
  const siblingIds = new Set(siblingOrders.map((o) => o.id));
  for (const tx of await listRenewalTxs()) {
    if (renewalOrderIds(tx).some((id) => siblingIds.has(id))) {
      used.add(tx.txHashHex);
    }
  }

  let matched: OnchainPayment | null = null;
  for (const sibling of siblingOrders) {
    if (sibling.paymentTxHash?.trim()) {
      if (sibling.id === order.id) {
        const found = payments.find(
          (p) =>
            p.txHashHex === sibling.paymentTxHash ||
            p.txIdBase58 === sibling.paymentTxHash
        );
        matched = found ?? null;
        break;
      }
      continue;
    }
    const candidate = matchInitialPaymentForOrder({
      createdAt: sibling.createdAt,
      payments,
      usedTxIds: used,
    });
    if (!candidate) continue;
    used.add(candidate.txHashHex);
    used.add(candidate.txIdBase58);
    if (sibling.id === order.id) {
      matched = candidate;
      break;
    }
  }
  if (!matched) {
    throw new PaymentRefundError(
      "Could not find the original DeSo or dUSDC checkout payment for this order",
      404
    );
  }
  await updateOrder(order.id, {
    paymentTxHash: matched.txHashHex,
    paymentToken: matched.token,
  });
  return matched;
}

async function shareOfRenewalPayment(
  order: Order,
  tx: RenewalTxRecord,
  payment: OnchainPayment
): Promise<{ amountNanos: number; amountBaseUnits: bigint }> {
  const ids = renewalOrderIds(tx);
  if (ids.length <= 1) {
    return {
      amountNanos: payment.amountNanos,
      amountBaseUnits: payment.amountBaseUnits,
    };
  }

  const months = tx.months && tx.months > 0 ? tx.months : 1;
  const service = await getService(order.serviceId);
  if (!service) {
    throw new PaymentRefundError(
      "Cannot split a batch renewal refund because the plan is missing",
      409
    );
  }

  if (payment.token === "DUSDC") {
    const rate = await getUsdPerDeso();
    const monthly = monthlyTotalUsdCentsForOrder(
      service,
      rate.usdPerDeso,
      order.extraDisksGb
    );
    const share = BigInt(monthly) * BigInt(months) * 10n ** 16n;
    if (share <= 0n || share > payment.amountBaseUnits) {
      throw new PaymentRefundError(
        "Could not compute this order's share of the batch dUSDC renewal",
        409
      );
    }
    return { amountNanos: 0, amountBaseUnits: share };
  }

  const monthlyNanos = await monthlyAmountNanosForOrder(
    service,
    order.extraDisksGb
  );
  const share = monthlyNanos * months;
  if (!(share > 0) || share > payment.amountNanos) {
    throw new PaymentRefundError(
      "Could not compute this order's share of the batch DeSo renewal",
      409
    );
  }
  return { amountNanos: share, amountBaseUnits: 0n };
}

async function resolveRenewalPayment(
  order: Order,
  reference: string
): Promise<{
  payment: OnchainPayment;
  amountNanos: number;
  amountBaseUnits: bigint;
  paymentTxHash: string;
}> {
  const tx = await getRenewalTxByHash(reference);
  if (!tx) {
    throw new PaymentRefundError("Renewal payment not found", 404);
  }
  if (tx.paymentToken === "PAYPAL" || tx.txHashHex.startsWith("paypal_")) {
    throw new PaymentRefundError("This renewal was paid via PayPal", 400);
  }
  const ids = renewalOrderIds(tx);
  if (!ids.includes(order.id)) {
    throw new PaymentRefundError(
      "That renewal payment does not belong to this order",
      400
    );
  }
  const found = await lookupOnchainPaymentWithRetry(tx.txHashHex);
  if (!found.ok) {
    throw new PaymentRefundError(found.reason, 502);
  }
  const share = await shareOfRenewalPayment(order, tx, found.payment);
  return {
    payment: found.payment,
    amountNanos: share.amountNanos,
    amountBaseUnits: share.amountBaseUnits,
    paymentTxHash: found.payment.txHashHex,
  };
}

async function latestOnchainPaymentForOrder(order: Order): Promise<{
  kind: RefundKind;
  reference?: string;
}> {
  const renewals = (await listRenewalTxs()).filter((tx) => {
    if (tx.paymentToken === "PAYPAL" || tx.txHashHex.startsWith("paypal_")) {
      return false;
    }
    return renewalOrderIds(tx).includes(order.id);
  });
  const latest = renewals[0];
  if (latest) {
    return { kind: "renewal", reference: latest.txHashHex };
  }
  return { kind: "order" };
}

export async function previewPaymentRefund(params: {
  orderId: string;
  kind?: RefundKind;
  reference?: string;
}): Promise<RefundPreview> {
  const order = await getOrder(params.orderId);
  if (!order) throw new PaymentRefundError("Order not found", 404);
  if (!isOnchainOrder(order)) {
    throw new PaymentRefundError(
      "This order was paid via PayPal. Use Refund via PayPal.",
      400
    );
  }

  const target =
    params.kind === "renewal" || params.kind === "order"
      ? { kind: params.kind, reference: params.reference }
      : await latestOnchainPaymentForOrder(order);

  let payment: OnchainPayment;
  let amountNanos: number;
  let amountBaseUnits: bigint;
  let paymentTxHash: string;

  if (target.kind === "renewal") {
    if (!target.reference) {
      throw new PaymentRefundError("Renewal transaction is required", 400);
    }
    const resolved = await resolveRenewalPayment(order, target.reference);
    payment = resolved.payment;
    amountNanos = resolved.amountNanos;
    amountBaseUnits = resolved.amountBaseUnits;
    paymentTxHash = resolved.paymentTxHash;
  } else {
    payment = await resolveInitialPayment(order);
    amountNanos = payment.amountNanos;
    amountBaseUnits = payment.amountBaseUnits;
    paymentTxHash = payment.txHashHex;
  }

  const id = refundDocId(target.kind, order.id, paymentTxHash);
  const existing = await readRefund(id);
  const amountPayment: OnchainPayment = {
    ...payment,
    amountNanos,
    amountBaseUnits,
  };

  const signing = await getPaymentWalletSigningStatus();
  return {
    kind: target.kind,
    orderId: order.id,
    paymentTxHash,
    token: payment.token,
    recipientPublicKey: order.userId,
    amountLabel: formatOnchainPaymentAmount(amountPayment),
    amountNanos,
    amountBaseUnits: amountBaseUnits.toString(),
    canAutoSend: signing.canSign,
    autoSendError: signing.error,
    alreadyRefunded: existing?.status === "completed",
    refundTxHash: existing?.refundTxHash,
    orderStatus: order.status,
  };
}

async function verifyManualRefundTx(params: {
  refundTxHash: string;
  preview: RefundPreview;
}): Promise<string> {
  const found = await lookupOnchainTransfer(params.refundTxHash);
  if (!found.ok) {
    throw new PaymentRefundError(found.reason, 400);
  }
  const payee = getDesoPaymentRecipientPublicKey();
  const tx = found.payment;
  if (tx.senderPublicKey !== payee) {
    throw new PaymentRefundError(
      "Refund transaction was not sent from the hosting payment wallet",
      400
    );
  }
  if (tx.recipientPublicKey !== params.preview.recipientPublicKey) {
    throw new PaymentRefundError(
      "Refund transaction was not sent to this customer",
      400
    );
  }
  if (params.preview.token === "DESO" && tx.token === "DUSDC") {
    const required = await dusdcBaseUnitsForDesoNanos(params.preview.amountNanos);
    if (tx.amountBaseUnits < required) {
      throw new PaymentRefundError(
        "Refund transaction amount is lower than the original payment",
        400
      );
    }
    return tx.txHashHex;
  }
  if (tx.token !== params.preview.token) {
    throw new PaymentRefundError(
      `Refund transaction used ${tx.token}, expected ${params.preview.token}`,
      400
    );
  }
  if (params.preview.token === "DESO") {
    if (tx.amountNanos < params.preview.amountNanos) {
      throw new PaymentRefundError(
        "Refund transaction amount is lower than the original payment",
        400
      );
    }
  } else if (tx.amountBaseUnits < BigInt(params.preview.amountBaseUnits)) {
    throw new PaymentRefundError(
      "Refund transaction amount is lower than the original payment",
      400
    );
  }
  return tx.txHashHex;
}

async function dusdcBaseUnitsForDesoNanos(amountNanos: number): Promise<bigint> {
  const rate = await getUsdPerDeso();
  const usd = (Math.max(0, amountNanos) / 1e9) * rate.usdPerDeso;
  const cents = Math.max(1, Math.round(usd * 100));
  return BigInt(cents) * 10n ** 16n;
}

async function sendRefund(
  preview: RefundPreview
): Promise<{ txHashHex: string; token: OnchainPaymentToken }> {
  const memo = `DeSoHosting refund ${preview.orderId.slice(0, 8)}`;
  if (preview.token === "DUSDC") {
    const sent = await sendDusdcFromPaymentWallet({
      recipientPublicKey: preview.recipientPublicKey,
      amountBaseUnits: BigInt(preview.amountBaseUnits),
      memo,
    });
    if (!sent.ok) throw new PaymentRefundError(sent.error, 502);
    return { txHashHex: sent.txHashHex, token: "DUSDC" };
  }
  const sent = await sendDesoFromPaymentWallet({
    recipientPublicKey: preview.recipientPublicKey,
    amountNanos: preview.amountNanos,
    memo,
  });
  if (sent.ok) return { txHashHex: sent.txHashHex, token: "DESO" };
  if (!/insufficient/i.test(sent.error)) {
    throw new PaymentRefundError(sent.error, 502);
  }
  const fallback = await sendDusdcFromPaymentWallet({
    recipientPublicKey: preview.recipientPublicKey,
    amountBaseUnits: await dusdcBaseUnitsForDesoNanos(preview.amountNanos),
    memo,
  });
  if (!fallback.ok) {
    throw new PaymentRefundError(
      `${sent.error} dUSDC fallback also failed: ${fallback.error}`,
      502
    );
  }
  return { txHashHex: fallback.txHashHex, token: "DUSDC" };
}

export async function refundOnchainPayment(params: {
  orderId: string;
  kind?: RefundKind;
  reference?: string;
  cancelVps?: boolean;
  refundTxHash?: string;
  actorId: string;
}): Promise<{
  preview: RefundPreview;
  refundTxHash: string;
  cancelled: boolean;
}> {
  const preview = await previewPaymentRefund(params);
  if (preview.alreadyRefunded) {
    throw new PaymentRefundError("This payment has already been refunded", 409, {
      preview,
    });
  }

  const id = refundDocId(preview.kind, preview.orderId, preview.paymentTxHash);
  const existing = await readRefund(id);
  if (existing?.status === "pending") {
    throw new PaymentRefundError(
      "A refund for this payment is already in progress. If the transfer already left the wallet, record that refund transaction instead of sending again.",
      409,
      { preview, needsManualRefund: true }
    );
  }

  const manualHash = params.refundTxHash?.trim() || "";
  if (!manualHash && !preview.canAutoSend) {
    throw new PaymentRefundError(
      preview.autoSendError ||
        "Automatic refunds are not configured. Send the refund from the payment wallet, then record the transaction.",
      409,
      { preview, needsManualRefund: true }
    );
  }

  const pending: PaymentRefundRecord = {
    id,
    kind: preview.kind,
    orderId: preview.orderId,
    paymentTxHash: preview.paymentTxHash,
    refundTxHash: "",
    token: preview.token,
    recipientPublicKey: preview.recipientPublicKey,
    amountNanos: preview.amountNanos,
    amountBaseUnits: preview.amountBaseUnits,
    cancelVps: params.cancelVps === true,
    refundedBy: params.actorId,
    refundedAt: new Date().toISOString(),
    status: "pending",
  };

  const ref = getDb().collection(COL_REFUNDS).doc(id);
  const claimed = await getDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const data = snap.data() as PaymentRefundRecord;
      return data.status === "completed" ? "completed" : "pending";
    }
    tx.set(ref, pending);
    return "claimed";
  });
  if (claimed === "completed") {
    throw new PaymentRefundError("This payment has already been refunded", 409, {
      preview,
    });
  }
  if (claimed === "pending") {
    throw new PaymentRefundError(
      "A refund for this payment is already in progress. If the transfer already left the wallet, record that refund transaction instead of sending again.",
      409,
      { preview, needsManualRefund: true }
    );
  }

  let refundTxHash: string;
  let refundToken = preview.token;
  try {
    if (manualHash) {
      refundTxHash = await verifyManualRefundTx({
        refundTxHash: manualHash,
        preview,
      });
      const recorded = await lookupOnchainTransfer(refundTxHash);
      if (recorded.ok) refundToken = recorded.payment.token;
    } else {
      const sent = await sendRefund(preview);
      refundTxHash = sent.txHashHex;
      refundToken = sent.token;
    }
  } catch (err) {
    await ref.delete().catch(() => undefined);
    throw err;
  }

  await ref.set(
    {
      ...pending,
      refundTxHash,
      token: refundToken,
      status: "completed",
      refundedAt: new Date().toISOString(),
    },
    { merge: true }
  );

  logApp("info", `Refunded ${preview.token} payment for order ${preview.orderId}`, {
    category: "admin",
    context: {
      actorId: params.actorId,
      orderId: preview.orderId,
      userId: preview.recipientPublicKey,
    },
    details: {
      kind: preview.kind,
      paymentTxHash: preview.paymentTxHash,
      refundTxHash,
      amount: preview.amountLabel,
    },
  });

  let cancelled = false;
  if (params.cancelVps) {
    const order = await getOrder(preview.orderId);
    if (order && order.status !== "cancelled") {
      await finalizeOrderCancellation(order);
      cancelled = true;
    }
  }

  return { preview, refundTxHash, cancelled };
}

export { OrderCancelError };
