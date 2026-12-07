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
