/**
 * (DFP) Closing a storage stores what it had queued, and ends every wait for "it is on disk".
 *
 * `StoreQueue.close()` used to throw away whatever was still queued, and `StorageKnownState`
 * dropped the pending `waitForSync` requests without settling them. A node shut down in the middle
 * of a long write — an app logging out while it imports a backup or uploads a file in blocks —
 * lost the tail of the queue, and whoever awaited `syncManager.waitForStorageSync()` hung forever:
 * the write that would have settled it never entered the queue again (dfp-mono-repo,
 * `docs/agent/ANALISIS-cerrar-sesion-a-mitad-de-un-proceso-largo.md`).
 *
 * A wait that is still pending once the queue is drained REJECTS, it does not resolve: what it
 * waited for is not on disk, and nobody may be told it is.
 */
import { describe, expect, test } from "vitest";

import type { StorageAPI } from "../storage/types.js";
import {
  createAsyncStorage,
  createSyncStorage,
  getDbPath,
} from "./testStorage.js";
import { setupTestNode } from "./testUtils.js";

function settlement(promise: Promise<unknown> | undefined) {
  const state: { settled: boolean; error: unknown } = {
    settled: false,
    error: undefined,
  };
  promise?.then(
    () => {
      state.settled = true;
    },
    (error) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

const nextMacrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

function loadKnownState(storage: StorageAPI, id: string) {
  return new Promise((resolve) => storage.loadKnownState(id, resolve));
}

describe("closing an async storage (DFP)", () => {
  test("stores what was still queued when it closed", async () => {
    const dbPath = getDbPath();
    const writer = setupTestNode();
    await writer.addAsyncStorage({ filename: dbPath });

    const group = writer.node.createGroup();
    const maps = Array.from({ length: 20 }, (_, i) => {
      const map = group.createMap();
      map.set("index", i, "trusting");
      map.set("payload", "x".repeat(1_000), "trusting");
      return map;
    });

    // Nothing awaited: most of these writes are still in the store queue.
    await writer.node.gracefulShutdown();

    const reader = await createAsyncStorage({
      filename: dbPath,
      nodeName: "reader",
      storageName: "reader-storage",
    });

    for (const coValue of [group, ...maps]) {
      expect(await loadKnownState(reader, coValue.id)).toEqual(
        coValue.core.knownState(),
      );
    }
  });
});

function unstoredMap() {
  const node = setupTestNode();
  const map = node.node.createGroup().createMap();
  map.set("key", "value", "trusting");
  return map;
}

describe.each([
  ["async", () => createAsyncStorage({ nodeName: "n", storageName: "s" })],
  ["sync", () => createSyncStorage({ nodeName: "n", storageName: "s" })],
])("closing a %s storage (DFP)", (_, createStorage) => {
  test("rejects a wait still pending when it closes", async () => {
    const storage = await createStorage();
    const map = unstoredMap();

    const waiting = settlement(storage.waitForSync(map.id, map.core));
    await nextMacrotask();
    expect(waiting.settled).toBe(false);

    await storage.close();
    await nextMacrotask();

    expect(waiting.settled).toBe(true);
    expect((waiting.error as Error | undefined)?.name).toBe(
      "StorageClosedError",
    );
  });
});

describe.each(["async", "sync"])(
  "a node shut down with %s storage (DFP)",
  (kind) => {
    test("rejects a wait for its storage asked for afterwards", async () => {
      const node = setupTestNode();
      if (kind === "async") {
        await node.addAsyncStorage();
      } else {
        node.addStorage({});
      }
      const map = node.node.createGroup().createMap();

      await node.node.gracefulShutdown();
      map.set("key", "written after the shutdown", "trusting");

      const waiting = settlement(
        node.node.syncManager.waitForStorageSync(map.id),
      );
      await nextMacrotask();

      expect(waiting.settled).toBe(true);
      expect((waiting.error as Error | undefined)?.name).toBe(
        "StorageClosedError",
      );
    });
  },
);
