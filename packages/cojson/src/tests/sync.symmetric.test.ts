/**
 * (DFP) `Peer.symmetric`: a full mesh where everyone is a `server` of everyone.
 *
 * Upstream is a tree. An `onlyKnownState` shell on a server means «a client asked me for this»,
 * and both the join sweep and the LOAD handler pass that interest upwards on purpose. In a full
 * mesh the same two routes form a cycle — A mounts X from disk and sends a LOAD to B, B keeps a
 * shell and sweeps it back to A on the next join, and with a third peer B also asks C — until
 * every node's join sweep carries everything anyone touched. Measured on three devices: ~10,650
 * LOADs per join, ~99% of them shells (dfp-mono-repo,
 * `docs/agent/ANALISIS-recorrer-la-cuenta-o-tirar-de-cada-peer.md`).
 *
 * Between symmetric peers that foreign interest is not passed on; to a server that is not
 * symmetric (an upstream sync server, a relay) it still is, as upstream does.
 */
import { describe, expect, test } from "vitest";

import {
  SyncMessagesLog,
  connectedPeersWithMessagesTracking,
  loadCoValueOrFail,
  setupTestNode,
  waitFor,
} from "./testUtils";

type TestNode = ReturnType<typeof setupTestNode>;

/** Two `server`s of each other, persistent, like two devices of the mesh. */
function link(
  a: TestNode,
  aName: string,
  b: TestNode,
  bName: string,
  symmetric: boolean,
) {
  const { peer1, peer2 } = connectedPeersWithMessagesTracking({
    peer1: { id: b.node.currentSessionID, role: "server", name: bName },
    peer2: { id: a.node.currentSessionID, role: "server", name: aName },
    persistent: true,
  });
  peer1.symmetric = symmetric;
  peer2.symmetric = symmetric;
  a.node.syncManager.addPeer(peer1);
  b.node.syncManager.addPeer(peer2);
  return a.node.syncManager.peers[peer1.id]!;
}

/**
 * C writes a map; A stores it and comes back as a fresh session over the same storage, so the
 * map is on A's disk and in no state in A's memory — what a device looks like after a reload.
 */
async function storedButNotLoaded() {
  const c = setupTestNode();
  const theirGroup = c.node.createGroup();
  const theirMap = theirGroup.createMap();
  theirMap.set("hello", "world", "trusting");

  const first = setupTestNode();
  first.addStorage({ ourName: "A" });
  link(first, "A", c, "C", true);
  await loadCoValueOrFail(first.node, theirMap.id);
  const storage = first.node.storage!;
  first.disconnect();

  const a = first.spawnNewSession();
  a.node.setStorage(storage);
  expect(a.node.getCoValue(theirMap.id).loadingState).toBe("unknown");

  return { a, c, theirGroup, theirMap };
}

/**
 * On top of that: C's join sweep turns the map into an `onlyKnownState` shell on A, and A has
 * a map of its own mounted and another one garbage collected — its own interest.
 */
async function withShellsAndOwnInterest() {
  const { a, c, theirGroup, theirMap } = await storedButNotLoaded();
  link(a, "A", c, "C", true);
  await waitFor(
    () =>
      a.node.getCoValue(theirMap.id).loadingState === "onlyKnownState" &&
      a.node.getCoValue(theirGroup.id).loadingState === "onlyKnownState",
  );

  const ownGroup = a.node.createGroup();
  const ownMap = ownGroup.createMap();
  ownMap.set("mine", "mounted", "trusting");

  const gcGroup = a.node.createGroup();
  const gcMap = gcGroup.createMap();
  gcMap.set("mine", "collected", "trusting");
  await gcMap.core.waitForSync();
  await gcGroup.core.waitForSync();
  expect(gcMap.core.unmount()).toBe(true);
  expect(gcGroup.core.unmount()).toBe(true);
  expect(a.node.getCoValue(gcMap.id).loadingState).toBe("garbageCollected");

  return {
    a,
    names: {
      TheirGroup: a.node.getCoValue(theirGroup.id),
      TheirMap: a.node.getCoValue(theirMap.id),
      OwnGroup: ownGroup.core,
      OwnMap: ownMap.core,
      GcGroup: a.node.getCoValue(gcGroup.id),
      GcMap: a.node.getCoValue(gcMap.id),
    },
    theirMap,
  };
}

function messages(
  names: Parameters<typeof SyncMessagesLog.getMessages>[0],
  prefix: string,
) {
  return SyncMessagesLog.getMessages(names).filter((m) => m.startsWith(prefix));
}

describe("join sweep towards a symmetric peer", () => {
  test("skips onlyKnownState shells, and still sends what this node mounted or collected", async () => {
    const { a, names, theirMap } = await withShellsAndOwnInterest();
    const b = setupTestNode();

    SyncMessagesLog.clear();
    const bOnA = link(a, "A", b, "B", true);

    // The mounted ones go after the loop that handles shells, so once they are out, any shell
    // LOAD would be out too.
    await waitFor(() => messages(names, "A -> B | LOAD OwnMap").length === 1);
    const loads = messages(names, "A -> B | LOAD").map((m) => m.split(" ")[5]);
    expect(loads).toEqual(
      expect.arrayContaining(["OwnGroup", "OwnMap", "GcGroup", "GcMap"]),
    );
    expect(loads).not.toContain("TheirGroup");
    expect(loads).not.toContain("TheirMap");

    // No "empty" known state either: B is not followed for something A never wanted.
    expect(bOnA.getKnownState(theirMap.id)).toBeUndefined();
  });

  test("a server that is not symmetric still gets the shells, as upstream", async () => {
    const { a, names } = await withShellsAndOwnInterest();
    const relay = setupTestNode();

    SyncMessagesLog.clear();
    link(a, "A", relay, "R", false);

    await waitFor(() => messages(names, "A -> R | LOAD OwnMap").length === 1);
    const loads = messages(names, "A -> R | LOAD").map((m) => m.split(" ")[5]);
    expect(loads).toEqual(
      expect.arrayContaining(["TheirGroup", "TheirMap", "OwnMap", "GcMap"]),
    );
  });
});

/**
 * A has the map on disk and C, which has it all, sends A a LOAD for it (C's join sweep). A
 * answers KNOWN from storage without mounting, and then decides whom else to ask.
 *
 * Each case has only the peers it looks at: a peer that turns out to be behind makes A mount
 * the map to send it, and that mount sends its own legitimate LOAD to every server not yet
 * following it, which would read here as the very thing under test.
 */
describe("LOAD answered from storage, when the asker already has it all", () => {
  async function askedByC(
    cIsSymmetric: boolean,
    others: { name: string; symmetric: boolean }[],
  ) {
    const { a, c, theirGroup, theirMap } = await storedButNotLoaded();
    for (const other of others)
      link(a, "A", setupTestNode(), other.name, other.symmetric);

    SyncMessagesLog.clear();
    link(a, "A", c, "C", cIsSymmetric);

    const names = { TheirGroup: theirGroup.core, TheirMap: theirMap.core };
    await waitFor(
      () => messages(names, "A -> C | KNOWN TheirMap").length === 1,
    );
    return { a, names, theirMap };
  }

  test("from a symmetric peer, is not passed on to the other symmetric peers", async () => {
    const { a, names, theirMap } = await askedByC(true, [
      { name: "B", symmetric: true },
    ]);
    expect(messages(names, "A -> B")).toEqual([]);
    expect(a.node.getCoValue(theirMap.id).loadingState).toBe("onlyKnownState");
  });

  test("from a symmetric peer, still goes to a server that is not symmetric", async () => {
    const { names } = await askedByC(true, [
      { name: "B", symmetric: true },
      { name: "R", symmetric: false },
    ]);
    await waitFor(() => messages(names, "A -> R | LOAD TheirMap").length === 1);
  });

  test("from a peer that is not symmetric, goes to every server, as upstream", async () => {
    const { names } = await askedByC(false, [{ name: "B", symmetric: true }]);
    await waitFor(() => messages(names, "A -> B | LOAD TheirMap").length === 1);
  });
});
