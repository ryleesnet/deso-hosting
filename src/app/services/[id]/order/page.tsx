"use client";

import { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { useAuth } from "@/contexts/AuthContext";
import { payWithDeSo, payWithDUSDC, formatDesoDisplay } from "@/lib/deso";
import { formatUsdCents } from "@/lib/pricing";
import type { PaymentToken } from "@/lib/deso-tokens";
import { formatDusdcAmount } from "@/lib/deso-tokens";
import {
  extraDisksAddonUsdCents,
  extraDisksProvisionedGbTotal,
  extraDiskTierMenuLabel,
} from "@/lib/extra-disk-pricing";
import {
  EXTRA_DISK_TIER_SIZES_GB,
  labelExtraDiskTierGb,
} from "@/lib/extra-disks";
import { apiFetch } from "@/lib/api-client";
import { ORDER_TERMS_REVISION } from "@/lib/terms-revision";
import { effectiveTemplatesForCheckout } from "@/lib/image-profiles";
import {
  VM_DISPLAY_NAME_MAX_LEN,
  validateVmDisplayName,
} from "@/lib/vm-name";
import { PayPalButton } from "@/components/PayPalButton";
import { useVpsCreationEnabled } from "@/components/useVpsCreationEnabled";
import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";

const PAYMENT_PUBLIC_KEY =
  process.env.NEXT_PUBLIC_DESO_PAYMENT_PUBLIC_KEY || "";
const PAYPAL_PUBLIC_CLIENT_ID =
  process.env.NEXT_PUBLIC_PAYPAL_CLIENT_ID?.trim() || "";

type QuotePayload = {
  usdCents: number;
  usdFormatted: string;
  amountNanos: number;
  desoFormatted: string;
  usdPerDeso: number;
  rateSource: string;
  paypalSurchargeCents: number;
  paypalSurchargeFormatted: string;
  paypalUsdCents: number;
  paypalUsdFormatted: string;
  paypalSurchargePercent: number;
  paypalSurchargeFixedCents: number;
};

type OrderService = {
  id: string;
  name: string;
  description: string;
  vcpu: number;
  ram: number;
  storage: number;
  priceUsdCents: number;
  pricePreviewNanos?: number;
  desoRateSource?: string;
  proxmoxTemplate?: number;
  imageProfiles?: { id: string; label: string; templateVmid?: number; imageFile?: string }[];
};

function parseEnvInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

type SshAccessMode = "none" | "paste" | "generate";

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export default function OrderPage() {
  const params = useParams();
  const router = useRouter();
  const { user } = useAuth();
  const { creationEnabled, loaded: capacityLoaded } = useVpsCreationEnabled();
  const [service, setService] = useState<OrderService | null>(null);
  const [quote, setQuote] = useState<QuotePayload | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [ordering, setOrdering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [extraDisksGb, setExtraDisksGb] = useState<number[]>([]);
  const [selectedTierGb, setSelectedTierGb] = useState<number>(
    EXTRA_DISK_TIER_SIZES_GB[0]!
  );
  const [sshAccess, setSshAccess] = useState<SshAccessMode>("none");
  const [sshPublicKeyDraft, setSshPublicKeyDraft] = useState("");
  const [orderKeyBundle, setOrderKeyBundle] = useState<{
    orderId: string;
    privateKey: string;
    publicLine: string;
  } | null>(null);
  const [orderKeyCopyHint, setOrderKeyCopyHint] = useState<string | null>(null);
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [paymentToken, setPaymentToken] = useState<PaymentToken>("DESO");
  /**
   * "random" mirrors the historical behavior (server generates
   * `deso-<orderId prefix>`). "custom" reveals the input so the buyer can
   * pick their own Proxmox display name.
   */
  const [vmNameMode, setVmNameMode] = useState<"random" | "custom">("random");
  const [vmNameDraft, setVmNameDraft] = useState("");
  const vmNameValidation = useMemo(() => {
    if (vmNameMode !== "custom") return null;
    if (!vmNameDraft.trim()) return null;
    return validateVmDisplayName(vmNameDraft);
  }, [vmNameMode, vmNameDraft]);
  /** Catalogue image profile ID for provisioning (ignored when plan has ≤1 implicit image). */
  const [selectedImageProfileId, setSelectedImageProfileId] = useState("");
  /** Global catalogue from `/api/os-templates` (database). */
  const [hostedProfiles, setHostedProfiles] = useState<
    { id: string; label: string; templateVmid?: number; imageFile?: string }[]
  >([]);

  const imageProfilesCatalog = useMemo(
    () =>
      service ? effectiveTemplatesForCheckout(service, hostedProfiles) : [],
    [service, hostedProfiles]
  );

  useEffect(() => {
    fetch("/api/os-templates")
      .then((r) => r.json())
      .then((d) =>
        setHostedProfiles(
          Array.isArray((d as { profiles?: unknown }).profiles)
            ? (d as { profiles: { id: string; label: string; templateVmid?: number; imageFile?: string }[] })
                .profiles
            : []
        )
      )
      .catch(() => setHostedProfiles([]));
  }, []);

  useEffect(() => {
    if (!service) return;
    const profiles = effectiveTemplatesForCheckout(service, hostedProfiles);
    const firstId = profiles[0]?.id ?? "";
    setSelectedImageProfileId((prev) =>
      prev && profiles.some((p) => p.id === prev) ? prev : firstId
    );
  }, [service, hostedProfiles]);

  const maxExtraCount = useMemo(
    () =>
      Math.min(
        26,
        parseEnvInt(process.env.NEXT_PUBLIC_PROVISION_MAX_EXTRA_DISKS, 8)
      ),
    []
  );
  const extraAddonCents = useMemo(
    () => extraDisksAddonUsdCents(extraDisksGb),
    [extraDisksGb]
  );
  const provisionedExtraGb = useMemo(
    () => extraDisksProvisionedGbTotal(extraDisksGb),
    [extraDisksGb]
  );

  useEffect(() => {
    if (capacityLoaded && !creationEnabled) {
      router.push("/services");
    }
  }, [capacityLoaded, creationEnabled, router]);

  useEffect(() => {
    if (!user) {
      router.push("/");
      return;
    }
    // apiFetch attaches the caller's JWT so testing (admin-only) plans resolve
    // for admins — plain fetch would get a 404 because the server can't tell
    // the anonymous request is from an admin.
    apiFetch(`/api/services/${params.id}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error) throw new Error(data.error);
        setService(data as OrderService);
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [params.id, user, router]);

  useEffect(() => {
    if (!service || service.priceUsdCents == null) {
      setQuote(null);
      return;
    }
    const usdCentsTotal = service.priceUsdCents + extraDisksAddonUsdCents(extraDisksGb);
    let cancelled = false;
    setQuoteLoading(true);
    setQuoteError(null);
    fetch(`/api/pricing/quote?usdCents=${usdCentsTotal}`)
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        if (data.error) throw new Error(data.error);
        setQuote(data as QuotePayload);
      })
      .catch((e) => {
        if (!cancelled) {
          setQuoteError(e instanceof Error ? e.message : "Could not load quote");
          setQuote(null);
        }
      })
      .finally(() => {
        if (!cancelled) setQuoteLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [service, extraDisksGb]);

  function addExtraDisk() {
    setError(null);
    if (extraDisksGb.length >= maxExtraCount) {
      setError(`At most ${maxExtraCount} additional disks.`);
      return;
    }
    setExtraDisksGb((prev) => [...prev, selectedTierGb]);
  }

  function removeExtraDisk(index: number) {
    setExtraDisksGb((prev) => prev.filter((_, i) => i !== index));
  }

  /**
   * Build the request body for `/api/orders/create` (DeSo/dUSDC path) or
   * `/api/paypal/capture-order` (PayPal path). Both endpoints accept the same
   * order-shape fields, so we compose them once.
   */
  function buildOrderCreatePayload(extras: Record<string, unknown>) {
    if (!user || !service) return null;
    const profilesCheckout = effectiveTemplatesForCheckout(
      service,
      hostedProfiles
    );
    return {
      serviceId: service.id,
      desoUsername: user.username,
      vmDisplayName:
        vmNameMode === "custom" && vmNameDraft.trim()
          ? vmNameDraft.trim()
          : undefined,
      extraDisksGb: extraDisksGb.length ? extraDisksGb : undefined,
      ...(profilesCheckout.length
        ? {
            imageProfileId:
              selectedImageProfileId || profilesCheckout[0]!.id,
          }
        : {}),
      sshAccess: sshAccess === "none" ? "none" : sshAccess,
      sshPublicKey:
        sshAccess === "paste" ? sshPublicKeyDraft.trim() : undefined,
      acceptedTermsRevision: ORDER_TERMS_REVISION,
      ...extras,
    };
  }

  /** Shared post-order flow: show generated SSH key modal or redirect to dashboard. */
  function afterOrderResponse(
    data: {
      generatedSshPrivateKey?: string;
      generatedSshPublicKeyLine?: string;
      order?: { id?: string };
    }
  ) {
    if (
      typeof data.generatedSshPrivateKey === "string" &&
      typeof data.generatedSshPublicKeyLine === "string" &&
      data.order?.id
    ) {
      setOrderKeyCopyHint(null);
      setOrderKeyBundle({
        orderId: data.order.id,
        privateKey: data.generatedSshPrivateKey,
        publicLine: data.generatedSshPublicKeyLine,
      });
      return;
    }
    router.replace("/dashboard");
  }

  /**
   * Common pre-flight for both DeSo and PayPal checkouts. Returns `false` if
   * a validation error was surfaced (caller should abort).
   */
  function validateOrderInputs(): boolean {
    if (!user || !service) return false;
    if (!acceptedTerms) {
      setError(
        "You must agree to the Terms of Service & Acceptable Use Policy before completing your purchase."
      );
      return false;
    }
    if (vmNameMode === "custom") {
      const trimmed = vmNameDraft.trim();
      if (!trimmed) {
        setError("Enter a VM name, or choose Auto-generate.");
        return false;
      }
      const v = validateVmDisplayName(trimmed);
      if (!v.ok) {
        setError(v.error);
        return false;
      }
    }
    const profilesCheckout = effectiveTemplatesForCheckout(
      service,
      hostedProfiles
    );
    if (
      profilesCheckout.length > 0 &&
      (!selectedImageProfileId ||
        !profilesCheckout.some((p) => p.id === selectedImageProfileId))
    ) {
      setError("Choose an operating system image for this VPS.");
      return false;
    }
    if (sshAccess === "paste" && !sshPublicKeyDraft.trim()) {
      setError(
        "Paste your SSH public key, or choose password-only / generate a new key."
      );
      return false;
    }
    return true;
  }

  async function handleOrder() {
    if (!creationEnabled) {
      setError(NEW_VPS_CAPACITY_MESSAGE);
      return;
    }
    if (!user || !service || !PAYMENT_PUBLIC_KEY) {
      if (!PAYMENT_PUBLIC_KEY) setError("Payment not configured. Contact admin.");
      return;
    }
    if (!validateOrderInputs()) return;

    const totalUsdCents =
      service.priceUsdCents + extraDisksAddonUsdCents(extraDisksGb);

    let payNanos = quote?.amountNanos;
    if (payNanos == null) {
      try {
        const res = await fetch(
          `/api/pricing/quote?usdCents=${totalUsdCents}`
        );
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "Quote failed");
        payNanos = data.amountNanos as number;
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not get DeSo amount");
        return;
      }
    }

    setOrdering(true);
    setError(null);
    let heldCheckoutIp = false;
    let paymentSubmitted = false;
    try {
      const holdRes = await apiFetch("/api/checkout/ip-hold", { method: "POST" });
      const holdData = (await holdRes.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!holdRes.ok || holdData.error) {
        throw new Error(holdData.error || NEW_VPS_CAPACITY_MESSAGE);
      }
      heldCheckoutIp = true;

      const memo = `DeSoHosting: ${service.name} (${formatUsdCents(totalUsdCents)})`;
      const paymentResult =
        paymentToken === "DUSDC"
          ? await payWithDUSDC(PAYMENT_PUBLIC_KEY, totalUsdCents, memo)
          : await payWithDeSo(PAYMENT_PUBLIC_KEY, payNanos, memo);
      paymentSubmitted = true;
      const txHash =
        (paymentResult as { submittedTransactionResponse?: { TxnHashHex?: string; TransactionHashHex?: string } })?.submittedTransactionResponse?.TxnHashHex ||
        (paymentResult as { submittedTransactionResponse?: { TransactionHashHex?: string } })?.submittedTransactionResponse?.TransactionHashHex ||
        (paymentResult as { constructedTransactionResponse?: { TransactionIDHex?: string } })?.constructedTransactionResponse?.TransactionIDHex;
      if (!txHash) {
        throw new Error(
          "Payment submitted, but no transaction hash was returned. Contact support with your DeSo payment details before retrying."
        );
      }

      const payload = buildOrderCreatePayload({
        txHash,
        paymentToken,
      });
      if (!payload) throw new Error("Order not ready");
      const res = await apiFetch("/api/orders/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      heldCheckoutIp = false;
      afterOrderResponse(data);
    } catch (e: unknown) {
      if (heldCheckoutIp && !paymentSubmitted) {
        await apiFetch("/api/checkout/ip-hold", { method: "DELETE" }).catch(
          () => undefined
        );
      }
      setError(e instanceof Error ? e.message : "Order failed");
    } finally {
      setOrdering(false);
    }
  }

  /**
   * PayPal `createSubscription` callback: hits our server for the plan id
   * that matches the current priced snapshot (base + surcharge) and returns
   * it back to the PayPal SDK. Also passes a `custom_id` binding the buyer
   * to their DeSo public key so the server can verify ownership on capture.
   */
  async function handlePaypalCreateSubscription(): Promise<{
    paypalPlanId: string;
    customId?: string;
  }> {
    if (!creationEnabled) throw new Error(NEW_VPS_CAPACITY_MESSAGE);
    if (!user || !service) throw new Error("Not ready");
    if (!validateOrderInputs()) {
      throw new Error(
        "Please resolve the highlighted issue above before continuing to PayPal."
      );
    }
    const res = await apiFetch("/api/paypal/create-subscription", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        intent: "new_order",
        serviceId: service.id,
        extraDisksGb: extraDisksGb.length ? extraDisksGb : undefined,
      }),
    });
    const data = (await res.json()) as { error?: string; paypalPlanId?: string };
    if (!res.ok || !data.paypalPlanId) {
      throw new Error(data.error || "Could not create PayPal plan");
    }
    return {
      paypalPlanId: data.paypalPlanId,
      customId: `deso:${user.publicKey}`,
    };
  }

  /** PayPal `onApprove`: send the PayPal subscription id to our server to create the order and start provisioning. */
  async function handlePaypalApprove(paypalSubscriptionId: string) {
    if (!user || !service) return;
    setOrdering(true);
    setError(null);
    try {
      const payload = buildOrderCreatePayload({ paypalSubscriptionId });
      if (!payload) throw new Error("Order not ready");
      const res = await apiFetch("/api/paypal/capture-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "PayPal checkout failed");
      afterOrderResponse(data);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "PayPal checkout failed");
    } finally {
      setOrdering(false);
    }
  }

  async function releasePaypalCheckoutHold() {
    await apiFetch("/api/checkout/ip-hold", { method: "DELETE" }).catch(
      () => undefined
    );
  }

  if (loading || !user) return null;

  if (error && !service) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <p className="text-red-400">{error}</p>
        <button
          onClick={() => router.push("/services")}
          className="mt-4 text-[var(--accent)] hover:underline"
        >
          Back to Services
        </button>
      </div>
    );
  }

  if (!service) return null;

  const planUsdLine = formatUsdCents(service.priceUsdCents);
  const totalUsdLine = formatUsdCents(service.priceUsdCents + extraAddonCents);
  const previewDeso =
    quote?.desoFormatted ??
    (service.pricePreviewNanos != null
      ? formatDesoDisplay(service.pricePreviewNanos)
      : null);

  return (
    <div className="mx-auto max-w-2xl px-4 py-8 sm:py-16">
      {orderKeyBundle && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ssh-key-save-title"
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-[var(--card-border)] bg-[var(--card)] p-6 text-[var(--foreground)] shadow-xl">
            <h2
              id="ssh-key-save-title"
              className="text-lg font-semibold text-orange-400"
            >
              Download your new SSH private key
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-[var(--muted)]">
              This key is shown <span className="font-medium text-[var(--foreground)]">only now</span>.
              We do not store it. Save the file somewhere safe, or you will lose SSH access
              except via password/console.
            </p>
            <p className="mt-3 text-xs text-[var(--muted)]">
              Public key installed on the VM (already saved to your order):
            </p>
            <div className="mt-1 rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 font-mono text-xs break-all text-[var(--foreground)]">
              {orderKeyBundle.publicLine}
            </div>
            <label className="mt-4 block text-xs font-medium text-[var(--muted)]">
              Private key
            </label>
            <textarea
              readOnly
              className="mt-1 max-h-48 w-full resize-y rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 font-mono text-xs text-[var(--foreground)]"
              value={orderKeyBundle.privateKey}
              rows={10}
            />
            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <button
                type="button"
                className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)]"
                onClick={() =>
                  downloadTextFile(
                    `deso-hosting-${orderKeyBundle.orderId.slice(0, 8)}.key`,
                    orderKeyBundle.privateKey
                  )
                }
              >
                Download private key
              </button>
              <button
                type="button"
                className="rounded-lg border border-[var(--card-border)] px-4 py-2 text-sm hover:bg-[var(--background)]"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(
                      orderKeyBundle.privateKey
                    );
                    setOrderKeyCopyHint("Copied to clipboard.");
                  } catch {
                    setOrderKeyCopyHint(
                      "Could not copy automatically — select the text above."
                    );
                  }
                }}
              >
                Copy private key
              </button>
            </div>
            {orderKeyCopyHint && (
              <p className="mt-2 text-xs text-green-400" role="status">
                {orderKeyCopyHint}
              </p>
            )}
            <button
              type="button"
              className="mt-6 w-full rounded-lg border border-[var(--card-border)] py-3 text-sm font-medium hover:bg-[var(--background)]"
              onClick={() => {
                setOrderKeyBundle(null);
                setOrderKeyCopyHint(null);
                router.replace("/dashboard");
              }}
            >
              I&apos;ve saved it — go to dashboard
            </button>
          </div>
        </div>
      )}
      <h1 className="text-xl font-bold sm:text-2xl">Complete Order</h1>
      <div className="mt-6 rounded-2xl border border-[var(--card-border)] bg-[var(--card)] p-4 sm:p-6">
        <h3 className="text-lg font-semibold sm:text-xl">{service.name}</h3>
        <p className="mt-2 text-sm text-[var(--muted)] sm:text-base">{service.description}</p>
        <div className="mt-4 flex flex-col gap-2 text-sm sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <span className="min-w-0 text-[var(--muted)]">{service.vcpu} vCPU · {service.ram / 1024} GB Memory · {service.storage} GB</span>
          <span className="shrink-0 font-semibold text-[var(--accent)]">{totalUsdLine}/mo</span>
        </div>

        <div className="mt-6 rounded-xl border border-[var(--card-border)] bg-[var(--background)]/50 p-4">
          <h4 className="text-sm font-semibold text-[var(--foreground)]">
            Payment confirmation
          </h4>
          <p className="mt-2 text-sm text-[var(--muted)]">
            Plan price is set in USD. When you add extra disks, each tier in the menu shows its
            monthly USD add-on for that volume. DeSo amount follows the current exchange rate.
          </p>
          <dl className="mt-3 space-y-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-[var(--muted)]">Plan (monthly)</dt>
              <dd className="font-medium tabular-nums">{planUsdLine}</dd>
            </div>
            {extraAddonCents > 0 && (
              <div className="flex justify-between gap-4">
                <dt className="text-[var(--muted)]">
                  Extra disks ({provisionedExtraGb} GB)
                </dt>
                <dd className="font-medium tabular-nums">
                  +{formatUsdCents(extraAddonCents)}
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-4 border-t border-[var(--card-border)] pt-2">
              <dt className="text-[var(--foreground)]">Total USD (monthly)</dt>
              <dd className="font-semibold tabular-nums">{totalUsdLine}</dd>
            </div>
            {paymentToken === "DESO" ? (
              <div className="flex justify-between gap-4">
                <dt className="text-[var(--muted)]">DeSo (this charge)</dt>
                <dd className="font-medium tabular-nums text-[var(--accent)]">
                  {quoteLoading && !previewDeso ? (
                    <span className="text-[var(--muted)]">Loading…</span>
                  ) : previewDeso ? (
                    <>{previewDeso} DESO</>
                  ) : (
                    <span className="text-red-400">—</span>
                  )}
                </dd>
              </div>
            ) : paymentToken === "DUSDC" ? (
              <div className="flex justify-between gap-4">
                <dt className="text-[var(--muted)]">dUSDC (this charge)</dt>
                <dd className="font-medium tabular-nums text-[var(--accent)]">
                  {formatDusdcAmount(
                    service.priceUsdCents + extraAddonCents
                  )}
                </dd>
              </div>
            ) : (
              <>
                {quote && quote.paypalSurchargeCents > 0 && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-[var(--muted)]">
                      PayPal fee ({quote.paypalSurchargePercent}% + {formatUsdCents(quote.paypalSurchargeFixedCents)})
                    </dt>
                    <dd className="font-medium tabular-nums">
                      +{quote.paypalSurchargeFormatted}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-4">
                  <dt className="text-[var(--muted)]">PayPal (this charge)</dt>
                  <dd className="font-medium tabular-nums text-[var(--accent)]">
                    {quote
                      ? quote.paypalUsdFormatted
                      : formatUsdCents(service.priceUsdCents + extraAddonCents)}
                  </dd>
                </div>
              </>
            )}
            {paymentToken === "DESO" && quote && (
              <p className="pt-1 text-xs text-[var(--muted)]">
                Rate: ~${quote.usdPerDeso.toFixed(4)} USD per 1 DESO
                {quote.rateSource === "env"
                  ? " (from DESO_USD_PRICE)"
                  : " (from DeSo node exchange rate)"}
              </p>
            )}
            {paymentToken === "DUSDC" && (
              <p className="pt-1 text-xs text-[var(--muted)]">
                Fixed peg: 1 dUSDC = $1 (wrapped USDC on DeSo)
              </p>
            )}
            {paymentToken === "PAYPAL" && (
              <p className="pt-1 text-xs text-[var(--muted)]">
                PayPal auto-renews this subscription every month at the price
                shown. Cancel anytime from your dashboard or from PayPal.
              </p>
            )}
          </dl>
          {quoteError && paymentToken === "DESO" && (
            <p className="mt-2 text-xs text-red-400">{quoteError}</p>
          )}
          <div className="mt-4">
            <p className="text-xs font-medium text-[var(--muted)]">Pay with</p>
            <div
              className="mt-2 flex flex-wrap gap-2"
              role="radiogroup"
              aria-label="Payment token"
            >
              {(
                [
                  { id: "DESO" as const, label: "DESO" },
                  { id: "DUSDC" as const, label: "dUSDC" },
                  ...(PAYPAL_PUBLIC_CLIENT_ID
                    ? [{ id: "PAYPAL" as const, label: "PayPal" }]
                    : []),
                ]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={paymentToken === opt.id}
                  disabled={ordering}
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
            <p className="mt-1 text-xs text-[var(--muted)]">
              {paymentToken === "PAYPAL"
                ? "PayPal charges the price above (base + PayPal fee) every month and auto-renews until you cancel."
                : "dUSDC is the USD-pegged wrapped-USDC DeSo Token (1 dUSDC ≈ $1). Your Identity wallet must hold a balance and will prompt for a token-transfer permission."}
            </p>
          </div>
        </div>

        {imageProfilesCatalog.length > 0 ? (
          <div className="mt-6 border-t border-[var(--card-border)] pt-4">
            <h4 className="text-sm font-semibold text-[var(--foreground)]">
              Operating system
            </h4>
            <p className="mt-1 text-xs text-[var(--muted)]">Available Options</p>
            {imageProfilesCatalog.length === 1 ? (
              <p className="mt-2 text-sm text-[var(--foreground)]">
                {imageProfilesCatalog[0]!.label}
              </p>
            ) : (
              <div className="mt-3">
                <label htmlFor="checkout-os-image" className="sr-only">
                  Operating system image
                </label>
                <select
                  id="checkout-os-image"
                  value={
                    selectedImageProfileId ||
                    imageProfilesCatalog[0]?.id ||
                    ""
                  }
                  onChange={(e) => {
                    setSelectedImageProfileId(e.target.value);
                    setError(null);
                  }}
                  className="w-full max-w-md rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 text-sm"
                >
                  {imageProfilesCatalog.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        ) : null}

        <div className="mt-6 border-t border-[var(--card-border)] pt-4">
          <h4 className="text-sm font-semibold text-[var(--foreground)]">
            VM name (optional)
          </h4>
          <p className="mt-1 text-xs text-[var(--muted)]">
            The display name shown in Proxmox and on your dashboard. You can
            rename it later from the VM details page.
          </p>
          <div className="mt-3 flex flex-col gap-2">
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="radio"
                name="vm-name-mode"
                className="mt-1"
                checked={vmNameMode === "random"}
                onChange={() => {
                  setVmNameMode("random");
                  setError(null);
                }}
              />
              <span>
                <span className="font-medium text-[var(--foreground)]">
                  Auto-generate a name
                </span>
                <span className="block text-xs text-[var(--muted)]">
                  We&apos;ll pick <code className="rounded bg-[var(--background)] px-1">deso-XXXXXXXX</code>{" "}
                  based on your order ID.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="radio"
                name="vm-name-mode"
                className="mt-1"
                checked={vmNameMode === "custom"}
                onChange={() => {
                  setVmNameMode("custom");
                  setError(null);
                }}
              />
              <span>
                <span className="font-medium text-[var(--foreground)]">
                  Choose my own name
                </span>
                <span className="block text-xs text-[var(--muted)]">
                  Letters, digits, dots, and hyphens only (max {VM_DISPLAY_NAME_MAX_LEN} characters).
                </span>
              </span>
            </label>
          </div>
          {vmNameMode === "custom" && (
            <div className="mt-3">
              <label htmlFor="vm-display-name" className="sr-only">
                VM display name
              </label>
              <input
                id="vm-display-name"
                type="text"
                value={vmNameDraft}
                onChange={(e) => {
                  setVmNameDraft(e.target.value);
                  setError(null);
                }}
                placeholder="my-web-server"
                maxLength={VM_DISPLAY_NAME_MAX_LEN}
                autoComplete="off"
                spellCheck={false}
                className="w-full max-w-md rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 font-mono text-sm text-[var(--foreground)]"
              />
              {vmNameValidation && !vmNameValidation.ok && (
                <p className="mt-1 text-xs text-red-400">
                  {vmNameValidation.error}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="mt-6 border-t border-[var(--card-border)] pt-4">
          <h4 className="text-sm font-semibold text-[var(--foreground)]">
            SSH access (optional)
          </h4>
          <p className="mt-1 text-xs text-[var(--muted)]">
            Add your public key to the VM&apos;s cloud-init <code className="rounded bg-[var(--background)] px-1">authorized_keys</code> for the
            Linux user created on first boot. You can still use the password from your dashboard.
          </p>
          <div className="mt-3 flex flex-col gap-2">
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="radio"
                name="ssh-access"
                className="mt-1"
                checked={sshAccess === "none"}
                onChange={() => {
                  setSshAccess("none");
                  setError(null);
                }}
              />
              <span>
                <span className="font-medium text-[var(--foreground)]">Password only</span>
                <span className="block text-xs text-[var(--muted)]">
                  No SSH public key added to cloud-init.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="radio"
                name="ssh-access"
                className="mt-1"
                checked={sshAccess === "paste"}
                onChange={() => {
                  setSshAccess("paste");
                  setError(null);
                }}
              />
              <span>
                <span className="font-medium text-[var(--foreground)]">Paste my public key</span>
                <span className="block text-xs text-[var(--muted)]">
                  Typically one line starting with <code className="rounded bg-[var(--background)] px-1">ssh-ed25519</code> or{" "}
                  <code className="rounded bg-[var(--background)] px-1">ssh-rsa</code>.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="radio"
                name="ssh-access"
                className="mt-1"
                checked={sshAccess === "generate"}
                onChange={() => {
                  setSshAccess("generate");
                  setError(null);
                }}
              />
              <span>
                <span className="font-medium text-[var(--foreground)]">Generate a new key pair</span>
                <span className="block text-xs text-[var(--muted)]">
                  We add the public key to the VM. After checkout you must download the private key once — we never store it.
                </span>
              </span>
            </label>
          </div>
          {sshAccess === "paste" && (
            <div className="mt-3">
              <label
                htmlFor="ssh-pubkey"
                className="text-xs font-medium text-[var(--muted)]"
              >
                Public key(s); one per line (max 8)
              </label>
              <textarea
                id="ssh-pubkey"
                value={sshPublicKeyDraft}
                onChange={(e) => {
                  setSshPublicKeyDraft(e.target.value);
                  setError(null);
                }}
                placeholder="ssh-ed25519 AAAA... comment@machine"
                rows={4}
                className="mt-1 w-full rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 font-mono text-xs text-[var(--foreground)]"
              />
            </div>
          )}
        </div>

        <div className="mt-6 border-t border-[var(--card-border)] pt-4">
          <h4 className="text-sm font-semibold text-[var(--foreground)]">
            Additional disks (optional)
          </h4>
          <p className="mt-1 text-xs text-[var(--muted)]">
            Extra data volumes on the same storage as the plan disk (max {maxExtraCount} disks).
            Each size in the menu includes that disk&apos;s monthly USD add-on. You partition and mount
            them in the guest after boot.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {extraDisksGb.map((gb, i) => (
              <span
                key={`extra-${i}`}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--card-border)] bg-[var(--background)]/40 px-2 py-1 text-sm"
              >
                {labelExtraDiskTierGb(gb)}
                <button
                  type="button"
                  onClick={() => removeExtraDisk(i)}
                  className="ml-1 rounded px-1 text-[var(--muted)] hover:bg-[var(--card-border)] hover:text-[var(--foreground)]"
                  aria-label={`Remove ${labelExtraDiskTierGb(gb)} disk`}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
            <label className="sr-only" htmlFor="extra-disk-tier">
              Extra disk size
            </label>
            <select
              id="extra-disk-tier"
              value={selectedTierGb}
              onChange={(e) => setSelectedTierGb(Number(e.target.value))}
              className="w-full rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 text-sm sm:max-w-xs"
            >
              {EXTRA_DISK_TIER_SIZES_GB.map((gb) => (
                <option key={gb} value={gb}>
                  {extraDiskTierMenuLabel(gb)}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={addExtraDisk}
              disabled={extraDisksGb.length >= maxExtraCount}
              className="rounded-lg border border-[var(--card-border)] px-4 py-2 text-sm font-medium hover:bg-[var(--card)] disabled:opacity-40"
            >
              Add disk
            </button>
          </div>
        </div>
        {error && (
          <p className="mt-4 text-sm text-red-400">{error}</p>
        )}
        <div className="mt-6 border-t border-[var(--card-border)] pt-4">
          <label className="flex cursor-pointer items-start gap-3 text-sm leading-snug">
            <input
              type="checkbox"
              checked={acceptedTerms}
              onChange={(e) => {
                setAcceptedTerms(e.target.checked);
                setError(null);
              }}
              className="mt-1 h-4 w-4 shrink-0 rounded border-[var(--card-border)] accent-[var(--accent)]"
            />
            <span className="text-[var(--muted)]">
              I have read and agree to the{" "}
              <Link
                href="/terms"
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-[var(--accent)] underline hover:no-underline"
              >
                Terms of Service &amp; Acceptable Use Policy
              </Link>
              . I understand prohibited uses may result in immediate suspension without
              refund.
            </span>
          </label>
        </div>
        {paymentToken === "PAYPAL" ? (
          <div className="mt-6">
            {ordering && (
              <p className="mb-2 text-sm text-[var(--muted)]">Processing…</p>
            )}
            <PayPalButton
              clientId={PAYPAL_PUBLIC_CLIENT_ID}
              onCreateSubscription={handlePaypalCreateSubscription}
              onApprove={handlePaypalApprove}
              onCancel={() => {
                void releasePaypalCheckoutHold();
              }}
              onError={(err) => {
                void releasePaypalCheckoutHold();
                setError(
                  err instanceof Error
                    ? err.message
                    : "PayPal reported an error. Please try again."
                );
              }}
              disabled={
                ordering ||
                !creationEnabled ||
                !acceptedTerms ||
                (vmNameMode === "custom" &&
                  vmNameValidation !== null &&
                  !vmNameValidation.ok)
              }
              refreshKey={JSON.stringify({
                extra: extraDisksGb,
                terms: acceptedTerms,
                vm: vmNameMode === "custom" ? vmNameDraft.trim() : "auto",
                img: selectedImageProfileId,
                ssh: sshAccess,
              })}
            />
            <p className="mt-2 text-xs text-[var(--muted)]">
              You&apos;ll be redirected to a PayPal popup to authorize the monthly
              subscription. A public IP is reserved for 30 minutes while checkout
              completes. Provisioning starts as soon as PayPal confirms the
              subscription.
            </p>
          </div>
        ) : (
          <button
            onClick={handleOrder}
            disabled={
              ordering ||
              !creationEnabled ||
              (paymentToken === "DESO" && (quoteLoading || !!quoteError)) ||
              !acceptedTerms ||
              (vmNameMode === "custom" &&
                vmNameValidation !== null &&
                !vmNameValidation.ok)
            }
            className="mt-6 w-full rounded-lg bg-[var(--accent)] py-3 font-medium text-[var(--background)] transition hover:bg-[var(--accent-muted)] disabled:opacity-50"
          >
            {ordering
              ? "Processing..."
              : paymentToken === "DUSDC"
                ? "Pay with dUSDC & Order"
                : "Pay with DeSo & Order"}
          </button>
        )}
        {paymentToken !== "PAYPAL" ? (
          <p className="mt-2 text-xs text-[var(--muted)]">
            A public IP is reserved for 30 minutes when payment starts, so the
            VPS can still be created after you pay.
          </p>
        ) : null}
      </div>
    </div>
  );
}
