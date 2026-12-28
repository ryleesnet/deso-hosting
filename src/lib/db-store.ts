/**
 * Document store used by the hosting app. Backed by Appwrite TablesDB.
 * The public API matches the Firestore Admin calls this project already uses.
 */

import { createHash } from "crypto";
import {
  ensureAppwriteSchema,
  getAppwriteConfig,
  getTablesDb,
  isAppwriteNotFound,
  Query,
} from "@/lib/appwrite-admin";

const PAGE_SIZE = 100;
const INDEXED_STRING_FIELDS = [
  "userId",
  "status",
  "orderId",
  "paypalSubscriptionId",
  "reservedForUserId",
] as const;

type DocData = Record<string, unknown>;

const DELETE_SENTINEL = Symbol("FieldValue.delete");

export const FieldValue = {
  delete(): FieldDelete {
    return { __fieldDelete: DELETE_SENTINEL };
  },
};

type FieldDelete = { __fieldDelete: symbol };

function isFieldDelete(value: unknown): value is FieldDelete {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as FieldDelete).__fieldDelete === DELETE_SENTINEL
  );
}

export function toAppwriteRowId(docId: string): string {
  if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/.test(docId)) return docId;
  return `h${createHash("sha256").update(docId).digest("hex").slice(0, 35)}`;
}

function cloneData(data: DocData): DocData {
  return JSON.parse(JSON.stringify(data)) as DocData;
}

function applyPatch(base: DocData, patch: DocData, merge: boolean): DocData {
  const next = merge ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (isFieldDelete(value)) {
      delete next[key];
    } else if (value !== undefined) {
      next[key] = value;
    }
  }
  return next;
}

function indexedColumns(data: DocData): Record<string, unknown> {
  const cols: Record<string, unknown> = {};
  for (const key of INDEXED_STRING_FIELDS) {
    const value = data[key];
    cols[key] = typeof value === "string" && value.trim() ? value.trim() : null;
  }
  const vlan = data.vlanTag;
  cols.vlanTag =
    typeof vlan === "number" && Number.isFinite(vlan) ? Math.floor(vlan) : null;
  return cols;
}

function parsePayload(raw: unknown): DocData {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as DocData;
    }
  } catch {
    /* ignore corrupt payload */
  }
  return {};
}

type StoredRow = {
  $id: string;
  firestoreId: string;
  payload: string;
};

async function listAllRows(
  tableId: string,
  extraQueries: string[] = []
): Promise<StoredRow[]> {
  await ensureAppwriteSchema();
  const { databaseId } = getAppwriteConfig();
  const db = getTablesDb();
  const rows: StoredRow[] = [];
  let cursor: string | undefined;
  for (;;) {
    const queries = [...extraQueries, Query.limit(PAGE_SIZE)];
    if (cursor) queries.push(Query.cursorAfter(cursor));
    const page = await db.listRows({
      databaseId,
      tableId,
      queries,
      total: false,
    });
    for (const row of page.rows) {
      rows.push(row as unknown as StoredRow);
    }
    if (page.rows.length < PAGE_SIZE) break;
    const last = page.rows[page.rows.length - 1] as StoredRow | undefined;
    cursor = last?.$id;
    if (!cursor) break;
  }
  return rows;
}

async function readRowByDocId(
  tableId: string,
  docId: string
): Promise<StoredRow | null> {
  await ensureAppwriteSchema();
  const { databaseId } = getAppwriteConfig();
  const db = getTablesDb();
  const rowId = toAppwriteRowId(docId);
  try {
    const row = (await db.getRow({
      databaseId,
      tableId,
      rowId,
    })) as unknown as StoredRow;
    if (row.firestoreId && row.firestoreId !== docId) {
      const matches = await listAllRows(tableId, [
        Query.equal("firestoreId", docId),
      ]);
      return matches[0] ?? null;
    }
    return row;
  } catch (err) {
    if (!isAppwriteNotFound(err)) throw err;
    const matches = await listAllRows(tableId, [
      Query.equal("firestoreId", docId),
    ]);
    return matches[0] ?? null;
  }
}

async function writeRow(
  tableId: string,
  docId: string,
  data: DocData
): Promise<void> {
  await ensureAppwriteSchema();
  const { databaseId } = getAppwriteConfig();
  const db = getTablesDb();
  const payload = cloneData(data);
  await db.upsertRow({
    databaseId,
    tableId,
    rowId: toAppwriteRowId(docId),
    data: {
      firestoreId: docId,
      payload: JSON.stringify(payload),
      ...indexedColumns(payload),
    },
  });
}

async function deleteRowByDocId(tableId: string, docId: string): Promise<void> {
  const existing = await readRowByDocId(tableId, docId);
  if (!existing) return;
  const { databaseId } = getAppwriteConfig();
  await getTablesDb().deleteRow({
    databaseId,
    tableId,
    rowId: existing.$id,
  });
}

export class DocumentSnapshot {
  constructor(
    readonly id: string,
    private readonly payload: DocData | undefined,
    readonly ref: DocumentReference
  ) {}

  get exists(): boolean {
    return this.payload !== undefined;
  }

  data(): any {
    return this.payload === undefined ? undefined : cloneData(this.payload);
  }
}

export class QuerySnapshot {
  constructor(readonly docs: DocumentSnapshot[]) {}

  get empty(): boolean {
    return this.docs.length === 0;
  }

  get size(): number {
    return this.docs.length;
  }
}

export class DocumentReference {
  constructor(
    readonly tableId: string,
    readonly id: string
  ) {}

  get path(): string {
    return `${this.tableId}/${this.id}`;
  }

  async get(): Promise<DocumentSnapshot> {
    const overlay = currentTx()?.readOverlay(this.tableId, this.id);
    if (overlay !== undefined) {
      return new DocumentSnapshot(
        this.id,
        overlay === null ? undefined : overlay,
        this
      );
    }
    const row = await readRowByDocId(this.tableId, this.id);
    return new DocumentSnapshot(
      this.id,
      row ? parsePayload(row.payload) : undefined,
      this
    );
  }

  async set(data: object, options?: { merge?: boolean }): Promise<void> {
    const tx = currentTx();
    if (tx) {
      tx.set(this, data, options);
      return;
    }
    const patch = data as DocData;
    if (options?.merge) {
      const snap = await this.get();
      const merged = applyPatch(snap.data() ?? {}, patch, true);
      await writeRow(this.tableId, this.id, merged);
      return;
    }
    await writeRow(this.tableId, this.id, applyPatch({}, patch, false));
  }

  async update(data: object): Promise<void> {
    const tx = currentTx();
    if (tx) {
      tx.update(this, data);
      return;
    }
    const snap = await this.get();
    if (!snap.exists) {
      throw new Error(`No document to update: ${this.path}`);
    }
    await writeRow(
      this.tableId,
      this.id,
      applyPatch(snap.data() ?? {}, data as DocData, true)
    );
  }

  async create(data: object): Promise<void> {
    const snap = await this.get();
    if (snap.exists) {
      throw new Error(`Document already exists: ${this.path}`);
    }
    await this.set(data);
  }

  async delete(): Promise<void> {
    const tx = currentTx();
    if (tx) {
      tx.delete(this);
      return;
    }
    await deleteRowByDocId(this.tableId, this.id);
  }
}

type WhereClause = { field: string; op: "=="; value: unknown };

export class QueryRef {
  constructor(
    readonly tableId: string,
    private readonly filters: WhereClause[] = [],
    private readonly max?: number
  ) {}

  where(field: string, op: "==", value: unknown): QueryRef {
    return new QueryRef(this.tableId, [...this.filters, { field, op, value }], this.max);
  }

  limit(n: number): QueryRef {
    return new QueryRef(this.tableId, this.filters, n);
  }

  count(): { get: () => Promise<{ data: () => { count: number } }> } {
    return {
      get: async () => {
        const snap = await this.get();
        return { data: () => ({ count: snap.size }) };
      },
    };
  }

  async get(): Promise<QuerySnapshot> {
    const docs = await this.loadDocs();
    const limited =
      this.max != null && this.max >= 0 ? docs.slice(0, this.max) : docs;
    return new QuerySnapshot(limited);
  }

  private async loadDocs(): Promise<DocumentSnapshot[]> {
    const extra: string[] = [];
    let useIndex = this.filters.length > 0;
    for (const filter of this.filters) {
      if (filter.op !== "==") {
        useIndex = false;
        break;
      }
      if (
        INDEXED_STRING_FIELDS.includes(
          filter.field as (typeof INDEXED_STRING_FIELDS)[number]
        ) &&
        typeof filter.value === "string"
      ) {
        extra.push(Query.equal(filter.field, filter.value));
      } else if (filter.field === "vlanTag" && typeof filter.value === "number") {
        extra.push(Query.equal("vlanTag", filter.value));
      } else {
        useIndex = false;
        break;
      }
    }

    const rows = await listAllRows(this.tableId, useIndex ? extra : []);
    const docs: DocumentSnapshot[] = [];
    for (const row of rows) {
      const id = row.firestoreId || row.$id;
      const ref = new DocumentReference(this.tableId, id);
      const overlay = currentTx()?.readOverlay(this.tableId, id);
      const data =
        overlay === undefined
          ? parsePayload(row.payload)
          : overlay === null
            ? undefined
            : overlay;
      if (!data) continue;
      if (!matchesFilters(data, this.filters)) continue;
      docs.push(new DocumentSnapshot(id, data, ref));
    }

    const tx = currentTx();
    if (tx) {
      for (const [id, data] of tx.overlayEntries(this.tableId)) {
        if (docs.some((d) => d.id === id)) continue;
        if (!data) continue;
        if (!matchesFilters(data, this.filters)) continue;
        docs.push(
          new DocumentSnapshot(id, data, new DocumentReference(this.tableId, id))
        );
      }
    }
    return docs;
  }
}

function matchesFilters(data: DocData, filters: WhereClause[]): boolean {
  return filters.every((filter) => data[filter.field] === filter.value);
}

export class CollectionReference extends QueryRef {
  constructor(tableId: string) {
    super(tableId);
  }

  doc(id: string): DocumentReference {
    return new DocumentReference(this.tableId, id);
  }
}

type OverlayValue = DocData | null;

class Transaction {
  private readonly overlay = new Map<string, OverlayValue>();
  private readonly writes: Array<() => Promise<void>> = [];

  private key(tableId: string, id: string): string {
    return `${tableId}/${id}`;
  }

  readOverlay(tableId: string, id: string): OverlayValue | undefined {
    const key = this.key(tableId, id);
    if (!this.overlay.has(key)) return undefined;
    return this.overlay.get(key) ?? null;
  }

  overlayEntries(tableId: string): Array<[string, OverlayValue]> {
    const prefix = `${tableId}/`;
    const out: Array<[string, OverlayValue]> = [];
    for (const [key, value] of this.overlay) {
      if (key.startsWith(prefix)) out.push([key.slice(prefix.length), value]);
    }
    return out;
  }

  async get(target: DocumentReference): Promise<DocumentSnapshot>;
  async get(target: QueryRef): Promise<QuerySnapshot>;
  async get(
    target: DocumentReference | QueryRef
  ): Promise<DocumentSnapshot | QuerySnapshot> {
    const snap = await target.get();
    if (target instanceof DocumentReference) {
      const doc = snap as DocumentSnapshot;
      this.overlay.set(
        this.key(target.tableId, target.id),
        doc.exists ? ((doc.data() ?? {}) as DocData) : null
      );
    }
    return snap;
  }

  set(
    ref: DocumentReference,
    data: object,
    options?: { merge?: boolean }
  ): void {
    const patch = data as DocData;
    this.writes.push(async () => {
      if (options?.merge) {
        const existing = await readRowByDocId(ref.tableId, ref.id);
        const base = existing ? parsePayload(existing.payload) : {};
        const merged = applyPatch(base, patch, true);
        this.overlay.set(this.key(ref.tableId, ref.id), merged);
        await writeRow(ref.tableId, ref.id, merged);
        return;
      }
      const next = applyPatch({}, patch, false);
      this.overlay.set(this.key(ref.tableId, ref.id), next);
      await writeRow(ref.tableId, ref.id, next);
    });
    const current = this.overlay.get(this.key(ref.tableId, ref.id));
    if (options?.merge) {
      const base = current && current !== null ? current : {};
      this.overlay.set(
        this.key(ref.tableId, ref.id),
        applyPatch(base, patch, true)
      );
    } else {
      this.overlay.set(
        this.key(ref.tableId, ref.id),
        applyPatch({}, patch, false)
      );
    }
  }

  update(ref: DocumentReference, data: object): void {
    const patch = data as DocData;
    this.writes.push(async () => {
      const overlay = this.overlay.get(this.key(ref.tableId, ref.id));
      let base: DocData;
      if (overlay === null) {
        throw new Error(`No document to update: ${ref.path}`);
      }
      if (overlay) {
        base = overlay;
      } else {
        const existing = await readRowByDocId(ref.tableId, ref.id);
        if (!existing) throw new Error(`No document to update: ${ref.path}`);
        base = parsePayload(existing.payload);
      }
      const next = applyPatch(base, patch, true);
      await writeRow(ref.tableId, ref.id, next);
    });
    const current = this.readOverlay(ref.tableId, ref.id);
    const base = current && current !== null ? current : {};
    this.overlay.set(this.key(ref.tableId, ref.id), applyPatch(base, patch, true));
  }

  delete(ref: DocumentReference): void {
    this.overlay.set(this.key(ref.tableId, ref.id), null);
    this.writes.push(async () => {
      await deleteRowByDocId(ref.tableId, ref.id);
    });
  }

  async commit(): Promise<void> {
    for (const write of this.writes) {
      await write();
    }
  }
}

class WriteBatch {
  private readonly ops: Array<() => Promise<void>> = [];

  set(ref: DocumentReference, data: object, options?: { merge?: boolean }): void {
    this.ops.push(() => ref.set(data, options));
  }

  update(ref: DocumentReference, data: object): void {
    this.ops.push(() => ref.update(data));
  }

  delete(ref: DocumentReference): void {
    this.ops.push(() => ref.delete());
  }

  async commit(): Promise<void> {
    for (const op of this.ops) await op();
  }
}

let txChain: Promise<void> = Promise.resolve();
let activeTx: Transaction | null = null;

function currentTx(): Transaction | null {
  return activeTx;
}

export class AppDb {
  collection(name: string): CollectionReference {
    return new CollectionReference(name);
  }

  batch(): WriteBatch {
    return new WriteBatch();
  }

  async getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
    return Promise.all(refs.map((ref) => ref.get()));
  }

  async runTransaction<T>(
    fn: (tx: Transaction) => Promise<T>
  ): Promise<T> {
    let release: () => void = () => {};
    const previous = txChain;
    txChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const tx = new Transaction();
    activeTx = tx;
    try {
      const result = await fn(tx);
      activeTx = null;
      await tx.commit();
      return result;
    } catch (err) {
      activeTx = null;
      throw err;
    } finally {
      activeTx = null;
      release();
    }
  }
}

let singleton: AppDb | null = null;

export function getDb(): AppDb {
  if (!singleton) singleton = new AppDb();
  return singleton;
}

/** @deprecated Use getDb(). Kept so remaining call sites keep compiling during the cutover. */
export function getFirestoreDb(): AppDb {
  return getDb();
}
