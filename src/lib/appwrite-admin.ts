/**
 * Appwrite TablesDB client for the self-hosted MongoDB-backed instance.
 * Server-side only.
 */

import { Client, Query, TablesDB, AppwriteException } from "node-appwrite";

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

let tablesDb: TablesDB | null = null;
let schemaReady: Promise<void> | null = null;

export function getAppwriteConfig(): {
  endpoint: string;
  projectId: string;
  apiKey: string;
  databaseId: string;
} {
  const endpoint = process.env.APPWRITE_ENDPOINT?.trim();
  const projectId = process.env.APPWRITE_PROJECT_ID?.trim();
  const apiKey = process.env.APPWRITE_API_KEY?.trim();
  const databaseId = process.env.APPWRITE_DATABASE_ID?.trim() || "desohosting";
  if (!endpoint || !projectId || !apiKey) {
    throw new Error(
      "Appwrite is not configured. Set APPWRITE_ENDPOINT, APPWRITE_PROJECT_ID, and APPWRITE_API_KEY in .env."
    );
  }
  return { endpoint, projectId, apiKey, databaseId };
}

export function getTablesDb(): TablesDB {
  if (!tablesDb) {
    const { endpoint, projectId, apiKey } = getAppwriteConfig();
    const client = new Client()
      .setEndpoint(endpoint)
      .setProject(projectId)
      .setKey(apiKey);
    tablesDb = new TablesDB(client);
  }
  return tablesDb;
}

export function isAppwriteNotFound(err: unknown): boolean {
  return err instanceof AppwriteException && err.code === 404;
}

export function isAppwriteConflict(err: unknown): boolean {
  return err instanceof AppwriteException && (err.code === 409 || err.code === 400);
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
        }
        await waitForTableReady(tableId);
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  await schemaReady;
}

export { Query };
