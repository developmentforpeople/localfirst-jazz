/**
 * (DFP) `Peer.serves`: a peer this node shares only part of its data with.
 *
 * The mesh of dfp-mono-repo shares a file with another account over the same link that, between
 * two devices of one account, carries everything. Its peer of somebody else is a `client`, which
 * already closes the join sweep and the pushes of what it never asked for, but three doors stay
 * open: it gets anything it names by id (`load`), anything it names in a `known` (the pending
 * queue reads it off disk without mounting it), and a write to anything it is subscribed to,
 * even after sharing ends — the subscription a `load` leaves is one the protocol cannot undo.
 * `serves` closes the three, and on the other side the same peer is asked for a CoValue only
 * after storage and every server said they do not have it.
 *
 * On a `server`, `serves` makes a partial archive: the robot of another account, which keeps
 * what is shared with it and is pushed it, and is none of this node's servers otherwise.
 */
import { describe, expect, test } from "vitest";

import type { RawCoID } from "../ids.js";
import type { LocalNode } from "../localNode.js";
import { ConnectedPeerChannel, connectedPeers } from "../streamUtils.js";
import type {
  NewContentMessage,
  PendingContentSource,
  Peer,
  SyncMessage,
} from "../sync.js";
import { getDbPath } from "./testStorage.js";
import { setupTestNode, waitFor } from "./testUtils.js";

const clone = <T>(msg: T): T => JSON.parse(JSON.stringify(msg));
const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

/**
 * One direction of a link. With `pull`, cojson owes content by id (`pullContent`) and nothing
 * goes out until `drain()`, which is how the trystero adapter works; without it, it is pushed.
 */
function direction(to: ConnectedPeerChannel, pull: boolean) {
  const sent: SyncMessage[] = [];
  let source: PendingContentSource | undefined;
  const deliver = (msg: SyncMessage) => {
    sent.push(clone(msg));
    queueMicrotask(() => to.push(clone(msg)));
  };
  const outgoing: Peer["outgoing"] = {
    push(msg) {
      if (msg === "Disconnected") return;
      deliver(msg);
    },
    close() {},
    onClose() {},
    ...(pull
      ? {
          pullContent(s: PendingContentSource) {
            source = s;
            return () => {};
          },
        }
      : {}),
  };
  return {
    outgoing,
    sent,
    contentIds: () =>
      sent
        .filter((msg): msg is NewContentMessage => msg.action === "content")
        .map((msg) => msg.id),
    async drain() {
      let msg: NewContentMessage | undefined;
      while ((msg = await source?.next())) deliver(msg);
    },
  };
}

/**
 * A and B linked as `client`s of each other, each serving the other only what is in its sets —
 * live, so a test can end the sharing by taking an id out. `shared…` is served both ways,
 * `answered…` only when the other side names it (`ServesIntent`). With `join: false` the link
 * waits for `join()`, so what the join sweep offers can be set first.
 */
function partialLink(
  a: LocalNode,
  b: LocalNode,
  opts: { pull?: boolean; join?: boolean } = {},
) {
  const toA = new ConnectedPeerChannel();
  const toB = new ConnectedPeerChannel();
  const aToB = direction(toB, opts.pull ?? false);
  const bToA = direction(toA, opts.pull ?? false);
  const sharedByA = new Set<RawCoID>();
  const sharedByB = new Set<RawCoID>();
  const answeredByA = new Set<RawCoID>();
  const answeredByB = new Set<RawCoID>();
  const rule =
    (shared: Set<RawCoID>, answered: Set<RawCoID>): Peer["serves"] =>
    (coValue, intent) =>
      shared.has(coValue.id) ||
      (intent === "answer" && answered.has(coValue.id));

  const bOnA: Peer = {
    id: "B",
    role: "client",
    persistent: false,
    incoming: toA,
    outgoing: aToB.outgoing,
    serves: rule(sharedByA, answeredByA),
  };
  const aOnB: Peer = {
    id: "A",
    role: "client",
    persistent: false,
    incoming: toB,
    outgoing: bToA.outgoing,
    serves: rule(sharedByB, answeredByB),
  };
  const join = () => {
    a.syncManager.addPeer(bOnA, true);
    b.syncManager.addPeer(aOnB, true);
  };
  if (opts.join ?? true) join();

  return {
    aToB,
    bToA,
    sharedByA,
    sharedByB,
    answeredByA,
    answeredByB,
    toA,
    join,
  };
}

/** Every id `dir` has named so far, in any message. */
const named = (dir: { sent: SyncMessage[] }) =>
  dir.sent.flatMap((msg) => (typeof msg === "object" ? [msg.id] : []));

/** `node` with another node as one of its own: a `server` it loads from. */
function ownServer(node: LocalNode, server: LocalNode, name: string) {
  const [toServer, toNode] = connectedPeers(`${name}-server`, `${name}-node`, {
    peer1role: "server",
    peer2role: "client",
  });
  const asked: RawCoID[] = [];
  const push = toServer.outgoing.push;
  toServer.outgoing.push = (msg) => {
    if (typeof msg === "object" && msg.action === "load") asked.push(msg.id);
    return push.call(toServer.outgoing, msg);
  };
  node.syncManager.addPeer(toServer);
  server.syncManager.addPeer(toNode);
  return { asked };
}

/** A shares `shared` (a map, with its group) and keeps `secret` (another map) to itself. */
function sharedAndSecret(A: LocalNode) {
  const group = A.createGroup();
  const shared = group.createMap();
  shared.set("hello", "world", "trusting");
  const secretGroup = A.createGroup();
  const secret = secretGroup.createMap();
  secret.set("not", "yours", "trusting");
  return { group, shared, secret, secretGroup };
}

describe("Peer.serves", () => {
  test("a load is answered with what it approves and «not found» for the rest", async () => {
    const A = setupTestNode().node;
    const B = setupTestNode().node;
    const { group, shared, secret, secretGroup } = sharedAndSecret(A);
    const link = partialLink(A, B);
    link.sharedByA.add(group.id).add(shared.id);

    const got = await B.load(shared.id, true);
    expect(got === "unavailable" ? got : got.get("hello")).toBe("world");
    expect(await B.load(secret.id, true)).toBe("unavailable");
    // Asked once: a «not found» ends the round instead of starting another.
    const asked = link.bToA.sent.filter(
      (msg) => msg.action === "load" && msg.id === secret.id,
    );
    expect(asked).toHaveLength(1);

    expect(link.aToB.contentIds()).not.toContain(secret.id);
    expect(link.aToB.contentIds()).not.toContain(secretGroup.id);
  });

  test("dependencies are judged one by one", async () => {
    const A = setupTestNode().node;
    const B = setupTestNode().node;
    const { group, shared } = sharedAndSecret(A);
    const link = partialLink(A, B);
    link.sharedByA.add(shared.id); // the map, not its group

    // Without its group the map never finishes loading on B: what matters is what travelled.
    void B.load(shared.id, true).catch(() => undefined);
    await tick();

    expect(link.aToB.contentIds()).toContain(shared.id);
    expect(link.aToB.contentIds()).not.toContain(group.id);
  });

  test("a refused load does not ask this node's own peers on its behalf", async () => {
    const A = setupTestNode().node;
    const B = setupTestNode().node;
    const S = setupTestNode().node;
    const onlyOnS = S.createGroup().createMap();
    const own = ownServer(A, S, "A");
    partialLink(A, B);

    expect(await B.load(onlyOnS.id, true)).toBe("unavailable");
    await tick();

    expect(own.asked).not.toContain(onlyOnS.id);
  });

  test("a write stops reaching it once sharing ends, subscription or not", async () => {
    const A = setupTestNode().node;
    const B = setupTestNode().node;
    const { group, shared } = sharedAndSecret(A);
    const link = partialLink(A, B);
    link.sharedByA.add(group.id).add(shared.id);
    const onB = await B.load(shared.id, true);
    if (onB === "unavailable") throw new Error("not loaded");

    shared.set("while", "shared", "trusting");
    await waitFor(() => onB.get("while") === "shared");

    link.sharedByA.delete(shared.id);
    const before = link.aToB.contentIds().length;
    shared.set("after", "sharing", "trusting");
    await tick();

    expect(link.aToB.contentIds().length).toBe(before);
    expect(onB.get("after")).toBeUndefined();
  });

  test("waiting for sync does not wait for it once sharing ends", async () => {
    const A = setupTestNode().node;
    const B = setupTestNode().node;
    const { group, shared } = sharedAndSecret(A);
    const link = partialLink(A, B);
    link.sharedByA.add(group.id).add(shared.id);
    expect(await B.load(shared.id, true)).not.toBe("unavailable");

    // Still subscribed: the protocol cannot undo it. The write never goes, so nothing to wait for.
    link.sharedByA.delete(shared.id);
    shared.set("after", "sharing", "trusting");

    await expect(
      A.syncManager.waitForSync(shared.id, 300),
    ).resolves.toBeDefined();
  });

  test("naming an id in a `known` gets nothing, even what sits on disk unmounted", async () => {
    const first = setupTestNode();
    first.addStorage({ ourName: "A" });
    const { group, shared, secret } = sharedAndSecret(first.node);
    await tick();
    const storage = first.node.storage!;
    const A = first.spawnNewSession().node;
    A.setStorage(storage);
    const B = setupTestNode().node;

    // On disk, known but not mounted: the state the pending queue reads off disk without mounting.
    for (const id of [secret.id, shared.id]) {
      await new Promise((resolve) =>
        A.getCoValue(id).getKnownStateFromStorage(resolve),
      );
      expect(A.getCoValue(id).loadingState).toBe("onlyKnownState");
    }

    const link = partialLink(A, B, { pull: true });
    link.sharedByA.add(group.id).add(shared.id);
    for (const id of [secret.id, shared.id]) {
      link.toA.push({ action: "known", id, header: false, sessions: {} });
    }
    await tick();
    await link.aToB.drain();

    expect(link.aToB.contentIds()).not.toContain(secret.id);
    expect(link.aToB.contentIds()).toContain(shared.id);
  });

  test("what was owed is judged again when the transport takes it", async () => {
    const A = setupTestNode().node;
    const B = setupTestNode().node;
    const { group, shared } = sharedAndSecret(A);
    const link = partialLink(A, B, { pull: true });
    link.sharedByA.add(group.id).add(shared.id);
    link.toA.push({
      action: "load",
      id: shared.id,
      header: false,
      sessions: {},
    });
    await tick();

    link.sharedByA.delete(shared.id);
    await link.aToB.drain();

    expect(link.aToB.contentIds()).not.toContain(shared.id);
  });

  // A Group a shared CoValue hangs from has to reach whoever asks for it, or what hangs from it
  // never finishes loading; offered, every private Group in memory would be listed too.
  describe("what it serves only when asked", () => {
    test("is not offered on join, and answers a load", async () => {
      const A = setupTestNode().node;
      const B = setupTestNode().node;
      const { group, shared, secretGroup } = sharedAndSecret(A);
      const link = partialLink(A, B, { join: false });
      link.sharedByA.add(group.id).add(shared.id);
      link.answeredByA.add(secretGroup.id);

      link.join();
      await waitFor(() => link.aToB.contentIds().includes(shared.id));
      expect(named(link.aToB)).not.toContain(secretGroup.id);

      expect(await B.load(secretGroup.id, true)).not.toBe("unavailable");
    });

    test("is not offered on mounting it off disk", async () => {
      const first = setupTestNode();
      first.addStorage({ ourName: "A" });
      const { group, shared, secretGroup } = sharedAndSecret(first.node);
      await tick();
      const storage = first.node.storage!;
      const A = first.spawnNewSession().node;
      A.setStorage(storage);
      const B = setupTestNode().node;
      const link = partialLink(A, B);
      link.sharedByA.add(group.id).add(shared.id);
      link.answeredByA.add(secretGroup.id);

      await A.load(secretGroup.id);
      await A.load(shared.id);
      await tick();

      expect(named(link.aToB)).toContain(shared.id);
      expect(named(link.aToB)).not.toContain(secretGroup.id);
    });

    test.each([
      ["pushed", false],
      ["pulled", true],
    ])("reaches it written once it follows it (%s)", async (_, pull) => {
      const A = setupTestNode().node;
      const B = setupTestNode().node;
      const { group, shared } = sharedAndSecret(A);
      const link = partialLink(A, B, { pull });
      link.answeredByA.add(group.id).add(shared.id);
      const loading = B.load(shared.id, true);
      await tick();
      await link.aToB.drain();
      const onB = await loading;
      if (onB === "unavailable") throw new Error("not loaded");

      shared.set("after", "load", "trusting");
      await tick();
      await link.aToB.drain();
      await waitFor(() => onB.get("after") === "load");

      expect(onB.get("after")).toBe("load");
    });
  });

  describe("asked last", () => {
    test("what one of my own has never reaches it", async () => {
      const A = setupTestNode().node;
      const B = setupTestNode().node;
      const S = setupTestNode().node;
      const mine = S.createGroup().createMap();
      mine.set("mine", "only", "trusting");
      ownServer(B, S, "B");
      const link = partialLink(A, B);

      expect(await B.load(mine.id, true)).not.toBe("unavailable");

      const askedA = link.bToA.sent.map((msg) => "id" in msg && msg.id);
      expect(askedA).not.toContain(mine.id);
    });

    // What B has on disk counts as available, so it is not asked for, and A, which does not know
    // what B holds, pushes nothing: what crosses is B's `load` on mounting it, which goes only
    // because B shares the map with A too, as two accounts sharing a Group do both ways.
    test("an edit made while it was away reaches what I already had on disk", async () => {
      const fileA = getDbPath();
      const fileB = getDbPath();
      const ctxA = setupTestNode();
      await ctxA.addAsyncStorage({ ourName: "A", filename: fileA });
      const ctxB = setupTestNode();
      await ctxB.addAsyncStorage({ ourName: "B", filename: fileB });
      const { group, shared } = sharedAndSecret(ctxA.node);
      const first = partialLink(ctxA.node, ctxB.node);
      first.sharedByA.add(group.id).add(shared.id);
      const onB = await ctxB.node.load(shared.id, true);
      expect(onB === "unavailable" ? onB : onB.get("hello")).toBe("world");
      await ctxA.node.syncManager.waitForStorageSync(shared.id);
      await ctxB.node.syncManager.waitForStorageSync(shared.id);

      // Both reload: B has the map on disk, and A edits it before they meet again.
      const A = await ctxA.restart();
      await ctxA.addAsyncStorage({ ourName: "A", filename: fileA });
      const B = await ctxB.restart();
      await ctxB.addAsyncStorage({ ourName: "B", filename: fileB });
      const onA = await A.load(shared.id);
      if (onA === "unavailable") throw new Error("not on A's disk");
      onA.set("hello", "again", "trusting");
      const second = partialLink(A, B);
      second.sharedByA.add(group.id).add(shared.id);
      second.sharedByB.add(group.id).add(shared.id);

      const reloaded = await B.load(shared.id, true);
      if (reloaded === "unavailable") throw new Error("not on B's disk");
      await waitFor(() => reloaded.get("hello") === "again");

      expect(reloaded.get("hello")).toBe("again");
    });

    // The mesh joins two devices in the first room they share, and the Groups that room carries
    // may not be the ones a file hangs from: those come with rooms opened later, on a peer that
    // stays. `serves` is read live, but a wider answer asks nobody about what was already held.
    test("what it is shared later, while linked, is asked about once its owner says so", async () => {
      const A = setupTestNode().node;
      const B = setupTestNode().node;
      const { group, shared } = sharedAndSecret(A);
      const first = partialLink(A, B);
      first.sharedByA.add(group.id).add(shared.id);
      const onB = await B.load(shared.id, true);
      if (onB === "unavailable") throw new Error("B never got it");
      A.syncManager.removePeer("B");
      B.syncManager.removePeer("A");

      shared.set("hello", "again", "trusting");
      const second = partialLink(A, B);
      second.sharedByA.add(group.id).add(shared.id);
      await tick();
      expect(onB.get("hello")).toBe("world");

      second.sharedByB.add(group.id).add(shared.id);
      B.syncManager.reconcilePartialPeer("A");
      await waitFor(() => onB.get("hello") === "again");

      expect(onB.get("hello")).toBe("again");
    });

    test("what none of my own has comes from it, after they said no", async () => {
      const A = setupTestNode().node;
      const B = setupTestNode().node;
      const S = setupTestNode().node;
      const { group, shared } = sharedAndSecret(A);
      const own = ownServer(B, S, "B");
      const link = partialLink(A, B);
      link.sharedByA.add(group.id).add(shared.id);

      const got = await B.load(shared.id, true);

      expect(got === "unavailable" ? got : got.get("hello")).toBe("world");
      expect(own.asked).toContain(shared.id);
    });
  });
});

/**
 * `r` is a partial archive of `a`: on `a`, a `server` with `serves`; on `r`, `a` is a plain
 * `client`, the device of somebody else whose data it keeps.
 */
function archiveLink(a: LocalNode, r: LocalNode, serves: Peer["serves"]) {
  const toA = new ConnectedPeerChannel();
  const toR = new ConnectedPeerChannel();
  const aToR = direction(toR, false);
  const rToA = direction(toA, false);
  a.syncManager.addPeer({
    id: "R",
    role: "server",
    persistent: false,
    incoming: toA,
    outgoing: aToR.outgoing,
    serves,
  });
  r.syncManager.addPeer({
    id: "A",
    role: "client",
    persistent: false,
    incoming: toR,
    outgoing: rToA.outgoing,
  });
  return { aToR, toA };
}

/** What hangs from `groupId`, and any Group or account when asked: the skeleton it hangs from. */
const under =
  (groupId: RawCoID): Peer["serves"] =>
  (coValue, intent) => {
    const ruleset = coValue.verified?.header.ruleset;
    if (coValue.id === groupId) return true;
    if (ruleset?.type === "ownedByGroup") return ruleset.group === groupId;
    return intent === "answer" && ruleset?.type === "group";
  };

describe("Peer.serves on a server: a partial archive", () => {
  test("what it keeps is pushed, written before it joined or after, and nothing else", async () => {
    const A = setupTestNode().node;
    const R = setupTestNode().node;
    const group = A.createGroup();
    const before = group.createMap();
    before.set("name", "before", "trusting");
    const secretGroup = A.createGroup();
    const secret = secretGroup.createMap();
    await tick(); // written and synced before it joins: only the join sweep can bring it
    const link = archiveLink(A, R, under(group.id));

    const after = group.createMap();
    after.set("name", "after", "trusting");
    secret.set("edited", "after it joined", "trusting");
    const newSecretGroup = A.createGroup();
    const newSecret = newSecretGroup.createMap();
    newSecret.set("not", "kept", "trusting");
    await waitFor(() => R.getCoValue(after.id).isAvailable());
    await waitFor(() => R.getCoValue(before.id).isAvailable());
    await tick();

    for (const id of [
      secretGroup.id,
      secret.id,
      newSecretGroup.id,
      newSecret.id,
    ]) {
      expect(named(link.aToR)).not.toContain(id);
    }
  });

  test("what it is given later, while linked, reaches it once its owner says so", async () => {
    const A = setupTestNode().node;
    const R = setupTestNode().node;
    const group = A.createGroup();
    const kept = group.createMap();
    kept.set("hello", "world", "trusting");
    let given = false;
    const serves = under(group.id);
    archiveLink(A, R, (coValue, intent) => given && serves!(coValue, intent));
    await tick();
    expect(R.getCoValue(kept.id).isAvailable()).toBe(false);

    given = true;
    A.syncManager.reconcilePartialPeer("R");

    await waitFor(() => R.getCoValue(kept.id).isAvailable());
  });

  test("waiting for sync waits for what it keeps, and not for what it is never pushed", async () => {
    const A = setupTestNode().node;
    const R = setupTestNode().node;
    const group = A.createGroup();
    archiveLink(A, R, under(group.id));
    const kept = group.createMap();
    const secret = A.createGroup().createMap();
    kept.set("name", "kept", "trusting");
    secret.set("not", "kept", "trusting");

    await A.syncManager.waitForSync(kept.id, 300);
    expect(R.getCoValue(kept.id).isAvailable()).toBe(true);
    await expect(
      A.syncManager.waitForSync(secret.id, 300),
    ).resolves.toBeDefined();
  });

  test("it is not one of my servers: what one of them has is never asked of it", async () => {
    const A = setupTestNode().node;
    const R = setupTestNode().node;
    const S = setupTestNode().node;
    const mine = S.createGroup().createMap();
    mine.set("mine", "only", "trusting");
    ownServer(A, S, "A");
    const link = archiveLink(A, R, () => false);

    expect(await A.load(mine.id, true)).not.toBe("unavailable");

    expect(named(link.aToR)).not.toContain(mine.id);
  });

  test("what none of my own has is asked of it, after they said no", async () => {
    const C = setupTestNode().node;
    const R = setupTestNode().node;
    const A = setupTestNode().node;
    const S = setupTestNode().node;
    const kept = C.createGroup().createMap();
    kept.set("hello", "world", "trusting");
    ownServer(R, C, "R");
    expect(await R.load(kept.id)).not.toBe("unavailable");
    const own = ownServer(A, S, "A");
    archiveLink(A, R, () => false);

    const got = await A.load(kept.id, true);

    expect(got === "unavailable" ? got : got.get("hello")).toBe("world");
    expect(own.asked).toContain(kept.id);
  });

  test("what it does not keep is not asked of it on mounting it off disk", async () => {
    const first = setupTestNode();
    first.addStorage({ ourName: "A" });
    const { group, shared, secret } = sharedAndSecret(first.node);
    await tick();
    const storage = first.node.storage!;
    const A = first.spawnNewSession().node;
    A.setStorage(storage);
    const R = setupTestNode().node;
    const link = archiveLink(A, R, under(group.id));

    await A.load(secret.id);
    await A.load(shared.id);
    await tick();

    expect(named(link.aToR)).toContain(shared.id);
    expect(named(link.aToR)).not.toContain(secret.id);
  });

  test("what it sends without what it needs is completed from it", async () => {
    const C = setupTestNode().node;
    const R = setupTestNode().node;
    const A = setupTestNode().node;
    const group = C.createGroup();
    const kept = group.createMap();
    kept.set("hello", "world", "trusting");
    ownServer(R, C, "R");
    expect(await R.load(kept.id)).not.toBe("unavailable");
    const link = archiveLink(A, R, () => false);

    // Only the map: its Group and its author's account are on R, not on A.
    const [piece] = kept.core.newContentSince(undefined) ?? [];
    link.toA.push(clone(piece!));

    await waitFor(() => A.getCoValue(kept.id).isAvailable());
    expect(named(link.aToR)).toContain(group.id);
  });
});
