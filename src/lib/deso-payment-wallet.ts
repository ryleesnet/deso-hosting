/**
 * Server-side spends from the hosting payment wallet.
 *
 * Checkout funds arrive at DESO_PAYMENT_PUBLIC_KEY. Refunds and DESO-to-dUSDC
 * conversion can sign with the owner seed, or with a derived seed authorized
 * on that owner. The billing DM derived key cannot spend from this wallet.
 */

import { keygen, publicKeyToBase58Check, signTx } from "deso-protocol";
import { DUSDC } from "@/lib/deso-tokens";
import { getDeSoNodeBaseUrl } from "@/lib/deso-usd-rate";
import { getDesoPaymentRecipientPublicKey } from "@/lib/payment-public-key";

export type PaymentWalletConfig = {
  /** Owner / payment wallet public key. Transactions are constructed for this account. */
  publicKey: string;
  seedHex: string;
  isDerivedKey: boolean;
  derivedPublicKey?: string;
};

export type PaymentWalletSigningStatus = {
  canSign: boolean;
  error: string | null;
  isDerivedKey: boolean;
  derivedPublicKey?: string;
};

function desoNetwork(): "mainnet" | "testnet" {
  const raw = process.env.DESO_NETWORK?.trim().toLowerCase();
  return raw === "testnet" ? "testnet" : "mainnet";
}

function seedPublicKey(seed: string): string {
  return publicKeyToBase58Check(keygen(seed).public, {
    network: desoNetwork(),
  });
}

export function getPaymentWalletConfigError(): string | null {
  const publicKey = getDesoPaymentRecipientPublicKey();
  if (!publicKey) {
    return "DESO_PAYMENT_PUBLIC_KEY is not configured.";
  }
  const seed = process.env.DESO_PAYMENT_SEED_HEX?.trim() || "";
  if (!seed) {
    return "DESO_PAYMENT_SEED_HEX is not configured, so the server cannot send DeSo or dUSDC refunds automatically.";
  }
  try {
    seedPublicKey(seed);
  } catch {
    return "DESO_PAYMENT_SEED_HEX is not a valid DeSo seed.";
  }
  return null;
}

export function getPaymentWalletConfig(): PaymentWalletConfig | null {
  if (getPaymentWalletConfigError()) return null;
  const publicKey = getDesoPaymentRecipientPublicKey();
  const seedHex = process.env.DESO_PAYMENT_SEED_HEX!.trim();
  const signingPublicKey = seedPublicKey(seedHex);
  if (signingPublicKey === publicKey) {
    return { publicKey, seedHex, isDerivedKey: false };
  }
  return {
    publicKey,
    seedHex,
    isDerivedKey: true,
    derivedPublicKey: signingPublicKey,
  };
}

export function paymentWalletCanSend(): boolean {
  return getPaymentWalletConfig() != null;
}

type SpendingLimit = {
  GlobalDESOLimit?: number;
  TransactionCountLimitMap?: Record<string, number> | null;
  DAOCoinOperationLimitMap?: Record<
    string,
    { transfer?: number } | null
  > | null;
  DAOCoinLimitOrderLimitMap?: Record<string, Record<string, number> | null> | null;
  IsUnlimited?: boolean;
};

function parseSpendingLimit(raw: unknown): SpendingLimit {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as SpendingLimit;
    } catch {
      return {};
    }
  }
  if (typeof raw === "object") return raw as SpendingLimit;
  return {};
}

function limitCount(map: Record<string, number> | null | undefined, key: string): number {
  if (!map) return 0;
  const n = Number(map[key]);
  return Number.isFinite(n) ? n : 0;
}

function derivedKeyCanTransferDusdc(limit: SpendingLimit): boolean {
  if (limit.IsUnlimited) return true;
  if (limitCount(limit.TransactionCountLimitMap, "DAO_COIN_TRANSFER") <= 0) {
    return false;
  }
  const dao = limit.DAOCoinOperationLimitMap ?? {};
  const anyToken = dao[""]?.transfer ?? 0;
  const dusdc = dao[DUSDC.creatorPublicKey]?.transfer ?? 0;
  return anyToken > 0 || dusdc > 0 || Object.keys(dao).length === 0;
}

function derivedKeyCanMarketSellDeso(limit: SpendingLimit): boolean {
  if (limit.IsUnlimited) return true;
  if (limitCount(limit.TransactionCountLimitMap, "DAO_COIN_LIMIT_ORDER") <= 0) {
    return false;
  }
  const orders = limit.DAOCoinLimitOrderLimitMap ?? {};
  if (Object.keys(orders).length === 0) return true;
  const dusdcBuys = orders[DUSDC.creatorPublicKey] ?? {};
  return (dusdcBuys.DESO ?? 0) > 0 || (dusdcBuys[""] ?? 0) > 0;
}

export async function getPaymentWalletSigningStatus(): Promise<PaymentWalletSigningStatus> {
  const configError = getPaymentWalletConfigError();
  const cfg = getPaymentWalletConfig();
  if (configError || !cfg) {
    return { canSign: false, error: configError, isDerivedKey: false };
  }
  if (!cfg.isDerivedKey) {
    return { canSign: true, error: null, isDerivedKey: false };
  }

  const dmSeed = process.env.DESO_BILLING_DM_SENDER_SEED_HEX?.trim() || "";
  if (dmSeed && dmSeed === cfg.seedHex) {
    return {
      canSign: false,
      error:
        "DESO_PAYMENT_SEED_HEX is the billing DM derived key. That key can send messages, but it cannot spend DESO or dUSDC. Put the spending derived seed in DESO_PAYMENT_SEED_HEX instead.",
      isDerivedKey: true,
      derivedPublicKey: cfg.derivedPublicKey,
    };
  }

  try {
    const res = await fetch(`${getDeSoNodeBaseUrl()}/api/v0/get-user-derived-keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ PublicKeyBase58Check: cfg.publicKey }),
      cache: "no-store",
    });
    const data = (await res.json().catch(() => ({}))) as {
      DerivedKeys?: Record<
        string,
        {
          IsValid?: boolean;
          TransactionSpendingLimit?: unknown;
          ExtraData?: { TransactionSpendingLimit?: unknown };
        }
      >;
      error?: string;
    };
    if (!res.ok) {
      return {
        canSign: false,
        error: data.error || `Could not check derived key authorization (${res.status})`,
        isDerivedKey: true,
        derivedPublicKey: cfg.derivedPublicKey,
      };
    }
    const row = data.DerivedKeys?.[cfg.derivedPublicKey || ""];
    if (!row || row.IsValid === false) {
      return {
        canSign: false,
        error: `Derived key ${cfg.derivedPublicKey} is not authorized on payment wallet ${cfg.publicKey}.`,
        isDerivedKey: true,
        derivedPublicKey: cfg.derivedPublicKey,
      };
    }
    const limit = parseSpendingLimit(
      row.TransactionSpendingLimit ?? row.ExtraData?.TransactionSpendingLimit
    );
    const missing: string[] = [];
    if (!limit.IsUnlimited && limitCount(limit.TransactionCountLimitMap, "BASIC_TRANSFER") <= 0) {
      missing.push("DESO transfers");
    }
    if (!derivedKeyCanTransferDusdc(limit)) {
      missing.push("dUSDC transfers");
    }
    if (!derivedKeyCanMarketSellDeso(limit)) {
      missing.push("DESO-to-dUSDC market orders");
    }
    if (!limit.IsUnlimited && !(Number(limit.GlobalDESOLimit) > 0)) {
      missing.push("a remaining DESO spending limit");
    }
    if (missing.length > 0) {
      return {
        canSign: false,
        error: `Derived key ${cfg.derivedPublicKey} is authorized, but it still needs permission for ${missing.join(", ")}. Re-approve it on the payment wallet with those spending limits.`,
        isDerivedKey: true,
        derivedPublicKey: cfg.derivedPublicKey,
      };
    }
    return {
      canSign: true,
      error: null,
      isDerivedKey: true,
      derivedPublicKey: cfg.derivedPublicKey,
    };
  } catch (err) {
    return {
      canSign: false,
      error: err instanceof Error ? err.message : "Could not check derived key authorization",
      isDerivedKey: true,
      derivedPublicKey: cfg.derivedPublicKey,
    };
  }
}

async function signPaymentWalletTx(
  transactionHex: string,
  cfg: PaymentWalletConfig
): Promise<string> {
  return signTx(
    transactionHex,
    cfg.seedHex,
    cfg.isDerivedKey ? { isDerivedKey: true } : undefined
  );
}

function formatPaymentSubmitError(msg: string, cfg: PaymentWalletConfig): string {
  if (msg.includes("RuleErrorInsufficientBalance")) {
    return `Payment wallet ${cfg.publicKey} has insufficient balance for this transfer or its DESO fee.`;
  }
  if (msg.includes("RuleErrorDerivedKeyNotAuthorized")) {
    return `Derived key ${cfg.derivedPublicKey} is not authorized on payment wallet ${cfg.publicKey}.`;
  }
  if (
    msg.includes("RuleErrorDerivedKeyTxnNotAuthorized") ||
    msg.includes("spending limit") ||
    msg.includes("RuleErrorDerivedKey")
  ) {
    return `Derived key ${cfg.derivedPublicKey} is not allowed to make this payment-wallet transaction. Re-approve it with DESO transfers, dUSDC transfers, market orders, and a high enough DESO spending limit.`;
  }
  return msg;
}

async function constructAndSubmit(
  path: string,
  body: Record<string, unknown>,
  cfg: PaymentWalletConfig
): Promise<{ ok: true; txHashHex: string } | { ok: false; error: string }> {
  let transactionHex: string | undefined;
  try {
    const res = await fetch(`${getDeSoNodeBaseUrl()}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as {
      TransactionHex?: string;
      error?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        error: data.error || `${path} failed (${res.status})`,
      };
    }
    transactionHex = data.TransactionHex;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : `${path} failed`,
    };
  }

  if (!transactionHex?.trim()) {
    return { ok: false, error: `${path} returned no transaction` };
  }

  try {
    const signedHex = await signPaymentWalletTx(transactionHex, cfg);
    const res = await fetch(`${getDeSoNodeBaseUrl()}/api/v0/submit-transaction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ TransactionHex: signedHex }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      TxnHashHex?: string;
      TransactionHashHex?: string;
      TransactionIDBase58Check?: string;
    };
    if (!res.ok) {
      const msg = data.error || `submit-transaction failed (${res.status})`;
      return { ok: false, error: formatPaymentSubmitError(msg, cfg) };
    }
    const txHashHex = (
      data.TxnHashHex ||
      data.TransactionHashHex ||
      data.TransactionIDBase58Check ||
      ""
    )
      .trim()
      .replace(/^0x/i, "");
    if (!txHashHex) {
      return { ok: false, error: "submit-transaction returned no transaction hash" };
    }
    return { ok: true, txHashHex };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "submit-transaction failed",
    };
  }
}

export async function sendDesoFromPaymentWallet(params: {
  recipientPublicKey: string;
  amountNanos: number;
  memo?: string;
}): Promise<{ ok: true; txHashHex: string } | { ok: false; error: string }> {
  const cfg = getPaymentWalletConfig();
  if (!cfg) {
    return {
      ok: false,
      error:
        getPaymentWalletConfigError() ??
        "Payment wallet signing is not configured",
    };
  }
  const amountNanos = Math.floor(params.amountNanos);
  if (!(amountNanos > 0)) {
    return { ok: false, error: "Refund amount must be greater than zero" };
  }
  return constructAndSubmit(
    "/api/v0/send-deso",
    {
      SenderPublicKeyBase58Check: cfg.publicKey,
      RecipientPublicKeyOrUsername: params.recipientPublicKey.trim(),
      AmountNanos: amountNanos,
      MinFeeRateNanosPerKB: 1000,
      ExtraData: params.memo ? { memo: params.memo } : {},
    },
    cfg
  );
}

export async function sendDusdcFromPaymentWallet(params: {
  recipientPublicKey: string;
  amountBaseUnits: bigint;
  memo?: string;
}): Promise<{ ok: true; txHashHex: string } | { ok: false; error: string }> {
  const cfg = getPaymentWalletConfig();
  if (!cfg) {
    return {
      ok: false,
      error:
        getPaymentWalletConfigError() ??
        "Payment wallet signing is not configured",
    };
  }
  if (params.amountBaseUnits <= 0n) {
    return { ok: false, error: "Refund amount must be greater than zero" };
  }
  return constructAndSubmit(
    "/api/v0/transfer-dao-coin",
    {
      SenderPublicKeyBase58Check: cfg.publicKey,
      ProfilePublicKeyBase58CheckOrUsername: DUSDC.creatorPublicKey,
      ReceiverPublicKeyBase58CheckOrUsername: params.recipientPublicKey.trim(),
      DAOCoinToTransferNanos: "0x" + params.amountBaseUnits.toString(16),
      MinFeeRateNanosPerKB: 1000,
      ExtraData: params.memo ? { memo: params.memo } : {},
    },
    cfg
  );
}

export async function getPaymentWalletDesoBalanceNanos(): Promise<number> {
  const publicKey = getDesoPaymentRecipientPublicKey();
  if (!publicKey) return 0;
  const res = await fetch(`${getDeSoNodeBaseUrl()}/api/v1/balance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({ PublicKeyBase58Check: publicKey }),
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as {
    ConfirmedBalanceNanos?: number;
    UnconfirmedBalanceNanos?: number;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(
      data.error || `Could not read payment wallet balance (${res.status})`
    );
  }
  const confirmed = Number(data.ConfirmedBalanceNanos);
  const unconfirmed = Number(data.UnconfirmedBalanceNanos);
  if (Number.isFinite(unconfirmed) && unconfirmed > 0) {
    return Math.floor(unconfirmed);
  }
  if (Number.isFinite(confirmed) && confirmed > 0) {
    return Math.floor(confirmed);
  }
  return 0;
}

/**
 * Sell DESO from the payment wallet for dUSDC on the DeSo on-chain market.
 * Uses an immediate-or-cancel ask so leftover DESO is not left sitting on the book.
 */
export async function swapDesoForDusdcFromPaymentWallet(params: {
  amountNanos: number;
}): Promise<
  | {
      ok: true;
      txHashHex: string;
      soldDeso?: string;
      boughtDusdc?: string;
    }
  | { ok: false; error: string }
> {
  const cfg = getPaymentWalletConfig();
  if (!cfg) {
    return {
      ok: false,
      error:
        getPaymentWalletConfigError() ??
        "Payment wallet signing is not configured",
    };
  }
  const amountNanos = Math.floor(params.amountNanos);
  if (!(amountNanos > 0)) {
    return { ok: false, error: "Swap amount must be greater than zero" };
  }

  const quantity = nanosToDesoQuantity(amountNanos);
  let transactionHex: string | undefined;
  let soldDeso: string | undefined;
  let boughtDusdc: string | undefined;
  try {
    const res = await fetch(
      `${getDeSoNodeBaseUrl()}/api/v0/create-dao-coin-market-order`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          TransactorPublicKeyBase58Check: cfg.publicKey,
          BuyingDAOCoinCreatorPublicKeyBase58Check: DUSDC.creatorPublicKey,
          SellingDAOCoinCreatorPublicKeyBase58Check: "DESO",
          Quantity: quantity,
          OperationType: "ASK",
          FillType: "IMMEDIATE_OR_CANCEL",
          MinFeeRateNanosPerKB: 1000,
        }),
      }
    );
    const data = (await res.json().catch(() => ({}))) as {
      TransactionHex?: string;
      error?: string;
      SimulatedExecutionResult?: {
        BuyingCoinQuantityFilled?: string;
        SellingCoinQuantityFilled?: string;
      };
    };
    if (!res.ok) {
      return {
        ok: false,
        error:
          data.error ||
          `create-dao-coin-market-order failed (${res.status})`,
      };
    }
    transactionHex = data.TransactionHex;
    soldDeso = data.SimulatedExecutionResult?.SellingCoinQuantityFilled;
    boughtDusdc = data.SimulatedExecutionResult?.BuyingCoinQuantityFilled;
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : "create-dao-coin-market-order failed",
    };
  }

  if (!transactionHex?.trim()) {
    return { ok: false, error: "Market order returned no transaction" };
  }

  try {
    const signedHex = await signPaymentWalletTx(transactionHex, cfg);
    const res = await fetch(`${getDeSoNodeBaseUrl()}/api/v0/submit-transaction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ TransactionHex: signedHex }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      TxnHashHex?: string;
      TransactionHashHex?: string;
      TransactionIDBase58Check?: string;
    };
    if (!res.ok) {
      const msg = data.error || `submit-transaction failed (${res.status})`;
      if (msg.includes("RuleErrorInsufficientBalance")) {
        return {
          ok: false,
          error: `Payment wallet ${cfg.publicKey} has insufficient DESO to convert this payment and pay the network fee.`,
        };
      }
      return { ok: false, error: formatPaymentSubmitError(msg, cfg) };
    }
    const txHashHex = (
      data.TxnHashHex ||
      data.TransactionHashHex ||
      data.TransactionIDBase58Check ||
      ""
    )
      .trim()
      .replace(/^0x/i, "");
    if (!txHashHex) {
      return {
        ok: false,
        error: "submit-transaction returned no transaction hash",
      };
    }
    return { ok: true, txHashHex, soldDeso, boughtDusdc };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "submit-transaction failed",
    };
  }
}

function nanosToDesoQuantity(nanos: number): string {
  const whole = Math.floor(nanos / 1_000_000_000);
  const frac = nanos % 1_000_000_000;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(9, "0")}`
    .replace(/0+$/, "")
    .replace(/\.$/, "");
}
