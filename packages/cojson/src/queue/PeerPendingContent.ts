import { knownStateFromContent } from "../coValueContentMessage.js";
import type { RawCoID } from "../ids.js";
import { type CoValueKnownState, cloneKnownState } from "../knownState.js";
import type { LocalNode } from "../localNode.js";
import type { PeerState } from "../PeerState.js";
import { CO_VALUE_PRIORITY, type CoValuePriority } from "../priority.js";
import type {
  NewContentMessage,
  OutgoingPeerChannel,
  PendingContentSource,
} from "../sync.js";

/**
 * (DFP) What one peer is owed, by id, for a transport that sends at its own pace
 * (`OutgoingPeerChannel.pullContent`).
 *
 * The push model hands the transport every content message the moment it exists, and with a slow
 * peer they pile up in the transport's queue: a 10 MB write held 18 MB there, and ten writes to one
 * CoValue were ten messages. Here the transport is handed nothing until it asks. What is kept is
 * the id; what travels is computed when the transport has room, as the difference between what
 * this node has and what the peer is (optimistically) known to have — from memory when the CoValue
 * is mounted, off disk one piece at a time when it is not, without mounting it.
 *
 * Order: strict priority (HIGH, MEDIUM, LOW, as `getPriorityFromHeader` labels them), first come
 * first served inside one. An id stays first in its lane until nothing is owed for it, so one
 * CoValue goes out whole before the next starts and the receiver mounts one at a time. An id owed
 * while it is out of memory has no header at hand, so no priority: it waits in HIGH and settles
 * into its own lane with the first piece read for it, which goes out at once if nothing outranks
 * it there.
 *
 * A message the transport could not deliver goes back: the peer's optimistic state is rolled back
 * to where the message started, so the next `next()` computes it again. There is no timer — the
 * transport tries again on its next drain, and a peer that went away takes this list with it.
 */
export class PeerPendingContent {
  private readonly owed = new Map<RawCoID, CoValuePriority>();
  private readonly lanes: Record<CoValuePriority, Set<RawCoID>> = {
    [CO_VALUE_PRIORITY.HIGH]: new Set(),
    [CO_VALUE_PRIORITY.MEDIUM]: new Set(),
    [CO_VALUE_PRIORITY.LOW]: new Set(),
  };
  private wake: () => void = () => {};
  private closed = false;

  constructor(
    private readonly peer: PeerState,
    private readonly node: LocalNode,
  ) {}

  attach(pullContent: NonNullable<OutgoingPeerChannel["pullContent"]>) {
    const source: PendingContentSource = {
      next: () => this.next(),
      failed: (msg) => this.failed(msg),
    };
    this.wake = pullContent(source);
  }

  /**
   * Something is owed for `id`. Owing it again changes nothing: the difference is taken later.
   * Without `priority` (the CoValue is not in memory) it is learnt from the first piece read.
   */
  add(id: RawCoID, priority: CoValuePriority = CO_VALUE_PRIORITY.HIGH) {
    if (this.closed) return;
    this.note(id, priority);
    this.wake();
  }

  has(id: RawCoID) {
    return this.owed.has(id);
  }

  get size() {
    return this.owed.size;
  }

  async next(): Promise<NewContentMessage | undefined> {
    while (!this.closed) {
      const id = this.first();
      if (!id) return undefined;

      let piece: NewContentMessage | undefined;
      const core = this.node.peekCoValue(id);

      // (DFP) A partial-sharing peer (`Peer.serves`) is judged per CoValue, which takes it
      // mounted: the answer may have changed since it was owed, and off disk there is nothing to
      // judge it by. Not mountable, or turned down: nothing is owed.
      //
      // As an answer: whatever was offered was judged as an offer when it became owed, and what
      // is left to ask is whether sharing ended. A dependency owed with what the peer asked for
      // is one it never named, and judged as an offer it would be dropped.
      if (this.peer.serves) {
        if (!core?.isAvailable()) {
          await new Promise((resolve) =>
            this.node.getCoValue(id).loadFromStorage(resolve),
          );
          if (this.closed) return undefined;
          if (!this.node.peekCoValue(id)?.isAvailable()) this.remove(id);
          continue;
        }
        if (!this.peer.serves(core, "answer")) {
          this.remove(id);
          continue;
        }
      }

      if (core?.isAvailable()) {
        piece = core.newContentSince(
          this.peer.getOptimisticKnownState(id),
        )?.[0];
      } else {
        const since = this.snapshot(id);
        const read = await this.node.storage?.readNextPieceSince(id, since);
        if (this.closed) return undefined;
        // While the disk was read the CoValue may have been mounted and written, or the peer's
        // state may have moved: what was read may be stale, so the turn starts over.
        if (
          this.node.peekCoValue(id)?.isAvailable() ||
          !sameKnownState(since, this.peer.getOptimisticKnownState(id))
        ) {
          continue;
        }
        piece = read;
      }

      if (!piece) {
        this.remove(id);
        continue;
      }

      if (piece.priority !== this.owed.get(id)) {
        this.remove(id);
        this.note(id, piece.priority);
        if (this.first() !== id) continue;
      }

      // The other way content leaves the node: `trySendToPeer` never sees this piece.
      this.node.syncManager.openLocalStoreDurabilityWindow();
      this.peer.combineOptimisticWith(id, knownStateFromContent(piece));
      return piece;
    }

    return undefined;
  }

  /** Does not wake the transport: it is the one that just failed, and it decides when to drain. */
  failed(msg: NewContentMessage) {
    if (this.closed) return;
    this.peer.rollbackOptimistic(msg);
    this.note(msg.id, msg.priority);
  }

  close() {
    this.closed = true;
    this.owed.clear();
    for (const lane of Object.values(this.lanes)) lane.clear();
    this.wake = () => {};
  }

  private note(id: RawCoID, priority: CoValuePriority) {
    if (this.owed.has(id)) return;
    this.owed.set(id, priority);
    this.lanes[priority].add(id);
  }

  private remove(id: RawCoID) {
    const priority = this.owed.get(id);
    if (priority === undefined) return;
    this.owed.delete(id);
    this.lanes[priority].delete(id);
  }

  private first(): RawCoID | undefined {
    for (const priority of [
      CO_VALUE_PRIORITY.HIGH,
      CO_VALUE_PRIORITY.MEDIUM,
      CO_VALUE_PRIORITY.LOW,
    ]) {
      const id = this.lanes[priority].values().next().value;
      if (id) return id;
    }
    return undefined;
  }

  private snapshot(id: RawCoID): CoValueKnownState | undefined {
    const known = this.peer.getOptimisticKnownState(id);
    return known ? cloneKnownState(known) : undefined;
  }
}

function sameKnownState(
  a: CoValueKnownState | undefined,
  b: CoValueKnownState | undefined,
) {
  if (!a || !b) return a === b;
  if (a.header !== b.header) return false;
  const keys = Object.keys(a.sessions) as (keyof typeof a.sessions)[];
  if (keys.length !== Object.keys(b.sessions).length) return false;
  return keys.every((k) => a.sessions[k] === b.sessions[k]);
}
