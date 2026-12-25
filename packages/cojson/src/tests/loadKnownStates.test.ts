import { expect, test } from "vitest";

import type { RawCoID } from "../ids";
import type { CoValueKnownState } from "../knownState";
import {
  createAsyncStorage,
  createSyncStorage,
  getDbPath,
} from "./testStorage";
import { setupTestNode } from "./testUtils";

/**
 * (DFP) `loadKnownStates` over SQLite, which reads them one by one: the answer has to be the same.
 * What it does over IndexedDB, in one transaction, is tested in `cojson-storage-indexeddb`.
 */
const names = { nodeName: "client", storageName: "storage" };

test.each([
  [
    "sync",
    async (filename: string) => createSyncStorage({ ...names, filename }),
  ],
  ["async", (filename: string) => createAsyncStorage({ ...names, filename })],
])("says what loadKnownState says of each, with %s SQLite", async (_, open) => {
  const filename = getDbPath();
  const writer = setupTestNode();
  writer.addStorage({ storage: await open(filename) });
  const group = writer.node.createGroup();
  const map = group.createMap({ hello: "world" });
  await Promise.all([group, map].map(({ core }) => core.waitForSync()));

  const reader = setupTestNode();
  const { storage } = reader.addStorage({ storage: await open(filename) });
  const found = await new Promise<Map<RawCoID, CoValueKnownState>>((resolve) =>
    storage.loadKnownStates(
      [group.id, "co_zNotHere" as RawCoID, map.id],
      resolve,
    ),
  );

  expect([...found.keys()].sort()).toEqual([group.id, map.id].sort());
  for (const { id, core } of [group, map]) {
    expect(found.get(id)).toEqual(core.knownState());
  }
});
