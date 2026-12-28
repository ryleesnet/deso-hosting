/**
 * Compatibility re-export. Persistence now lives in Appwrite (`db-store.ts`).
 */
export { FieldValue, getDb, getFirestoreDb } from "@/lib/db-store";
export type { AppDb } from "@/lib/db-store";
