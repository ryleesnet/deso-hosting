/**
 * Server-side spends from the hosting payment wallet.
 *
 * Checkout funds arrive at DESO_PAYMENT_PUBLIC_KEY. Refunds need the matching
 * owner seed in DESO_PAYMENT_SEED_HEX. The billing DM derived key cannot spend
 * from this wallet.
 */

import { keygen, publicKeyToBase58Check, signTx } from "deso-protocol";
import { DUSDC } from "@/lib/deso-tokens";
import { getDeSoNodeBaseUrl } from "@/lib/deso-usd-rate";
import { getDesoPaymentRecipientPublicKey } from "@/lib/payment-public-key";

export type PaymentWalletConfig = {
  publicKey: string;
  seedHex: string;
};

function desoNetwork(): "mainnet" | "testnet" {
  const raw = process.env.DESO_NETWORK?.trim().toLowerCase();
  return raw === "testnet" ? "testnet" : "mainnet";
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
    const derived = publicKeyToBase58Check(keygen(seed).public, {
      network: desoNetwork(),
    });
    if (derived !== publicKey) {
      return "DESO_PAYMENT_SEED_HEX does not match DESO_PAYMENT_PUBLIC_KEY.";
    }
  } catch {
    return "DESO_PAYMENT_SEED_HEX is not a valid DeSo seed.";
  }
  return null;
}

export function getPaymentWalletConfig(): PaymentWalletConfig | null {
  if (getPaymentWalletConfigError()) return null;
  return {
    publicKey: getDesoPaymentRecipientPublicKey(),
    seedHex: process.env.DESO_PAYMENT_SEED_HEX!.trim(),
  };
}

export function paymentWalletCanSend(): boolean {
  return getPaymentWalletConfig() != null;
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
    const signedHex = await signTx(transactionHex, cfg.seedHex);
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
          error: `Payment wallet ${cfg.publicKey} has insufficient balance for this refund or its DESO fee.`,
        };
      }
      return { ok: false, error: msg };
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
