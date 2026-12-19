/**
 * Look up DeSo / dUSDC hosting payments on-chain.
 *
 * Checkout and renewals pay the hosting wallet from the customer's Identity
 * account. Initial order payments were historically not stored as tx hashes,
 * so refunds also match a customer's recent transfers to the payment wallet.
 */

import { getDeSoNodeBaseUrl } from "@/lib/deso-usd-rate";
import {
  DUSDC,
  parseDusdcBaseUnits,
  type PaymentToken,
} from "@/lib/deso-tokens";
import { getDesoPaymentRecipientPublicKey } from "@/lib/payment-public-key";

export type OnchainPaymentToken = Extract<PaymentToken, "DESO" | "DUSDC">;

export type OnchainPayment = {
  txHashHex: string;
  txIdBase58: string;
  token: OnchainPaymentToken;
  senderPublicKey: string;
  recipientPublicKey: string;
  /** DESO nanos received by the payment wallet. */
  amountNanos: number;
  /** dUSDC base units received (18 decimals). `0n` for DESO payments. */
  amountBaseUnits: bigint;
  timeMs: number | null;
  memo: string;
};

type AffectedPublicKey = {
  PublicKeyBase58Check?: string;
  Metadata?: string;
};

type IndexedTx = {
  TransactionType?: string;
  TransactionHashHex?: string;
  TransactionIDBase58Check?: string;
  ExtraData?: Record<string, string>;
  Outputs?: Array<{
    PublicKeyBase58Check?: string;
    AmountNanos?: number;
  }>;
  BlockInfo?: { TimestampSecs?: number };
  TransactionMetadata?: {
    TransactorPublicKeyBase58Check?: string;
    BlockTimestampSecs?: number;
    AffectedPublicKeys?: AffectedPublicKey[];
    TxnOutputs?: Array<{
      PublicKeyBase58Check?: string;
      AmountNanos?: number;
    }>;
    DAOCoinTransferTxindexMetadata?: {
      CreatorUsername?: string;
      CreatorPublicKeyBase58Check?: string;
      DAOCoinToTransferNanos?: string | number;
      ReceiverPublicKeyBase58Check?: string;
    };
  };
};

type TransactionInfoResponse = {
  Error?: string;
  Transactions?: IndexedTx[];
  LastPublicKeyTransactionIndex?: number;
};

function nodeUri(): string {
  return getDeSoNodeBaseUrl();
}

export function normalizeOnchainTxId(raw: string): string {
  return raw.trim().replace(/^0x/i, "");
}

function txTimeMs(tx: IndexedTx): number | null {
  const secs =
    tx.TransactionMetadata?.BlockTimestampSecs ?? tx.BlockInfo?.TimestampSecs;
  if (typeof secs === "number" && secs > 0) return secs * 1000;
  return null;
}

function affectedKeys(tx: IndexedTx): AffectedPublicKey[] {
  return tx.TransactionMetadata?.AffectedPublicKeys ?? [];
}

function isPayeeReceiver(tx: IndexedTx, payee: string): boolean {
  const daoRecv =
    tx.TransactionMetadata?.DAOCoinTransferTxindexMetadata
      ?.ReceiverPublicKeyBase58Check;
  if (daoRecv === payee) return true;
  if (
    affectedKeys(tx).some(
      (a) =>
        a.PublicKeyBase58Check === payee &&
        /Receiver|BasicTransferOutput/i.test(String(a.Metadata || ""))
    )
  ) {
    return true;
  }
  const outputs = tx.Outputs ?? tx.TransactionMetadata?.TxnOutputs ?? [];
  return outputs.some((o) => o.PublicKeyBase58Check === payee);
}

function desoAmountToPayee(tx: IndexedTx, payee: string): number {
  let total = 0;
  for (const o of tx.Outputs ?? []) {
    if (o.PublicKeyBase58Check === payee) {
      total += Number(o.AmountNanos) || 0;
    }
  }
  return total;
}

function memoOf(tx: IndexedTx): string {
  const memo = tx.ExtraData?.memo;
  return typeof memo === "string" ? memo : "";
}

function recipientOfDaoTransfer(tx: IndexedTx): string {
  const fromMeta =
    tx.TransactionMetadata?.DAOCoinTransferTxindexMetadata
      ?.ReceiverPublicKeyBase58Check?.trim() || "";
  if (fromMeta) return fromMeta;
  const affected = affectedKeys(tx).find((a) =>
    /ReceiverPublicKey/i.test(String(a.Metadata || ""))
  );
  return affected?.PublicKeyBase58Check?.trim() || "";
}

function recipientOfDesoTransfer(tx: IndexedTx, preferred?: string): string {
  if (preferred && desoAmountToPayee(tx, preferred) > 0) return preferred;
  const output = (tx.Outputs ?? []).find(
    (o) => (Number(o.AmountNanos) || 0) > 0 && o.PublicKeyBase58Check
  );
  if (output?.PublicKeyBase58Check) return output.PublicKeyBase58Check;
  const affected = affectedKeys(tx).find((a) =>
    /BasicTransferOutput|Receiver/i.test(String(a.Metadata || ""))
  );
  return affected?.PublicKeyBase58Check?.trim() || "";
}

/** Parse a DESO or dUSDC transfer without requiring a specific recipient. */
export function parseOnchainTransfer(tx: IndexedTx): OnchainPayment | null {
  const sender =
    tx.TransactionMetadata?.TransactorPublicKeyBase58Check?.trim() || "";
  const txHashHex = (tx.TransactionHashHex || "").trim().toLowerCase();
  const txIdBase58 = (tx.TransactionIDBase58Check || "").trim();
  if (!sender || (!txHashHex && !txIdBase58)) return null;

  if (tx.TransactionType === "BASIC_TRANSFER") {
    const recipient = recipientOfDesoTransfer(tx);
    const amountNanos = recipient ? desoAmountToPayee(tx, recipient) : 0;
    if (!recipient || amountNanos <= 0) return null;
    return {
      txHashHex: txHashHex || txIdBase58,
      txIdBase58: txIdBase58 || txHashHex,
      token: "DESO",
      senderPublicKey: sender,
      recipientPublicKey: recipient,
      amountNanos,
      amountBaseUnits: 0n,
      timeMs: txTimeMs(tx),
      memo: memoOf(tx),
    };
  }

  if (tx.TransactionType === "DAO_COIN_TRANSFER") {
    const meta = tx.TransactionMetadata?.DAOCoinTransferTxindexMetadata;
    const creatorPk = (meta?.CreatorPublicKeyBase58Check || "").trim();
    const creatorUsername = (meta?.CreatorUsername || "").trim();
    const isDusdc =
      creatorPk === DUSDC.creatorPublicKey ||
      creatorUsername === DUSDC.creatorUsername;
    if (!isDusdc) return null;
    const recipient = recipientOfDaoTransfer(tx);
    const amountBaseUnits = parseDusdcBaseUnits(meta?.DAOCoinToTransferNanos);
    if (!recipient || amountBaseUnits <= 0n) return null;
    return {
      txHashHex: txHashHex || txIdBase58,
      txIdBase58: txIdBase58 || txHashHex,
      token: "DUSDC",
      senderPublicKey: sender,
      recipientPublicKey: recipient,
      amountNanos: 0,
      amountBaseUnits,
      timeMs: txTimeMs(tx),
      memo: memoOf(tx),
    };
  }

  return null;
}

export function parseOnchainPayment(
  tx: IndexedTx,
  payeePublicKey: string
): OnchainPayment | null {
  const payee = payeePublicKey.trim();
  const sender =
    tx.TransactionMetadata?.TransactorPublicKeyBase58Check?.trim() || "";
  const txHashHex = (tx.TransactionHashHex || "").trim().toLowerCase();
  const txIdBase58 = (tx.TransactionIDBase58Check || "").trim();
  if (!payee || !sender || (!txHashHex && !txIdBase58)) return null;
  if (!isPayeeReceiver(tx, payee)) return null;

  if (tx.TransactionType === "BASIC_TRANSFER") {
    const amountNanos = desoAmountToPayee(tx, payee);
    if (amountNanos <= 0) return null;
    return {
      txHashHex: txHashHex || txIdBase58,
      txIdBase58: txIdBase58 || txHashHex,
      token: "DESO",
      senderPublicKey: sender,
      recipientPublicKey: payee,
      amountNanos,
      amountBaseUnits: 0n,
      timeMs: txTimeMs(tx),
      memo: memoOf(tx),
    };
  }

  if (tx.TransactionType === "DAO_COIN_TRANSFER") {
    const meta = tx.TransactionMetadata?.DAOCoinTransferTxindexMetadata;
    const creatorPk = (meta?.CreatorPublicKeyBase58Check || "").trim();
    const creatorUsername = (meta?.CreatorUsername || "").trim();
    const isDusdc =
      creatorPk === DUSDC.creatorPublicKey ||
      creatorUsername === DUSDC.creatorUsername;
    if (!isDusdc) return null;
    const amountBaseUnits = parseDusdcBaseUnits(meta?.DAOCoinToTransferNanos);
    if (amountBaseUnits <= 0n) return null;
    return {
      txHashHex: txHashHex || txIdBase58,
      txIdBase58: txIdBase58 || txHashHex,
      token: "DUSDC",
      senderPublicKey: sender,
      recipientPublicKey: payee,
      amountNanos: 0,
      amountBaseUnits,
      timeMs: txTimeMs(tx),
      memo: memoOf(tx),
    };
  }

  return null;
}

async function postTransactionInfo(
  body: Record<string, unknown>
): Promise<TransactionInfoResponse> {
  const res = await fetch(`${nodeUri()}/api/v1/transaction-info`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  return (await res.json()) as TransactionInfoResponse;
}

export async function fetchIndexedTransaction(
  transactionIdHexOrBase58: string
): Promise<
  { ok: true; tx: IndexedTx } | { ok: false; reason: string }
> {
  const id = transactionIdHexOrBase58.trim();
  if (!id) return { ok: false, reason: "Missing transaction id" };
  const json = await postTransactionInfo({ TransactionIDBase58Check: id });
  const err = json.Error?.trim();
  if (err || !json.Transactions?.length) {
    return {
      ok: false,
      reason:
        err ||
        "Transaction not found. If it just submitted, wait a few seconds and try again.",
    };
  }
  return { ok: true, tx: json.Transactions[0]! };
}

export async function lookupOnchainPayment(
  transactionIdHexOrBase58: string,
  payeePublicKey = getDesoPaymentRecipientPublicKey()
): Promise<{ ok: true; payment: OnchainPayment } | { ok: false; reason: string }> {
  const info = await fetchIndexedTransaction(transactionIdHexOrBase58);
  if (!info.ok) return info;
  const payment = parseOnchainPayment(info.tx, payeePublicKey);
  if (!payment) {
    return {
      ok: false,
      reason: "Transaction is not a DeSo or dUSDC payment to the hosting wallet",
    };
  }
  return { ok: true, payment };
}

export async function lookupOnchainTransfer(
  transactionIdHexOrBase58: string
): Promise<{ ok: true; payment: OnchainPayment } | { ok: false; reason: string }> {
  const info = await fetchIndexedTransaction(transactionIdHexOrBase58);
  if (!info.ok) return info;
  const payment = parseOnchainTransfer(info.tx);
  if (!payment) {
    return {
      ok: false,
      reason: "Transaction is not a DeSo or dUSDC transfer",
    };
  }
  return { ok: true, payment };
}

export async function lookupOnchainPaymentWithRetry(
  transactionIdHexOrBase58: string,
  attempts = 4
): Promise<{ ok: true; payment: OnchainPayment } | { ok: false; reason: string }> {
  let last: { ok: false; reason: string } = {
    ok: false,
    reason: "Transaction not found",
  };
  for (let i = 0; i < attempts; i++) {
    const result = await lookupOnchainPayment(transactionIdHexOrBase58);
    if (result.ok) return result;
    last = result;
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return last;
}

/** Incoming DeSo / dUSDC payments from `userPublicKey` to the hosting wallet. */
export async function listPaymentsFromUser(
  userPublicKey: string,
  payeePublicKey = getDesoPaymentRecipientPublicKey()
): Promise<OnchainPayment[]> {
  const userId = userPublicKey.trim();
  const payee = payeePublicKey.trim();
  if (!userId || !payee) return [];

  const out: OnchainPayment[] = [];
  let lastIndex = -1;
  for (let page = 0; page < 50; page++) {
    const json = await postTransactionInfo({
      PublicKeyBase58Check: userId,
      Limit: 100,
      LastPublicKeyTransactionIndex: lastIndex,
    });
    if (json.Error) {
      throw new Error(json.Error);
    }
    const txs = json.Transactions || [];
    if (!txs.length) break;
    for (const tx of txs) {
      const payment = parseOnchainPayment(tx, payee);
      if (payment && payment.senderPublicKey === userId) out.push(payment);
    }
    const next = json.LastPublicKeyTransactionIndex;
    if (typeof next !== "number" || next === lastIndex) break;
    lastIndex = next;
    if (txs.length < 100) break;
  }
  return out;
}

const WINDOW_BEFORE_MS = 45 * 60 * 1000;
const WINDOW_AFTER_MS = 5 * 60 * 1000;

/**
 * Match a historical checkout payment to an order created shortly after it.
 * Prefers unused payments whose memo looks like DeSoHosting checkout.
 */
export function matchInitialPaymentForOrder(params: {
  createdAt: string;
  payments: OnchainPayment[];
  usedTxIds: Set<string>;
}): OnchainPayment | null {
  const created = Date.parse(params.createdAt);
  if (!Number.isFinite(created)) return null;

  let best: OnchainPayment | null = null;
  let bestDelta = Infinity;
  for (const pay of params.payments) {
    const ids = [pay.txHashHex, pay.txIdBase58].filter(Boolean);
    if (ids.some((id) => params.usedTxIds.has(id))) continue;
    if (pay.timeMs == null) continue;
    if (pay.timeMs < created - WINDOW_BEFORE_MS) continue;
    if (pay.timeMs > created + WINDOW_AFTER_MS) continue;
    const abs = Math.abs(created - pay.timeMs);
    const memoBoost = /DeSoHosting/i.test(pay.memo) ? -1 : 0;
    const score = abs + memoBoost;
    if (score < bestDelta) {
      best = pay;
      bestDelta = score;
    }
  }
  return best;
}

export function dusdcBaseUnitsToCents(baseUnits: bigint): number {
  if (baseUnits <= 0n) return 0;
  return Number(baseUnits / 10n ** 16n);
}

export function formatOnchainPaymentAmount(payment: OnchainPayment): string {
  if (payment.token === "DUSDC") {
    const cents = dusdcBaseUnitsToCents(payment.amountBaseUnits);
    return `${(cents / 100).toFixed(2)} dUSDC`;
  }
  const deso = payment.amountNanos / 1e9;
  const text = deso.toFixed(10).replace(/\.?0+$/, "");
  return `${text || "0"} DESO`;
}
