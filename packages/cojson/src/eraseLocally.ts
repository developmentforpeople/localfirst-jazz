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
 * Nothing in a parent names its children. So every header is read (no content), and every group is
 * loaded from storage (never from peers) to read its parents.
 */
import type { CoValueHeader } from "./coValueCore/verifiedState.js";
import type { RawCoID } from "./ids.js";
import type { LocalNode } from "./localNode.js";
import { expectGroup } from "./typeUtils/expectGroup.js";

const PARENT_PREFIX = "parent_";

function storedHeaders(
  node: LocalNode,
): Promise<{ id: RawCoID; header: CoValueHeader }[]> {
  const storage = node.storage;
  if (!storage) return Promise.resolve([]);
  return new Promise((resolve) => storage.getStoredHeaders(resolve));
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
 * - Every group that something staying extends, even if it hangs from `groupIds`: cojson cannot
 *   mount a group whose parents it cannot load. So one of `groupIds` stays on disk while a folder
 *   still shared with another group extends it; what is owned by it goes all the same.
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

  const ownerOf = new Map<RawCoID, RawCoID>();
  const groups: RawCoID[] = [];
  for (const { id, header } of headers) {
    if (header.ruleset.type === "ownedByGroup") {
      ownerOf.set(id, header.ruleset.group);
    } else if (header.ruleset.type === "group") {
      // Accounts are never erased, and nothing hangs from them through `parent_` keys.
      if (header.meta?.type !== "account") groups.push(id);
    }
  }

  const loaded = await Promise.all(
    groups.map((id) => loadFromStorageOnly(node, id)),
  );
  const parentsOf = new Map<RawCoID, RawCoID[]>();
  const memberOf = new Set<RawCoID>();
  groups.forEach((id, i) => {
    if (!loaded[i]) return;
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

  const needed = new Set<RawCoID>();
  const markAncestors = (id: RawCoID) => {
    for (const parent of parentsOf.get(id) ?? []) {
      if (needed.has(parent)) continue;
      needed.add(parent);
      markAncestors(parent);
    }
  };
  for (const id of groups) if (isKept(id)) markAncestors(id);

  const content: [RawCoID, number][] = [];
  for (const [id, owner] of ownerOf) {
    const depth = depthOf(owner);
    if (depth !== undefined && !isKept(owner)) content.push([id, depth + 1]);
  }
  const groupsOut: [RawCoID, number][] = [];
  for (const id of groups) {
    const depth = depthOf(id);
    if (depth !== undefined && !isKept(id) && !needed.has(id)) {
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
