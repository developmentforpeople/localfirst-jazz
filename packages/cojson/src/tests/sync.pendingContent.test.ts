/**
 * (DFP) A transport that takes content at its own pace (`OutgoingPeerChannel.pullContent`).
 *
 * The link from A to B mimics `jazz-trystero`'s peer adapter in its pull form: control messages
 * (`load`, `known`…) queue by priority, content is asked of cojson only when the link has room,
 * one message at a time, and a content message it cannot deliver goes back with `failed()`. B's
 * answers go back to A at once, its content pulled as well: on the mesh both ends pull, and a peer
 * that is pushed to keeps a CoValue in memory (`canLeaveMemory`). What is measured is what the link holds: with the push model a
 * 10 MB write held 18 MB in it (step 0 of the plan that brought this in).
 */
import { afterEach, describe, expect, test } from "vitest";
import type { CoValueCore } from "../coValueCore/coValueCore.js";
import { TRANSACTION_CONFIG } from "../config.js";
import type { RawCoID } from "../ids.js";
import type { LocalNode } from "../localNode.js";
import { CO_VALUE_PRIORITY } from "../priority.js";
import { PriorityBasedMessageQueue } from "../queue/PriorityBasedMessageQueue.js";
import { ConnectedPeerChannel } from "../streamUtils.js";
import type {
  NewContentMessage,
  Peer,
  PendingContentSource,
  SyncMessage,
} from "../sync.js";
import { createSyncStorage, getDbPath } from "./testStorage.js";
import { setupTestNode } from "./testUtils.js";

const BLOCK_SIZE = 256 * 1024;
const PIECE = TRANSACTION_CONFIG.MAX_RECOMMENDED_TX_SIZE;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clone = <T>(msg: T): T => JSON.parse(JSON.stringify(msg));
const sizeOf = (msg: unknown) => JSON.stringify(msg).length;

type Sent = { action: string; id?: string; priority?: number; txs: number };

function txCount(msg: any) {
  if (msg.action !== "content") return 0;
  return Object.values(msg.new ?? {}).reduce(
    (acc: number, s: any) => acc + (s.newTransactions?.length ?? 0),
    0,
  );
}

function pullLink(opts: {
  persistent?: boolean;
  paused?: boolean;
  fail?: (msg: NewContentMessage) => boolean;
  /** Milliseconds each message takes on the link: a slow peer. */
  delay?: number;
  /** Called after each content message goes out. */
  onContent?: () => void;
  /**
   * Each end a `client` of the other that shares with it (`Peer.serves`), as two accounts are on
   * the mesh, instead of a `server`: nobody pushes, nobody sweeps on join.
   */
  shared?: boolean;
}) {
  const toB = new ConnectedPeerChannel();
  const toA = new ConnectedPeerChannel();
  const control = new PriorityBasedMessageQueue(
    CO_VALUE_PRIORITY.HIGH,
    "outgoing",
    { peerRole: "server" },
  );
  const stats = {
    heldBytes: 0,
    peakHeldBytes: 0,
    sent: [] as Sent[],
    failed: [] as Sent[],
  };
  let source: PendingContentSource | undefined;
  let paused = opts.paused ?? false;
  let budget = Number.POSITIVE_INFINITY;
  let sending = false;
  let again = false;
  let closed = false;

  const hold = (bytes: number) => {
    stats.heldBytes += bytes;
    stats.peakHeldBytes = Math.max(stats.peakHeldBytes, stats.heldBytes);
  };

  async function drain() {
    again = true;
    if (sending) return;
    sending = true;
    while (again && !paused && !closed) {
      again = false;
      while (!paused && !closed) {
        // Control messages always flow; `budget` only counts content.
        let msg = control.pull() as SyncMessage | undefined;
        if (msg) stats.heldBytes -= sizeOf(msg);
        else if (budget > 0) msg = await source?.next();
        if (!msg || closed) break;
        const bytes = sizeOf(msg);
        if (msg.action === "content") hold(bytes);
        await sleep(opts.delay ?? 0);
        if (msg.action === "content") stats.heldBytes -= bytes;
        const record = {
          action: msg.action,
          id: (msg as any).id,
          priority: (msg as any).priority,
          txs: txCount(msg),
        };
        if (msg.action === "content" && opts.fail?.(msg)) {
          stats.failed.push(record);
          source?.failed(msg);
          // As the adapter: a failure ends this drain. The next push or wake starts another.
          again = false;
          break;
        }
        if (msg.action === "content") budget--;
        stats.sent.push(record);
        toB.push(clone(msg));
        if (msg.action === "content") opts.onContent?.();
      }
    }
    sending = false;
  }

  const asShared = opts.shared
    ? { role: "client" as const, persistent: false, serves: () => true }
    : undefined;

  const bOnA: Peer = {
    id: "B",
    role: "server",
    persistent: opts.persistent ?? true,
    ...asShared,
    incoming: toA,
    outgoing: {
      push(msg) {
        if (msg === "Disconnected" || closed) return;
        hold(sizeOf(msg));
        control.push(msg);
        void drain();
      },
      pullContent(s) {
        source = s;
        return () => void drain();
      },
      close() {
        closed = true;
      },
      onClose() {},
    },
  };

  // B's way back pulls its content too, as both ends of a mesh link do, but with no pace of its
  // own: what cojson hands it goes to A at once.
  let backSource: PendingContentSource | undefined;
  let pumping = false;
  async function pumpBack() {
    if (pumping) return;
    pumping = true;
    let msg: SyncMessage | undefined;
    while (!closed && (msg = await backSource?.next())) {
      toA.push(clone(msg));
    }
    pumping = false;
  }

  const aOnB: Peer = {
    id: "A",
    role: "server",
    persistent: true,
    ...asShared,
    incoming: toB,
    outgoing: {
      push(msg) {
        if (msg === "Disconnected" || closed) return;
        queueMicrotask(() => toA.push(clone(msg)));
      },
      pullContent(s) {
        backSource = s;
        return () => void pumpBack();
      },
      close() {
        closed = true;
      },
      onClose() {},
    },
  };

  return {
    bOnA,
    aOnB,
    stats,
    resume() {
      paused = false;
      budget = Number.POSITIVE_INFINITY;
      void drain();
    },
    /** Lets exactly `n` more content messages go out, then holds them; control keeps flowing. */
    step(n = 1) {
      paused = false;
      budget = n;
      void drain();
    },
    isIdle: () => !sending,
    sentContent: () => stats.sent.filter((s) => s.action === "content"),
  };
}

async function setup(opts: Parameters<typeof pullLink>[0] = {}) {
  const A = setupTestNode();
  await A.addAsyncStorage({ ourName: "A" });
  const B = setupTestNode();
  B.addStorage({ ourName: "B" });
  const link = pullLink(opts);
  A.node.syncManager.addPeer(link.bOnA);
  B.node.syncManager.addPeer(link.aOnB);
  const group = A.node.createGroup();
  return { A: A.node, B: B.node, link, group };
}

async function writeBlock(
  node: LocalNode,
  group: any,
  seed: number,
  created?: (id: RawCoID) => void,
) {
  const stream = group.createBinaryStream();
  created?.(stream.id);
  stream.startBinaryStream({
    mimeType: "application/octet-stream",
    totalSizeBytes: BLOCK_SIZE,
  });
  const bytes = new Uint8Array(BLOCK_SIZE);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  for (let offset = 0; offset < bytes.length; offset += PIECE) {
    stream.pushBinaryStreamChunk(bytes.subarray(offset, offset + PIECE));
    await sleep(0);
  }
  stream.endBinaryStream();
  await node.syncManager.waitForStorageSync(stream.id);
  return stream;
}

function hasAll(A: LocalNode, B: LocalNode, id: RawCoID) {
  const mine = A.getCoValue(id).knownState();
  const theirs = B.getCoValue(id).knownState();
  if (!mine.header || !theirs.header) return false;
  return Object.entries(mine.sessions).every(
    ([k, n]) => (theirs.sessions[k as keyof typeof theirs.sessions] ?? 0) >= n,
  );
}

async function waitUntil(pred: () => boolean, ms = 10_000) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (pred()) return true;
    await sleep(10);
  }
  return pred();
}

describe("content pulled by the transport (DFP)", () => {
  afterEach(() => {
    TRANSACTION_CONFIG.MAX_RECOMMENDED_TX_SIZE = PIECE;
  });

  test("what the link holds does not grow with what is written", async () => {
    const { A, B, link, group } = await setup({ paused: true });

    const ids: RawCoID[] = [];
    for (let i = 0; i < 8; i++) ids.push((await writeBlock(A, group, i)).id);

    // 2 MB written and nothing sent: the link holds control messages only, and the peer is owed ids.
    expect(link.stats.heldBytes).toBeLessThan(16 * 1024);
    expect(
      A.syncManager.peers["B"]!.pendingContent!.size,
    ).toBeGreaterThanOrEqual(ids.length);

    link.resume();
    expect(await waitUntil(() => ids.every((id) => hasAll(A, B, id)))).toBe(
      true,
    );
    // Never more than one content message in the link at a time, plus a few control ones.
    expect(link.stats.peakHeldBytes).toBeLessThan(2 * PIECE);
  });

  test("ten writes to one CoValue before the link has room go out as one difference", async () => {
    const { A, B, link, group } = await setup();
    const map = group.createMap();
    await waitUntil(() => hasAll(A, B, map.id) && link.isIdle());

    link.step(0);
    for (let i = 0; i < 10; i++) map.set(`k${i}`, i);
    const before = link.sentContent().filter((s) => s.id === map.id).length;

    link.resume();
    await waitUntil(() => hasAll(A, B, map.id));

    const after = link.sentContent().filter((s) => s.id === map.id);
    expect(after.length - before).toBe(1);
    expect(after.at(-1)!.txs).toBe(10);
    // B is not a member and cannot read it: what it has is checked by known state.
    expect(hasAll(A, B, map.id)).toBe(true);
  });

  test("a content message the link could not deliver goes again on the next drain, with no clock", async () => {
    let dropped: NewContentMessage | undefined;
    let blockId: RawCoID | undefined;
    const { A, B, link, group } = await setup({
      // The LAST piece of the block: with the push model nothing after it told B it was missing,
      // and it was only recovered by reconnecting (step 0, case c).
      fail: (msg) => {
        if (dropped || msg.id !== blockId) return false;
        const session = Object.values(msg.new)[0];
        if (!session || msg.expectContentUntil) return false;
        dropped = msg;
        return true;
      },
    });
    const map = group.createMap();
    await waitUntil(() => hasAll(A, B, map.id) && link.isIdle());

    // Written whole before any of it goes, so the last piece is the block's last.
    link.step(0);
    blockId = (await writeBlock(A, group, 1)).id;
    link.resume();
    await waitUntil(() => dropped !== undefined && link.isIdle());
    expect(dropped).toBeDefined();

    // Nothing resends it by itself: there is no timer.
    await sleep(200);
    expect(hasAll(A, B, blockId!)).toBe(false);
    expect(A.syncManager.peers["B"]!.pendingContent!.has(blockId!)).toBe(true);

    // Any later activity drains the link again, and what failed goes with it.
    map.set("wake", true);
    expect(await waitUntil(() => hasAll(A, B, blockId!))).toBe(true);
    expect(link.stats.failed).toHaveLength(1);
  });

  test("what is HIGH goes before LOW that was owed first", async () => {
    TRANSACTION_CONFIG.MAX_RECOMMENDED_TX_SIZE = 16 * 1024;
    const { A, B, link, group } = await setup();
    await waitUntil(() => hasAll(A, B, group.id) && link.isIdle());

    link.step(0);
    const block = await writeBlock(A, group, 2);
    // Two pieces of the block out, then something HIGH becomes owed.
    let contentBefore = link.sentContent().length;
    link.step(1);
    await waitUntil(() => link.isIdle());
    link.step(1);
    await waitUntil(() => link.isIdle());
    expect(link.sentContent().length - contentBefore).toBe(2);

    const other = A.createGroup();
    // Local transactions reach the sync a moment later, batched.
    const pending = A.syncManager.peers["B"]!.pendingContent!;
    await waitUntil(() => pending.has(other.id));
    contentBefore = link.sentContent().length;
    link.resume();
    await waitUntil(() => hasAll(A, B, block.id) && hasAll(A, B, other.id));

    const order = link.sentContent().slice(contentBefore);
    const firstLow = order.findIndex((s) => s.id === block.id);
    const lastHigh = order.findLastIndex(
      (s) => s.priority === CO_VALUE_PRIORITY.HIGH,
    );
    expect(lastHigh).toBeGreaterThanOrEqual(0);
    expect(lastHigh).toBeLessThan(firstLow);
  });

  test("a CoValue that left memory is served off disk without being mounted", async () => {
    TRANSACTION_CONFIG.MAX_RECOMMENDED_TX_SIZE = 16 * 1024;
    // Not persistent, and B's answers held back: this checks the read alone. The persistent case,
    // answers included, is the next describe.
    const { A, B, link, group } = await setup({
      paused: true,
      persistent: false,
    });
    const block = await writeBlock(A, group, 3);
    expect(block.core.unmount()).toBe(true);
    expect(A.peekCoValue(block.id)?.isAvailable() ?? false).toBe(false);

    const pending = A.syncManager.peers["B"]!.pendingContent!;
    expect(pending.has(block.id)).toBe(true);

    // Everything owed, pulled by hand: the block's pieces come off disk one at a time, and its
    // core stays out of memory.
    const pieces: NewContentMessage[] = [];
    for (
      let piece = await pending.next();
      piece;
      piece = await pending.next()
    ) {
      pieces.push(piece);
      if (piece.id === block.id) {
        expect(A.peekCoValue(block.id)?.isAvailable() ?? false).toBe(false);
      }
    }
    expect(pieces.filter((p) => p.id === block.id).length).toBeGreaterThan(2);

    for (const piece of pieces) {
      (link.aOnB.incoming as ConnectedPeerChannel).push(clone(piece));
    }
    link.resume();
    expect(await waitUntil(() => hasAll(A, B, block.id))).toBe(true);
  });
});

/**
 * (DFP) A CoValue leaves memory once it is on disk, whether or not each peer has it yet: for a peer
 * that pulls its content, what it is owed is read off disk when its link has room. Upstream kept it
 * mounted until every persistent peer had it, and every intermediate `known` from the peer mounted
 * it again.
 */
describe("a CoValue owed to a slow peer leaves memory once on disk (DFP)", () => {
  const BLOCKS = 20;

  function mountedSampler() {
    const ids: RawCoID[] = [];
    let node: LocalNode | undefined;
    let peak = 0;
    const sample = () => {
      if (!node) return;
      const mounted = ids.filter((id) => node!.peekCoValue(id)?.isAvailable());
      peak = Math.max(peak, mounted.length);
    };
    return {
      ids,
      sample,
      watch: (n: LocalNode) => {
        node = n;
      },
      peak: () => peak,
    };
  }

  test("twenty blocks written with a slow peer: at most one mounted during the whole delivery", async () => {
    const mounted = mountedSampler();
    const { A, B, group } = await setup({
      delay: 2,
      onContent: mounted.sample,
    });
    mounted.watch(A);

    for (let i = 0; i < BLOCKS; i++) {
      const block = await writeBlock(A, group, i, (id) => mounted.ids.push(id));
      mounted.sample();
      // On disk, owed to B: it can go. This is what the writer does after each block.
      expect(block.core.unmount()).toBe(true);
    }

    expect(
      await waitUntil(() => {
        mounted.sample();
        return mounted.ids.every((id) => hasAll(A, B, id));
      }, 30_000),
    ).toBe(true);
    expect(mounted.peak()).toBe(1);
  });

  test("the same when the node restarts halfway and reconnects", async () => {
    const filename = getDbPath();
    const ctxA = setupTestNode();
    await ctxA.addAsyncStorage({ ourName: "A", filename });
    const B = setupTestNode();
    B.addStorage({ ourName: "B" });
    const first = pullLink({ paused: true });
    ctxA.node.syncManager.addPeer(first.bOnA);
    B.node.syncManager.addPeer(first.aOnB);
    const group = ctxA.node.createGroup();
    // The group first, so that what is counted below is blocks only.
    first.step(1);
    expect(await waitUntil(() => hasAll(ctxA.node, B.node, group.id))).toBe(
      true,
    );

    const mounted = mountedSampler();
    for (let i = 0; i < BLOCKS; i++) {
      const block = await writeBlock(ctxA.node, group, i, (id) =>
        mounted.ids.push(id),
      );
      expect(block.core.unmount()).toBe(true);
    }

    // Six whole blocks reach B (three pieces each), then A goes down with the rest owed. The cut
    // is between blocks, so that what is measured is the sender; a cut halfway through a block is
    // the receiver's business, in "a block left half delivered" below.
    first.step(6 * Math.ceil(BLOCK_SIZE / PIECE));
    await waitUntil(() => first.isIdle());
    const onB = mounted.ids.filter(
      (id) => B.node.getCoValue(id).knownState().header,
    );
    expect(onB.every((id) => hasAll(ctxA.node, B.node, id))).toBe(true);
    expect(onB).toHaveLength(6);

    const A = await ctxA.restart();
    await ctxA.addAsyncStorage({ ourName: "A", filename });
    mounted.watch(A);
    const second = pullLink({ delay: 2, onContent: mounted.sample });
    A.syncManager.addPeer(second.bOnA);
    B.node.syncManager.addPeer(second.aOnB);

    expect(
      await waitUntil(() => {
        mounted.sample();
        return mounted.ids.every((id) => hasAll(A, B.node, id));
      }, 30_000),
    ).toBe(true);
    expect(mounted.peak()).toBeLessThanOrEqual(1);
  }, 40_000);

  describe("a block left half delivered when the sender goes away", () => {
    /**
     * B ends up with six whole blocks and the first piece of the seventh, which carries the promise
     * of the rest (`expectContentUntil`). The promise stays in B's core after the sender goes;
     * until 2026-12-21 B also announced it as had in its `load` and `known`, and the sender, back,
     * never sent the rest.
     */
    async function cutHalfwayThroughABlock() {
      const filename = getDbPath();
      const ctxA = setupTestNode();
      await ctxA.addAsyncStorage({ ourName: "A", filename });
      const ctxB = setupTestNode();
      const fileB = getDbPath();
      ctxB.addStorage({ storage: diskOf("B", fileB) });
      const B = ctxB.node;
      const first = pullLink({ paused: true });
      ctxA.node.syncManager.addPeer(first.bOnA);
      B.syncManager.addPeer(first.aOnB);
      const group = ctxA.node.createGroup();
      first.step(1);
      expect(await waitUntil(() => hasAll(ctxA.node, B, group.id))).toBe(true);

      const ids: RawCoID[] = [];
      for (let i = 0; i < 8; i++) {
        const block = await writeBlock(ctxA.node, group, i);
        expect(block.core.unmount()).toBe(true);
        ids.push(block.id);
      }

      first.step(6 * Math.ceil(BLOCK_SIZE / PIECE) + 1);
      const half = ids[6]!;
      expect(
        await waitUntil(
          () => first.isIdle() && B.getCoValue(half).isStreaming(),
        ),
      ).toBe(true);
      expect(hasAll(ctxA.node, B, half)).toBe(false);
      expect(ids.slice(0, 6).every((id) => hasAll(ctxA.node, B, id))).toBe(
        true,
      );

      return { ctxA, ctxB, filename, fileB, ids };
    }

    const diskOf = (nodeName: string, filename: string) =>
      createSyncStorage({ nodeName, storageName: "storage", filename });

    test("the sender restarts and comes back: the receiver ends with every block whole", async () => {
      const { ctxA, ctxB, filename, ids } = await cutHalfwayThroughABlock();
      const B = ctxB.node;

      const A = await ctxA.restart();
      await ctxA.addAsyncStorage({ ourName: "A", filename });
      const second = pullLink({});
      A.syncManager.addPeer(second.bOnA);
      B.syncManager.addPeer(second.aOnB);

      expect(
        await waitUntil(() => ids.every((id) => hasAll(A, B, id)), 20_000),
      ).toBe(true);
      expect(B.getCoValue(ids[6]!).isStreaming()).toBe(false);
    }, 30_000);

    // What the two accounts of the mesh do: B has the 20 % on disk, which counts as having it, so
    // it used to ask nobody — a peer that shares it is asked only for what B lacks — and A, which
    // does not know what B holds, pushed nothing.
    test("both restart and meet again as peers that share it: the block ends whole", async () => {
      const { ctxA, ctxB, filename, fileB, ids } =
        await cutHalfwayThroughABlock();
      const half = ids[6]!;

      const A = await ctxA.restart();
      await ctxA.addAsyncStorage({ ourName: "A", filename });
      const B = await ctxB.restart();
      ctxB.addStorage({ storage: diskOf("B", fileB) });
      expect(
        (await A.loadCoValueCore(half, undefined, true)).isAvailable(),
      ).toBe(true);
      const second = pullLink({ shared: true });
      A.syncManager.addPeer(second.bOnA, true);
      B.syncManager.addPeer(second.aOnB, true);

      // B opens the block, as the reader of a file does.
      expect(
        (await B.loadCoValueCore(half, undefined, true)).isAvailable(),
      ).toBe(true);

      expect(await waitUntil(() => hasAll(A, B, half), 20_000)).toBe(true);
    }, 30_000);

    test("the link drops and comes back, nobody restarts: the same", async () => {
      const { ctxA, ctxB, ids } = await cutHalfwayThroughABlock();
      const A = ctxA.node;
      const B = ctxB.node;

      // The sender keeps what B told it before the drop.
      B.syncManager.peers["A"]!.gracefulShutdown();
      A.syncManager.peers["B"]!.gracefulShutdown();
      const second = pullLink({});
      A.syncManager.addPeer(second.bOnA);
      B.syncManager.addPeer(second.aOnB);

      expect(
        await waitUntil(() => ids.every((id) => hasAll(A, B, id)), 20_000),
      ).toBe(true);
      expect(B.getCoValue(ids[6]!).isStreaming()).toBe(false);
    }, 30_000);

    /**
     * What a reader of the block does while it holds it (`readBlock` in DFP's `jazz-file-blocks`):
     * a listener keeps the core in memory, and with it the promise. When told, and nobody
     * connected is paying it, it lets the block go — which forgets the promise — and loads it
     * again from what is really here.
     */
    function holdLikeAReader(node: LocalNode, id: RawCoID) {
      const held = { core: node.getCoValue(id), reloads: 0 };
      let unsubscribe = () => {};
      const listen = (core: CoValueCore) => {
        if (core !== held.core || !core.hasUnpaidPromise()) return;
        unsubscribe();
        void (async () => {
          await node.syncManager.waitForStorageSync(id);
          if (!core.unmount()) return;
          held.core = await node.loadCoValueCore(id);
          held.reloads++;
          unsubscribe = held.core.subscribe(listen);
        })();
      };
      unsubscribe = held.core.subscribe(listen);
      return held;
    }

    test.each([
      ["a server", false],
      ["a peer that shares it", true],
    ])(
      "the link drops with a reader on the block, and comes back as %s: the block ends whole",
      async (_, shared) => {
        const { ctxA, ctxB, ids } = await cutHalfwayThroughABlock();
        const A = ctxA.node;
        const B = ctxB.node;
        const half = ids[6]!;
        const reader = holdLikeAReader(B, half);
        // A is still connected: the promise is being paid, slowly.
        expect(reader.core.hasUnpaidPromise()).toBe(false);

        B.syncManager.peers["A"]!.gracefulShutdown();
        A.syncManager.peers["B"]!.gracefulShutdown();
        // A comes back later than the notice: the reader has the block again, without the promise.
        expect(await waitUntil(() => reader.reloads === 1)).toBe(true);
        expect(reader.core.isStreaming()).toBe(false);

        const second = pullLink({ shared });
        A.syncManager.addPeer(second.bOnA, shared);
        B.syncManager.addPeer(second.aOnB, shared);

        expect(await waitUntil(() => hasAll(A, B, half), 20_000)).toBe(true);
        expect(reader.core.isStreaming()).toBe(false);
        expect(reader.core.listeners.size).toBe(1);
      },
      30_000,
    );
  });

  test("what is owed and not on disk yet stays in memory", async () => {
    const { A, group } = await setup({ paused: true });
    const map = group.createMap();
    map.set("k", 1);
    // Owed to B and still on its way to the disk: read off disk now, it would miss the write.
    expect(map.core.unmount()).toBe(false);
    await A.syncManager.waitForStorageSync(map.id);
    expect(map.core.unmount()).toBe(true);
  });

  test("an id owed while out of memory settles into its own priority lane", async () => {
    const filename = getDbPath();
    const ctxA = setupTestNode();
    await ctxA.addAsyncStorage({ ourName: "A", filename });
    const B = setupTestNode();
    B.addStorage({ ourName: "B" });
    const first = pullLink({ paused: true });
    ctxA.node.syncManager.addPeer(first.bOnA);
    B.node.syncManager.addPeer(first.aOnB);
    const group = ctxA.node.createGroup();
    first.step(1);
    expect(await waitUntil(() => hasAll(ctxA.node, B.node, group.id))).toBe(
      true,
    );
    const blocks: RawCoID[] = [];
    for (let i = 0; i < 2; i++) {
      const block = await writeBlock(ctxA.node, group, i);
      block.core.unmount();
      blocks.push(block.id);
    }

    // After a restart the blocks are owed by id only, with no header to tell their priority.
    const A = await ctxA.restart();
    await ctxA.addAsyncStorage({ ourName: "A", filename });
    const second = pullLink({});
    second.step(0);
    A.syncManager.addPeer(second.bOnA);
    B.node.syncManager.addPeer(second.aOnB);
    const pending = A.syncManager.peers["B"]!.pendingContent!;
    expect(await waitUntil(() => blocks.every((id) => pending.has(id)))).toBe(
      true,
    );

    // Something HIGH owed after them still goes first.
    const other = A.createGroup();
    expect(await waitUntil(() => pending.has(other.id))).toBe(true);
    second.resume();
    expect(
      await waitUntil(
        () =>
          hasAll(A, B.node, other.id) &&
          blocks.every((id) => hasAll(A, B.node, id)),
      ),
    ).toBe(true);
    const order = second.sentContent().map((s) => s.id);
    expect(order.indexOf(other.id)).toBeLessThan(order.indexOf(blocks[0]));
  });
});

/**
 * (DFP) Both ends stay connected, a block is halfway across, and one of them sweeps the other
 * (`startPeerReconciliation`). That is what DFP's `jazz-trystero` runs when it promotes a peer to
 * archive, and on a device that has just signed in it lands a few milliseconds after the join, in
 * the middle of the delivery.
 *
 * The receiver's core counts the sender's promise (`expectContentUntil`) in
 * `knownStateWithStreaming()`. Sent as what it has, in a `load` (which the sender stores as is) or
 * in the `known` that answers one, the sender took the rest as delivered: it sent nothing more, and
 * its sync state said «synced» with the block half there.
 */
describe("a sweep while a block is arriving (DFP)", () => {
  async function blockHalfway() {
    const { A, B, link, group } = await setup({ paused: true });
    link.step(1);
    expect(await waitUntil(() => hasAll(A, B, group.id))).toBe(true);

    const block = await writeBlock(A, group, 0);
    // The first piece only: it carries the promise of the rest.
    link.step(1);
    expect(
      await waitUntil(
        () => link.isIdle() && B.getCoValue(block.id).isStreaming(),
      ),
    ).toBe(true);
    expect(hasAll(A, B, block.id)).toBe(false);

    return { A, B, link, id: block.id };
  }

  test("the receiver sweeps the sender: its load says what it has, and the rest arrives", async () => {
    const { A, B, link, id } = await blockHalfway();

    B.syncManager.startPeerReconciliation(B.syncManager.peers["A"]!);
    link.resume();

    expect(await waitUntil(() => hasAll(A, B, id), 3_000)).toBe(true);
  });

  test("the sender sweeps the receiver: the known that answers says what it has, and the rest arrives", async () => {
    const { A, B, link, id } = await blockHalfway();

    A.syncManager.startPeerReconciliation(A.syncManager.peers["B"]!);
    link.resume();

    expect(await waitUntil(() => hasAll(A, B, id), 3_000)).toBe(true);
  });
});
