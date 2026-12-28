/**
 * Firestore-backed payment wallet settings.
 *
 * Doc path: `app_settings/payments`.
 */

import { getDb as getFirestoreDb } from "@/lib/db-store";

const COL = "app_settings";
const DOC_ID = "payments";

export type PaymentSettings = {
  /**
   * When true, newly verified DESO payments to the hosting wallet are sold
   * for dUSDC on the DeSo on-chain market.
   */
  autoConvertDesoToDusdc: boolean;
  updatedAt?: string;
};

interface RawDoc {
  autoConvertDesoToDusdc?: unknown;
  updatedAt?: unknown;
}

let cached: { value: PaymentSettings; expiresAt: number } | null = null;
const CACHE_TTL_MS = 5_000;

function asBoolean(v: unknown): boolean {
  return v === true;
}

function asTrimmedString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s : undefined;
}

export async function getPaymentSettings(): Promise<PaymentSettings> {
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.value;

  let value: PaymentSettings = { autoConvertDesoToDusdc: false };
  try {
    const snap = await getFirestoreDb().collection(COL).doc(DOC_ID).get();
    if (snap.exists) {
      const raw = (snap.data() ?? {}) as RawDoc;
      value = {
        autoConvertDesoToDusdc: asBoolean(raw.autoConvertDesoToDusdc),
        updatedAt: asTrimmedString(raw.updatedAt),
      };
    }
  } catch (err) {
    console.warn(
      "[payment-settings] failed to read Firestore settings; using defaults:",
      err
    );
  }

  cached = { value, expiresAt: now + CACHE_TTL_MS };
  return value;
}

export async function setPaymentSettings(patch: {
  autoConvertDesoToDusdc?: boolean;
}): Promise<PaymentSettings> {
  const current = await getPaymentSettings();
  const next: PaymentSettings = {
    autoConvertDesoToDusdc:
      typeof patch.autoConvertDesoToDusdc === "boolean"
        ? patch.autoConvertDesoToDusdc
        : current.autoConvertDesoToDusdc,
    updatedAt: new Date().toISOString(),
  };
  await getFirestoreDb().collection(COL).doc(DOC_ID).set(next, { merge: true });
  cached = { value: next, expiresAt: Date.now() + CACHE_TTL_MS };
  return next;
}
