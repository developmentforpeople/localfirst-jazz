/**
 * (DFP) `unmount({ forget: true })`: leave memory with an `onlyKnownState` shell, not a
 * `garbageCollected` one.
 *
 * A plain `unmount()` leaves a `garbageCollected` shell, and the join sweep
 * (`startPeerReconciliation`) sends a LOAD for every one of those to each server peer that joins.
 * That is right for what this node showed and may show again — it keeps the subscription — but not
 * for a one-off read: a walk that measures, exports or downloads a whole account left one shell per
 * CoValue it touched, and every device that joined afterwards paid one LOAD for each, until the
 * tab reloaded (dfp-mono-repo, `packages/jazz-covalue-graph`).
 *
 * `forget` passes the same gates and marks the shell as what it is: known, not an interest of this
 * node's own. Between `symmetric` peers that is not passed on (`Peer.symmetric`); a server that is
 * not symmetric still gets it, as upstream does. The entry itself stays on purpose: deleting it
 * would leave the node as a reload does, and then a duplicate piece from a peer that was still
 * sending mounts the whole CoValue from storage instead of being answered from the shell's known
 * state — the memory the fix for the resend loop stopped re-occupying (dfp-mono-repo,
 * `docs/agent/ANALISIS-la-carga-bajo-demanda-esperaba-detras-del-envio-masivo.md`).
 */
import { beforeEach, describe, expect, test } from "vitest";

import { expectMap } from "../coValue";
import {
  SyncMessagesLog,
  TEST_NODE_CONFIG,
  connectedPeersWithMessagesTracking,
  loadCoValueOrFail,
  setupTestNode,
  waitFor,
} from "./testUtils";

TEST_NODE_CONFIG.withAsyncPeers = true;

type TestNode = ReturnType<typeof setupTestNode>;

let server: TestNode;

beforeEach(() => {
  SyncMessagesLog.clear();
  server = setupTestNode({ isSyncServer: true });
});

/** A node with storage and a group with two maps, on disk. */
async function withTwoMaps() {
  const a = setupTestNode();
  a.addStorage({ ourName: "A" });

  const group = a.node.createGroup();
  // So the server can write too, as another device of the account would.
  group.addMember("everyone", "writer");
  const kept = group.createMap();
  kept.set("a", "1", "trusting");
  const forgotten = group.createMap();
  forgotten.set("b", "2", "trusting");

  await a.node.syncManager.waitForStorageSync(kept.id);
  await a.node.syncManager.waitForStorageSync(forgotten.id);

  return { a, group, kept, forgotten };
}

/** `b` joins `a` as a `server`, as a device of the mesh (`symmetric`) or a relay (not). */
function join(a: TestNode, b: TestNode, bName: string, symmetric: boolean) {
  const { peer1, peer2 } = connectedPeersWithMessagesTracking({
    peer1: { id: b.node.currentSessionID, role: "server", name: bName },
    peer2: { id: a.node.currentSessionID, role: "server", name: "A" },
    persistent: false,
  });
  peer1.symmetric = symmetric;
  peer2.symmetric = symmetric;
  a.node.syncManager.addPeer(peer1);
  // Only A sweeps: what A asks for is what is under test.
  b.node.syncManager.addPeer(peer2, true);
}

describe("unmount({ forget: true })", () => {
  test("a device that joins is not asked about a forgotten CoValue; it is about an unmounted one", async () => {
    const { a, group, kept, forgotten } = await withTwoMaps();

    expect(kept.core.unmount()).toBe(true);
    expect(forgotten.core.unmount({ forget: true })).toBe(true);
    expect(a.node.getCoValue(kept.id).loadingState).toBe("garbageCollected");
    expect(a.node.getCoValue(forgotten.id).loadingState).toBe("onlyKnownState");

    SyncMessagesLog.clear();
    join(a, setupTestNode(), "B", true);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const messages = SyncMessagesLog.getMessages({
      Group: group.core,
      Kept: kept.core,
      Forgotten: forgotten.core,
    });
    expect(messages).toContain("A -> B | LOAD Kept sessions: header/1");
    expect(messages.filter((line) => line.includes("Forgotten"))).toEqual([]);
  });

  test("a server that is not symmetric is still asked, as upstream does", async () => {
    const { a, forgotten } = await withTwoMaps();

    expect(forgotten.core.unmount({ forget: true })).toBe(true);

    SyncMessagesLog.clear();
    join(a, setupTestNode(), "Relay", false);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(
      SyncMessagesLog.getMessages({ Forgotten: forgotten.core }),
    ).toContain("A -> Relay | LOAD Forgotten sessions: header/1");
  });

  test("a duplicate piece from a peer is answered without mounting it", async () => {
    const { a, forgotten } = await withTwoMaps();
    const { peerState } = a.connectToSyncServer();
    await a.node.syncManager.waitForAllCoValuesSync();
    const pieces = forgotten.core.newContentSince(undefined) ?? [];

    expect(forgotten.core.unmount({ forget: true })).toBe(true);
    for (const piece of pieces) {
      a.node.syncManager.handleNewContent(piece, peerState);
    }

    expect(a.node.getCoValue(forgotten.id).isAvailable()).toBe(false);
  });

  test("a forgotten CoValue loads again from storage", async () => {
    const { a, forgotten } = await withTwoMaps();

    expect(forgotten.core.unmount({ forget: true })).toBe(true);

    const again = await loadCoValueOrFail(a.node, forgotten.id);
    expect(again.get("b")).toBe("2");
  });

  test("a forgotten CoValue still takes an edit from the peer it was following", async () => {
    const { a, forgotten } = await withTwoMaps();
    a.connectToSyncServer();
    await a.node.syncManager.waitForAllCoValuesSync();

    expect(forgotten.core.unmount({ forget: true })).toBe(true);

    expectMap(server.node.getCoValue(forgotten.id).getCurrentContent()).set(
      "c",
      "3",
      "trusting",
    );

    // Content is a snapshot: read it again on every try.
    const onA = () =>
      expectMap(a.node.getCoValue(forgotten.id).getCurrentContent());
    await waitFor(
      () =>
        a.node.getCoValue(forgotten.id).isAvailable() && onA().get("c") === "3",
    );
    expect(onA().get("b")).toBe("2");
  });

  test("it refuses what unmount() refuses: a CoValue still in use", async () => {
    const { a, forgotten } = await withTwoMaps();

    const unsubscribe = forgotten.core.subscribe(() => {});

    expect(forgotten.core.unmount({ forget: true })).toBe(false);
    expect(a.node.getCoValue(forgotten.id).isAvailable()).toBe(true);

    unsubscribe();
  });
});
