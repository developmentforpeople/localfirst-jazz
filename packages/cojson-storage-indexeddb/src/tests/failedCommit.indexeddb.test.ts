import type { RawCoID, StorageAPI } from "cojson";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { IDBClient } from "../idbClient.js";
import { getIndexedDBStorage, internal_setDatabaseName } from "../index.js";
import { createTestNode } from "./testUtils.js";

/**
 * (DFP) A write the browser accepts and then does not commit: every request succeeds, and the
 * transaction aborts afterwards. Storage used to say it was stored, and two things believe it: the
 * session can be reused (`SyncManager.openLocalStoreDurabilityWindow`) and the CoValue can leave
 * memory (`SyncManager.canLeaveMemory`).
 */

let dbName: string;
let storage: StorageAPI;

beforeEach(async () => {
  dbName = `test-${crypto.randomUUID()}`;
  internal_setDatabaseName(dbName);
  storage = await getIndexedDBStorage();
});

afterEach(() => {
  vi.restoreAllMocks();
  indexedDB.deleteDatabase(dbName);
});

/** Aborts every transaction that uses `method` on `storeName`, once that request has succeeded. */
function failCommitsOn(
  storeName: "transactions" | "coValues",
  method: "add" | "put",
) {
  const original = IDBObjectStore.prototype[method] as (
    ...args: unknown[]
  ) => IDBRequest;
  vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
    this: IDBObjectStore,
    ...args: unknown[]
  ) {
    const request = original.apply(this, args);
    if (this.name === storeName) {
      const tx = this.transaction;
      tx.commit = () => {};
      request.addEventListener("success", () => tx.abort());
    }
    return request;
  } as never);
}

const transactionsOnDisk = async (id: RawCoID) => {
  const piece = await storage.readNextPieceSince(id, undefined);
  return Object.values(piece?.new ?? {}).reduce(
    (sum, session) => sum + session.newTransactions.length,
    0,
  );
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

function setup() {
  const node = createTestNode();
  const map = node.createGroup().createMap();
  /** Stores what `map` has and storage does not, as `SyncManager.storeContent` does. */
  const store = () => {
    const done = vi.fn();
    const stored = structuredClone(storage.getKnownState(map.id));
    storage.store(
      map.core.newContentSince(stored)![0]!,
      (correction) => map.core.newContentSince(correction),
      done,
    );
    return done;
  };
  const known = () =>
    storage.getKnownState(map.id).sessions[node.currentSessionID];
  return { map, store, known };
}

test("a write that is not committed is not said to be stored, and the next one puts it back", async () => {
  const { map, store, known } = setup();
  map.set("a", 1, "trusting");
  const first = store();
  await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
  expect(await transactionsOnDisk(map.id)).toBe(1);

  failCommitsOn("transactions", "add");
  map.set("b", 2, "trusting");
  const second = store();
  await settled();
  expect(await transactionsOnDisk(map.id)).toBe(1);
  expect(second).not.toHaveBeenCalled();
  expect(known()).toBe(1);

  vi.restoreAllMocks();
  map.set("c", 3, "trusting");
  const third = store();
  await vi.waitFor(() => expect(third).toHaveBeenCalledTimes(1));
  expect(await transactionsOnDisk(map.id)).toBe(3);
  expect(known()).toBe(3);
});

test("a new CoValue whose header is not committed is not said to be stored, and the queue goes on", async () => {
  const { map, store } = setup();
  map.set("a", 1, "trusting");
  failCommitsOn("coValues", "put");

  const done = store();
  await settled();
  expect(await transactionsOnDisk(map.id)).toBe(0);
  expect(done).not.toHaveBeenCalled();

  vi.restoreAllMocks();
  const again = store();
  await vi.waitFor(() => expect(again).toHaveBeenCalledTimes(1));
  expect(await transactionsOnDisk(map.id)).toBe(1);
});

test("a transaction that fails rejects with the error that caused it", async () => {
  const { dbClient } = storage as unknown as { dbClient: IDBClient };
  const tx = { privacy: "trusting", madeAt: 1, changes: "[]" } as never;

  await expect(
    dbClient.transaction(async (db) => {
      await db.addTransaction(1, 0, tx);
      await db.addTransaction(1, 0, tx);
    }),
  ).rejects.toMatchObject({ name: "ConstraintError" });
  await expect(
    dbClient.transaction(async () => {
      throw new Error("not from a request");
    }),
  ).rejects.toThrow("not from a request");
});
