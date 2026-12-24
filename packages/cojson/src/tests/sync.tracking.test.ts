import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setUnsyncedResumptionAccountSelect } from "../config";
import { RawCoID } from "../exports";
import { setSyncStateTrackingBatchDelay } from "../UnsyncedCoValuesTracker";
import {
  blockMessageTypeOnOutgoingPeer,
  SyncMessagesLog,
  TEST_NODE_CONFIG,
  setupTestNode,
  waitFor,
} from "./testUtils";

let jazzCloud: ReturnType<typeof setupTestNode>;

beforeEach(async () => {
  // We want to simulate a real world communication that happens asynchronously
  TEST_NODE_CONFIG.withAsyncPeers = true;

  SyncMessagesLog.clear();
  jazzCloud = setupTestNode({ isSyncServer: true });

  setSyncStateTrackingBatchDelay(0);
});

afterEach(() => {
  setSyncStateTrackingBatchDelay(1000);
  setUnsyncedResumptionAccountSelect(undefined);
});

describe("coValue sync state tracking", () => {
  test("coValues with unsynced local changes are tracked as unsynced", async () => {
    const { node: client } = setupTestNode({ connected: true });

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait for local transaction to trigger sync
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);
  });

  test("coValue is marked as synced when all persistent server peers have received the content", async () => {
    const { node: client } = setupTestNode({ connected: true });

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait for local transaction to trigger sync
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);

    const serverPeer =
      client.syncManager.peers[jazzCloud.node.currentSessionID]!;
    await waitFor(() =>
      client.syncManager.syncState.isSynced(serverPeer, map.id),
    );
    expect(unsyncedTracker.has(map.id)).toBe(false);
  });

  test("coValues are tracked as unsynced even if there are no persistent server peers", async () => {
    const { node: client } = setupTestNode({ connected: false });

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);
  });

  test("coValue is marked as synced after connecting to a server peer", async () => {
    const client = setupTestNode({ connected: false });

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.node.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);

    client.connectToSyncServer();

    const serverPeer =
      client.node.syncManager.peers[jazzCloud.node.currentSessionID]!;
    await waitFor(() =>
      client.node.syncManager.syncState.isSynced(serverPeer, map.id),
    );
    expect(unsyncedTracker.has(map.id)).toBe(false);
  });

  test("coValue is NOT marked as synced after uploading it to a client peer", async () => {
    const client = setupTestNode({ connected: false });

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.node.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);

    const anotherClient = setupTestNode({ connected: false });
    anotherClient.connectToSyncServer({
      syncServer: client.node,
    });

    // Load the coValue from the client to trigger sync between the server and the client
    await anotherClient.node.loadCoValueCore(map.id);

    const clientPeer =
      client.node.syncManager.peers[anotherClient.node.currentSessionID]!;
    await waitFor(() =>
      client.node.syncManager.syncState.isSynced(clientPeer, map.id),
    );
    expect(unsyncedTracker.has(map.id)).toBe(true);
  });

  test("only tracks sync state for persistent servers peers", async () => {
    const { node: client, connectToSyncServer } = setupTestNode({
      connected: true,
    });

    // Add a second server peer that is NOT persistent
    const server2 = setupTestNode({ isSyncServer: true });
    const { peer: server2PeerOnClient, peerState: server2PeerStateOnClient } =
      connectToSyncServer({
        syncServer: server2.node,
        syncServerName: "server2",
        persistent: false,
      });

    // Do not deliver new content messages to the second server peer
    blockMessageTypeOnOutgoingPeer(server2PeerOnClient, "content", {});

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);

    const serverPeer =
      client.syncManager.peers[jazzCloud.node.currentSessionID]!;
    await waitFor(() =>
      client.syncManager.syncState.isSynced(serverPeer, map.id),
    );

    expect(
      client.syncManager.syncState.isSynced(server2PeerStateOnClient, map.id),
    ).toBe(false);
    expect(unsyncedTracker.has(map.id)).toBe(false);
  });

  test("coValues are not tracked as unsynced if sync is disabled", async () => {
    const { node: client } = setupTestNode({
      connected: false,
      syncWhen: "never",
    });

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(false);
  });

  test("already synced coValues are not tracked as unsynced when trackSyncState is called", async () => {
    const { node: client } = setupTestNode({ connected: true });

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const unsyncedTracker = client.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);

    const serverPeer =
      client.syncManager.peers[jazzCloud.node.currentSessionID]!;
    await waitFor(() =>
      client.syncManager.syncState.isSynced(serverPeer, map.id),
    );
    expect(unsyncedTracker.has(map.id)).toBe(false);

    // @ts-expect-error trackSyncState is private
    client.syncManager.trackSyncState(map.id);
    expect(unsyncedTracker.has(map.id)).toBe(false);
  });

  test("imported coValue content is tracked as unsynced", async () => {
    const { node: client } = setupTestNode({ connected: true });
    const { node: client2 } = setupTestNode({ connected: false });

    const group = client2.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Export the content from client2 to client
    const groupContent = group.core.newContentSince()![0]!;
    const mapContent = map.core.newContentSince()![0]!;
    client.syncManager.handleNewContent(groupContent, "import");
    client.syncManager.handleNewContent(mapContent, "import");

    const unsyncedTracker = client.syncManager.unsyncedTracker;

    // The imported coValue should be tracked as unsynced since it hasn't been synced to the server yet
    expect(unsyncedTracker.has(group.id)).toBe(true);
    expect(unsyncedTracker.has(map.id)).toBe(true);

    // Wait for the map to sync
    const serverPeer =
      client.syncManager.peers[jazzCloud.node.currentSessionID]!;
    await waitFor(() =>
      client.syncManager.syncState.isSynced(serverPeer, map.id),
    );
    expect(unsyncedTracker.has(map.id)).toBe(false);
  });
});

describe("sync state persistence", () => {
  test("unsynced coValues are asynchronously persisted to storage", async () => {
    const { node: client, addStorage } = setupTestNode({ connected: false });
    addStorage();

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait for the unsynced coValues to be persisted to storage
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    const unsyncedCoValueIDs = await new Promise((resolve) =>
      client.storage?.getUnsyncedCoValueIDs(resolve),
    );
    expect(unsyncedCoValueIDs).toHaveLength(2);
    expect(unsyncedCoValueIDs).toContain(map.id);
    expect(unsyncedCoValueIDs).toContain(group.id);
  });

  test("synced coValues are removed from storage", async () => {
    const { node: client, addStorage } = setupTestNode({ connected: true });
    addStorage();

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait enough time for the coValue to be synced
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    const unsyncedCoValueIDs = await new Promise((resolve) =>
      client.storage?.getUnsyncedCoValueIDs(resolve),
    );
    expect(unsyncedCoValueIDs).toHaveLength(0);
    expect(client.syncManager.unsyncedTracker.has(map.id)).toBe(false);
  });

  test("unsynced coValues are persisted to storage when the node is shutdown", async () => {
    const { node: client, addStorage } = setupTestNode({ connected: false });
    addStorage();

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait for local transaction to trigger sync
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    await client.gracefulShutdown();

    const unsyncedCoValueIDs = await new Promise((resolve) =>
      client.storage?.getUnsyncedCoValueIDs(resolve),
    );
    expect(unsyncedCoValueIDs).toHaveLength(2);
    expect(unsyncedCoValueIDs).toContain(map.id);
    expect(unsyncedCoValueIDs).toContain(group.id);
  });
});

// (DFP) The content is stored as soon as it is written. A record of what is unsent that came later
// left, in between, content nobody knew was missing anywhere: a page closed there never sent it.
describe("a CoValue is recorded as unsynced without waiting for the batch delay", () => {
  const recorded = (node: ReturnType<typeof setupTestNode>["node"]) =>
    new Promise<string[]>((resolve) =>
      node.storage!.getUnsyncedCoValueIDs(resolve),
    );
  const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    // Never, as far as these tests go
    setSyncStateTrackingBatchDelay(60_000);
  });

  test("it is in storage as soon as it is written", async () => {
    const { node: client, addStorage } = setupTestNode({ connected: false });
    addStorage();

    const group = client.createGroup();
    const map = group.createMap();
    map.set("key", "value");
    await nextTask();

    expect((await recorded(client)).sort()).toEqual([group.id, map.id].sort());
  });

  test("what is written together is recorded together", async () => {
    const { node: client, addStorage } = setupTestNode({ connected: false });
    const { storage } = addStorage();
    const track = vi.spyOn(storage, "trackCoValuesSyncState");

    const group = client.createGroup();
    for (let i = 0; i < 100; i++) group.createMap().set("key", "value");
    await nextTask();

    expect(track).toHaveBeenCalledTimes(1);
    expect(track.mock.calls[0]![0]).toHaveLength(101);
  });

  test("that it was synced still waits, and a new change in between is not lost", async () => {
    const { node: client, addStorage } = setupTestNode({ connected: false });
    const { storage } = addStorage();
    const { unsyncedTracker } = client.syncManager;

    const map = client.createGroup().createMap();
    map.set("key", "value");
    await nextTask();
    const track = vi.spyOn(storage, "trackCoValuesSyncState");

    unsyncedTracker.remove(map.id);
    await nextTask();
    expect(track).not.toHaveBeenCalled();

    unsyncedTracker.add(map.id);
    await nextTask();
    expect(await recorded(client)).toContain(map.id);
  });

  test("a shutdown waits for a record that is already being written", async () => {
    const { node: client, addStorage } = setupTestNode({ connected: false });
    const { storage } = addStorage();
    let written = () => {};
    vi.spyOn(storage, "trackCoValuesSyncState").mockImplementation(
      (_updates, done) => {
        written = () => done?.();
      },
    );

    client.createGroup();
    await nextTask();

    let closed = false;
    const shutdown = client.gracefulShutdown().then(() => (closed = true));
    await nextTask();
    expect(closed).toBe(false);

    written();
    await shutdown;
  });

  test("a record that could not be written does not hold the shutdown", async () => {
    const { node: client, addAsyncStorage } = setupTestNode({
      connected: false,
    });
    const { storage } = await addAsyncStorage();
    // @ts-expect-error dbClient is private
    vi.spyOn(storage.dbClient, "trackCoValuesSyncState").mockRejectedValue(
      new Error("disk full"),
    );

    client.createGroup();
    await nextTask();

    await client.gracefulShutdown();
  });
});

describe("sync resumption", () => {
  test("unsynced coValues are resumed when the node is restarted", async () => {
    const client = setupTestNode({ connected: false });
    const { storage } = client.addStorage();

    const getUnsyncedCoValueIDsFromStorage = async () =>
      new Promise<string[]>((resolve) =>
        client.node.storage?.getUnsyncedCoValueIDs(resolve),
      );

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait for the unsynced coValues to be persisted to storage
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    const unsyncedTracker = client.node.syncManager.unsyncedTracker;
    expect(unsyncedTracker.has(map.id)).toBe(true);
    expect(await getUnsyncedCoValueIDsFromStorage()).toHaveLength(2);

    await client.restart();
    client.addStorage({ storage });
    const { peerState: serverPeerState } = client.connectToSyncServer();

    // Wait for sync to resume & complete
    await waitFor(
      async () => (await getUnsyncedCoValueIDsFromStorage()).length === 0,
    );
    expect(
      client.node.syncManager.syncState.isSynced(serverPeerState, map.id),
    ).toBe(true);
  });

  test("lots of unsynced coValues are resumed in batches when the node is restarted", async () => {
    const client = setupTestNode({ connected: false });
    const { storage } = client.addStorage();

    const getUnsyncedCoValueIDsFromStorage = async () =>
      new Promise<string[]>((resolve) =>
        client.node.storage?.getUnsyncedCoValueIDs(resolve),
      );

    const group = client.node.createGroup();
    const maps = Array.from({ length: 100 }, () => {
      const map = group.createMap();
      map.set("key", "value");
      return map;
    });

    // Wait for the unsynced coValues to be persisted to storage
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    const unsyncedTracker = client.node.syncManager.unsyncedTracker;
    for (const map of maps) {
      expect(unsyncedTracker.has(map.id)).toBe(true);
    }
    expect(await getUnsyncedCoValueIDsFromStorage()).toHaveLength(101);

    await client.restart();
    client.addStorage({ storage });
    const { peerState: serverPeerState } = client.connectToSyncServer();

    // Wait for sync to resume & complete
    await waitFor(
      async () => (await getUnsyncedCoValueIDsFromStorage()).length === 0,
    );
    for (const map of maps) {
      expect(
        client.node.syncManager.syncState.isSynced(serverPeerState, map.id),
      ).toBe(true);
    }
  });

  test("old peer entries are removed from storage when restarting with new peers", async () => {
    const client = setupTestNode();
    const { peer: serverPeer } = client.connectToSyncServer({
      persistent: true,
    });
    const { storage } = client.addStorage();

    // Do not deliver new content messages to the sync server
    blockMessageTypeOnOutgoingPeer(serverPeer, "content", {});

    const getUnsyncedCoValueIDsFromStorage = async () =>
      new Promise<string[]>((resolve) =>
        client.node.storage?.getUnsyncedCoValueIDs(resolve),
      );

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait for the unsynced coValues to be persisted to storage
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    expect(await getUnsyncedCoValueIDsFromStorage()).toHaveLength(2);

    await client.restart();
    client.addStorage({ storage });
    const newSyncServer = setupTestNode({ isSyncServer: true });
    const { peerState: newServerPeerState } = client.connectToSyncServer({
      syncServer: newSyncServer.node,
      persistent: true,
    });

    // Wait for sync to resume & complete
    await waitFor(
      async () => (await getUnsyncedCoValueIDsFromStorage()).length === 0,
    );
    expect(
      client.node.syncManager.syncState.isSynced(newServerPeerState, map.id),
    ).toBe(true);
  });

  test("sync resumption is skipped when adding a peer that is not a persistent server", async () => {
    const client = setupTestNode({ connected: false });
    const { storage } = client.addStorage();

    const getUnsyncedCoValueIDsFromStorage = async () =>
      new Promise<string[]>((resolve) =>
        client.node.storage?.getUnsyncedCoValueIDs(resolve),
      );

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("key", "value");

    // Wait for the unsynced coValues to be persisted to storage
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    let unsyncedCoValueIDs = await getUnsyncedCoValueIDsFromStorage();
    expect(unsyncedCoValueIDs).toHaveLength(2);
    expect(unsyncedCoValueIDs).toContain(map.id);
    expect(unsyncedCoValueIDs).toContain(group.id);

    await client.restart();
    client.addStorage({ storage });
    const newPeer = setupTestNode({ isSyncServer: true });
    client.connectToSyncServer({
      syncServer: newPeer.node,
      persistent: false,
    });

    // Wait to confirm sync is not resumed
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    unsyncedCoValueIDs = await getUnsyncedCoValueIDsFromStorage();
    expect(unsyncedCoValueIDs).toHaveLength(2);
    expect(unsyncedCoValueIDs).toContain(map.id);
    expect(unsyncedCoValueIDs).toContain(group.id);
  });

  // (DFP)
  test("a record of what is already in memory is taken up too", async () => {
    const client = setupTestNode({ connected: false });
    const { storage } = client.addStorage();
    const map = client.node.createGroup().createMap();
    map.set("key", "value");
    await map.core.waitForSync();

    await client.restart();
    client.addStorage({ storage });
    // Opened with nobody there, as an account is on every start: its record is only on disk.
    await client.node.load(map.id);
    expect(client.node.syncManager.unsyncedTracker.has(map.id)).toBe(false);
    client.connectToSyncServer({ persistent: true });

    await waitFor(async () => {
      const unsynced = await new Promise<string[]>((resolve) =>
        storage.getUnsyncedCoValueIDs(resolve),
      );
      expect(unsynced).toEqual([]);
    });
    expect(jazzCloud.node.hasCoValue(map.id)).toBe(true);
  });
});

// (DFP)
describe("sync resumption narrowed to the account of the node", () => {
  /** Two accounts that wrote on one storage with nobody to send it to. */
  async function setupSharedDisk() {
    const beto = setupTestNode({ connected: false });
    const { storage } = beto.addStorage();
    const ana = setupTestNode({ connected: false });
    ana.addStorage({ storage });

    const owners = new Map<RawCoID, string>();
    const make = async ({ node }: typeof beto) => {
      const group = node.createGroup();
      const map = group.createMap();
      map.set("hello", "world", "trusting");
      await map.core.waitForSync();
      for (const id of [group.id, map.id]) {
        owners.set(id, node.getCurrentAccountOrAgentID());
      }
      return [group.id, map.id];
    };
    const ids = { beto: await make(beto), ana: await make(ana) };

    const asked: RawCoID[] = [];
    setUnsyncedResumptionAccountSelect((selectStorage, account) => {
      expect(selectStorage).toBe(storage);
      return async (batch) => {
        asked.push(...batch);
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
    /** What the storage has recorded, as a set: it is in no order. */
    const unsynced = async () =>
      new Set(
        await new Promise<RawCoID[]>((resolve) =>
          storage.getUnsyncedCoValueIDs(resolve),
        ),
      );

    return { beto, ana, ids, asked, reopen, onServer, unsynced };
  }

  test("what is of another account stays recorded, and goes when that one is back", async () => {
    const { beto, ana, ids, reopen, onServer, unsynced } =
      await setupSharedDisk();

    const page = reopen(ana);
    page.connectToSyncServer({ persistent: true });
    await waitFor(async () =>
      expect(await unsynced()).toEqual(new Set(ids.beto)),
    );
    expect(onServer(ids.ana)).toEqual([true, true]);
    expect(onServer(ids.beto)).toEqual([false, false]);
    expect(page.node.syncManager.unsyncedTracker.isAllSynced()).toBe(true);

    reopen(beto).connectToSyncServer({ persistent: true });
    await waitFor(async () => expect(await unsynced()).toEqual(new Set()));
    expect(onServer(ids.beto)).toEqual([true, true]);
  });

  test("what was left out is asked about once per node, not on every connection", async () => {
    const { ana, ids, asked, reopen, unsynced } = await setupSharedDisk();

    const page = reopen(ana);
    page.connectToSyncServer({ persistent: true });
    await waitFor(async () =>
      expect(await unsynced()).toEqual(new Set(ids.beto)),
    );
    expect(new Set(asked)).toEqual(new Set([...ids.beto, ...ids.ana]));

    asked.length = 0;
    await page.node.syncManager.resumeUnsyncedCoValues();
    expect(asked).toEqual([]);
  });
});
