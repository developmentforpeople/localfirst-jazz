import { assert, beforeEach, describe, expect, test, vi } from "vitest";

import { setGarbageCollectorMaxAge } from "../config";
import {
  blockMessageTypeOnOutgoingPeer,
  loadCoValueOrFail,
  TEST_NODE_CONFIG,
  setupTestAccount,
  setupTestNode,
} from "./testUtils";
import { createSyncStorage } from "./testStorage.js";

// We want to simulate a real world communication that happens asynchronously
TEST_NODE_CONFIG.withAsyncPeers = true;

beforeEach(() => {
  // We want to test what happens when the garbage collector kicks in and removes a coValue
  // We set the max age to -1 to make it remove everything
  setGarbageCollectorMaxAge(-1);

  setupTestNode({ isSyncServer: true });
});

describe("garbage collector", () => {
  test("coValues are garbage collected when maxAge is reached", async () => {
    const client = setupTestNode();

    client.addStorage({
      ourName: "client",
    });
    client.connectToSyncServer();
    client.node.enableGarbageCollector();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await client.node.syncManager.waitForAllCoValuesSync();

    client.node.garbageCollector?.collect();

    const coValue = client.node.getCoValue(map.id);

    expect(coValue.isAvailable()).toBe(false);
  });

  test("coValues are not garbage collected if they have listeners", async () => {
    const client = setupTestNode();

    client.addStorage({
      ourName: "client",
    });
    client.connectToSyncServer();
    client.node.enableGarbageCollector();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    // Add a listener to the map
    const unsubscribe = map.subscribe(() => {
      // This listener keeps the coValue alive
    });

    await client.node.syncManager.waitForAllCoValuesSync();

    client.node.garbageCollector?.collect();

    expect(client.node.getCoValue(map.id).isAvailable()).toBe(true);

    // Clean up the listener
    unsubscribe();

    // The coValue should be collected after the listener is removed
    client.node.garbageCollector?.collect();

    expect(client.node.getCoValue(map.id).isAvailable()).toBe(false);
  });

  test("coValues are not garbage collected if they are not synced with server peers", async () => {
    const client = setupTestNode();

    client.addStorage({
      ourName: "client",
    });
    client.node.enableGarbageCollector();
    const { peer: serverPeer } = client.connectToSyncServer();
    // Block sync with server
    const blocker = blockMessageTypeOnOutgoingPeer(serverPeer, "content", {});

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await new Promise((resolve) => setTimeout(resolve, 10));

    client.node.garbageCollector?.collect();

    expect(client.node.getCoValue(map.id).isAvailable()).toBe(true);

    // Resume sync with server
    blocker.sendBlockedMessages();
    blocker.unblock();
    await client.node.syncManager.waitForAllCoValuesSync();

    // The coValue should now be collected
    client.node.garbageCollector?.collect();

    expect(client.node.getCoValue(map.id).isAvailable()).toBe(false);
  });

  test("coValues are garbage collected if there are no server peers", async () => {
    const client = setupTestNode();

    client.addStorage({
      ourName: "client",
    });
    client.node.enableGarbageCollector();
    // Client is not connected to the sync server

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await client.node.syncManager.waitForAllCoValuesSync();

    client.node.garbageCollector?.collect();

    expect(client.node.getCoValue(map.id).isAvailable()).toBe(false);
  });

  // (DFP) «Every persistent server peer has it» is also true of a node with none.
  test.each([
    ["no server peers", false],
    ["a server peer that is not persistent", true],
  ])(
    "with %s, a coValue leaves memory once it is on disk, and not before",
    async (_, connected) => {
      const client = setupTestNode();
      await client.addAsyncStorage({ ourName: "client" });
      if (connected) client.connectToSyncServer({ persistent: false });

      const group = client.node.createGroup();
      expect(group.core.unmount()).toBe(false);

      await client.node.syncManager.waitForStorageSync(group.id);
      expect(group.core.unmount()).toBe(true);
    },
  );

  // (DFP) Whoever kept the CoValue from before it was unmounted still writes, and the one mounted
  // since does not hear of it: staying is what would keep the old content on screen.
  test("a coValue that the disk is ahead of leaves memory", async () => {
    const client = setupTestNode();
    const { storage } = await client.addAsyncStorage({ ourName: "client" });
    const before = client.node.createGroup().createMap({ name: "one" });
    await client.node.syncManager.waitForStorageSync(before.id);
    expect(before.core.unmount()).toBe(true);
    const mounted = await loadCoValueOrFail<typeof before>(
      client.node,
      before.id,
    );

    before.set("name", "two");
    await vi.waitFor(() =>
      expect(storage.getKnownState(before.id).sessions).toEqual(
        before.core.knownState().sessions,
      ),
    );
    expect(mounted.get("name")).toBe("one");
    expect(mounted.core.unmount()).toBe(true);

    const again = await loadCoValueOrFail<typeof before>(
      client.node,
      before.id,
    );
    expect(again.get("name")).toBe("two");
  });

  // (DFP) What it broke, by how far the write of the group had got when the map looked for it on
  // disk: with nothing there, the map waited in memory and was never stored; with only its header,
  // the group was mounted empty, and stayed so with all of it on disk.
  test.each(["upsertCoValue", "transaction"] as const)(
    "a group given back as it arrives is still there for what it owns (slow %s)",
    async (step) => {
      const writer = setupTestNode();
      const group = writer.node.createGroup();
      const map = group.createMap();
      map.set("hello", "world", "trusting");

      const client = setupTestNode();
      const { storage } = await client.addAsyncStorage({ ourName: "client" });
      const { dbClient } = storage as unknown as {
        dbClient: Record<typeof step, (...args: unknown[]) => Promise<unknown>>;
      };
      const write = dbClient[step].bind(dbClient);
      vi.spyOn(dbClient, step).mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return write(...args);
      });
      for (const { core } of [group, map]) {
        for (const piece of core.newContentSince(undefined)!) {
          client.node.syncManager.handleNewContent(piece, "import");
        }
        client.node.getCoValue(core.id).unmount();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      await vi.waitFor(() =>
        expect(storage.getKnownState(map.id).sessions).toEqual(
          map.core.knownState().sessions,
        ),
      );
      expect(client.node.getCoValue(group.id).knownState().sessions).toEqual(
        group.core.knownState().sessions,
      );
    },
  );

  test("account coValues are not garbage collected if they have dependencies", async () => {
    const client = await setupTestAccount({
      // Add storage before creating the account so it's persisted
      storage: createSyncStorage({
        nodeName: "client",
        storageName: "storage",
      }),
    });
    // The account is created along with its profile, and the group that owns the profile
    const profile = client.node.expectProfileLoaded(client.accountID);
    const profileId = profile.id;
    const profileOwnerId = profile.group.id;

    client.connectToSyncServer();
    client.node.enableGarbageCollector();

    await client.node.syncManager.waitForAllCoValuesSync();

    // First collect removes the profile
    client.node.garbageCollector?.collect();
    expect(client.node.getCoValue(profileId).isAvailable()).toBe(false);
    expect(client.node.getCoValue(profileOwnerId).isAvailable()).toBe(true);
    expect(client.node.getCoValue(client.accountID).isAvailable()).toBe(true);

    // Second collect removes the profile owner
    client.node.garbageCollector?.collect();
    expect(client.node.getCoValue(profileOwnerId).isAvailable()).toBe(false);
    expect(client.node.getCoValue(client.accountID).isAvailable()).toBe(true);

    // Third collect removes the account
    client.node.garbageCollector?.collect();
    expect(client.node.getCoValue(client.accountID).isAvailable()).toBe(false);
  });

  test("group coValues are garbage collected if they have no dependencies", async () => {
    const client = setupTestNode();

    client.addStorage({
      ourName: "client",
    });
    client.connectToSyncServer();
    client.node.enableGarbageCollector();

    const group = client.node.createGroup();

    await client.node.syncManager.waitForAllCoValuesSync();

    client.node.garbageCollector?.collect();

    expect(client.node.getCoValue(group.id).isAvailable()).toBe(false);
  });

  test("group coValues are not garbage collected if they have dependencies", async () => {
    const client = setupTestNode();

    client.addStorage({
      ourName: "client",
    });
    client.node.enableGarbageCollector();

    const group = client.node.createGroup();
    const map = group.createMap();
    map.set("hello", "world", "trusting");

    await client.node.syncManager.waitForAllCoValuesSync();

    // First collect removes the map
    client.node.garbageCollector?.collect();
    expect(client.node.getCoValue(group.id).isAvailable()).toBe(true);
    expect(client.node.getCoValue(map.id).isAvailable()).toBe(false);

    // Second collect removes the group
    client.node.garbageCollector?.collect();
    expect(client.node.getCoValue(group.id).isAvailable()).toBe(false);
  });

  test("coValues are not garbage collected if the maxAge is not reached", async () => {
    vi.useFakeTimers();

    setGarbageCollectorMaxAge(1000);

    const client = setupTestNode();

    client.addStorage({
      ourName: "client",
    });
    client.node.enableGarbageCollector();

    const garbageCollector = client.node.garbageCollector;

    assert(garbageCollector);

    await vi.advanceTimersByTimeAsync(100);

    const group = client.node.createGroup();
    const map1 = group.createMap();
    const map2 = group.createMap();

    await vi.advanceTimersByTimeAsync(800);

    // Access map1 again, to prevent it from being garbage collected
    map1.set("hello", "world", "trusting");

    await vi.advanceTimersByTimeAsync(300);

    garbageCollector.collect();

    const coValue = client.node.getCoValue(map1.id);
    expect(coValue.isAvailable()).toBe(true);

    const coValue2 = client.node.getCoValue(map2.id);
    expect(coValue2.isAvailable()).toBe(false);
  });
});
