/**
 * Appwrite TablesDB client for the self-hosted MongoDB-backed instance.
 * Uses the REST API directly so production builds do not depend on the
 * node-appwrite package.
 * Server-side only.
 */

import { config as loadEnv } from "dotenv";
import path from "path";

export const APPWRITE_COLLECTIONS = [
  "accounting_manual_payments",
  "accounting_marks",
  "admin_public_keys",
  "akaunting_contacts",
  "akaunting_payments",
  "app_settings",
  "billing_dm_notifications",
  "checkout_ip_holds",
  "deso_dusdc_conversions",
  "ip_hold_reservations",
  "order_payment_claims",
  "orders",
  "os_templates",
  "payment_refunds",
  "paypal_events",
  "paypal_plans",
  "proxmox_host_config",
  "public_ips",
  "public_ips_config",
  "renewal_txs",
  "services",
  "subscriptions",
  "user_private_networks",
  "vps_waitlist",
] as const;

const TABLE_COLUMNS = [
  { key: "firestoreId", type: "varchar", size: 768, required: true },
  { key: "payload", type: "mediumtext", required: true },
  { key: "userId", type: "varchar", size: 256, required: false },
  { key: "status", type: "varchar", size: 64, required: false },
  { key: "orderId", type: "varchar", size: 128, required: false },
  { key: "paypalSubscriptionId", type: "varchar", size: 128, required: false },
  { key: "reservedForUserId", type: "varchar", size: 256, required: false },
  { key: "vlanTag", type: "integer", required: false },
];

const TABLE_INDEXES = [
  { key: "uniq_firestore_id", type: "unique", attributes: ["firestoreId"] },
  { key: "idx_user_id", type: "key", attributes: ["userId"] },
  { key: "idx_status", type: "key", attributes: ["status"] },
  { key: "idx_order_id", type: "key", attributes: ["orderId"] },
  { key: "idx_paypal_sub", type: "key", attributes: ["paypalSubscriptionId"] },
  { key: "idx_reserved_user", type: "key", attributes: ["reservedForUserId"] },
  { key: "idx_vlan_tag", type: "key", attributes: ["vlanTag"] },
];

export class AppwriteRequestError extends Error {
  code: number;
  type?: string;

  constructor(code: number, message: string, type?: string) {
    super(message);
    this.name = "AppwriteRequestError";
    this.code = code;
    this.type = type;
  }
}

function queryString(
  method: string,
  attribute?: string,
  values?: unknown
): string {
  const payload: Record<string, unknown> = { method };
  if (attribute !== undefined) payload.attribute = attribute;
  if (values !== undefined) {
    payload.values = Array.isArray(values) ? values : [values];
  }
  return JSON.stringify(payload);
}

export const Query = {
  equal(attribute: string, value: unknown): string {
    return queryString("equal", attribute, value);
  },
  limit(limit: number): string {
    return queryString("limit", undefined, limit);
  },
  cursorAfter(rowId: string): string {
    return queryString("cursorAfter", undefined, rowId);
  },
};

type TablesDbClient = {
  get(params: { databaseId: string }): Promise<unknown>;
  create(params: {
    databaseId: string;
    name: string;
    enabled?: boolean;
  }): Promise<unknown>;
  getTable(params: {
    databaseId: string;
    tableId: string;
  }): Promise<{ columns?: Array<{ status?: string }> }>;
  createTable(params: {
    databaseId: string;
    tableId: string;
    name: string;
    permissions?: string[];
    rowSecurity?: boolean;
    enabled?: boolean;
    columns?: object[];
    indexes?: object[];
  }): Promise<unknown>;
  listRows(params: {
    databaseId: string;
    tableId: string;
    queries?: string[];
    total?: boolean;
  }): Promise<{ rows: Array<Record<string, unknown>>; total?: number }>;
  getRow(params: {
    databaseId: string;
    tableId: string;
    rowId: string;
  }): Promise<Record<string, unknown>>;
  upsertRow(params: {
    databaseId: string;
    tableId: string;
    rowId: string;
    data: Record<string, unknown>;
  }): Promise<unknown>;
  deleteRow(params: {
    databaseId: string;
    tableId: string;
    rowId: string;
  }): Promise<unknown>;
};

let tablesDb: TablesDbClient | null = null;
let schemaReady: Promise<void> | null = null;
let cachedConfig:
  | {
      at: number;
      endpoint: string;
      projectId: string;
      apiKey: string;
      databaseId: string;
    }
  | null = null;
const CONFIG_TTL_MS = 10_000;

function reloadAppwriteEnv(): void {
  loadEnv({
    path: path.join(process.cwd(), ".env"),
    override: true,
    quiet: true,
  });
}

export function getAppwriteConfig(): {
  endpoint: string;
  projectId: string;
  apiKey: string;
  databaseId: string;
} {
  const now = Date.now();
  if (cachedConfig && now - cachedConfig.at < CONFIG_TTL_MS) {
    return cachedConfig;
  }
  reloadAppwriteEnv();
  const endpoint = process.env.APPWRITE_ENDPOINT?.trim();
  const projectId = process.env.APPWRITE_PROJECT_ID?.trim();
  const apiKey = process.env.APPWRITE_API_KEY?.trim();
  const databaseId = process.env.APPWRITE_DATABASE_ID?.trim() || "desohosting";
  if (!endpoint || !projectId || !apiKey) {
    throw new Error(
      "Appwrite is not configured. Set APPWRITE_ENDPOINT, APPWRITE_PROJECT_ID, and APPWRITE_API_KEY in .env."
    );
  }
  cachedConfig = { at: now, endpoint, projectId, apiKey, databaseId };
  return cachedConfig;
}

function encodePath(value: string): string {
  return encodeURIComponent(value);
}

async function appwriteFetch<T>(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  query?: Record<string, string | string[] | boolean | undefined>
): Promise<T> {
  const { endpoint, projectId, apiKey } = getAppwriteConfig();
  const url = new URL(path.replace(/^\//, ""), endpoint.endsWith("/") ? endpoint : `${endpoint}/`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(`${key}[]`, item);
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Appwrite-Project": projectId,
      "X-Appwrite-Key": apiKey,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 204) return {} as T;

  const text = await res.text();
  let parsed: { message?: string; type?: string; code?: number } | T | null =
    null;
  if (text) {
    try {
      parsed = JSON.parse(text) as { message?: string; type?: string; code?: number };
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const err = parsed as { message?: string; type?: string; code?: number } | null;
    throw new AppwriteRequestError(
      err?.code ?? res.status,
      err?.message || `Appwrite request failed (${res.status})`,
      err?.type
    );
  }

  return (parsed ?? {}) as T;
}

export function getTablesDb(): TablesDbClient {
  if (!tablesDb) {
    tablesDb = {
      get: ({ databaseId }) =>
        appwriteFetch("GET", `/tablesdb/${encodePath(databaseId)}`),
      create: ({ databaseId, name, enabled }) =>
        appwriteFetch("POST", "/tablesdb", { databaseId, name, enabled }),
      getTable: ({ databaseId, tableId }) =>
        appwriteFetch(
          "GET",
          `/tablesdb/${encodePath(databaseId)}/tables/${encodePath(tableId)}`
        ),
      createTable: (params) =>
        appwriteFetch(
          "POST",
          `/tablesdb/${encodePath(params.databaseId)}/tables`,
          {
            tableId: params.tableId,
            name: params.name,
            permissions: params.permissions,
            rowSecurity: params.rowSecurity,
            enabled: params.enabled,
            columns: params.columns,
            indexes: params.indexes,
          }
        ),
      listRows: ({ databaseId, tableId, queries, total }) =>
        appwriteFetch(
          "GET",
          `/tablesdb/${encodePath(databaseId)}/tables/${encodePath(tableId)}/rows`,
          undefined,
          { queries, total }
        ),
      getRow: ({ databaseId, tableId, rowId }) =>
        appwriteFetch(
          "GET",
          `/tablesdb/${encodePath(databaseId)}/tables/${encodePath(tableId)}/rows/${encodePath(rowId)}`
        ),
      upsertRow: ({ databaseId, tableId, rowId, data }) =>
        appwriteFetch(
          "PUT",
          `/tablesdb/${encodePath(databaseId)}/tables/${encodePath(tableId)}/rows/${encodePath(rowId)}`,
          { data }
        ),
      deleteRow: ({ databaseId, tableId, rowId }) =>
        appwriteFetch(
          "DELETE",
          `/tablesdb/${encodePath(databaseId)}/tables/${encodePath(tableId)}/rows/${encodePath(rowId)}`
        ),
    };
  }
  return tablesDb;
}

export function isAppwriteNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: number }).code === 404
  );
}

export function isAppwriteConflict(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    ((err as { code?: number }).code === 409 ||
      (err as { code?: number }).code === 400)
  );
}

async function waitForTableReady(tableId: string): Promise<void> {
  const { databaseId } = getAppwriteConfig();
  const db = getTablesDb();
  for (let i = 0; i < 40; i++) {
    const table = await db.getTable({ databaseId, tableId });
    const cols = table.columns ?? [];
    const pending = cols.some(
      (c) => "status" in c && c.status && c.status !== "available"
    );
    if (!pending && cols.length >= TABLE_COLUMNS.length) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function ensureAppwriteSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const { databaseId } = getAppwriteConfig();
      const db = getTablesDb();
      try {
        await db.get({ databaseId });
      } catch (err) {
        if (!isAppwriteNotFound(err)) throw err;
        await db.create({
          databaseId,
          name: "DeSo Hosting",
          enabled: true,
        });
      }

      for (const tableId of APPWRITE_COLLECTIONS) {
        let created = false;
        try {
          await db.getTable({ databaseId, tableId });
        } catch (err) {
          if (!isAppwriteNotFound(err)) throw err;
          await db.createTable({
            databaseId,
            tableId,
            name: tableId,
            permissions: [],
            rowSecurity: false,
            enabled: true,
            columns: TABLE_COLUMNS,
            indexes: TABLE_INDEXES,
          });
          created = true;
        }
        if (created) await waitForTableReady(tableId);
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  await schemaReady;
}
