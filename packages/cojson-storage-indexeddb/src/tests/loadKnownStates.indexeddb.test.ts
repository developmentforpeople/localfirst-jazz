import type { LocalNode, RawCoID, StorageAPI, StorageApiAsync } from "cojson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getIndexedDBStorage, internal_setDatabaseName } from "../index.js";
import { createTestNode } from "./testUtils.js";

/**
 * (DFP) `loadKnownStates` over IndexedDB, where it is one transaction for all the ids. What it says
 * has to be what `loadKnownState` says of each: its ways of going wrong are silent. An answer cut
 * short reads as CoValues that are not here, and a cache left behind the disk stays there until the
 * page is reloaded.
 */

let dbName: string;
let nodes: LocalNode[];

beforeEach(() => {
  dbName = `test-${crypto.randomUUID()}`;
  internal_setDatabaseName(dbName);
  nodes = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(nodes.map((node) => node.gracefulShutdown()));
  indexedDB.deleteDatabase(dbName);
});

const NOT_HERE = "co_zNotHere" as RawCoID;

const nodeOnDisk = async () => {
  const node = createTestNode();
  node.setStorage(await getIndexedDBStorage());
  nodes.push(node);
  return node;
};

/** The same disk opened again: nothing in its cache. */
const reopened = async () => (await nodeOnDisk()).storage as StorageApiAsync;

/** Three maps and their group, on disk. */
async function write() {
  const node = await nodeOnDisk();
  const group = node.createGroup();
  const maps = [1, 2, 3].map((n) => group.createMap({ n }));
  await Promise.all([group, ...maps].map(({ core }) => core.waitForSync()));
  return { maps, ids: [group.id, ...maps.map(({ id }) => id)] };
}

const loadAll = (storage: StorageAPI, ids: RawCoID[]) =>
  new Promise<Map<RawCoID, unknown>>((resolve) =>
    storage.loadKnownStates(ids, resolve),
  );

/** What `loadKnownState` says of each on a disk just opened, which is the reference. */
async function oneByOne(ids: RawCoID[]) {
  const storage = await reopened();
  const found = new Map<RawCoID, unknown>();
  for (const id of ids) {
    found.set(id, await new Promise((ok) => storage.loadKnownState(id, ok)));
  }
  return found;
}

async function countingTransactions<T>(work: () => Promise<T>) {
  const opened = vi.spyOn(IDBDatabase.prototype, "transaction");
  const result = await work();
  const transactions = opened.mock.calls.length;
  opened.mockRestore();
  return { result, transactions };
}

test("says the same as loadKnownState of each, in one transaction", async () => {
  const { ids } = await write();
  const expected = await oneByOne(ids);
  const storage = await reopened();

  const { result, transactions } = await countingTransactions(() =>
    loadAll(storage, [...ids, NOT_HERE]),
  );

  expect(result).toEqual(expected);
  expect(transactions).toBe(1);
});

test("does not read again what it already knows", async () => {
  const { ids } = await write();
  const storage = await reopened();
  const first = await loadAll(storage, ids);

  const { result, transactions } = await countingTransactions(() =>
    loadAll(storage, ids),
  );

  expect(result).toEqual(first);
  expect(transactions).toBe(0);
});

// A request that fails, as with a damaged row, aborts the transaction it is in.
test("one that cannot be read does not take the others with it", async () => {
  const { maps, ids } = await write();
  const broken = maps[1]!.id;
  const storage = await reopened();
  const row = await storage["dbClient"].getCoValue(broken);
  const getAll = IDBIndex.prototype.getAll;
  vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(function (
    this: IDBIndex,
    ...args
  ) {
    const request = getAll.apply(this, args);
    if (args[0] === row!.rowID) this.objectStore.transaction.abort();
    return request;
  });

  const found = await loadAll(storage, ids);

  expect([...found.keys()].sort()).toEqual(
    ids.filter((id) => id !== broken).sort(),
  );
});

test("getCoValueIDs brings the header of each row", async () => {
  const { maps } = await write();
  const storage = await reopened();

  const rows = await new Promise<{ id: RawCoID; header?: unknown }[]>((ok) =>
    storage.getCoValueIDs(100, 0, ok),
  );

  expect(rows.find(({ id }) => id === maps[0]!.id)?.header).toEqual(
    maps[0]!.core.verified!.header,
  );
});

/**
 * A cache behind the disk is for good: nothing reads the disk again while it is there. Two ways of
 * getting there, and one test for each: what was written while this was reading, and what is
 * written the moment it ends.
 */
describe("the cache", () => {
  test("keeps what got there while this was reading", async () => {
    const { maps } = await write();
    const id = maps[0]!.id;
    const storage = await reopened();
    const newer = { id, header: true, sessions: {} };
    // With the counters already asked for: before that, they would not even be read.
    const getAll = IDBIndex.prototype.getAll;
    vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(function (
      this: IDBIndex,
      ...args
    ) {
      const request = getAll.apply(this, args);
      request.addEventListener("success", () =>
        storage.knownStates.setKnownState(id, newer),
      );
      return request;
    });

    const found = await loadAll(storage, [id]);

    expect(storage.knownStates.getCachedKnownState(id)).toBe(newer);
    expect(found.get(id)).toBe(newer);
  });

  test("is filled before a write that was waiting touches the disk", async () => {
    const { maps } = await write();
    const id = maps[0]!.id;
    const expected = (await oneByOne([id])).get(id);
    const storage = await reopened();
    const { db } = storage["dbClient"] as unknown as { db: IDBDatabase };

    const reading = loadAll(storage, [id]);
    const waiting = db.transaction(["coValues", "sessions"], "readwrite");
    const whenItStarts = await new Promise((resolve) => {
      waiting.objectStore("sessions").count().onsuccess = () =>
        resolve(storage.knownStates.getCachedKnownState(id));
    });
    await reading;

    expect(whenItStarts).toEqual(expected);
  });
});
