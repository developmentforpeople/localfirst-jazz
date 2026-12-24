import type { RawCoID, StorageAPI } from "cojson";
import { afterEach, beforeEach, expect, test } from "vitest";
import { getIndexedDBStorage, internal_setDatabaseName } from "../index.js";
import { createTestNode } from "./testUtils.js";

/**
 * (DFP) The IndexedDB side of erasing locally (`cojson/src/eraseLocally.ts`): the browser's disk.
 * Every row goes, header included, and no tombstone stays.
 */

let dbName: string;

beforeEach(() => {
  dbName = `test-${crypto.randomUUID()}`;
  internal_setDatabaseName(dbName);
});

afterEach(() => {
  indexedDB.deleteDatabase(dbName);
});

const storedIds = (storage: StorageAPI) =>
  new Promise<Set<RawCoID>>((resolve) =>
    storage.getStoredHeaders((rows) => resolve(new Set(rows.map((r) => r.id)))),
  );

const foundOnDisk = (storage: StorageAPI, id: RawCoID) =>
  new Promise<boolean>((resolve) =>
    storage.load(
      id,
      () => {},
      (found) => resolve(found),
    ),
  );

/**
 * How many rows each store has. Counted, and not only looked up by id: a transaction nothing points
 * at any more is never found again, and never leaves the disk either.
 */
async function rowsByStore() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const rows: Record<string, number> = {};
  for (const name of db.objectStoreNames) {
    rows[name] = await new Promise<number>((resolve, reject) => {
      const request = db
        .transaction(name, "readonly")
        .objectStore(name)
        .count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  db.close();
  return rows;
}

test("eraseLocally leaves no row of the CoValue, and nothing marking it as deleted", async () => {
  const node = createTestNode();
  const storage = await getIndexedDBStorage();
  node.setStorage(storage);
  const group = node.createGroup();
  const map = group.createMap({ hello: "world" });
  await map.core.waitForSync();
  expect((await storedIds(storage)).has(map.id)).toBe(true);

  await node.eraseLocally(map.id);

  expect(await foundOnDisk(storage, map.id)).toBe(false);
  expect((await storedIds(storage)).has(map.id)).toBe(false);
  expect((await storedIds(storage)).has(group.id)).toBe(true);
  expect(node.getCoValue(map.id).isAvailable()).toBe(false);
});

test("eraseLocallyHangingFrom sweeps what hangs from the group, and keeps my own", async () => {
  const node = createTestNode();
  const storage = await getIndexedDBStorage();
  node.setStorage(storage);
  const G = node.createGroup();
  const F = node.createGroup();
  F.extend(G);
  const shared = F.createMap({ name: "shared" });
  const mine = node.createGroup().createMap({ name: "mine" });
  for (const value of [G, F, shared, mine]) await value.core.waitForSync();

  const erased = await node.eraseLocallyHangingFrom([G.id]);

  expect(erased).toEqual([shared.id, F.id, G.id]);
  const onDisk = await storedIds(storage);
  expect([G.id, F.id, shared.id].some((id) => onDisk.has(id))).toBe(false);
  expect(onDisk.has(mine.id)).toBe(true);
});

test("eraseLocally takes the content off the disk too, and what was noted as unsent", async () => {
  const node = createTestNode();
  const storage = await getIndexedDBStorage();
  node.setStorage(storage);
  const group = node.createGroup();
  await group.core.waitForSync();
  const before = await rowsByStore();

  // Long enough for signatures in between, which have a store of their own
  const map = group.createMap();
  for (let i = 0; i < 40; i++) {
    map.set("text", `${i}${"x".repeat(60_000)}`, "trusting");
  }
  await map.core.waitForSync();
  await new Promise<void>((resolve) =>
    storage.trackCoValuesSyncState(
      [{ id: map.id, peerId: "offline", synced: false }],
      resolve,
    ),
  );
  const stored = await rowsByStore();
  for (const name of [
    "coValues",
    "sessions",
    "transactions",
    "signatureAfter",
    "unsyncedCoValues",
  ]) {
    expect(stored[name], name).toBeGreaterThan(before[name]!);
  }

  await node.eraseLocally(map.id);

  expect(await rowsByStore()).toEqual(before);
});
