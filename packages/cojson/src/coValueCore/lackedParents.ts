/**
 * (DFP) Which of the parents that a group names, and that this node does not have, it can be opened
 * without.
 *
 * cojson keeps everything a group has ever named as something it depends on, a `parent_<id>` later
 * set to `revoked` included, and does not mount the group until all of it is here. So a group that
 * once extended another, and no longer does, could never be opened again if that other one was
 * gone: not its content, not what hangs from it.
 *
 * WHEN IT CAN DO WITHOUT ONE: the parent is revoked now, and was only ever extended as `reader` or
 * `writer`. Neither role lets anybody write in the group itself, so which of the group's own
 * transactions are valid does not depend on that parent: nobody keeps, gains or loses a role for
 * its absence. With `extend`, `admin` or `manager` it does, and ignoring the parent could ignore
 * that somebody was removed: the group goes on waiting.
 *
 * WHAT IS NOT KNOWN WITHOUT IT is whether who wrote content through that parent could write at that
 * time. That content is not shown (see `VerifiedTransaction.markUnverifiable`), and it is judged
 * again when the parent arrives.
 *
 * This reads raw transactions, before anything is validated: a forged `revoked` only opens the group
 * sooner, with less in it.
 */
import type { RawCoID, SessionID } from "../ids.js";
import { getParentGroupId, isParentGroupReference } from "../ids.js";
import { accountOrAgentIDfromSessionID } from "../typeUtils/accountOrAgentIDfromSessionID.js";
import { safeParseChanges } from "./utils.js";
import type { Transaction } from "./verifiedState.js";

/** The roles of a parent that cannot decide what is valid in the group that extends it. */
export function isContentOnlyParentRole(role: unknown): boolean {
  return role === "reader" || role === "writer" || role === "revoked";
}

export class LackedParents {
  private readonly parents = new Map<
    RawCoID,
    { contentOnly: boolean; revoked: boolean; at: number }
  >();
  /** What the group needs for something else: its members, and who wrote in it. */
  private readonly needed = new Set<string>();

  /** Reads what these transactions of the group say. Reading the same ones twice changes nothing. */
  read(sessions: Iterable<[SessionID, Iterable<Transaction>]>) {
    for (const [sessionID, transactions] of sessions) {
      this.needed.add(accountOrAgentIDfromSessionID(sessionID));

      for (const tx of transactions) {
        if (tx.privacy !== "trusting") continue;

        for (const change of safeParseChanges(tx.changes)) {
          const { key, value } = (change ?? {}) as {
            key?: unknown;
            value?: unknown;
          };
          if (typeof key !== "string") continue;

          if (isParentGroupReference(key)) {
            this.readParent(getParentGroupId(key), value, tx.madeAt);
          } else if (key.startsWith("co_")) {
            this.needed.add(key);
          }
        }
      }
    }
  }

  private readParent(id: RawCoID, role: unknown, madeAt: number) {
    const known = this.parents.get(id);
    const isLatest = !known || madeAt >= known.at;

    this.parents.set(id, {
      contentOnly:
        isContentOnlyParentRole(role) && (known?.contentOnly ?? true),
      revoked: isLatest ? role === "revoked" : known.revoked,
      at: isLatest ? madeAt : known.at,
    });
  }

  canDoWithout(id: RawCoID): boolean {
    const parent = this.parents.get(id);

    return Boolean(
      parent?.contentOnly && parent.revoked && !this.needed.has(id),
    );
  }
}
