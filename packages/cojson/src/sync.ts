import { base58 } from "@scure/base";
import { md5 } from "@noble/hashes/legacy";
import { Histogram, ValueType, metrics } from "@opentelemetry/api";
import { PeerState } from "./PeerState.js";
import { PeerPendingContent } from "./queue/PeerPendingContent.js";
import { SyncStateManager } from "./SyncStateManager.js";
import { UnsyncedCoValuesTracker } from "./UnsyncedCoValuesTracker.js";
import {
  STORAGE_RECONCILIATION_CONFIG,
  SYNC_SCHEDULER_CONFIG,
  UNSYNCED_RESUMPTION_CONFIG,
} from "./config.js";
import {
  getContenDebugInfo,
  getNewTransactionsFromContentMessage,
  getSessionEntriesFromContentMessage,
  getTransactionSize,
  knownStateFromContent,
} from "./coValueContentMessage.js";
import { CoValueCore } from "./coValueCore/coValueCore.js";
import { CoValueHeader, Transaction } from "./coValueCore/verifiedState.js";
import { Signature } from "./crypto/crypto.js";
import { isDeleteSessionID, RawCoID, SessionID, isRawCoID } from "./ids.js";
import { LocalNode } from "./localNode.js";
import { logger } from "./logger.js";
import { CoValuePriority } from "./priority.js";
import { IncomingMessagesQueue } from "./queue/IncomingMessagesQueue.js";
import { LocalTransactionsSyncQueue } from "./queue/LocalTransactionsSyncQueue.js";
import type { StorageStreamingQueue } from "./queue/StorageStreamingQueue.js";
import { OngoingStorageReconciliationTracker } from "./OngoingStorageReconciliationTracker.js";
import { StorageReconciliationServerAckTracker } from "./StorageReconciliationAckTracker.js";
import {
  CoValueKnownState,
  isKnownStateSubsetOf,
  knownStateFrom,
  KnownStateSessions,
  peerHasAllContent,
} from "./knownState.js";
import { StorageAPI } from "./storage/index.js";
import { StorageClosedError } from "./storage/knownState.js";

export type SyncMessage =
  | LoadMessage
  | KnownStateMessage
  | NewContentMessage
  | DoneMessage
  | ReconcileMessage
  | ReconcileAckMessage;

export type LoadMessage = {
  action: "load";
} & CoValueKnownState;

export type KnownStateMessage = {
  action: "known";
  isCorrection?: boolean;
  asDependencyOf?: RawCoID;
} & CoValueKnownState;

export type LocalStoreDurabilityListener = (
  hasPending: boolean,
  sessionID: SessionID,
) => void;

export type NewContentMessage = {
  action: "content";
  id: RawCoID;
  header?: CoValueHeader;
  priority: CoValuePriority;
  new: {
    [sessionID: SessionID]: SessionNewContent;
  };
  expectContentUntil?: KnownStateSessions;
};

export type SessionNewContent = {
  // The index where to start appending the new transactions. The index counting starts from 1.
  after: number;
  newTransactions: Transaction[];
  lastSignature: Signature;
};

export type DoneMessage = {
  action: "done";
  id: RawCoID;
};

export type ReconcileBatchID = string;

export type ReconcileMessage = {
  action: "reconcile";
  id: ReconcileBatchID;
  values: [coValue: RawCoID, sessionsHash: string][];
};

export type ReconcileAckMessage = {
  action: "reconcile-ack";
  id: ReconcileBatchID;
};

/**
 * Determines when network sync is enabled.
 * - "always": sync is enabled for both Anonymous Authentication and Authenticated Account
 * - "signedUp": sync is enabled when the user is authenticated
 * - "never": sync is disabled, content stays local
 * Can be dynamically modified to control sync behavior at runtime.
 */
export type SyncWhen = "always" | "signedUp" | "never";

export type PeerID = string;

export type DisconnectedError = "Disconnected";

export interface IncomingPeerChannel {
  close: () => void;
  onMessage: (callback: (msg: SyncMessage | DisconnectedError) => void) => void;
  onClose: (callback: () => void) => void;
}

export interface OutgoingPeerChannel {
  push: (msg: SyncMessage | DisconnectedError) => void;
  close: () => void;
  onClose: (callback: () => void) => void;
  /**
   * (DFP) Optional: a transport that has it takes content at its own pace. cojson then stops
   * pushing `content` messages to it and notes by id what the peer is owed (`PeerPendingContent`),
   * calling the returned `wake` whenever something becomes owed. The transport calls
   * `source.next()` when it has room — one call at a time, awaiting each — and
   * `source.failed(msg)` for a content message it could not deliver. Every other message (`load`,
   * `known`, `done`, `reconcile`…) still comes through `push`.
   *
   * Without it, as upstream: every content message is pushed the moment it exists.
   */
  pullContent?: (source: PendingContentSource) => () => void;
}

/** (DFP) See `OutgoingPeerChannel.pullContent`. */
export interface PendingContentSource {
  /** The next content message owed to this peer, computed now; `undefined` when none is owed. */
  next: () => Promise<NewContentMessage | undefined>;
  /** The transport could not deliver `msg`: what it carried is owed again. Does not `wake`. */
  failed: (msg: NewContentMessage) => void;
}

export interface Peer {
  id: PeerID;
  incoming: IncomingPeerChannel;
  outgoing: OutgoingPeerChannel;
  role: "server" | "client";
  priority?: number;
  persistent?: boolean;
  /**
   * (DFP) This peer belongs to a full mesh with this node: it talks directly to every other
   * `symmetric` peer, and everyone is a `server` of everyone. Interest that is not this node's
   * own — an `onlyKnownState` shell, left by somebody else's LOAD — is not passed on between
   * symmetric peers: whoever asked already talks to them, and passing it on closes a cycle
   * where everything anyone touched ends up in every peer's join sweep. Servers that are not
   * symmetric (an upstream sync server, a relay) still get it, as upstream does.
   */
  symmetric?: boolean;
  /**
   * (DFP) A peer this node shares only PART of its data with, in both directions. It is told
   * nothing about a CoValue unless `serves` approves it: no content, no dependency, no known
   * state, whether it asked (`load`, `known`) or not (a local write, the pending-content queue).
   * And it is asked for a CoValue only after storage and every `server` peer said they do not
   * have it, so the ids this node misses of its own do not reach it while someone of its own
   * still might answer.
   *
   * What this node HAS and `serves` approves as an offer, it asks about as it would a server,
   * with its real known state: on join, for what is in memory (`skipReconciliation`
   * notwithstanding), on mounting one, and when its owner says the answer may have grown
   * (`reconcilePartialPeer`).
   * Without it, an edit made while they were apart crosses in neither direction:
   * this node does not ask because it has the CoValue, and the peer, which does not know what this
   * node holds, does not push.
   *
   * It is called only with an available CoValue, whose owner and the owner's parent groups
   * storage loads first as dependencies. Answer `false` for anything you cannot decide: refusing
   * costs a gap that the next known-state exchange repairs, serving cannot be taken back.
   * Read live, like `persistent`, so a change of answer needs no new descriptor.
   *
   * `intent` says who names the CoValue (`ServesIntent`), so a rule can serve something when
   * asked and still never volunteer it.
   *
   * On a `client`, the peer gets what it asks for, and a write only to what it follows. On a
   * `server` it is a partial archive: somebody else's store, kept with what this node shares
   * with it. It is pushed every write `serves` approves as an offer, as a server is, but it is not
   * one of this node's servers (`getServerPeers`): no full join sweep, asked last like any
   * partial-sharing peer, and none of what a server is owed. Never mark it `persistent`: a
   * persistent server is reconciled against everything in storage, ids included.
   */
  serves?: (coValue: CoValueCore, intent: ServesIntent) => boolean;
}

/**
 * (DFP) Who names a CoValue to a partial-sharing peer (`Peer.serves`).
 *
 * - `"answer"`: the peer did. It asked for it (`load`, `known`), it follows it, or it needs it
 *   as a dependency of something it asked for.
 * - `"offer"`: this node would. The join sweep, the question on mounting one, and a write pushed
 *   to a peer that does not follow it: each tells the peer an id it may not know, and that this
 *   node holds it.
 *
 * What a transport pulls (`pullContent`) was judged with its intent when it became owed, and is
 * judged again as an answer when taken: what is left to know then is whether sharing ended.
 *
 * The Group a CoValue hangs from is the case in point: the peer needs it to read what it was
 * shared, and offering every Group in memory would list the private ones too.
 */
export type ServesIntent = "answer" | "offer";

function isPersistentServerPeer(peer: Peer | PeerState): boolean {
  return peer.role === "server" && (peer.persistent ?? false);
}

/** (DFP) A `server` with `serves`: somebody else's store, kept with part of this node's data. */
function isPartialArchive(peer: PeerState): boolean {
  return peer.role === "server" && peer.serves !== undefined;
}

/**
 * (DFP) Whether this node must tell `peer` nothing about `coValue`: it is a partial-sharing peer
 * (`Peer.serves`) and either the CoValue is not mounted, so there is nothing to judge it by, or
 * `serves` turns it down.
 */
function refuses(
  peer: PeerState,
  coValue: CoValueCore,
  intent: ServesIntent,
): boolean {
  const serves = peer.serves;
  if (!serves) return false;
  return !coValue.isAvailable() || !serves(coValue, intent);
}

export type ServerPeerSelector = (
  id: RawCoID,
  serverPeers: PeerState[],
) => PeerState[];

/**
 * Manages the sync of coValues between peers.
 * It is responsible for sending, receiving and processing sync messages.
 * For more details on how the sync protocol works, see the sync protocol documentation:
 * {@link docs/sync-protocol.md}
 */
export class SyncManager {
  peers: { [key: PeerID]: PeerState } = {};
  local: LocalNode;
  /**
   * Tracks pending reconcile acks from the server.
   */
  private reconciliationAckTracker =
    new StorageReconciliationServerAckTracker();
  /**
   * Tracks ongoing storage reconciliation batches in a server.
   */
  private ongoingStorageReconciliationTracker =
    new OngoingStorageReconciliationTracker();

  get pendingReconciliationAck(): Map<string, number> {
    return this.reconciliationAckTracker.pendingReconciliationAck;
  }

  // When true, transactions will not be verified.
  // This is useful when syncing only for storage purposes, with the expectation that
  // the transactions have already been verified by the [trusted] peer that sent them.
  private skipVerify: boolean = false;

  // When true, coValues that arrive from server peers will be ignored if they had not
  // explicitly been requested via a load message.
  private _ignoreUnknownCoValuesFromServers: boolean = false;
  ignoreUnknownCoValuesFromServers() {
    this._ignoreUnknownCoValuesFromServers = true;
  }

  fullStorageReconciliationEnabled = false;

  peersCounter = metrics.getMeter("cojson").createUpDownCounter("jazz.peers", {
    description: "Amount of connected peers",
    valueType: ValueType.INT,
    unit: "peer",
  });
  private transactionsSizeHistogram: Histogram;

  serverPeerSelector?: ServerPeerSelector;

  constructor(local: LocalNode) {
    this.local = local;
    this.syncState = new SyncStateManager(this);
    this.unsyncedTracker = new UnsyncedCoValuesTracker();

    this.transactionsSizeHistogram = metrics
      .getMeter("cojson")
      .createHistogram("jazz.transactions.size", {
        description: "The size of transactions in a covalue",
        unit: "bytes",
        valueType: ValueType.INT,
      });
  }

  syncState: SyncStateManager;
  unsyncedTracker: UnsyncedCoValuesTracker;

  disableTransactionVerification() {
    this.skipVerify = true;
  }

  getPeers(id: RawCoID): PeerState[] {
    // (DFP) Partial archives are pushed to as servers are, and are not servers.
    const archives = Object.values(this.peers).filter(isPartialArchive);
    return this.getServerPeers(id).concat(this.getClientPeers(), archives);
  }

  getClientPeers(): PeerState[] {
    return Object.values(this.peers).filter((peer) => peer.role === "client");
  }

  getServerPeers(id: RawCoID, excludePeerId?: PeerID): PeerState[] {
    const serverPeers = Object.values(this.peers).filter(
      (peer) =>
        peer.role === "server" &&
        !isPartialArchive(peer) &&
        peer.id !== excludePeerId,
    );
    return this.serverPeerSelector
      ? this.serverPeerSelector(id, serverPeers)
      : serverPeers;
  }

  /**
   * (DFP) The partial-sharing peers (`Peer.serves`), partial archives included, which
   * `LocalNode.loadCoValueCore` asks only after storage and the servers.
   */
  getPartialPeers(excludePeerId?: PeerID): PeerState[] {
    return Object.values(this.peers).filter(
      (peer) => peer.serves !== undefined && peer.id !== excludePeerId,
    );
  }

  getPersistentServerPeers(id: RawCoID): PeerState[] {
    return this.getServerPeers(id).filter((peer) => peer.persistent);
  }

  handleSyncMessage(msg: SyncMessage, peer: PeerState) {
    if (msg.action === "reconcile") {
      this.handleReconcile(msg, peer);
      return;
    }
    if (msg.action === "reconcile-ack") {
      this.handleReconcileAck(msg, peer);
      return;
    }

    if (!isRawCoID(msg.id)) {
      const errorType = msg.id ? "invalid" : "undefined";
      logger.warn(`Received sync message with ${errorType} id`, {
        msg,
      });
      return;
    }

    // Prevent core shards from storing content that belongs to other shards.
    //
    // This can happen because a covalue "miss" on a core shard will cause a load message to
    // be sent to the original unsharded core. The original core, treating the peer as a client,
    // will respond with the covalue and its dependencies. Those dependencies might not belong
    // to this shard, so they should be ignored.
    //
    // TODO: remove once core has been sharded.
    if (
      peer.role === "server" &&
      this._ignoreUnknownCoValuesFromServers &&
      !this.local.hasCoValue(msg.id)
    ) {
      logger.warn(
        `Ignoring message ${msg.action} on unknown coValue ${msg.id} from peer ${peer.id}`,
      );
      return;
    }

    if (this.local.getCoValue(msg.id).isErroredInPeer(peer.id)) {
      logger.warn(
        `Skipping message ${msg.action} on errored coValue ${msg.id} from peer ${peer.id}`,
      );
      return;
    }

    switch (msg.action) {
      case "load":
        return this.handleLoad(msg, peer);
      case "known":
        if (msg.isCorrection) {
          return this.handleCorrection(msg, peer);
        } else {
          return this.handleKnownState(msg, peer);
        }
      case "content":
        return this.handleNewContent(msg, peer);
      case "done":
        return;
      default:
        throw new Error(
          `Unknown message type ${(msg as { action: "string" }).action}`,
        );
    }
  }

  sendNewContent(
    id: RawCoID,
    peer: PeerState,
    forceKnownReplyOnNoDelta: boolean = false,
  ) {
    this.#sendNewContent(id, peer, new Set(), forceKnownReplyOnNoDelta);
  }

  #sendNewContent(
    id: RawCoID,
    peer: PeerState,
    seen: Set<RawCoID>,
    forceKnownReplyOnNoDelta: boolean,
  ) {
    if (seen.has(id)) {
      return;
    }

    seen.add(id);

    const coValue = this.local.getCoValue(id);

    if (!coValue.isAvailable()) {
      return;
    }

    // (DFP) Each dependency is judged on its own, by the recursion below. Content goes only to a
    // peer that named the CoValue, or named one that depends on it: an answer.
    if (refuses(peer, coValue, "answer")) {
      return;
    }

    const includeDependencies = peer.role !== "server";
    if (includeDependencies) {
      for (const dependency of coValue.getDependedOnCoValues()) {
        this.#sendNewContent(dependency, peer, seen, false);
      }
    }

    const newContentPieces = coValue.newContentSince(
      peer.getOptimisticKnownState(id),
    );

    if (newContentPieces && peer.pendingContent) {
      // (DFP) Owed, not sent: the difference is taken again when the transport has room.
      peer.pendingContent.add(id, newContentPieces[0]!.priority);
    } else if (newContentPieces) {
      for (const piece of newContentPieces) {
        this.trySendToPeer(peer, piece);
      }

      peer.combineOptimisticWith(id, coValue.knownState());
    } else if (forceKnownReplyOnNoDelta || !peer.toldKnownState.has(id)) {
      if (coValue.isDeleted) {
        // This way we make the peer believe that we've always ingested all the content they sent, even though we skipped it because the coValue is deleted
        this.trySendToPeer(
          peer,
          coValue.stopSyncingKnownStateMessage(peer.getKnownState(id)),
        );
      } else {
        // (DFP) What this node has, as in `PeerState.sendLoadRequest`: a peer's promise counted
        // here is merged into what the asker believes this node holds, and it never sends the rest.
        this.trySendToPeer(peer, {
          action: "known",
          ...coValue.knownStateWithStorage(),
        });
      }
    }

    peer.trackToldKnownState(id);
  }

  /**
   * Reconciles all in-memory CoValues with all persistent server peers
   */
  reconcileServerPeers() {
    const serverPeers = Object.values(this.peers).filter(
      isPersistentServerPeer,
    );
    for (const peer of serverPeers) {
      this.startPeerReconciliation(peer);
    }
  }

  /**
   * Ensures all CoValues in storage are synced to the given server peer.
   * Sends "reconcile" message(s) with [coValueId, sessionsHash] for each CoValue.
   * Server responds with "known" only where it is missing the CoValue or has different sessions,
   * so that client can send missing content.
   * Processes CoValues in batches of RECONCILIATION_BATCH_SIZE.
   * @param peer - The server peer to reconcile with.
   * @param initialOffset - The `rowID` to start after (for resuming after interrupt). Default 0.
   * @param onComplete - Called when reconciliation is fully complete (all batches sent and acked).
   * @param options.onProgress - (DFP) Called after each batch is acked, with how many CoValues of
   *   the store are behind it. `completed` can end above `total`: see "Storage reconciliation complete".
   * @param options.signal - (DFP) Once aborted, no further batch is sent and `onComplete` is never
   *   called. What the server asked for from the batch in flight is still answered.
   * @param options.select - (DFP) Of each batch of ids read from the store, the ones to offer: the
   *   server hears nothing of the rest. It must not reject: the run would wait for it for ever.
   */
  startStorageReconciliation(
    peer: PeerState,
    initialOffset?: number,
    onComplete?: () => void,
    {
      onProgress,
      signal,
      select,
    }: {
      onProgress?: (completed: number, total: number) => void;
      signal?: AbortSignal;
      select?: (ids: RawCoID[]) => Promise<RawCoID[]>;
    } = {},
  ): void {
    if (!this.local.storage) return;
    if (!isPersistentServerPeer(peer)) return;

    const startOffset = initialOffset ?? 0;
    const batchSize = STORAGE_RECONCILIATION_CONFIG.BATCH_SIZE;

    const storage = this.local.storage;

    storage.getCoValueCount((totalCoValueCount) => {
      const sendReconcileMessage = (
        batchId: string,
        entries: [RawCoID, string][],
        nextOffset: number,
      ) => {
        if (entries.length === 0) return;

        this.reconciliationAckTracker.trackBatch(batchId, peer.id, nextOffset);

        this.trySendToPeer(peer, {
          action: "reconcile",
          id: batchId,
          values: entries,
        });
      };

      const triggerNextBatch = (
        lastBatchLength: number,
        completed: number,
        nextOffset: number,
      ) => {
        onProgress?.(completed, totalCoValueCount);

        // This value becomes false when the last covalueid batch picked from the storage
        // is smaller than the batch size.
        if (lastBatchLength === batchSize) {
          logger.info("Reconciled CoValues in storage", {
            peerId: peer.id,
            completed,
            total: totalCoValueCount,
          });
          processStorageBatch(nextOffset, completed);
        } else {
          // Note: `completed` can be higher than `total` if CoValues were added
          // after the reconciliation started
          logger.info("Storage reconciliation complete", {
            peerId: peer.id,
            startOffset,
            completed,
            total: totalCoValueCount,
          });
          onComplete?.();
        }
      };

      const processStorageBatch = (offset: number, alreadyRead: number) => {
        // (DFP) Before reading, because whoever aborts may be about to close the storage, and
        // again before sending, because reading a batch takes a while.
        if (signal?.aborted) return;
        storage.getCoValueIDs(batchSize, offset, (batch) => {
          // Both go by `batch`, what was read, whatever of it is offered. (DFP) And apart from each
          // other: with rows erased from the store, an offset is not a count of what is behind it.
          const nextOffset = batch[batch.length - 1]?.rowID ?? offset;
          const completed = alreadyRead + batch.length;
          const offer = (offered: { id: RawCoID }[]) =>
            this.buildStorageReconciliationEntries(offered, (entries) => {
              if (signal?.aborted) return;
              if (entries.length === 0) {
                triggerNextBatch(batch.length, completed, nextOffset);
                return;
              }

              const batchId = base58.encode(this.local.crypto.randomBytes(12));
              sendReconcileMessage(batchId, entries, nextOffset);

              this.reconciliationAckTracker.waitForAck(batchId, peer, () => {
                triggerNextBatch(batch.length, completed, nextOffset);
              });
            });

          if (!select) {
            offer(batch);
            return;
          }
          select(batch.map(({ id }) => id)).then((ids) =>
            offer(ids.map((id) => ({ id }))),
          );
        });
      };

      logger.info("Starting storage reconciliation", {
        peerId: peer.id,
        startOffset,
        total: totalCoValueCount,
      });
      processStorageBatch(startOffset, startOffset);
    });
  }

  private buildStorageReconciliationEntries(
    batch: { id: RawCoID }[],
    callback: (entries: [RawCoID, string][]) => void,
  ): void {
    const storage = this.local.storage;

    if (!storage) {
      callback([]);
      return;
    }

    const pending = batch.filter(({ id }) => !this.local.isCoValueInMemory(id));

    if (pending.length === 0) {
      callback([]);
      return;
    }

    let done = 0;
    const entries: [RawCoID, string][] = [];

    for (const coValue of pending) {
      storage.loadKnownState(coValue.id, (storageKnownState) => {
        if (storageKnownState) {
          entries.push([
            coValue.id,
            this.hashKnownStateSessions(storageKnownState.sessions),
          ]);
        }

        done += 1;
        if (done === pending.length) {
          callback(entries);
        }
      });
    }
  }

  private maybeStartStorageReconciliationForPeer(peer: PeerState): void {
    if (!this.fullStorageReconciliationEnabled) return;
    const storage = this.local.storage;
    if (!storage) return;

    const sessionId = this.local.currentSessionID;
    const turnId = this.storageReconciliationTurnId(peer.id);
    storage.tryAcquireStorageReconciliationLock(sessionId, turnId, (result) => {
      if (!result.acquired) return;

      const lastProcessedOffset = result.lastProcessedOffset;
      this.startStorageReconciliation(
        peer,
        lastProcessedOffset,
        () => {
          this.local.storage?.releaseStorageReconciliationLock(
            sessionId,
            turnId,
          );
        },
        {
          select: STORAGE_RECONCILIATION_CONFIG.ACCOUNT_SELECT?.(
            storage,
            this.local.getCurrentAccountOrAgentID(),
          ),
        },
      );
    });
  }

  /**
   * (DFP) What the storage's reconciliation lock is taken for: the peer, and the account too when
   * the run is narrowed to it (`setStorageReconciliationAccountSelect`). With the peer alone, the
   * first account to connect would use up the turn of every other one in that storage: what they
   * have there would wait for the whole interval, with nothing saying so.
   */
  private storageReconciliationTurnId(peerId: PeerID): PeerID {
    return STORAGE_RECONCILIATION_CONFIG.ACCOUNT_SELECT
      ? `${peerId}#${this.local.getCurrentAccountOrAgentID()}`
      : peerId;
  }

  async resumeUnsyncedCoValues(): Promise<void> {
    if (!this.local.storage) {
      // No storage available, skip resumption
      return;
    }

    // (DFP) What this node knows was synced may still be waiting to be written: without this, a
    // reconnection reads its own stale records, and mounts and asks for what needs nothing.
    await this.unsyncedTracker.forcePersist();

    await new Promise<void>((resolve, reject) => {
      // Load all persisted unsynced CoValues from storage
      this.local.storage?.getUnsyncedCoValueIDs(async (unsyncedCoValueIDs) => {
        // (DFP) What is in memory is left out only when this node follows it already. What was
        // recorded before this page and mounted before the peer came, as an account always is, had
        // nobody to take its record off: it stayed there for good, already sent.
        const coValuesToLoad = await this.unsyncedOfAccount(
          unsyncedCoValueIDs.filter(
            (coValueId) =>
              !this.local.hasCoValue(coValueId) ||
              !this.unsyncedTracker.has(coValueId),
          ),
        );
        if (coValuesToLoad.length === 0) {
          resolve();
          return;
        }

        const BATCH_SIZE = 10;
        let processed = 0;

        const processBatch = async () => {
          const batch = coValuesToLoad.slice(processed, processed + BATCH_SIZE);

          await Promise.all(
            batch.map(
              async (coValueId) =>
                new Promise<void>((resolve) => {
                  try {
                    // Clear previous tracking (as it may include outdated peers)
                    this.local.storage?.stopTrackingSyncState(coValueId);

                    // Resume tracking sync state for this CoValue
                    // This will add it back to the tracker and set up subscriptions
                    this.trackSyncState(coValueId);

                    const coValue = this.local.getCoValue(coValueId);

                    // (DFP) Peers that pull their content need it owed, not mounted: what is on
                    // disk is announced with a `load`, and their `known` answer makes it owed
                    // (`handleKnownState`). Only the known state is read.
                    const peers = this.getPersistentServerPeers(coValueId);
                    if (
                      peers.length > 0 &&
                      peers.every((peer) => peer.pendingContent)
                    ) {
                      coValue.getKnownStateFromStorage((knownState) => {
                        if (!knownState) {
                          this.unsyncedTracker.removeAll(coValueId);
                        } else {
                          for (const peer of peers) {
                            if (!peer.closed) {
                              peer.sendLoadRequest(coValue, "low-priority");
                            }
                          }
                        }
                        resolve();
                      });
                      return;
                    }

                    // Load the CoValue from storage (this will trigger sync if peers are connected)
                    coValue.loadFromStorage((found) => {
                      if (!found) {
                        // CoValue could not be loaded from storage, stop tracking
                        this.unsyncedTracker.removeAll(coValueId);
                      }
                      resolve();
                    });
                  } catch (error) {
                    // Handle errors gracefully - log but don't fail the entire resumption
                    logger.warn(
                      `Failed to resume sync for CoValue ${coValueId}:`,
                      {
                        err: error,
                        coValueId,
                      },
                    );
                    this.unsyncedTracker.removeAll(coValueId);
                    resolve();
                  }
                }),
            ),
          );

          processed += batch.length;

          if (processed < coValuesToLoad.length) {
            processBatch().catch(reject);
          } else {
            resolve();
          }
        };

        processBatch().catch(reject);
      });
    });
  }

  /**
   * (DFP) Unsynced CoValues recorded by another account of this storage. Asked about once: it could
   * only change by this account writing in one, and then this node follows it from memory.
   */
  private unsyncedOfOthers = new Set<RawCoID>();

  /**
   * (DFP) Of what the storage has recorded as unsynced, what is this account's to send: everything,
   * unless there is a rule for it (`setUnsyncedResumptionAccountSelect`).
   */
  private async unsyncedOfAccount(ids: RawCoID[]): Promise<RawCoID[]> {
    const storage = this.local.storage;
    const select =
      storage &&
      UNSYNCED_RESUMPTION_CONFIG.ACCOUNT_SELECT?.(
        storage,
        this.local.getCurrentAccountOrAgentID(),
      );
    if (!select) return ids;

    const batchSize = STORAGE_RECONCILIATION_CONFIG.BATCH_SIZE;
    const asked = ids.filter((id) => !this.unsyncedOfOthers.has(id));
    const own: RawCoID[] = [];
    for (let i = 0; i < asked.length; i += batchSize) {
      const batch = asked.slice(i, i + batchSize);
      const selected = new Set(await select(batch));
      for (const id of batch) {
        if (selected.has(id)) own.push(id);
        else this.unsyncedOfOthers.add(id);
      }
    }
    return own;
  }

  /**
   * Reconciles all in-memory CoValues with the given peer.
   * Creates a subscription for each CoValue that is not already subscribed to.
   */
  startPeerReconciliation(peer: PeerState) {
    if (isPersistentServerPeer(peer)) {
      // Resume syncing unsynced CoValues asynchronously
      this.resumeUnsyncedCoValues().catch((error) => {
        logger.warn("Failed to resume unsynced CoValues:", error);
      });

      // Try to run full storage reconciliation for this peer (scheduled per peer, every 30 days)
      // (DFP) Per peer and account when it is narrowed to the account
      this.maybeStartStorageReconciliationForPeer(peer);
    }

    const coValuesOrderedByDependency: CoValueCore[] = [];

    const seen = new Set<string>();
    const buildOrderedCoValueList = (coValue: CoValueCore) => {
      if (seen.has(coValue.id)) {
        return;
      }
      seen.add(coValue.id);

      // Ignore the covalue if this peer isn't relevant to it
      if (
        this.getServerPeers(coValue.id).find((p) => p.id === peer.id) ===
        undefined
      ) {
        return;
      }

      for (const id of coValue.getDependedOnCoValues()) {
        const coValue = this.local.getCoValue(id);

        if (coValue.isAvailable()) {
          buildOrderedCoValueList(coValue);
        }
      }

      coValuesOrderedByDependency.push(coValue);
    };

    for (const coValue of this.local.allCoValues()) {
      if (coValue.isAvailable()) {
        // In memory - build ordered list for dependency-aware sending
        buildOrderedCoValueList(coValue);
      } else if (coValue.loadingState === "unknown") {
        // Skip unknown CoValues - we never tried to load them, so don't
        // restore a subscription we never had. This prevents loading
        // content for CoValues we don't actually care about.
        continue;
      } else if (peer.symmetric && coValue.loadingState === "onlyKnownState") {
        // (DFP) A shell some other peer's LOAD left here is that peer's interest, and in a
        // full mesh it talks to this one directly. Skipped like `unknown`, known state
        // included: an "empty" one would make a later mount from storage push the whole
        // content instead of sending a LOAD.
        continue;
      } else if (
        coValue.loadingState === "loading" &&
        coValue.getLoadingStateForPeer("storage") === "pending"
      ) {
        // (DFP) Its disk has not answered yet, and until it does the known state is empty: a
        // LOAD now tells this peer «I have nothing» and brings back the whole content,
        // to be discarded once the disk delivers. Found, mounting it asks every server that is
        // not following it, with the real known state (end of `handleNewContent`). Not found,
        // this peer gets the LOAD it would have got now — `load()` will not send it if it fixed
        // its peer list before this peer joined.
        coValue.loadFromStorage((found) => {
          if (found || peer.closed) {
            return;
          }
          if (!peer.loadRequestSent.has(coValue.id)) {
            peer.sendLoadRequest(coValue, "low-priority");
          }
          if (!peer.getKnownState(coValue.id)) {
            peer.setKnownState(coValue.id, "empty");
          }
        });
        continue;
      } else if (!peer.loadRequestSent.has(coValue.id)) {
        // For garbageCollected/onlyKnownState: knownState() returns lastKnownState
        // For unavailable/errored, or loading from peers only: knownState() returns empty state
        peer.sendLoadRequest(coValue, "low-priority");
      }

      // Fill the missing known states with empty known states
      if (!peer.getKnownState(coValue.id)) {
        peer.setKnownState(coValue.id, "empty");
      }
    }

    for (const coValue of coValuesOrderedByDependency) {
      /**
       * We send the load messages to:
       * - Subscribe to the coValue updates
       * - Start the sync process in case we or the other peer
       *   lacks some transactions
       *
       * Use low priority for reconciliation loads so that user-initiated
       * loads take precedence.
       */
      peer.sendLoadRequest(coValue, "low-priority");
    }
  }

  messagesQueue = new IncomingMessagesQueue(() => this.processQueues());
  private processing = false;

  pushMessage(incoming: SyncMessage, peer: PeerState) {
    this.messagesQueue.push(incoming, peer);
  }

  /**
   * Get the storage streaming queue if available.
   * Returns undefined if storage doesn't have a streaming queue.
   */
  private getStorageStreamingQueue(): StorageStreamingQueue | undefined {
    const storage = this.local.storage;
    if (storage && "streamingQueue" in storage) {
      return storage.streamingQueue as StorageStreamingQueue;
    }
    return undefined;
  }

  /**
   * Unified queue processing that coordinates both incoming messages
   * and storage streaming entries.
   *
   * Processes items from both queues with priority ordering:
   * - Incoming messages are processed via round-robin across peers
   * - Storage streaming entries are processed by priority (MEDIUM before LOW)
   *
   * Implements time budget scheduling to avoid blocking the main thread.
   */
  private async processQueues() {
    if (this.processing) {
      return;
    }

    this.processing = true;
    let lastTimer = performance.now();

    const streamingQueue = this.getStorageStreamingQueue();

    while (true) {
      // First, try to pull from incoming messages queue
      const messageEntry = this.messagesQueue.pull();
      if (messageEntry) {
        const start = performance.now();
        try {
          this.handleSyncMessage(messageEntry.msg, messageEntry.peer);
        } catch (err) {
          logger.error("Error processing message", { err });
        } finally {
          this.messagesQueue.recordProcessingTime(
            messageEntry.msg.action,
            performance.now() - start,
          );
        }
      }

      // Then, try to pull from storage streaming queue
      const pushStreamingContent = streamingQueue?.pull();
      if (pushStreamingContent) {
        try {
          // Invoke the pushContent callback to stream the content
          pushStreamingContent();
        } catch (err) {
          logger.error("Error processing storage streaming entry", {
            err,
          });
        }
      }

      // If both queues are empty, we're done
      if (!messageEntry && !pushStreamingContent) {
        break;
      }

      // Check if we have blocked the main thread for too long
      // and if so, yield to the event loop
      const currentTimer = performance.now();
      if (
        currentTimer - lastTimer >
        SYNC_SCHEDULER_CONFIG.INCOMING_MESSAGES_TIME_BUDGET
      ) {
        await waitForNextTick();
        lastTimer = performance.now();
      }
    }

    this.processing = false;
  }

  addPeer(peer: Peer, skipReconciliation: boolean = false) {
    const prevPeer = this.peers[peer.id];

    const peerState = prevPeer
      ? prevPeer.newPeerStateFrom(peer)
      : new PeerState(peer, undefined);

    this.peers[peer.id] = peerState;

    if (peer.outgoing.pullContent) {
      peerState.pendingContent = new PeerPendingContent(peerState, this.local);
      peerState.pendingContent.attach(peer.outgoing.pullContent);
    }

    this.peersCounter.add(1, { role: peer.role });

    const unsubscribeFromKnownStatesUpdates =
      peerState.subscribeToKnownStatesUpdates((id, knownState) => {
        this.syncState.triggerUpdate(peer, id, knownState.value());
      });

    if (
      !skipReconciliation &&
      peerState.role === "server" &&
      !isPartialArchive(peerState)
    ) {
      this.startPeerReconciliation(peerState);
    }

    // (DFP) Not under `skipReconciliation`: that flag turns down the sweep of everything in memory,
    // and this one is bounded by what `serves` approves. A partial archive gets this one instead
    // of a server's.
    if (peerState.serves) {
      this.startPartialPeerReconciliation(peerState);
    }

    peerState.incoming.onMessage((msg) => {
      if (msg === "Disconnected") {
        peerState.gracefulShutdown();
        return;
      }

      this.pushMessage(msg, peerState);
    });

    peerState.addCloseListener(() => {
      unsubscribeFromKnownStatesUpdates();
      this.ongoingStorageReconciliationTracker.clearPeer(peer.id);
      this.peersCounter.add(-1, { role: peer.role });

      if (!peer.persistent && this.peers[peer.id] === peerState) {
        this.removePeer(peer.id);
      }

      if (peerState.promisedContent.size > 0) {
        this.forgetUnpaidPromises(peerState).catch((error) => {
          logger.warn("Could not drop the content a closed peer promised", {
            peerId: peer.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  }

  /**
   * (DFP) The answer of a partial-sharing peer's `serves` may have grown, without the peer
   * changing: whoever decides it shares more with that device now. Asks it about what `serves`
   * approves and is not followed with it yet; what is, already syncs. Nothing for a peer that is
   * not one.
   *
   * `serves` is read live, so a narrower answer needs no call: it applies from the next message.
   * A wider one does, because nothing else would ask about what this node already holds.
   */
  reconcilePartialPeer(peerId: PeerID) {
    const peer = this.peers[peerId];
    if (!peer || peer.closed || !peer.serves) {
      return;
    }
    this.startPartialPeerReconciliation(peer, true);
  }

  /**
   * (DFP) The join sweep of a partial-sharing peer (`Peer.serves`): a `load`, with what this node
   * really has, for each CoValue in memory that `serves` approves as an offer, dependencies
   * first as `startPeerReconciliation` orders them. A peer that comes back is a new peer: without
   * this, what either side edited while they were apart never crosses (see `Peer.serves`).
   *
   * `onlyNew` leaves out what this peer already follows or was already asked about, for the sweeps
   * after the join (`reconcilePartialPeer`). The join itself asks about everything, as upstream's
   * does for a server: a peer state rebuilt from a previous one keeps known states that may be old.
   */
  private startPartialPeerReconciliation(peer: PeerState, onlyNew = false) {
    const ordered: CoValueCore[] = [];
    const seen = new Set<RawCoID>();
    const visit = (coValue: CoValueCore) => {
      if (seen.has(coValue.id)) return;
      seen.add(coValue.id);
      if (refuses(peer, coValue, "offer")) return;
      for (const id of coValue.getDependedOnCoValues()) {
        visit(this.local.getCoValue(id));
      }
      const asked =
        peer.isCoValueSubscribedToPeer(coValue.id) ||
        peer.loadRequestSent.has(coValue.id);
      if (onlyNew && asked) return;
      ordered.push(coValue);
    };

    for (const coValue of this.local.allCoValues()) {
      visit(coValue);
    }
    for (const coValue of ordered) {
      peer.sendLoadRequest(coValue, "low-priority");
    }
  }

  /**
   * (DFP) A peer that announced more of a CoValue than it sent (`expectContentUntil`) and then went
   * away leaves that promise in the core: it stays streaming, so whatever waits for the whole of it
   * (`waitForFullStreaming`) waits for ever, and it passes the promise on as its own in the content
   * it forwards. Only a restart of this node used to clear it.
   *
   * The promise lives in the Rust core, which has no way to drop it; leaving memory does, because
   * the shell keeps what is really there (`internalUnmountCoValue`). So: wait for what arrived to be
   * on disk (a read off disk before the write lands would miss it), and unmount.
   *
   * The peer needs no correction when it comes back: `load` and `known` do not count the promise as
   * had (`knownStateWithStorage()`, see `PeerState.sendLoadRequest`), so its reconciliation hears
   * what this node really has, and it sends the rest.
   *
   * A core with listeners does not leave memory, and keeps its promise: its listeners are woken
   * instead, so the one holding it can let it go (`CoValueCore.hasUnpaidPromise`).
   */
  private async forgetUnpaidPromises(closed: PeerState) {
    for (const id of closed.promisedContent) {
      if (!this.isUnpaidPromise(id)) continue;

      await this.waitForStorageSync(id);

      if (!this.isUnpaidPromise(id)) continue;
      if (!this.local.internalUnmountCoValue(id)) {
        this.local.getCoValue(id).notifyListeners();
      }
    }
  }

  /**
   * (DFP) Still short of a promise, not because this node is reading it off its own disk, and with
   * no open peer that promised it. See `CoValueCore.hasUnpaidPromise`.
   */
  isUnpaidPromise(id: RawCoID) {
    const core = this.local.getCoValue(id);
    if (!core.isStreaming() || core.isWaitingForStorage()) return false;
    return !Object.values(this.peers).some(
      (peer) => !peer.closed && peer.promisedContent.has(id),
    );
  }

  removePeer(peerId: PeerID) {
    const peer = this.peers[peerId];
    if (!peer) {
      return;
    }
    if (!peer.closed) {
      peer.gracefulShutdown();
    }
    delete this.peers[peer.id];
  }

  trySendToPeer(peer: PeerState, msg: SyncMessage) {
    if (msg.action === "content") {
      // Content leaves the node from several paths (local-transaction sync,
      // reconnection reconciliation, corrections). This is the single choke
      // point for all of them ((DFP) but what a transport pulls: see
      // `PeerPendingContent.next`), so the durability window is opened here: if any
      // local store is still pending when content goes out, the session must
      // be marked unsafe to reuse until storage drains.
      this.openLocalStoreDurabilityWindow();
    }

    return peer.pushOutgoingMessage(msg);
  }

  /**
   * Handles the load message from a peer.
   *
   * Differences with the known state message:
   * - The load message triggers the CoValue loading process on the other peer
   * - The peer known state is stored as-is instead of being merged
   * - The load message always replies with a known state message
   */
  handleLoad(msg: LoadMessage, peer: PeerState) {
    /**
     * We use the msg sessions as source of truth for the known states
     *
     * This way we can track part of the data loss that may occur when the other peer is restarted
     *
     */
    peer.setKnownState(msg.id, knownStateFrom(msg));

    // (DFP) Not one of the shortcuts below for a partial-sharing peer: each of them answers
    // without the CoValue mounted (a known state read off disk) or asks this node's own peers on
    // its behalf, and `serves` can only judge a mounted CoValue.
    if (peer.serves) {
      this.handlePartialLoad(msg.id, peer);
      return;
    }

    const coValue = this.local.getCoValue(msg.id);

    // Fast path: CoValue is already in memory
    if (coValue.isAvailable()) {
      this.sendNewContent(msg.id, peer, true);
      return;
    }

    const peerKnownState = peer.getOptimisticKnownState(msg.id);

    // Fast path: Peer has no content at all - skip lazy load check, just load directly
    if (!peerKnownState?.header) {
      this.loadFromStorageAndRespond(msg.id, peer, coValue);
      return;
    }

    // Check storage knownState before doing full load (lazy load optimization)
    coValue.getKnownStateFromStorage((storageKnownState) => {
      // Race condition: CoValue might have been loaded while we were waiting for storage
      if (coValue.isAvailable()) {
        this.sendNewContent(msg.id, peer, true);
        return;
      }

      if (!storageKnownState) {
        // Not in storage, try loading from peers
        this.loadFromPeersAndRespond(msg.id, peer, coValue);
        return;
      }

      // Check if peer already has all content
      if (peerHasAllContent(storageKnownState, peerKnownState)) {
        // Peer already has everything - reply with known message, no full load needed
        peer.trackToldKnownState(msg.id);
        this.trySendToPeer(peer, {
          action: "known",
          ...storageKnownState,
        });

        // Subscribe to server peers (e.g., core) to receive future updates.
        // Even though we responded with KNOWN (client has everything), we need
        // to establish a subscription so that updates from core flow to us.
        // (DFP) Except, for a symmetric asker, the other symmetric peers: it talks
        // to them itself (see `Peer.symmetric`).
        const serverPeers = this.getServerPeers(msg.id, peer.id).filter(
          (server) => !(peer.symmetric && server.symmetric),
        );
        coValue.loadFromPeers(serverPeers, "low-priority");

        return;
      }

      // Peer needs content - do full load from storage
      this.loadFromStorageAndRespond(msg.id, peer, coValue);
    });
  }

  /**
   * (DFP) A `load` from a partial-sharing peer (`Peer.serves`): mounted from storage only, judged,
   * and answered with its content or with «I do not have it» — the same answer for a CoValue this
   * node lacks and for one it will not share, so the refusal says nothing either.
   */
  private handlePartialLoad(id: RawCoID, peer: PeerState) {
    const coValue = this.local.getCoValue(id);
    const respond = () => {
      if (refuses(peer, coValue, "answer")) {
        this.handleLoadNotFound(id, peer);
        return;
      }
      this.sendNewContent(id, peer, true);
    };

    if (coValue.isAvailable()) {
      respond();
      return;
    }
    coValue.loadFromStorage(respond);
  }

  /**
   * Helper to load from storage and respond appropriately.
   * Falls back to peers if not found in storage.
   */
  private loadFromStorageAndRespond(
    id: RawCoID,
    peer: PeerState,
    coValue: CoValueCore,
  ) {
    coValue.loadFromStorage((found) => {
      if (found && coValue.isAvailable()) {
        this.sendNewContent(id, peer, true);
      } else {
        this.loadFromPeersAndRespond(id, peer, coValue);
      }
    });
  }

  /**
   * Helper to load from peers and respond appropriately.
   */
  private loadFromPeersAndRespond(
    id: RawCoID,
    peer: PeerState,
    coValue: CoValueCore,
  ) {
    const peers = this.getServerPeers(id, peer.id);
    coValue.loadFromPeers(peers, "immediate");

    const handleLoadResult = () => {
      if (coValue.isAvailable()) {
        this.sendNewContent(id, peer);
        return;
      }
      this.handleLoadNotFound(id, peer);
    };

    if (peers.length > 0) {
      coValue.waitForAvailableOrUnavailable().then(handleLoadResult);
    } else {
      handleLoadResult();
    }
  }

  /**
   * Handle case when CoValue is not found.
   */
  private handleLoadNotFound(id: RawCoID, peer: PeerState) {
    peer.trackToldKnownState(id);
    this.trySendToPeer(peer, {
      action: "known",
      id,
      header: false,
      sessions: {},
    });
  }

  /**
   * Request full content from a peer when we don't have the CoValue.
   */
  private requestFullContent(id: RawCoID, peer: PeerState | undefined) {
    if (peer) {
      this.trySendToPeer(peer, {
        action: "known",
        isCorrection: true,
        id,
        header: false,
        sessions: {},
      });
    } else {
      // The wrong assumption has been made by storage or import, we don't have a recovery mechanism
      // Should never happen
      logger.error("Received new content with no header on a missing CoValue", {
        id,
      });
    }
  }

  handleKnownState(msg: KnownStateMessage, peer: PeerState) {
    const coValue = this.local.getCoValue(msg.id);

    peer.combineWith(msg.id, knownStateFrom(msg));

    // The header is a boolean value that tells us if the other peer has information about the header.
    // If it's false at this point it means that the coValue is unavailable on the other peer.
    const availableOnPeer = peer.getOptimisticKnownState(msg.id)?.header;

    if (!availableOnPeer) {
      coValue.markNotFoundInPeer(peer.id);
    }

    if (coValue.isAvailable()) {
      this.sendNewContent(msg.id, peer);
    } else if (coValue.isKnownStateAvailable()) {
      // Validate if content is missing before loading it from storage
      if (!this.syncState.isSynced(peer, msg.id)) {
        if (peer.pendingContent) {
          // (DFP) Owed, not mounted: the transport reads it off disk when it has room. Mounting it
          // here remounted a whole block for every intermediate `known` of a slow peer.
          peer.pendingContent.add(msg.id);
        } else {
          this.local.loadCoValueCore(msg.id).then(() => {
            this.sendNewContent(msg.id, peer);
          });
        }
      }
    }

    peer.trackLoadRequestComplete(coValue, "known");
    this.maybeMarkCoValueAsReconciled(peer, msg.id);
  }

  handleReconcile(msg: ReconcileMessage, peer: PeerState): void {
    let remaining = msg.values.length;
    if (remaining === 0) {
      this.trySendToPeer(peer, { action: "reconcile-ack", id: msg.id });
      return;
    }

    const pending = new Set<RawCoID>();
    const processEntryDone = () => {
      remaining -= 1;

      if (remaining !== 0) {
        return;
      }

      if (pending.size === 0) {
        this.trySendToPeer(peer, { action: "reconcile-ack", id: msg.id });
        return;
      }

      this.ongoingStorageReconciliationTracker.trackBatch(
        peer.id,
        msg.id,
        pending,
      );
    };

    for (const [coValueId, clientSessionsHash] of msg.values) {
      // Avoid creating a new coValue object if it's not already in memory
      const inMemoryCoValue = this.local.isCoValueInMemory(coValueId)
        ? this.local.getCoValue(coValueId)
        : undefined;
      if (inMemoryCoValue?.isErroredInPeer(peer.id)) {
        processEntryDone();
        continue;
      }

      const maybeSendLoadRequest = (
        knownState: CoValueKnownState | undefined,
      ) => {
        if (!knownState) {
          pending.add(coValueId);
          peer.trackToldKnownState(coValueId);
          this.trySendToPeer(peer, {
            action: "load",
            id: coValueId,
            header: false,
            sessions: {},
          });
        } else {
          const serverSessionsHash = this.hashKnownStateSessions(
            knownState.sessions,
          );
          if (serverSessionsHash !== clientSessionsHash) {
            pending.add(coValueId);
            peer.trackToldKnownState(coValueId);
            this.trySendToPeer(peer, { action: "load", ...knownState });
          }
        }
        processEntryDone();
      };

      if (
        inMemoryCoValue?.isAvailable() ||
        inMemoryCoValue?.loadingState === "onlyKnownState"
      ) {
        maybeSendLoadRequest(inMemoryCoValue.knownState());
      } else {
        this.local.storage
          ? this.local.storage.loadKnownState(coValueId, maybeSendLoadRequest)
          : maybeSendLoadRequest(undefined);
      }
    }
  }

  handleReconcileAck(msg: ReconcileAckMessage, peer: PeerState): void {
    const nextOffset = this.reconciliationAckTracker.handleAck(msg.id, peer.id);
    if (nextOffset !== undefined) {
      this.local.storage?.renewStorageReconciliationLock(
        this.local.currentSessionID,
        this.storageReconciliationTurnId(peer.id),
        nextOffset,
      );
    }
  }

  private hashKnownStateSessions(sessions: KnownStateSessions): string {
    return this.local.crypto.shortHash(sessions);
  }

  recordTransactionsSize(newTransactions: Transaction[], source: string) {
    for (const tx of newTransactions) {
      const size = getTransactionSize(tx);

      this.transactionsSizeHistogram.record(size, {
        source,
      });
    }
  }

  handleNewContent(
    msg: NewContentMessage,
    from: PeerState | "storage" | "import",
  ) {
    const coValue = this.local.getCoValue(msg.id);
    const peer = from === "storage" || from === "import" ? undefined : from;

    const sourceRole =
      from === "storage"
        ? "storage"
        : from === "import"
          ? "import"
          : peer?.role;

    // TODO: We can't handle client-to-client streaming until we
    // handle the streaming state reset on disconnection
    if (peer?.role === "client" && msg.expectContentUntil) {
      msg = {
        ...msg,
        expectContentUntil: undefined,
      };
    }

    peer?.trackLoadRequestUpdate(coValue);

    if (peer && coValue.alreadyHasContent(msg)) {
      this.acknowledgeDuplicate(msg, coValue, peer);
      return;
    }

    coValue.addDependenciesFromContentMessage(msg);

    // If some of the dependencies are missing, we wait for them to be available
    // before handling the new content
    // This must happen even if the dependencies are not related to this content
    // but the content we've got before
    if (!this.skipVerify && coValue.hasMissingDependencies()) {
      coValue.addNewContentToQueue(msg, from);

      for (const dependency of coValue.missingDependencies) {
        const dependencyCoValue = this.local.getCoValue(dependency);
        if (!dependencyCoValue.hasVerifiedContent()) {
          const peers = this.getServerPeers(dependency);

          // If the peer that sent the new content is a client, we can assume that they are in possession of the dependency
          // (DFP) A partial archive too, and it is not among the servers above.
          if (peer?.role === "client" || (peer && isPartialArchive(peer))) {
            peers.push(peer);
          }

          // Use immediate mode to bypass the concurrency limit for dependencies
          // We do this to avoid that the dependency load is blocked
          // by the pending dependendant load
          // Also these should be done with the highest priority, because we need to
          // unblock the coValue wait
          dependencyCoValue.load(peers, "immediate");
        }
      }

      return;
    }

    if (from === "storage" && msg.expectContentUntil) {
      coValue.expectContentFromStorage(msg.expectContentUntil);
    }

    /**
     * Check if we have the CoValue in memory
     */
    if (!coValue.hasVerifiedContent()) {
      /**
       * The peer/import has assumed we already have the CoValue
       */
      if (!msg.header) {
        // Content from storage without header - this can happen if:
        // 1. Storage is streaming a large CoValue in chunks
        // 2. Server is under heavy load, so a chunk isn't processed for a long time
        // 3. GC cleanup unmounts the CoValue while streaming is in progress
        // 4. The chunk is finally processed, but the CoValue is no longer available
        // TODO: Fix this by either not unmounting CoValues with active streaming,
        // or by cleaning up the streaming queue on unmount
        if (from === "storage") {
          logger.warn(
            "Received content from storage without header - CoValue may have been garbage collected mid-stream",
            {
              id: msg.id,
              from,
            },
          );
          return;
        }

        // Try to load from storage - the CoValue might have been garbage collected from memory
        coValue.mountFromStorage((found) => {
          if (found) {
            // CoValue was in storage, process the new content
            this.handleNewContent(msg, from);
          } else {
            // CoValue not in storage, ask peer for full content
            this.requestFullContent(msg.id, peer);
          }
        });
        return;
      }

      const previousState = coValue.loadingState;

      /**
       * We are getting the full CoValue, so we can instantiate it
       */
      const success = coValue.provideHeader(
        msg.header,
        msg.expectContentUntil,
        this.skipVerify,
      );

      if (!success) {
        logger.error("Failed to provide header", {
          id: msg.id,
          header: msg.header,
        });
        return;
      }

      coValue.markFoundInPeer(peer?.id ?? "storage", previousState);
      peer?.updateHeader(msg.id, true);

      if (msg.expectContentUntil) {
        peer?.combineWith(msg.id, {
          id: msg.id,
          header: true,
          sessions: msg.expectContentUntil,
        });
      }
    } else if (msg.expectContentUntil) {
      coValue.verified.setStreamingKnownState(msg.expectContentUntil);
    }

    if (peer && msg.expectContentUntil) {
      // (DFP) Who promised it: if that connection ends unpaid, the promise has to go.
      peer.promisedContent.add(msg.id);
    }

    // At this point the CoValue must be in memory, if not we have a bug
    if (!coValue.hasVerifiedContent()) {
      throw new Error(
        "Unreachable: CoValue should always have a verified state at this point",
      );
    }

    let invalidStateAssumed = false;

    const validNewContent: NewContentMessage = {
      action: "content",
      id: msg.id,
      priority: msg.priority,
      header: msg.header,
      new: {},
    };

    let wasAlreadyDeleted = coValue.isDeleted;

    const knownState = coValue.knownState();

    /**
     * The coValue is in memory, load the transactions from the content message
     */
    for (const [
      sessionID,
      newContentForSession,
    ] of getSessionEntriesFromContentMessage(msg)) {
      if (wasAlreadyDeleted && !isDeleteSessionID(sessionID)) {
        continue;
      }

      const newTransactions = getNewTransactionsFromContentMessage(
        newContentForSession,
        knownState,
        sessionID,
      );

      if (newTransactions === undefined) {
        invalidStateAssumed = true;
        continue;
      }

      if (newTransactions.length === 0) {
        continue;
      }

      // TODO: Handle invalid signatures in the middle of streaming
      // This could cause a situation where we are unable to load a chunk, and ask for a correction for all the subsequent chunks
      const error = coValue.tryAddTransactions(
        sessionID,
        newTransactions,
        newContentForSession.lastSignature,
        this.skipVerify,
      );

      if (error) {
        if (peer) {
          logger.error("Failed to add transactions", {
            peerId: peer.id,
            peerRole: peer.role,
            id: msg.id,
            errorType: error.type,
            err: error.error,
            sessionID,
            msgKnownState: knownStateFromContent(msg).sessions,
            msgSummary: getContenDebugInfo(msg),
            knownState: coValue.knownState().sessions,
          });
          // TODO Mark only the session as errored, not the whole coValue
          coValue.markErrored(peer.id, error);
        } else {
          logger.error("Failed to add transactions from storage", {
            id: msg.id,
            err: error.error,
            sessionID,
            errorType: error.type,
          });

          if (from === "storage") {
            coValue.stopExpectingContentFromStorage();
          }
        }
        continue;
      }

      if (sourceRole && sourceRole !== "import") {
        this.recordTransactionsSize(newTransactions, sourceRole);
      }

      // We reset the new content for the deleted coValue
      // because we want to store only the delete session/transaction
      if (!wasAlreadyDeleted && coValue.isDeleted) {
        wasAlreadyDeleted = true;
        validNewContent.new = {};
      }

      // The new content for this session has been verified, so we can store it
      validNewContent.new[sessionID] = newContentForSession;
    }

    if (peer) {
      if (coValue.isDeleted) {
        // In case of deleted coValues, we combine the known state with the content message
        // to avoid that clients that don't support deleted coValues try to sync their own content indefinitely
        peer.combineWith(msg.id, knownStateFromContent(msg));
      } else {
        peer.combineWith(msg.id, knownStateFromContent(validNewContent));
      }
    }

    /**
     * Mid-remount this core only reflects the chunks read so far, so storage may still fill the gap
     */
    const heldForStorage =
      invalidStateAssumed &&
      peer !== undefined &&
      coValue.isWaitingForStorage();

    /**
     * Check if we lack some transactions to be able to load the new content
     */
    if (heldForStorage) {
      coValue.holdContentUntilStorageDelivers(msg, peer);
    } else if (invalidStateAssumed) {
      if (peer) {
        this.trySendToPeer(peer, {
          action: "known",
          isCorrection: true,
          ...coValue.knownState(),
        });
        peer.trackToldKnownState(msg.id);
      } else {
        logger.error(
          "Invalid state assumed when handling new content from storage",
          {
            id: msg.id,
            content: getContenDebugInfo(msg),
            knownState: coValue.knownState(),
          },
        );

        if (from === "storage") {
          coValue.stopExpectingContentFromStorage();
        }
      }
    } else if (peer) {
      /**
       * We are sending a known state message to the peer to acknowledge the
       * receipt of the new content.
       *
       * This way the sender knows that the content has been received and applied
       * and can update their peer's knownState accordingly.
       */
      if (coValue.isDeleted) {
        // This way we make the peer believe that we've ingested all the content, even though we skipped it because the coValue is deleted
        this.trySendToPeer(
          peer,
          coValue.stopSyncingKnownStateMessage(peer.getKnownState(msg.id)),
        );
      } else {
        this.trySendToPeer(peer, {
          action: "known",
          ...coValue.knownState(),
        });
      }
      peer.trackToldKnownState(msg.id);
    }

    /**
     * Store the content and propagate it to the server peers and the subscribed client peers
     */
    const hasNewContent =
      validNewContent.header || Object.keys(validNewContent.new).length > 0;

    if (from !== "storage" && hasNewContent) {
      this.storeContent(validNewContent);
      if (from === "import") {
        this.trackSyncState(coValue.id);
      }
    }

    // What verified is stored above. The answer and the rest wait for this piece's second pass.
    if (heldForStorage) {
      return;
    }

    peer?.trackLoadRequestComplete(coValue, "content");
    if (peer && !coValue.isStreaming()) {
      this.maybeMarkCoValueAsReconciled(peer, msg.id);
    }

    for (const peer of this.getPeers(coValue.id)) {
      /**
       * We sync the content against the source peer if it is a client or server peers
       * to upload any content that is available on the current node and not on the source peer.
       */
      if (peer.closed || coValue.isErroredInPeer(peer.id)) {
        peer.emitCoValueChange(coValue.id);
        continue;
      }

      // We directly forward the new content to peers that have an active subscription
      if (peer.isCoValueSubscribedToPeer(coValue.id)) {
        this.sendNewContent(coValue.id, peer);
      } else if (
        // (DFP) A partial-sharing peer, partial archives included, is asked about what it is
        // shared, as a server is: what this node mounted off disk may be behind it (see
        // `Peer.serves`).
        peer.serves ? !refuses(peer, coValue, "offer") : peer.role === "server"
      ) {
        peer.sendLoadRequest(coValue, "low-priority");
      }
    }
  }

  /**
   * A peer sent what this node already has, so all it needs is to hear that. The rest of
   * `handleNewContent` would mount a CoValue that may have just been released, to learn nothing.
   */
  private acknowledgeDuplicate(
    msg: NewContentMessage,
    coValue: CoValueCore,
    peer: PeerState,
  ) {
    peer.combineWith(msg.id, knownStateFromContent(msg));
    this.trySendToPeer(peer, {
      action: "known",
      ...coValue.knownStateWithStorage(),
    });
    peer.trackToldKnownState(msg.id);
    // As `known` and not `content`: mid-remount the core is streaming, and that gate waits for a
    // next piece of this peer's that may not come. The peer has been answered.
    peer.trackLoadRequestComplete(coValue, "known");
    this.maybeMarkCoValueAsReconciled(peer, msg.id);
  }

  /**
   * `acknowledgeDuplicate` counts what storage announced, and a peer told that will not send it
   * again. Storage has just broken that promise, so every peer following this CoValue hears the
   * truth.
   */
  correctPeersAfterFailedRead(coValue: CoValueCore) {
    for (const peer of this.getPeers(coValue.id)) {
      if (peer.isCoValueSubscribedToPeer(coValue.id)) {
        this.trySendToPeer(peer, {
          action: "known",
          isCorrection: true,
          ...coValue.knownState(),
        });
        peer.trackToldKnownState(coValue.id);
      }
    }
  }

  handleCorrection(msg: KnownStateMessage, peer: PeerState) {
    peer.setKnownState(msg.id, knownStateFrom(msg));

    return this.sendNewContent(msg.id, peer);
  }

  private maybeMarkCoValueAsReconciled(peer: PeerState, coValueId: RawCoID) {
    const completedBatchIds =
      this.ongoingStorageReconciliationTracker.markItemComplete(
        peer.id,
        coValueId,
      );
    for (const batchId of completedBatchIds) {
      this.trySendToPeer(peer, {
        action: "reconcile-ack",
        id: batchId,
      });
    }
  }

  private syncQueue = new LocalTransactionsSyncQueue((content) =>
    this.syncContent(content),
  );
  syncLocalTransaction = this.syncQueue.syncTransaction;
  trackDirtyCoValues = this.syncQueue.trackDirtyCoValues;

  /**
   * Tracks locally-created content that has been handed to async storage but
   * is not yet durably stored. If such content is also sent to a peer and the
   * process crashes before the write completes, local storage ends up behind
   * what the server received for this session — reusing the session after
   * restart would then fork its hash chain. The listener lets the platform
   * layer mark the session as unsafe to reuse while that window is open.
   *
   * With synchronous storage the store completes inline, the counter is back
   * to 0 before any send, and the listener never fires.
   *
   * Exceptions thrown by the listener are caught and logged so they can't
   * disrupt the sync/store flow.
   */
  onLocalStoreDurabilityChange?: LocalStoreDurabilityListener;
  private pendingLocalStores = 0;
  private localStoreDurabilityWindowOpen = false;

  private emitLocalStoreDurabilityChange(hasPending: boolean) {
    try {
      this.onLocalStoreDurabilityChange?.(
        hasPending,
        this.local.currentSessionID,
      );
    } catch (err) {
      logger.error("Error in onLocalStoreDurabilityChange listener", { err });
    }
  }

  /**
   * (DFP) A transaction is in memory a microtask before `syncContent` hands it to storage and counts
   * it, and a transport that pulls in between takes it along. So what still waits in `syncQueue` is
   * pending too: its store is on its way, and the `done` of that store closes the window. Without
   * storage nothing would close it, and there is nothing to fall behind.
   */
  private get hasPendingLocalStores() {
    return (
      this.pendingLocalStores > 0 ||
      (this.local.storage !== undefined &&
        this.syncQueue.hasUnsyncedTransactions)
    );
  }

  private handleLocalStoreDone = () => {
    this.pendingLocalStores--;

    if (!this.hasPendingLocalStores && this.localStoreDurabilityWindowOpen) {
      this.localStoreDurabilityWindowOpen = false;
      this.emitLocalStoreDurabilityChange(false);
    }
  };

  /**
   * Called right before content leaves the node, with what it carries already taken from memory.
   * (DFP) From two places: `trySendToPeer`, for what is pushed, and `PeerPendingContent.next`, for
   * what a transport pulls.
   */
  openLocalStoreDurabilityWindow() {
    if (this.hasPendingLocalStores && !this.localStoreDurabilityWindowOpen) {
      this.localStoreDurabilityWindowOpen = true;
      this.emitLocalStoreDurabilityChange(true);
    }
  }

  syncContent(content: NewContentMessage) {
    const coValue = this.local.getCoValue(content.id);

    if (this.local.storage) {
      // A per-message done callback is used instead of storage.waitForSync
      // because waitForSync resolves on known-state coverage (which can also
      // happen on deletion/erasure) and allocates a promise + subscription per
      // wait — done fires only on a durable write of exactly this content.
      this.pendingLocalStores++;
      this.storeContent(content, this.handleLocalStoreDone);
    }

    this.trackSyncState(coValue.id);

    const contentKnownState = knownStateFromContent(content);

    for (const peer of this.getPeers(coValue.id)) {
      // Only subscribed CoValues are synced to clients
      if (
        peer.role === "client" &&
        !peer.isCoValueSubscribedToPeer(coValue.id)
      ) {
        continue;
      }

      // (DFP) A `load` it was refused still subscribes it, and an answer can change after the
      // load: sharing ends, and the subscription the protocol cannot undo stays. A write reaches
      // a peer that follows the CoValue as an answer, and one that does not as an offer.
      const intent = peer.isCoValueSubscribedToPeer(coValue.id)
        ? "answer"
        : "offer";
      if (refuses(peer, coValue, intent)) {
        continue;
      }

      if (peer.closed || coValue.isErroredInPeer(peer.id)) {
        peer.emitCoValueChange(content.id);
        continue;
      }

      if (peer.pendingContent) {
        // (DFP) Owed, not sent: ten writes before the transport has room go out as one difference.
        peer.pendingContent.add(coValue.id, content.priority);
      } else {
        // We assume that the peer already knows anything before this content
        // Any eventual reconciliation will be handled through the known state messages exchange
        this.trySendToPeer(peer, content);
        peer.combineOptimisticWith(coValue.id, contentKnownState);
      }
      peer.trackToldKnownState(coValue.id);
    }
  }

  private trackSyncState(coValueId: RawCoID): void {
    const peers = this.getPersistentServerPeers(coValueId);

    const isSyncRequired = this.local.syncWhen !== "never";
    if (isSyncRequired && peers.length === 0) {
      this.unsyncedTracker.add(coValueId);

      // Mark CoValue as synced once a persistent server peer is added and
      // the CoValue is synced
      const unsubscribe = this.syncState.subscribeToCoValueUpdates(
        coValueId,
        (peer, _knownState, syncState) => {
          if (isPersistentServerPeer(peer) && syncState.uploaded) {
            this.unsyncedTracker.remove(coValueId);
            unsubscribe();
          }
        },
      );
      return;
    }

    for (const peer of peers) {
      if (this.syncState.isSynced(peer, coValueId)) {
        continue;
      }
      const alreadyTracked = this.unsyncedTracker.add(coValueId, peer.id);
      if (alreadyTracked) {
        continue;
      }

      const unsubscribe = this.syncState.subscribeToPeerUpdates(
        peer.id,
        coValueId,
        (_knownState, syncState) => {
          if (syncState.uploaded) {
            this.unsyncedTracker.remove(coValueId, peer.id);
            unsubscribe();
          }
        },
      );
    }
  }

  private storeContent(content: NewContentMessage, onStored?: () => void) {
    const storage = this.local.storage;

    if (!storage) return;

    const value = this.local.getCoValue(content.id);

    if (value.isDeleted) {
      // This doesn't persist the delete flag, it only signals the storage
      // API that the delete transaction is valid
      storage.markDeleteAsValid(value.id);
    }

    // Try to store the content as-is for performance
    // In case that some transactions are missing, a correction will be requested, but it's an edge case
    storage.store(
      content,
      (correction) => {
        if (!value.verified) {
          logger.error(
            "Correction requested for a CoValue with no verified content",
            {
              id: content.id,
              content: getContenDebugInfo(content),
              correction,
              state: value.loadingState,
            },
          );
          return undefined;
        }

        return value.newContentSince(correction);
      },
      onStored,
    );
  }

  /**
   * Returns true if the local CoValue changes have been synced to all persistent server peers.
   *
   * Used during garbage collection to determine if the coValue is pending sync.
   */
  isSyncedToServerPeers(id: RawCoID): boolean {
    // If there are currently no server peers, go ahead with GC.
    // The CoValue will be reloaded into memory and synced when a peer is added.
    return this.getPersistentServerPeers(id).every((peer) =>
      this.syncState.isSynced(peer, id),
    );
  }

  /**
   * (DFP) Whether `id` can leave memory with nothing lost or held up. Used by
   * `LocalNode.internalUnmountCoValue`.
   *
   * With a storage, the condition is the disk: what is in memory is stored. Whoever needs `id` next
   * looks there first, and a write that has not landed gives an answer that nothing corrects later:
   * no CoValue, and what depends on it waits in memory without being stored; or its header alone,
   * and it is mounted empty. That holds whoever else has it, and a node with no persistent peer
   * passes for one whose peers all do (`isSyncedToServerPeers`).
   * A disk that is ahead is fine: whoever kept `id` from before it was last unmounted writes past
   * the one in memory.
   *
   * Upstream also waits until every persistent server peer has it, so a slow peer kept a CoValue
   * mounted for as long as it took to receive it. A peer that pulls its content (`pendingContent`)
   * does not need it mounted: what it is owed is computed when its transport has room, off disk if
   * need be. A peer that is pushed to (no `pullContent`) still keeps it in memory until it has it.
   */
  canLeaveMemory(id: RawCoID): boolean {
    const isOwedByPush = this.getPersistentServerPeers(id).some(
      (peer) => !peer.pendingContent && !this.syncState.isSynced(peer, id),
    );
    if (isOwedByPush) return false;

    const storage = this.local.storage;
    if (!storage) return this.isSyncedToServerPeers(id);
    const inMemory = this.local.getCoValue(id).knownState();
    const stored = storage.getKnownState(id);
    return (
      (stored.header || !inMemory.header) &&
      isKnownStateSubsetOf(inMemory.sessions, stored.sessions)
    );
  }

  waitForSyncWithPeer(peerId: PeerID, id: RawCoID, timeout: number) {
    const peerState = this.peers[peerId];

    // The peer has been closed and is not persistent, so it isn't possible to sync
    if (!peerState) {
      return;
    }

    // (DFP) What `serves` turns down is never sent to a partial-sharing peer (`syncContent`, with
    // the same intent), so it will never upload it: waiting would only run out the timeout. A
    // partial archive, being a `server`, would otherwise be waited for on everything private.
    const subscribed = peerState.isCoValueSubscribedToPeer(id);
    if (
      refuses(
        peerState,
        this.local.getCoValue(id),
        subscribed ? "answer" : "offer",
      )
    ) {
      return;
    }

    if (subscribed) {
      const isAlreadySynced = this.syncState.isSynced(peerState, id);

      if (isAlreadySynced) {
        return;
      }
    } else if (peerState.role === "client") {
      // The client isn't subscribed to the coValue, so we won't sync it
      return;
    }

    return new Promise((resolve, reject) => {
      const unsubscribe = this.syncState.subscribeToPeerUpdates(
        peerId,
        id,
        (_knownState, syncState) => {
          if (syncState.uploaded) {
            resolve(true);
            unsubscribe?.();
            clearTimeout(timeoutId);
          }
        },
      );

      const timeoutId = setTimeout(() => {
        const coValue = this.local.getCoValue(id);
        const erroredInPeer = coValue.getErroredInPeerError(peerId);
        const knownState = coValue.knownState().sessions;
        const peerKnownState = peerState.getKnownState(id)?.sessions ?? {};
        let errorMessage = `Timeout on waiting for sync with peer ${peerId} for coValue ${id}:
  Known state: ${JSON.stringify(knownState)}
  Peer state: ${JSON.stringify(peerKnownState)}
`;

        if (erroredInPeer) {
          errorMessage += `\nMarked as errored: "${erroredInPeer}"`;
        }

        reject(new Error(errorMessage));
        unsubscribe?.();
      }, timeout);
    });
  }

  /**
   * (DFP) Set once by `gracefulShutdown()`, and never unset: a node shut down writes nothing more
   * to its storage. Not the storage's own `closed`: a closed storage can be handed to a new node
   * and go on reading, so what it holds can still grow.
   */
  private shutDown = false;

  /**
   * (DFP) On a node that has shut down this REJECTS: nothing it writes reaches its storage any
   * more, so the wait would never be settled. A wait asked before is settled by the storage's
   * close (`StorageKnownState.close()`).
   */
  waitForStorageSync(id: RawCoID) {
    if (this.shutDown && this.local.storage) {
      return Promise.reject(new StorageClosedError(id));
    }

    return this.local.storage?.waitForSync(id, this.local.getCoValue(id));
  }

  waitForSync(id: RawCoID, timeout = 60_000) {
    const peers = this.getPeers(id);

    return Promise.all(
      peers
        .map((peer) => this.waitForSyncWithPeer(peer.id, id, timeout))
        .concat(this.waitForStorageSync(id)),
    );
  }

  waitForAllCoValuesSync(timeout = 60_000) {
    const coValues = this.local.allCoValues();
    const validCoValues = Array.from(coValues).filter(
      (coValue) =>
        coValue.loadingState === "available" ||
        coValue.loadingState === "loading",
    );

    return Promise.all(
      validCoValues.map((coValue) => this.waitForSync(coValue.id, timeout)),
    );
  }

  setStorage(storage: StorageAPI) {
    this.unsyncedTracker.setStorage(storage);

    const storageStreamingQueue = this.getStorageStreamingQueue();
    if (storageStreamingQueue) {
      storageStreamingQueue.setListener(() => {
        this.processQueues();
      });
    }
  }

  removeStorage() {
    this.unsyncedTracker.removeStorage();
  }

  /**
   * Closes all the peer connections and ensures the list of unsynced coValues is persisted to storage.
   * @returns Promise of the current pending store operation, if any.
   */
  gracefulShutdown(): Promise<void> | undefined {
    this.shutDown = true;

    for (const peer of Object.values(this.peers)) {
      peer.gracefulShutdown();
    }
    return this.unsyncedTracker.forcePersist();
  }
}

/**
 * Returns a ServerPeerSelector that implements the Highest Weighted Random (HWR) algorithm.
 *
 * The HWR algorithm deterministically selects the top `n` peers for a given CoValue ID by assigning
 * each peer a "weight" based on the MD5 hash of the concatenation of the CoValue ID and the peer's ID.
 * The first 4 bytes of the hash are interpreted as a 32-bit unsigned integer, which serves as the peer's weight.
 * Peers are then sorted in descending order of weight, and the top `n` are selected.
 */
export function hwrServerPeerSelector(n: number): ServerPeerSelector {
  if (n === 0) {
    throw new Error("n must be greater than 0");
  }

  const enc = new TextEncoder();

  // Take the md5 hash of the peer ID and CoValue ID and convert the first 4 bytes to a 32-bit unsigned integer
  const getWeight = (id: RawCoID, peer: PeerState): number => {
    const hash = md5(enc.encode(id + peer.id));
    return (
      ((hash[0]! << 24) | (hash[1]! << 16) | (hash[2]! << 8) | hash[3]!) >>> 0
    );
  };

  return (id, serverPeers) => {
    if (serverPeers.length <= n) {
      return serverPeers;
    }

    const weightedPeers = serverPeers.map((peer) => {
      return {
        peer,
        weight: getWeight(id, peer),
      };
    });

    return weightedPeers
      .sort((a, b) => b.weight - a.weight)
      .slice(0, n)
      .map((wp) => wp.peer);
  };
}

let waitForNextTick = () =>
  new Promise<void>((resolve) => queueMicrotask(resolve));

if (typeof setImmediate === "function") {
  waitForNextTick = () => new Promise<void>((resolve) => setImmediate(resolve));
}
