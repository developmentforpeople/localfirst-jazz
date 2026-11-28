/**
 * (DFP) The join sweep does not announce as empty what this node is still reading from its disk.
 *
 * A CoValue that is `loading` with only storage pending has an empty known state, so the sweep's
 * LOAD tells the new peer «I have nothing» and the peer answers with the whole content, which
 * this node then reads from disk anyway and discards. Measured on a device reopening with 1,000
 * files on screen and another device in the room: 1,000 CONTENTs of what was already on disk
 * (dfp-mono-repo, `docs/agent/ANALISIS-por-que-la-app-tarda-al-abrirse-con-un-peer.md`).
 *
 * So the sweep waits for the disk's answer. Found: mounting it from storage already asks every
 * server not following it, now with the real known state. Not found: the same LOAD as before,
 * which is the one that matters when `load()` fixed its peer list before this peer joined.
 */
import { describe, expect, test, vi } from "vitest";

import type { RawCoID } from "../ids";
import type { StorageAPI } from "../storage/types";
import {
  SyncMessagesLog,
  connectedPeersWithMessagesTracking,
  loadCoValueOrFail,
  setupTestNode,
  waitFor,
} from "./testUtils";

type TestNode = ReturnType<typeof setupTestNode>;

/**
 * Two `server`s of each other, like two devices of the mesh. Only A sweeps: what A asks for is
 * what is under test, and B's own sweep would push B's map to A whatever A said.
 */
function link(a: TestNode, aName: string, b: TestNode, bName: string) {
  const { peer1, peer2 } = connectedPeersWithMessagesTracking({
    peer1: { id: b.node.currentSessionID, role: "server", name: bName },
    peer2: { id: a.node.currentSessionID, role: "server", name: aName },
    persistent: false,
  });
  a.node.syncManager.addPeer(peer1);
  b.node.syncManager.addPeer(peer2, true);
  return a.node.syncManager.peers[peer1.id]!;
}

/** Keeps every read of a sync storage unanswered until released, as a busy disk does. */
function holdReads(storage: StorageAPI) {
  const held: Parameters<StorageAPI["load"]>[] = [];
  const original = storage.load.bind(storage);
  const load = vi
    .spyOn(storage, "load")
    .mockImplementation((...args) => void held.push(args));
  return () => {
    load.mockRestore();
    for (const args of held) {
      original(...args);
    }
  };
}

/**
 * B writes a map; A stores it and comes back as a fresh session over the same storage, so the
 * map is on A's disk and in no state in A's memory — a device after a reload. With
 * `withTheMap: false`, A's disk has never seen it.
 */
async function reopenedA(withTheMap: boolean) {
  const b = setupTestNode();
  const group = b.node.createGroup();
  const map = group.createMap();
  map.set("hello", "world", "trusting");

  const first = setupTestNode();
  const { storage } = first.addStorage({ ourName: "A" });
  if (withTheMap) {
    link(first, "A", b, "B");
    await loadCoValueOrFail(first.node, map.id);
    await first.node.syncManager.waitForStorageSync(map.id);
  }
  first.disconnect();

  const a = first.spawnNewSession();
  a.node.setStorage(storage);

  return { a, b, storage, group, map };
}

/** A starts reading the map with no peers, which is what the app's grid does on boot. */
function startReading(a: TestNode, id: RawCoID) {
  const core = a.node.getCoValue(id);
  core.load([]);
  expect(core.loadingState).toBe("loading");
  expect(core.getLoadingStateForPeer("storage")).toBe("pending");
  return core;
}

describe("join sweep while a CoValue waits for its disk", () => {
  test("on disk: no empty LOAD, so the peer answers KNOWN instead of the whole content", async () => {
    const { a, b, storage, group, map } = await reopenedA(true);
    const release = holdReads(storage);
    const core = startReading(a, map.id);

    SyncMessagesLog.clear();
    const bOnA = link(a, "A", b, "B");

    // The sweep has run: nothing about the map yet, and B is not followed for it.
    expect(
      SyncMessagesLog.getMessages({ Map: core }).filter((m) =>
        m.startsWith("A -> B | LOAD Map"),
      ),
    ).toEqual([]);
    expect(bOnA.getKnownState(map.id)).toBeUndefined();

    release();
    await waitFor(() => core.isAvailable());
    await waitFor(
      () =>
        SyncMessagesLog.getMessages({ Map: core }).filter((m) =>
          m.startsWith("B -> A | KNOWN Map"),
        ).length > 0,
    );

    const messages = SyncMessagesLog.getMessages({
      Group: a.node.getCoValue(group.id),
      Map: core,
    });
    expect(messages).toContain("A -> B | LOAD Map sessions: header/1");
    expect(messages).not.toContain("A -> B | LOAD Map sessions: empty");
    expect(messages.filter((m) => m.startsWith("B -> A | CONTENT"))).toEqual(
      [],
    );
  });

  test("not on disk: the peer that joined meanwhile is still asked, though load() never knew it", async () => {
    const { a, b, storage, map } = await reopenedA(false);
    const release = holdReads(storage);
    const core = startReading(a, map.id);

    SyncMessagesLog.clear();
    link(a, "A", b, "B");
    release();

    await waitFor(() => core.isAvailable());
    expect(SyncMessagesLog.getMessages({ Map: core })).toContain(
      "A -> B | LOAD Map sessions: empty",
    );
  });

  test("a peer that leaves before the disk answers is not written to", async () => {
    const { a, b, storage, map } = await reopenedA(false);
    const release = holdReads(storage);
    const core = startReading(a, map.id);

    const bOnA = link(a, "A", b, "B");
    bOnA.gracefulShutdown();
    SyncMessagesLog.clear();
    release();

    await waitFor(
      () => core.getLoadingStateForPeer("storage") === "unavailable",
    );
    expect(
      SyncMessagesLog.getMessages({ Map: core }).filter((m) =>
        m.startsWith("A -> B"),
      ),
    ).toEqual([]);
  });
});
