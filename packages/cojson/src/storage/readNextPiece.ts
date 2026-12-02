import {
  createContentMessage,
  getTransactionSize,
} from "../coValueContentMessage.js";
import { isDeleteSessionID, type RawCoID, type SessionID } from "../ids.js";
import { type CoValueKnownState, getKnownStateToSend } from "../knownState.js";
import { TRANSACTION_CONFIG } from "../config.js";
import type { NewContentMessage } from "../sync.js";
import { collectNewTxs } from "./syncUtils.js";
import type {
  SignatureAfterRow,
  StoredCoValueRow,
  StoredSessionRow,
  TransactionRow,
} from "./types.js";

type MaybePromise<T> = T | Promise<T>;

/** The reads this needs, from either DB client: the sync one answers at once, the async one later. */
export type PieceReader = {
  getCoValue(id: string): MaybePromise<StoredCoValueRow | undefined>;
  getCoValueSessions(coValueRowId: number): MaybePromise<StoredSessionRow[]>;
  getNewTransactionInSession(
    sessionRowId: number,
    fromIdx: number,
    toIdx: number,
  ): MaybePromise<TransactionRow[]>;
  getSignatures(
    sessionRowId: number,
    firstNewTxIdx: number,
  ): MaybePromise<Pick<SignatureAfterRow, "idx" | "signature">[]>;
};

/**
 * (DFP) The next content message a peer that is at `since` needs, read straight off disk.
 *
 * It is what `newContentSince(since)[0]` gives for a mounted CoValue, for one that is not: a
 * peer owed a CoValue that has left memory is served without mounting it. It reads one piece and
 * no more — each session from where the peer is up to its next stored signature, packed until the
 * piece reaches the recommended size — so whoever calls it again with the peer's new state gets
 * the following one. A CoValue is never held whole.
 *
 * Unlike `StorageAPI.load`, it tells the storage nothing: the CoValue is not recorded as in memory
 * (that record is what `load` uses to skip dependencies the node already has, and a CoValue read
 * for a peer is not in the node), its dependencies are not read, and the storage's known states
 * are left alone.
 *
 * @returns `undefined` when the peer has everything on disk, or the disk does not have the id.
 */
export async function readNextPieceSince(
  db: PieceReader,
  id: RawCoID,
  since: CoValueKnownState | undefined,
): Promise<NewContentMessage | undefined> {
  const row = await db.getCoValue(id);
  if (!row) return undefined;

  const sessions = await db.getCoValueSessions(row.rowID);
  // As `newContentSince`: once deleted, only the delete sessions travel.
  const deleted = sessions.some((s) => isDeleteSessionID(s.sessionID));

  const piece = createContentMessage(row.id, row.header, !since?.header);
  const onDisk: Record<string, number> = {};
  let size = 0;
  let full = false;
  let more = false;

  for (const session of sessions) {
    if (deleted && !isDeleteSessionID(session.sessionID)) continue;
    onDisk[session.sessionID] = session.lastIdx;

    const from = since?.sessions[session.sessionID] ?? 0;
    if (from >= session.lastIdx) continue;
    if (full) {
      more = true;
      continue;
    }

    // A session's content can only stop where a signature is stored: the first one at or after
    // `from`, or the session's last.
    const signatures = [...(await db.getSignatures(session.rowID, from))].sort(
      (a, b) => a.idx - b.idx,
    );
    const stop = signatures[0] ?? {
      idx: session.lastIdx - 1,
      signature: session.lastSignature,
    };
    const txs = await db.getNewTransactionInSession(
      session.rowID,
      from,
      stop.idx,
    );

    collectNewTxs({
      newTxsInSession: txs,
      contentMessage: piece,
      sessionRow: session,
      firstNewTxIdx: from,
      signature: stop.signature,
    });

    if (stop.idx + 1 < session.lastIdx) more = true;
    for (const tx of txs) size += getTransactionSize(tx.tx);
    if (size >= TRANSACTION_CONFIG.MAX_RECOMMENDED_TX_SIZE) full = true;
  }

  if (!piece.header && Object.keys(piece.new).length === 0) return undefined;

  if (more) {
    // The same promise `newContentSince` makes on a first piece that has others behind it: the
    // receiver keeps the CoValue as streaming until these counters arrive.
    piece.expectContentUntil = getKnownStateToSend(
      onDisk,
      since?.sessions ?? {},
    ) as Record<SessionID, number>;
  }

  return piece;
}
