import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  cojsonInternals,
  LocalNode,
  RawCoID,
  RawCoMap,
  SessionID,
  StorageReconciliationAcquireResult,
} from "../exports";
import {
  SyncMessagesLog,
  TEST_NODE_CONFIG,
  setupTestNode,
  waitFor,
} from "./testUtils";
import {
  setStorageReconciliationAccountSelect,
  setStorageReconciliationBatchSize,
  setStorageReconciliationInterval,
  setStorageReconciliationLockTTL,
  STORAGE_RECONCILIATION_CONFIG,
} from "../config";

// We want to simulate a real world communication that happens asynchronously
TEST_NODE_CONFIG.withAsyncPeers = true;

let jazzCloud: ReturnType<typeof setupTestNode>;
const originalBatchSize = STORAGE_RECONCILIATION_CONFIG.BATCH_SIZE;
const originalLockTTL = STORAGE_RECONCILIATION_CONFIG.LOCK_TTL_MS;
const originalInterval =
  STORAGE_RECONCILIATION_CONFIG.RECONCILIATION_INTERVAL_MS;

beforeEach(async () => {
  SyncMessagesLog.clear();
  jazzCloud = setupTestNode({ isSyncServer: true });
  setStorageReconciliationBatchSize(originalBatchSize);
  setStorageReconciliationLockTTL(originalLockTTL);
  setStorageReconciliationInterval(originalInterval);
  setStorageReconciliationAccountSelect(undefined);
});

describe("full storage reconciliation", () => {
  test("startStorageReconciliation sends 'reconcile' message, server responds with 'load' messages for missing CoValues", async () => {
    const client = setupTestNode();
    const { storage } = client.addStorage();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await map.core.waitForSync();

    const anotherClient = setupTestNode();
    anotherClient.addStorage({ storage });
    anotherClient.connectToSyncServer({
      persistent: true,
      skipReconciliation: true,
    });

    SyncMessagesLog.clear();

    const serverPeer = Object.values(anotherClient.node.syncManager.peers).find(
      (p) => p.role === "server" && p.persistent,
    )!;
    anotherClient.node.syncManager.startStorageReconciliation(serverPeer);

    await waitForStorageReconciliationBatchAck(anotherClient.node);

    const messages = SyncMessagesLog.getMessages({
      Group: group.core,
      Map: map.core,
    });
    expect(messages).toMatchInlineSnapshot(`
      [
        "client -> storage | GET_KNOWN_STATE Group",
        "storage -> client | GET_KNOWN_STATE_RESULT Group sessions: header/4",
        "client -> storage | GET_KNOWN_STATE Map",
        "storage -> client | GET_KNOWN_STATE_RESULT Map sessions: header/1",
        "client -> server | RECONCILE",
        "server -> client | LOAD Group sessions: empty",
        "server -> client | LOAD Map sessions: empty",
        "client -> storage | LOAD Group sessions: empty",
        "storage -> client | CONTENT Group header: true new: After: 0 New: 4",
        "client -> server | CONTENT Group header: true new: After: 0 New: 4",
        "client -> server | KNOWN Group sessions: header/4",
        "client -> storage | LOAD Map sessions: empty",
        "storage -> client | CONTENT Map header: true new: After: 0 New: 1",
        "client -> server | CONTENT Map header: true new: After: 0 New: 1",
        "client -> server | KNOWN Map sessions: header/1",
        "server -> client | KNOWN Group sessions: header/4",
        "server -> client | KNOWN Map sessions: header/1",
        "server -> client | RECONCILE_ACK",
      ]
    `);
  });

  test("startStorageReconciliation sends 'reconcile' message, server responds with 'load' messages for outdated CoValues", async () => {
    const client = setupTestNode();
    const { storage } = client.addStorage();
    client.connectToSyncServer({ persistent: true });

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await map.core.waitForSync();

    map.set("hello", "world2", "trusting");

    // Restart the client before the latest change is synced to the sync server
    await client.restart();
    client.addStorage({ storage });
    client.connectToSyncServer({ persistent: true, skipReconciliation: true });

    SyncMessagesLog.clear();

    const serverPeer = Object.values(client.node.syncManager.peers).find(
      (p) => p.role === "server" && p.persistent,
    )!;
    client.node.syncManager.startStorageReconciliation(serverPeer);

    await waitForStorageReconciliationBatchAck(client.node);

    const messages = SyncMessagesLog.getMessages({
      Group: group.core,
      Map: map.core,
    });
    // Note: reconcile-ack is sent after all the unsynced coValues in the batch are synced
    expect(messages).toMatchInlineSnapshot(`
      [
        "client -> storage | GET_KNOWN_STATE Group",
        "storage -> client | GET_KNOWN_STATE_RESULT Group sessions: header/4",
        "client -> storage | GET_KNOWN_STATE Map",
        "storage -> client | GET_KNOWN_STATE_RESULT Map sessions: header/2",
        "client -> server | RECONCILE",
        "server -> client | LOAD Map sessions: header/1",
        "client -> storage | GET_KNOWN_STATE Map",
        "storage -> client | GET_KNOWN_STATE_RESULT Map sessions: header/2",
        "client -> storage | LOAD Map sessions: empty",
        "storage -> client | CONTENT Group header: true new: After: 0 New: 4",
        "client -> server | LOAD Group sessions: header/4",
        "storage -> client | CONTENT Map header: true new: After: 0 New: 2",
        "client -> server | CONTENT Map header: false new: After: 1 New: 1",
        "client -> server | KNOWN Map sessions: header/2",
        "server -> client | KNOWN Group sessions: header/4",
        "server -> client | KNOWN Map sessions: header/2",
        "server -> client | RECONCILE_ACK",
      ]
    `);
  });

  test("pendingReconciliationAck is cleared when 'reconcile-ack' is received", async () => {
    const client = setupTestNode();
    const { storage } = client.addStorage();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await map.core.waitForSync();

    const anotherClient = setupTestNode();
    anotherClient.addStorage({ storage });
    anotherClient.connectToSyncServer({
      persistent: true,
      skipReconciliation: true,
    });

    const serverPeer = Object.values(anotherClient.node.syncManager.peers).find(
      (p) => p.role === "server" && p.persistent,
    )!;
    anotherClient.node.syncManager.startStorageReconciliation(serverPeer);

    expect(
      anotherClient.node.syncManager.pendingReconciliationAck.size,
    ).toBeGreaterThan(0);

    await waitFor(
      () => anotherClient.node.syncManager.pendingReconciliationAck.size === 0,
    );
  });

  test("in-memory CoValues are not reconciled", async () => {
    const client = setupTestNode();
    const { storage } = client.addStorage();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await map.core.waitForSync();

    const anotherClient = setupTestNode();
    anotherClient.addStorage({ storage });
    anotherClient.connectToSyncServer({
      persistent: true,
      skipReconciliation: true,
    });

    const group2 = anotherClient.node.createGroup();
    const map2 = group2.createMap();
    map2.set("hello2", "world2", "trusting");

    await map2.core.waitForSync();

    SyncMessagesLog.clear();

    const serverPeer = Object.values(anotherClient.node.syncManager.peers).find(
      (p) => p.role === "server" && p.persistent,
    )!;
    anotherClient.node.syncManager.startStorageReconciliation(serverPeer);

    await waitForStorageReconciliationBatchAck(anotherClient.node);

    const messages = SyncMessagesLog.getMessages({
      Group: group.core,
      Map: map.core,
    });
    // In-memory CoValues are skipped
    expect(messages).toMatchInlineSnapshot(`
      [
        "client -> storage | GET_KNOWN_STATE Group",
        "storage -> client | GET_KNOWN_STATE_RESULT Group sessions: header/4",
        "client -> storage | GET_KNOWN_STATE Map",
        "storage -> client | GET_KNOWN_STATE_RESULT Map sessions: header/1",
        "client -> server | RECONCILE",
        "server -> client | LOAD Group sessions: empty",
        "server -> client | LOAD Map sessions: empty",
        "client -> storage | LOAD Group sessions: empty",
        "storage -> client | CONTENT Group header: true new: After: 0 New: 4",
        "client -> server | CONTENT Group header: true new: After: 0 New: 4",
        "client -> server | KNOWN Group sessions: header/4",
        "client -> storage | LOAD Map sessions: empty",
        "storage -> client | CONTENT Map header: true new: After: 0 New: 1",
        "client -> server | CONTENT Map header: true new: After: 0 New: 1",
        "client -> server | KNOWN Map sessions: header/1",
        "server -> client | KNOWN Group sessions: header/4",
        "server -> client | KNOWN Map sessions: header/1",
        "server -> client | RECONCILE_ACK",
      ]
    `);
  });

  test("'reconcile' message is not sent if there are no CoValues to reconcile", async () => {
    const client = setupTestNode({ connected: true });
    client.addStorage();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await map.core.waitForSync();

    SyncMessagesLog.clear();

    // CoValue is in memory, so it will be skipped
    const serverPeer = Object.values(client.node.syncManager.peers).find(
      (p) => p.role === "server" && p.persistent,
    )!;
    client.node.syncManager.startStorageReconciliation(serverPeer);

    // Wait for reconciliation to complete
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(client.node.syncManager.pendingReconciliationAck.size).toEqual(0);
    const messages = SyncMessagesLog.getMessages({
      Group: group.core,
      Map: map.core,
    });
    expect(messages).toMatchInlineSnapshot(`[]`);
  });

  test("sends reconcile messages for each batch, waits for reconcile-ack, then sends next batch", async () => {
    setStorageReconciliationBatchSize(2);

    const client = setupTestNode();
    client.connectToSyncServer({ persistent: true });
    const { storage } = client.addStorage();

    const group = client.node.createGroup();
    const maps: RawCoMap[] = [];
    for (let i = 0; i < 4; i++) {
      const m = group.createMap();
      m.set("i", i, "trusting");
      maps.push(m);
    }

    await Promise.all(maps.map((m) => m.core.waitForSync()));

    SyncMessagesLog.clear();

    const anotherClient = setupTestNode();
    anotherClient.connectToSyncServer({ persistent: true });
    anotherClient.addStorage({ storage });

    const serverPeer = Object.values(anotherClient.node.syncManager.peers).find(
      (p) => p.role === "server" && p.persistent,
    )!;
    await new Promise<void>((resolve) =>
      anotherClient.node.syncManager.startStorageReconciliation(
        serverPeer,
        0,
        resolve,
      ),
    );

    const coValueMapping = Object.fromEntries([
      ["Group", group.core],
      ...maps.map((m, i) => [`Map${i}`, m.core]),
    ]);
    const messages = SyncMessagesLog.getMessages(coValueMapping);
    expect(messages).toMatchInlineSnapshot(`
      [
        "client -> storage | GET_KNOWN_STATE Group",
        "storage -> client | GET_KNOWN_STATE_RESULT Group sessions: header/4",
        "client -> storage | GET_KNOWN_STATE Map0",
        "storage -> client | GET_KNOWN_STATE_RESULT Map0 sessions: header/1",
        "client -> server | RECONCILE",
        "server -> client | RECONCILE_ACK",
        "client -> storage | GET_KNOWN_STATE Map1",
        "storage -> client | GET_KNOWN_STATE_RESULT Map1 sessions: header/1",
        "client -> storage | GET_KNOWN_STATE Map2",
        "storage -> client | GET_KNOWN_STATE_RESULT Map2 sessions: header/1",
        "client -> server | RECONCILE",
        "server -> client | RECONCILE_ACK",
        "client -> storage | GET_KNOWN_STATE Map3",
        "storage -> client | GET_KNOWN_STATE_RESULT Map3 sessions: header/1",
        "client -> server | RECONCILE",
        "server -> client | RECONCILE_ACK",
      ]
    `);
  });

  test("aborts reconciliation when peer disconnects during wait for reconcile-ack", async () => {
    const client = setupTestNode();
    const { storage } = client.addStorage();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await map.core.waitForSync();

    const anotherClient = setupTestNode();
    anotherClient.addStorage({ storage });
    anotherClient.connectToSyncServer({
      persistent: true,
      skipReconciliation: true,
    });

    const serverPeer = Object.values(anotherClient.node.syncManager.peers).find(
      (p) => p.role === "server" && p.persistent,
    )!;
    let reconciliationFinished = false;
    anotherClient.node.syncManager.startStorageReconciliation(
      serverPeer,
      0,
      () => {
        reconciliationFinished = true;
      },
    );

    // Prevent "reconcile" message from being processed so that client stays in "waiting" state
    const { promise, resolve } = Promise.withResolvers<void>();
    const syncManager = jazzCloud.node.syncManager;
    syncManager.handleReconcile = () => {
      resolve();
    };
    await promise;

    anotherClient.disconnect();

    // Reconciliation should abort (peer closed) without hanging
    // and clear the pending reconciliation ack
    await waitFor(
      () => anotherClient.node.syncManager.pendingReconciliationAck.size === 0,
    );

    // onComplete should NOT have been called (we aborted, did not complete)
    expect(reconciliationFinished).toBe(false);
  });

  // (DFP)
  describe("reporting, stopping and narrowing a run", () => {
    /** A client with five CoValues on disk and none in memory, two per batch. */
    async function setupDormantStore() {
      setStorageReconciliationBatchSize(2);
      const client = setupTestNode();
      const { storage } = client.addStorage();
      const group = client.node.createGroup();
      const maps = [0, 1, 2, 3].map((i) => {
        const map = group.createMap();
        map.set("i", i, "trusting");
        return map;
      });
      await Promise.all(maps.map((map) => map.core.waitForSync()));

      const anotherClient = setupTestNode();
      anotherClient.addStorage({ storage });
      anotherClient.connectToSyncServer({
        persistent: true,
        skipReconciliation: true,
      });
      const serverPeer = Object.values(
        anotherClient.node.syncManager.peers,
      ).find((p) => p.role === "server" && p.persistent)!;
      return {
        syncManager: anotherClient.node.syncManager,
        serverPeer,
        ids: [group.id, ...maps.map((map) => map.id)],
      };
    }

    test("onProgress says how far each acked batch got, out of the whole store", async () => {
      const { syncManager, serverPeer } = await setupDormantStore();
      const progress: [number, number][] = [];

      await new Promise<void>((resolve) =>
        syncManager.startStorageReconciliation(serverPeer, 0, resolve, {
          onProgress: (completed, total) => progress.push([completed, total]),
        }),
      );

      expect(progress).toEqual([
        [2, 5],
        [4, 5],
        [5, 5],
      ]);
    });

    test("offers each CoValue once, and counts it once, past the rows that were erased", async () => {
      const { syncManager, serverPeer, ids } = await setupDormantStore();
      for (const id of ids.splice(0, 2)) {
        await syncManager.local.eraseLocally(id);
      }
      const offered: string[] = [];
      const progress: [number, number][] = [];
      const send = vi.spyOn(syncManager, "trySendToPeer");

      await new Promise<void>((resolve) =>
        syncManager.startStorageReconciliation(serverPeer, 0, resolve, {
          onProgress: (completed, total) => progress.push([completed, total]),
        }),
      );
      for (const [, msg] of send.mock.calls) {
        if (msg.action === "reconcile") {
          offered.push(...msg.values.map(([id]) => id));
        }
      }

      expect(offered).toEqual(ids);
      expect(progress).toEqual([
        [2, 3],
        [3, 3],
      ]);
    });

    test("an aborted signal sends no further batch and never completes", async () => {
      const { syncManager, serverPeer } = await setupDormantStore();
      const controller = new AbortController();
      const onComplete = vi.fn();
      const progress: number[] = [];
      SyncMessagesLog.clear();

      syncManager.startStorageReconciliation(serverPeer, 0, onComplete, {
        signal: controller.signal,
        onProgress: (completed) => {
          progress.push(completed);
          controller.abort();
        },
      });
      await waitFor(() => progress.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(progress).toEqual([2]);
      expect(
        SyncMessagesLog.getMessages({}).filter((m) => m.includes("RECONCILE")),
      ).toEqual([
        "client -> server | RECONCILE",
        "server -> client | RECONCILE_ACK",
      ]);
      expect(onComplete).not.toHaveBeenCalled();
    });

    test("select offers only what it answers, and the run still walks the whole store", async () => {
      const { syncManager, serverPeer, ids } = await setupDormantStore();
      const wanted = new Set<string>([ids[1]!, ids[4]!]);
      const asked: string[] = [];
      const offered: string[] = [];
      const progress: number[] = [];
      const send = vi.spyOn(syncManager, "trySendToPeer");

      await new Promise<void>((resolve) =>
        syncManager.startStorageReconciliation(serverPeer, 0, resolve, {
          select: async (batch) => {
            asked.push(...batch);
            return batch.filter((id) => wanted.has(id));
          },
          onProgress: (completed) => progress.push(completed),
        }),
      );
      for (const [, msg] of send.mock.calls) {
        if (msg.action === "reconcile") {
          offered.push(...msg.values.map(([id]) => id));
        }
      }

      expect(asked).toEqual(ids);
      expect(offered).toEqual([ids[1], ids[4]]);
      // The batch in the middle offered nothing, and did not end the run.
      expect(progress).toEqual([2, 4, 5]);
    });
  });

  describe("scheduling", () => {
    test("full storage reconciliation is not run if not enabled", async () => {
      const client = setupTestNode();
      const { storage } = client.addStorage();
      client.connectToSyncServer({ persistent: true });

      const group = client.node.createGroup();
      const map = group.createMap();
      map.set("hello", "world", "trusting");

      await map.core.waitForSync();
      // (DFP) That it was synced is written with a delay: until then, another node asks again
      await client.node.syncManager.unsyncedTracker.forcePersist();
      SyncMessagesLog.clear();

      const anotherClient = setupTestNode();
      anotherClient.addStorage({ storage });
      anotherClient.connectToSyncServer({ persistent: true });

      await new Promise((resolve) => setTimeout(resolve, 100));

      const messages = SyncMessagesLog.getMessages({
        Group: group.core,
        Map: map.core,
      });
      expect(messages).toMatchInlineSnapshot(`[]`);
    });

    test("full storage reconciliation is run when adding a new persistent server peer", async () => {
      const client = setupTestNode({ enableFullStorageReconciliation: true });
      const { storage } = client.addStorage();

      const group = client.node.createGroup();
      const map = group.createMap();
      map.set("hello", "world", "trusting");

      await map.core.waitForSync();

      // (DFP) What the reconciliation is for: content on disk that nothing records as unsynced.
      // With the record, the other node sends it by resuming it, as it should.
      storage.stopTrackingSyncState(group.id);
      storage.stopTrackingSyncState(map.id);

      const anotherClient = setupTestNode({
        enableFullStorageReconciliation: true,
      });
      anotherClient.addStorage({ storage });

      SyncMessagesLog.clear();

      // Connecting to the sync server will trigger a full storage reconciliation
      anotherClient.connectToSyncServer({
        persistent: true,
      });

      await waitForStorageReconciliationBatchAck(anotherClient.node);

      const messages = SyncMessagesLog.getMessages({
        Group: group.core,
        Map: map.core,
      });
      expect(messages).toMatchInlineSnapshot(`
        [
          "client -> storage | GET_KNOWN_STATE Group",
          "storage -> client | GET_KNOWN_STATE_RESULT Group sessions: header/4",
          "client -> storage | GET_KNOWN_STATE Map",
          "storage -> client | GET_KNOWN_STATE_RESULT Map sessions: header/1",
          "client -> server | RECONCILE",
          "server -> client | LOAD Group sessions: empty",
          "server -> client | LOAD Map sessions: empty",
          "client -> storage | LOAD Group sessions: empty",
          "storage -> client | CONTENT Group header: true new: After: 0 New: 4",
          "client -> server | CONTENT Group header: true new: After: 0 New: 4",
          "client -> server | KNOWN Group sessions: header/4",
          "client -> storage | LOAD Map sessions: empty",
          "storage -> client | CONTENT Map header: true new: After: 0 New: 1",
          "client -> server | CONTENT Map header: true new: After: 0 New: 1",
          "client -> server | KNOWN Map sessions: header/1",
          "server -> client | KNOWN Group sessions: header/4",
          "server -> client | KNOWN Map sessions: header/1",
          "server -> client | RECONCILE_ACK",
        ]
      `);
    });

    test("reconciliation is not run again until the reconciliation interval passed", async () => {
      const client = setupTestNode({ enableFullStorageReconciliation: true });
      const { storage } = client.addStorage();
      // Connecting to the sync server triggers full storage reconciliation
      const { peer } = client.connectToSyncServer({ persistent: true });

      const group = client.node.createGroup();
      await group.core.waitForSync();

      const storageReconciliationLock =
        await new Promise<StorageReconciliationAcquireResult>((resolve) =>
          storage.tryAcquireStorageReconciliationLock(
            client.node.currentSessionID,
            peer.id,
            resolve,
          ),
        );
      expect(storageReconciliationLock.acquired).toBe(false);
      if (!storageReconciliationLock.acquired) {
        expect(storageReconciliationLock.reason).toBe("not_due");
      }
      // (DFP) That it was synced is written with a delay: until then, another node asks again
      await client.node.syncManager.unsyncedTracker.forcePersist();

      const anotherClient = setupTestNode({
        enableFullStorageReconciliation: true,
      });
      anotherClient.addStorage({ storage });

      SyncMessagesLog.clear();

      // Since the previous storage reconciliation was run, no other will be run for 30 days
      anotherClient.connectToSyncServer({ persistent: true });

      await new Promise((resolve) => setTimeout(resolve, 100));

      const messages = SyncMessagesLog.getMessages({
        Group: group.core,
      });
      expect(messages).toMatchInlineSnapshot(`[]`);
    });

    test("reconciliation is run for the same peer after reconciliation interval passes", async () => {
      cojsonInternals.setStorageReconciliationInterval(100);

      const client = setupTestNode({ enableFullStorageReconciliation: true });
      const { storage } = client.addStorage();
      // Connecting to the sync server triggers full storage reconciliation
      client.connectToSyncServer({ persistent: true });

      const group = client.node.createGroup();
      await group.core.waitForSync();

      // Wait for the next reconciliation window to start
      await new Promise((resolve) => setTimeout(resolve, 200));

      const anotherClient = setupTestNode({
        enableFullStorageReconciliation: true,
      });
      anotherClient.addStorage({ storage });

      SyncMessagesLog.clear();

      // Runs storage reconciliation again
      anotherClient.connectToSyncServer({ persistent: true });
      await waitForStorageReconciliationBatchAck(anotherClient.node);

      const messages = SyncMessagesLog.getMessages({
        Group: group.core,
      });
      expect(messages).toMatchInlineSnapshot(`
        [
          "client -> storage | GET_KNOWN_STATE Group",
          "storage -> client | GET_KNOWN_STATE_RESULT Group sessions: header/4",
          "client -> server | RECONCILE",
          "server -> client | RECONCILE_ACK",
        ]
      `);
    });

    test("if reconciliation is interrupted, it is not run again until the lock TTL expires", async () => {
      cojsonInternals.setStorageReconciliationInterval(0);
      cojsonInternals.setStorageReconciliationLockTTL(100);

      let client = setupTestNode({ enableFullStorageReconciliation: true });
      const { storage } = client.addStorage();
      client.connectToSyncServer({ persistent: true });

      const group = client.node.createGroup();
      await group.core.waitForSync();
      await client.node.gracefulShutdown();

      client = setupTestNode({ enableFullStorageReconciliation: true });
      client.addStorage({ storage });

      // Connecting to the sync server triggers full storage reconciliation
      const { peer } = client.connectToSyncServer({ persistent: true });

      // Kill the node before the reconciliation completes
      await client.node.gracefulShutdown();

      // Try to acquire the lock in another session, fails because the lock is held by the previous node
      const storageReconciliationLock =
        await new Promise<StorageReconciliationAcquireResult>((resolve) =>
          storage.tryAcquireStorageReconciliationLock(
            "another-session-id" as SessionID,
            peer.id,
            resolve,
          ),
        );
      expect(storageReconciliationLock.acquired).toBe(false);
      if (!storageReconciliationLock.acquired) {
        expect(storageReconciliationLock.reason).toBe("lock_held");
      }

      // Wait for the lock to expire
      await new Promise((resolve) => setTimeout(resolve, 200));

      client = setupTestNode({ enableFullStorageReconciliation: true });
      client.addStorage({ storage });

      SyncMessagesLog.clear();

      // Runs storage reconciliation again
      client.connectToSyncServer({ persistent: true });

      await new Promise((resolve) => setTimeout(resolve, 100));

      const messages = SyncMessagesLog.getMessages({
        Group: group.core,
      });
      expect(messages).toMatchInlineSnapshot(`
        [
          "client -> storage | GET_KNOWN_STATE Group",
          "storage -> client | GET_KNOWN_STATE_RESULT Group sessions: header/4",
          "client -> server | RECONCILE",
          "server -> client | RECONCILE_ACK",
        ]
      `);
    });

    test("after interrupted run, next acquire returns lastProcessedOffset and reconciliation resumes from that offset", async () => {
      setStorageReconciliationBatchSize(1);
      setStorageReconciliationLockTTL(100);
      setStorageReconciliationInterval(200);

      const client = setupTestNode({ enableFullStorageReconciliation: true });
      const { storage } = client.addStorage();
      const { peer } = client.connectToSyncServer({ persistent: true });

      const group = client.node.createGroup();
      const map = group.createMap();
      map.set("x", "y", "trusting");
      await map.core.waitForSync();
      await client.node.gracefulShutdown();

      // Wait for the reconciliation interval to pass
      await new Promise((resolve) => setTimeout(resolve, 200));

      SyncMessagesLog.clear();
      const anotherClient = setupTestNode({
        enableFullStorageReconciliation: true,
      });
      anotherClient.addStorage({ storage });
      anotherClient.connectToSyncServer({ persistent: true });

      const { promise, resolve } = Promise.withResolvers<void>();
      const syncManager = anotherClient.node.syncManager;
      const originalHandler = syncManager.handleReconcileAck.bind(syncManager);
      let processReconciliationAcks = true;
      syncManager.handleReconcileAck = (msg, peer) => {
        if (processReconciliationAcks) {
          originalHandler(msg, peer);
          processReconciliationAcks = false;
          resolve();
        }
      };
      await promise;
      await anotherClient.node.gracefulShutdown();

      // No need to wait for the lock to expire, since it's held by the same session
      const acquireResult =
        await new Promise<StorageReconciliationAcquireResult>((resolve) =>
          storage.tryAcquireStorageReconciliationLock(
            anotherClient.node.currentSessionID,
            peer.id,
            resolve,
          ),
        );
      expect(acquireResult.acquired).toBe(true);
      if (acquireResult.acquired) {
        expect(acquireResult.lastProcessedOffset).toBe(1);
      }
    });

    test("after successful completion, next due run starts from the beginning", async () => {
      setStorageReconciliationInterval(100);

      const client = setupTestNode({ enableFullStorageReconciliation: true });
      const { storage } = client.addStorage();
      client.connectToSyncServer({ persistent: true });

      const group = client.node.createGroup();
      await group.core.waitForSync();
      await client.node.gracefulShutdown();

      await new Promise((resolve) => setTimeout(resolve, 500));

      const anotherClient = setupTestNode({
        enableFullStorageReconciliation: true,
      });
      anotherClient.addStorage({ storage });
      const { peer } = anotherClient.connectToSyncServer({
        persistent: true,
      });
      await waitForStorageReconciliationBatchAck(anotherClient.node);

      await new Promise((resolve) => setTimeout(resolve, 500));

      const acquireResult =
        await new Promise<StorageReconciliationAcquireResult>((resolve) =>
          storage.tryAcquireStorageReconciliationLock(
            anotherClient.node.currentSessionID,
            peer.id,
            resolve,
          ),
        );
      expect(acquireResult.acquired).toBe(true);
      if (acquireResult.acquired) {
        expect(acquireResult.lastProcessedOffset).toBe(0);
      }
    });

    // (DFP)
    describe("narrowed to the account of the node", () => {
      /**
       * Two accounts with two CoValues each on one storage, none of them recorded as unsynced, and
       * the ids each run asked the select about.
       */
      async function setupSharedDisk() {
        const beto = setupTestNode({ enableFullStorageReconciliation: true });
        const { storage } = beto.addStorage();
        const ana = setupTestNode({ enableFullStorageReconciliation: true });
        ana.addStorage({ storage });

        const owners = new Map<RawCoID, string>();
        const make = async ({ node }: typeof beto) => {
          const group = node.createGroup();
          const map = group.createMap();
          map.set("hello", "world", "trusting");
          await map.core.waitForSync();
          for (const id of [group.id, map.id]) {
            storage.stopTrackingSyncState(id);
            owners.set(id, node.getCurrentAccountOrAgentID());
          }
          return [group.id, map.id];
        };
        const ids = { beto: await make(beto), ana: await make(ana) };

        const asked: RawCoID[][] = [];
        setStorageReconciliationAccountSelect((selectStorage, account) => {
          expect(selectStorage).toBe(storage);
          const run: RawCoID[] = [];
          asked.push(run);
          return async (batch) => {
            run.push(...batch);
            return batch.filter((id) => owners.get(id) === account);
          };
        });

        /** The page of `who` opened again: a new session, and nothing in memory. */
        const reopen = (who: typeof beto) => {
          const page = who.spawnNewSession();
          page.addStorage({ storage });
          return page;
        };
        const onServer = (list: RawCoID[]) =>
          list.map((id) => jazzCloud.node.hasCoValue(id));

        return { beto, ana, ids, asked, reopen, onServer };
      }

      test("offers only what is of the account, and each account has its own turn", async () => {
        const { beto, ana, ids, asked, reopen, onServer } =
          await setupSharedDisk();

        reopen(beto).connectToSyncServer({ persistent: true });
        await waitFor(() => onServer(ids.beto).every(Boolean));
        expect(asked).toEqual([[...ids.beto, ...ids.ana]]);
        expect(onServer(ids.ana)).toEqual([false, false]);

        // Beto's run did not use up Ana's.
        reopen(ana).connectToSyncServer({ persistent: true });
        await waitFor(() => onServer(ids.ana).every(Boolean));

        // And Beto has had his: not again until the interval passes, and then from the start.
        reopen(beto).connectToSyncServer({ persistent: true });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(asked.length).toBe(2);
        setStorageReconciliationInterval(0);
        reopen(beto).connectToSyncServer({ persistent: true });
        await waitFor(() => asked.length === 3);
        expect(asked[2]).toEqual(asked[0]);
      });

      test("an interrupted run goes on from where that account was, and not another", async () => {
        setStorageReconciliationBatchSize(1);
        setStorageReconciliationLockTTL(100);
        const { beto, ana, ids, asked, reopen } = await setupSharedDisk();

        const page = reopen(beto);
        const syncManager = page.node.syncManager;
        const handleReconcileAck =
          syncManager.handleReconcileAck.bind(syncManager);
        // The first batch is acked, and the page dies.
        await new Promise<void>((resolve) => {
          syncManager.handleReconcileAck = (msg, peer) => {
            syncManager.handleReconcileAck = () => {};
            handleReconcileAck(msg, peer);
            resolve();
          };
          page.connectToSyncServer({ persistent: true });
        });
        await page.node.gracefulShutdown();
        await new Promise((resolve) => setTimeout(resolve, 200));

        const all = [...ids.beto, ...ids.ana];
        reopen(ana).connectToSyncServer({ persistent: true });
        await waitFor(() => asked[1]?.length === all.length);
        expect(asked[1]).toEqual(all);

        reopen(beto).connectToSyncServer({ persistent: true });
        await waitFor(() => asked[2]?.length === all.length - 1);
        expect(asked[2]).toEqual(all.slice(1));
      });
    });
  });
});

function waitForStorageReconciliationBatchAck(node: LocalNode): Promise<void> {
  const pendingReconciliationAck = node.syncManager.pendingReconciliationAck;
  expect(pendingReconciliationAck.size).toBeGreaterThan(0);

  return waitFor(() => pendingReconciliationAck.size === 0);
}
