/**
 * (DFP) Erasing from this node's disk, and from nobody else's, what it only reads through some
 * groups: what an account does when it forgets a group it was in.
 *
 * cojson has no local erase: `deleteCoValue` is a delete for everyone, and only for admins. This
 * one writes no transaction and tells no peer. Nothing marks the CoValue as deleted, so a peer that
 * sends it again stores it again.
 *
 * WHAT HANGS FROM A GROUP is found by sweeping the disk, because cojson only keeps the upward edge:
 * a CoValue's header names its group, and a group's `parent_<id>` keys name the groups it extends.
 * Nothing in a parent names its children. So every header is read (no content), and every group's
 * content, without mounting it: that says what each group NAMES. Only the groups that name one of
 * the forgotten, directly or through others, are then mounted to read what they extend NOW, from
 * storage and never from peers.
 */
import { getDependedOnCoValuesFromRawData } from "./coValueCore/utils.js";
import type { CoValueHeader } from "./coValueCore/verifiedState.js";
import type { RawCoID, SessionID } from "./ids.js";
import { type CoValueKnownState, emptyKnownState } from "./knownState.js";
import type { LocalNode } from "./localNode.js";
import { expectGroup } from "./typeUtils/expectGroup.js";

const PARENT_PREFIX = "parent_";

/**
 * How many groups are read at once. IndexedDB serves one queue, and a page that has just opened
 * waits in it too: asking for 23,000 groups in one go kept everything else from being read for a
 * minute, the next page's `open` included.
 */
const READ_BATCH = 50;

async function inBatches<T>(
  items: Iterable<T>,
  run: (item: T) => Promise<unknown>,
): Promise<void> {
  const all = [...items];
  for (let i = 0; i < all.length; i += READ_BATCH) {
    await Promise.all(all.slice(i, i + READ_BATCH).map(run));
  }
}

function storedHeaders(
  node: LocalNode,
): Promise<{ id: RawCoID; header: CoValueHeader }[]> {
  const storage = node.storage;
  if (!storage) return Promise.resolve([]);
  return new Promise((resolve) => storage.getStoredHeaders(resolve));
}

/**
 * Every CoValue that the group `id` depends on, read from storage without mounting it.
 *
 * ⚠ IT IS WHAT THE GROUP HAS EVER NAMED, not what it extends now. A `parent_<id>` that was later
 * revoked stays in the history, and cojson asks for it: without it the group is not mounted, or it
 * is and what others wrote through that parent is held back (`LackedParents`).
 */
async function storedGroupNeeds(
  node: LocalNode,
  id: RawCoID,
  header: CoValueHeader,
): Promise<Set<RawCoID>> {
  const needs = new Set<RawCoID>();
  let since: CoValueKnownState = emptyKnownState(id);
  for (;;) {
    const piece = await node.storage?.readNextPieceSince(id, since);
    if (!piece) return needs;
    const entries = Object.entries(piece.new) as [
      SessionID,
      (typeof piece.new)[SessionID],
    ][];
    for (const need of getDependedOnCoValuesFromRawData(
      id,
      header,
      entries.map(([session]) => session),
      entries.map(([, { newTransactions }]) => newTransactions),
    )) {
      needs.add(need);
    }
    if (!piece.expectContentUntil) return needs;
    since = { ...since, header: true, sessions: { ...since.sessions } };
    for (const [session, { after, newTransactions }] of entries) {
      since.sessions[session] = after + newTransactions.length;
    }
  }
}

/** Loads `id` from this node's storage only: it never asks a peer. */
function loadFromStorageOnly(node: LocalNode, id: RawCoID): Promise<boolean> {
  const core = node.getCoValue(id);
  if (core.isAvailable()) return Promise.resolve(true);
  return new Promise((resolve) => core.loadFromStorage(resolve));
}

/** The groups `group` extends now, and its role for `accountID`, read from its own keys. */
function groupEdges(
  node: LocalNode,
  id: RawCoID,
  accountID: string,
): { parents: RawCoID[]; member: boolean } {
  const core = node.getCoValue(id);
  if (!core.isAvailable()) return { parents: [], member: false };
  const group = expectGroup(core.getCurrentContent());
  const parents: RawCoID[] = [];
  for (const key of group.keys()) {
    if (!key.startsWith(PARENT_PREFIX)) continue;
    const role = group.get(key);
    if (role && role !== "revoked") {
      parents.push(key.slice(PARENT_PREFIX.length) as RawCoID);
    }
  }
  const role = group.get(accountID as never);
  return {
    parents,
    member: typeof role === "string" && role !== "revoked",
  };
}

/**
 * Erases from this node's storage and memory every CoValue it reads only through `groupIds`: the
 * groups themselves, and whatever hangs from them through the chain of groups that extend them.
 * Returns what it erased.
 *
 * WHAT STAYS:
 * - What also reaches, through its groups, a ROOT group (one that extends nothing) other than
 *   `groupIds` in which this account is a direct member, or this account itself. That is its own
 *   data, and what reaches it through another group it is still in.
 * - Every group that a group staying extends OR ONCE EXTENDED, even if it hangs from `groupIds`:
 *   without one of those the group may not open, or not whole. So one of `groupIds` stays
 *   on disk while a folder that was ever shared with it does; what is owned by it goes all the
 *   same. Until 2026-12-11 only the current parents counted: a folder shared, unshared, and its
 *   group forgotten could not be opened again.
 * - A group that names something that is not on this disk, and what hangs from it: cojson may not
 *   mount it, and then what it extends now cannot be told.
 * - Accounts, and what hangs from nothing in `groupIds`.
 *
 * ⚠ BEING A DIRECT MEMBER OF A ROOT KEEPS WHAT REACHES IT. A group forgotten earlier while this
 * account was still a member of it (nobody was there to tell it was out) still counts as one it is
 * in: what was shared with both it and one of `groupIds` stays. Pass every such group in
 * `groupIds` to avoid it.
 *
 * ORDER: the deepest first and the groups last, so a run cut short leaves what is near the groups,
 * and running it again finishes the job.
 */
export async function eraseLocallyHangingFrom(
  node: LocalNode,
  groupIds: RawCoID[],
): Promise<RawCoID[]> {
  const forgotten = new Set(groupIds);
  const me = node.getCurrentAccountOrAgentID();
  const headers = await storedHeaders(node);

  const stored = new Set(headers.map(({ id }) => id));
  const ownerOf = new Map<RawCoID, RawCoID>();
  const groups = new Set<RawCoID>();
  const groupHeaders: [RawCoID, CoValueHeader][] = [];
  for (const { id, header } of headers) {
    if (header.ruleset.type === "ownedByGroup") {
      ownerOf.set(id, header.ruleset.group);
    } else if (header.ruleset.type === "group") {
      groupHeaders.push([id, header]);
      // Accounts are never erased, and nothing hangs from them through `parent_` keys.
      if (header.meta?.type !== "account") groups.add(id);
    }
  }

  const needsOf = new Map<RawCoID, Set<RawCoID>>();
  await inBatches(groupHeaders, async ([id, header]) => {
    needsOf.set(id, await storedGroupNeeds(node, id, header));
  });

  // What each names, turned around: who has ever named it.
  const namedBy = new Map<RawCoID, RawCoID[]>();
  for (const [id, needs] of needsOf) {
    for (const need of needs) {
      const names = namedBy.get(need);
      if (names) names.push(id);
      else namedBy.set(need, [id]);
    }
  }
  const reach = (
    from: Iterable<RawCoID>,
    next: (id: RawCoID) => Iterable<RawCoID>,
  ) => {
    const seen = new Set(from);
    for (const id of seen) for (const other of next(id)) seen.add(other);
    return seen;
  };
  /** The only groups that can hang from `groupIds`. Any other one stays, and needs none of these. */
  const related = reach(forgotten, (id) => namedBy.get(id) ?? []);

  // Waiting for a group that lacks something may never end: nobody is asked for it.
  const lacking = reach(
    [...namedBy.keys()].filter((id) => !stored.has(id)),
    (id) => namedBy.get(id) ?? [],
  );
  const canMount = (id: RawCoID) =>
    node.getCoValue(id).isAvailable() || (stored.has(id) && !lacking.has(id));

  const parentsOf = new Map<RawCoID, RawCoID[]>();
  const memberOf = new Set<RawCoID>();
  const toMount = [...reach(related, (id) => needsOf.get(id) ?? [])].filter(
    (id) => groups.has(id) && canMount(id),
  );
  await inBatches(toMount, async (id) => {
    if (!(await loadFromStorageOnly(node, id))) return;
    const { parents, member } = groupEdges(node, id, me);
    parentsOf.set(id, parents);
    if (member) memberOf.add(id);
  });

  // Depth below `groupIds`, or undefined if it does not hang from them.
  const depthMemo = new Map<RawCoID, number | undefined>();
  const depthOf = (id: RawCoID): number | undefined => {
    if (forgotten.has(id)) return 0;
    if (depthMemo.has(id)) return depthMemo.get(id);
    depthMemo.set(id, undefined); // cycle guard
    let best: number | undefined;
    for (const parent of parentsOf.get(id) ?? []) {
      const d = depthOf(parent);
      if (d !== undefined && (best === undefined || d + 1 < best)) best = d + 1;
    }
    depthMemo.set(id, best);
    return best;
  };

  const keptMemo = new Map<RawCoID, boolean>();
  const isKept = (id: RawCoID): boolean => {
    if (forgotten.has(id)) return false;
    if (id === me) return true;
    if (keptMemo.has(id)) return keptMemo.get(id)!;
    keptMemo.set(id, false); // cycle guard
    const parents = parentsOf.get(id);
    // A group not on this disk gives no access: cojson reads through a parent only once it has it.
    const kept =
      parents !== undefined &&
      (parents.length === 0 ? memberOf.has(id) : parents.some(isKept));
    keptMemo.set(id, kept);
    return kept;
  };

  const leaves = (id: RawCoID) => depthOf(id) !== undefined && !isKept(id);
  const needed = reach(
    [...related].filter((id) => groups.has(id) && !leaves(id)),
    (id) => needsOf.get(id) ?? [],
  );

  const content: [RawCoID, number][] = [];
  for (const [id, owner] of ownerOf) {
    const depth = depthOf(owner);
    if (depth !== undefined && !isKept(owner)) content.push([id, depth + 1]);
  }
  const groupsOut: [RawCoID, number][] = [];
  for (const id of related) {
    const depth = depthOf(id);
    if (
      groups.has(id) &&
      depth !== undefined &&
      leaves(id) &&
      !needed.has(id)
    ) {
      groupsOut.push([id, depth]);
    }
  }

  const byDepth = (a: [RawCoID, number], b: [RawCoID, number]) => b[1] - a[1];
  const order = [
    ...content.sort(byDepth).map(([id]) => id),
    ...groupsOut.sort(byDepth).map(([id]) => id),
  ];
  for (const id of order) await node.eraseLocally(id);
  return order;
}
