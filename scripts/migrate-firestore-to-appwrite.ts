/**
 * Copy every Firestore collection into Appwrite TablesDB.
 *
 *   npx tsx scripts/migrate-firestore-to-appwrite.ts
 */
import "dotenv/config";
import { initializeApp, cert, getApps, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { ensureAppwriteSchema, APPWRITE_COLLECTIONS } from "../src/lib/appwrite-admin";
import { getDb } from "../src/lib/db-store";

function initFirebase(): void {
  if (getApps().length > 0) return;
  const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (json) {
    const sa = JSON.parse(json) as {
      project_id: string;
      client_email: string;
      private_key: string;
    };
    initializeApp({
      credential: cert({
        projectId: sa.project_id,
        clientEmail: sa.client_email,
        privateKey: sa.private_key.replace(/\\n/g, "\n"),
      }),
    });
    return;
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    initializeApp({ credential: applicationDefault() });
    return;
  }
  throw new Error("Firebase credentials are required to read the source data.");
}

function serialize(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(serialize);
  const maybeTs = value as { toDate?: () => Date };
  if (typeof maybeTs.toDate === "function") return maybeTs.toDate().toISOString();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = serialize(v);
  }
  return out;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function readCollection(
  name: string
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const db = getFirestore();
  let delay = 5000;
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const snap = await db.collection(name).get();
      return snap.docs.map((d) => ({
        id: d.id,
        data: serialize(d.data()) as Record<string, unknown>,
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const quota = /RESOURCE_EXHAUSTED|Quota exceeded|8 /.test(msg);
      if (!quota || attempt === 12) throw err;
      console.warn(
        `[migrate] Firestore quota while reading ${name}; retry ${attempt}/12 in ${delay}ms`
      );
      await sleep(delay);
      delay = Math.min(delay * 2, 60000);
    }
  }
  return [];
}

async function main() {
  initFirebase();
  await ensureAppwriteSchema();
  const dest = getDb();

  const firestore = getFirestore();
  let sourceNames: string[] = [];
  try {
    sourceNames = (await firestore.listCollections()).map((c) => c.id);
  } catch (err) {
    console.warn("[migrate] listCollections failed; using known collection list", err);
    sourceNames = [...APPWRITE_COLLECTIONS];
  }

  const names = Array.from(
    new Set([...sourceNames, ...APPWRITE_COLLECTIONS])
  ).sort();

  const summary: Record<string, { source: number; written: number }> = {};

  for (const name of names) {
    const docs = await readCollection(name);
    let written = 0;
    for (const doc of docs) {
      await dest.collection(name).doc(doc.id).set(doc.data);
      written++;
    }
    const verify = await dest.collection(name).get();
    summary[name] = { source: docs.length, written };
    console.log(
      `${name}: copied ${written}/${docs.length}, appwrite now ${verify.size}`
    );
    if (verify.size < docs.length) {
      throw new Error(
        `Count mismatch for ${name}: Firestore ${docs.length}, Appwrite ${verify.size}`
      );
    }
    await sleep(400);
  }

  console.log("Migration finished.");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
