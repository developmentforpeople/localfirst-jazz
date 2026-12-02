/**
 * (DFP) A transport that takes content at its own pace (`OutgoingPeerChannel.pullContent`).
 *
 * The link from A to B mimics `jazz-trystero`'s peer adapter in its pull form: control messages
 * (`load`, `known`…) queue by priority, content is asked of cojson only when the link has room,
 * one message at a time, and a content message it cannot deliver goes back with `failed()`. B's
 * answers go back to A at once. What is measured is what the link holds: with the push model a
 * 10 MB write held 18 MB in it (step 0 of the plan that brought this in).
 */
import { afterEach, describe, expect, test } from "vitest";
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
        await sleep(0);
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
      }
    }
    sending = false;
  }

  const bOnA: Peer = {
    id: "B",
    role: "server",
    persistent: opts.persistent ?? true,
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

  const aOnB: Peer = {
    id: "A",
    role: "server",
    persistent: true,
    incoming: toB,
    outgoing: {
      push(msg) {
        if (msg === "Disconnected" || closed) return;
        queueMicrotask(() => toA.push(clone(msg)));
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

async function writeBlock(node: LocalNode, group: any, seed: number) {
  const stream = group.createBinaryStream();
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
    // Not persistent: nothing keeps the block in memory until B has it, which is the case this
    // path is for today.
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
    // core stays out of memory. (B's answers would mount it on A — that is step 2 of the plan —
    // so they are only handed over afterwards.)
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
