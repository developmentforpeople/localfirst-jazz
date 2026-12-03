import { describe, expect, test } from "vitest";

import type { StorageAPI } from "../exports";
import type { CoValueKnownState } from "../knownState";
import type { NewContentMessage } from "../sync";
import {
  TEST_NODE_CONFIG,
  fillCoMapWithLargeData,
  setupTestNode,
  waitFor,
} from "./testUtils";

/**
 * (DFP) `onKnownStateUpdate` tells whoever shows a file in blocks how much of each block is on
 * disk, without a subscription that would keep the block in memory. What it has to keep doing:
 * hear every piece stored, and keep hearing after the CoValue leaves memory.
 */

TEST_NODE_CONFIG.withAsyncPeers = true;

type Client = ReturnType<typeof setupTestNode>;

const storages = [
  ["sync", async (client: Client) => client.addStorage()],
  ["async", (client: Client) => client.addAsyncStorage()],
] as const;

const transactions = (knownState: CoValueKnownState) =>
  Object.values(knownState.sessions).reduce((sum, count) => sum + count, 0);

async function setup(
  addStorage: (client: Client) => Promise<{ storage: StorageAPI }>,
) {
  const server = setupTestNode({ isSyncServer: true });
  const group = server.node.createGroup();
  group.addMember("everyone", "writer");
  const map = group.createMap();
  fillCoMapWithLargeData(map);
  fillCoMapWithLargeData(map);
  const pieces = map.core.newContentSince(undefined) ?? [];
  expect(pieces.length).toBeGreaterThan(2);

  // The pieces go through a peer that has none of them, so nobody sends the rest on its own.
  const relay = setupTestNode({ isSyncServer: true });
  const client = setupTestNode();
  const { peerState: peer } = client.connectToSyncServer({
    syncServer: relay.node,
  });
  const { storage } = await addStorage(client);

  const deliver = (piece: NewContentMessage) =>
    client.node.syncManager.handleNewContent(piece, peer);
  for (const piece of group.core.newContentSince(undefined) ?? []) {
    deliver(piece);
  }

  return { storage, map, pieces, deliver };
}

describe.each(storages)("onKnownStateUpdate, %s storage", (_, addStorage) => {
  test("hears each piece stored, also after the CoValue left memory", async () => {
    const { storage, map, pieces, deliver } = await setup(addStorage);
    const heard: number[] = [];
    storage.onKnownStateUpdate(map.id, (knownState) =>
      heard.push(transactions(knownState)),
    );

    deliver(pieces[0]!);
    await waitFor(() => expect(heard.length).toBeGreaterThan(0));
    const before = heard.at(-1)!;

    // What `unmount()` tells storage: its known state goes, the listener has to stay.
    storage.onCoValueUnmounted(map.id);
    for (const piece of pieces.slice(1)) deliver(piece);

    const total = transactions(map.core.knownState());
    await waitFor(() => expect(heard.at(-1)).toBe(total));
    expect(before).toBeLessThan(total);
  });

  test("stops hearing once unsubscribed", async () => {
    const { storage, map, pieces, deliver } = await setup(addStorage);
    const heard: number[] = [];
    const unsubscribe = storage.onKnownStateUpdate(map.id, (knownState) =>
      heard.push(transactions(knownState)),
    );

    deliver(pieces[0]!);
    await waitFor(() => expect(heard.length).toBeGreaterThan(0));
    unsubscribe();
    const count = heard.length;
    for (const piece of pieces.slice(1)) deliver(piece);
    await waitFor(() =>
      expect(transactions(storage.getKnownState(map.id))).toBe(
        transactions(map.core.knownState()),
      ),
    );

    expect(heard.length).toBe(count);
  });
});
