import { describe, expect, test } from "vitest";

import { LackedParents } from "../coValueCore/lackedParents";
import { WasmCrypto } from "../crypto/WasmCrypto";
import type { RawCoID, SessionID } from "../ids";
import {
  LocalNode,
  type RawAccountID,
  type RawCoList,
  type RawCoMap,
  type RawGroup,
  type StorageAPI,
} from "../exports";
import type { NewContentMessage } from "../sync";
import { createAsyncStorage, createSyncStorage } from "./testStorage";
import {
  connectedPeersWithMessagesTracking,
  loadCoValueOrFail,
  setupTestAccount,
  setupTestNode,
  waitFor,
} from "./testUtils";

/**
 * (DFP) A folder that was shared with a group once, and is not any more, opens even when that group
 * is nowhere to be found. What has to keep holding:
 * - what its owner wrote is all there, and what others wrote through that group is not shown until
 *   the group arrives;
 * - a group stays closed while what it lacks could decide who may do what in it.
 */

const storages = [
  [
    "sync",
    async () => createSyncStorage({ nodeName: "beto", storageName: "disk" }),
  ],
  [
    "async",
    () => createAsyncStorage({ nodeName: "beto", storageName: "disk" }),
  ],
] as const;

type Role = Parameters<RawGroup["extend"]>[1];

const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

/** Two writes in the same millisecond have no order of their own. */
const nextMillisecond = () => new Promise((resolve) => setTimeout(resolve, 3));

/** How many of its transactions are held back for want of a parent. */
const heldBack = (node: LocalNode, id: RawCoID) =>
  node.getCoValue(id).verifiedTransactions.filter((tx) => tx.isUnverifiable)
    .length;

describe.each(storages)(
  "a parent that is gone, %s storage",
  (_, newStorage) => {
    type Views = { list: RawCoList; map: RawCoMap; inside: RawCoList };

    /**
     * Beto shares a folder of his with G, where Ana is, and takes it back. Then his disk loses G and
     * he opens it again, with nobody to ask.
     */
    async function scene(
      opts: {
        role?: Role;
        unshare?: boolean;
        /** With another group too, that is lost as well. */
        sharedTwice?: boolean;
        whileShared?: (hers: Views, mine: Views) => Promise<void> | void;
      } = {},
    ) {
      setupTestNode({ isSyncServer: true });
      const storage: StorageAPI = await newStorage();
      const ana = await setupTestAccount({ connected: true });
      const beto = await setupTestAccount({ connected: true, storage });

      const G = ana.node.createGroup();
      G.addMember(await loadCoValueOrFail(ana.node, beto.accountID), "writer");
      const ofBeto = await loadCoValueOrFail(beto.node, G.id);

      const root = beto.node.createGroup();
      const folder = beto.node.createGroup();
      folder.extend(root);
      const below = beto.node.createGroup();
      below.extend(folder);
      const mine: Views = {
        list: folder.createList(["mine 1"]),
        map: folder.createMap({ name: "mine" }),
        inside: below.createList(["inside 1"]),
      };
      const { list, map, inside } = mine;

      await nextMillisecond();
      folder.extend(ofBeto, opts.role ?? "writer");
      await nextMillisecond();
      if (opts.whileShared) {
        const hers: Views = {
          list: await loadCoValueOrFail(ana.node, list.id),
          map: await loadCoValueOrFail(ana.node, map.id),
          inside: await loadCoValueOrFail(ana.node, inside.id),
        };
        await opts.whileShared(hers, mine);
        await waitFor(() => {
          for (const name of ["list", "map", "inside"] as const) {
            expect(mine[name].core.knownState()).toEqual(
              hers[name].core.knownState(),
            );
          }
        });
      }
      await nextMillisecond();
      list.append("mine 2");
      inside.append("inside 2");
      await nextMillisecond();
      if (opts.unshare ?? true) folder.revokeExtend(ofBeto);
      await nextMillisecond();
      list.append("mine 3");

      const lost = [G.id];
      if (opts.sharedTwice) {
        const H = beto.node.createGroup();
        folder.extend(H, "reader");
        await nextMillisecond();
        folder.revokeExtend(H);
        lost.push(H.id);
      }

      for (const { id } of [folder, below, list, map, inside]) {
        await beto.node.syncManager.waitForStorageSync(id);
      }
      for (const id of lost) {
        await beto.node.syncManager.waitForStorageSync(id);
        await beto.node.eraseLocally(id);
      }
      await beto.node.gracefulShutdown();

      const node = await LocalNode.withLoadedAccount({
        peers: [],
        crypto: await WasmCrypto.create(),
        // A storage that remembers nothing, as a page that has just opened.
        // @ts-expect-error both storages take their client, which is private
        storage: new storage.constructor(storage.dbClient),
        accountID: beto.accountID as RawAccountID,
        accountSecret: beto.node.getCurrentAgent().agentSecret,
        sessionID: beto.node.crypto.newRandomSessionID(
          beto.accountID as RawAccountID,
        ),
      });

      /** What the screen gets: nothing until it is whole. */
      const read = (id: RawCoID) => {
        const core = node.getCoValue(id);
        return core.isAvailable() && core.isCompletelyDownloaded()
          ? core.getCurrentContent().toJSON()
          : undefined;
      };
      for (const { id } of [folder, list, map, inside]) {
        void node.loadCoValueCore(id);
      }
      await settled();

      return { ana, node, read, G, folder, list, map, inside };
    }

    const groupArrives = async ({
      node,
      G,
    }: Awaited<ReturnType<typeof scene>>) => {
      for (const piece of G.core.newContentSince() ?? []) {
        node.syncManager.handleNewContent(piece, "import");
      }
      await settled();
    };

    test("the folder opens whole, with what is inside, and can be written", async () => {
      const { node, read, list, map, inside } = await scene();

      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3"]);
      expect(read(map.id)).toEqual({ name: "mine" });
      expect(read(inside.id)).toEqual(["inside 1", "inside 2"]);

      (await loadCoValueOrFail(node, list.id)).append("mine 4");
      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3", "mine 4"]);
    });

    test("it opens without two of them as well", async () => {
      const { node, read, folder, list } = await scene({ sharedTwice: true });

      expect(node.getCoValue(folder.id).missingDependencies.size).toBe(2);
      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3"]);
    });

    test("what another wrote is not shown until the group arrives, and takes nothing of mine with it", async () => {
      const opened = await scene({
        whileShared: (hers) => {
          hers.list.append("hers");
          hers.map.set("name", "renamed by her");
          hers.inside.append("hers, inside");
        },
      });
      const { read, list, map, inside } = opened;

      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3"]);
      expect(read(map.id)).toEqual({ name: "mine" });
      expect(read(inside.id)).toEqual(["inside 1", "inside 2"]);

      await groupArrives(opened);

      expect(read(list.id)).toEqual(["mine 1", "hers", "mine 2", "mine 3"]);
      expect(read(map.id)).toEqual({ name: "renamed by her" });
      expect(read(inside.id)).toEqual(["inside 1", "hers, inside", "inside 2"]);
    });

    test("what another took away is there until the group arrives", async () => {
      const opened = await scene({
        whileShared: (hers) => {
          hers.list.append("hers");
          hers.list.delete(0);
        },
      });
      const { read, list } = opened;

      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3"]);

      await groupArrives(opened);

      expect(read(list.id)).toEqual(["hers", "mine 2", "mine 3"]);
    });

    test("what another wrote first does not cancel mine until the group arrives", async () => {
      const first = { fww: "first" };
      const item = (value: string) => [{ op: "pre", before: "end", value }];
      const opened = await scene({
        whileShared: async (hers, mine) => {
          hers.list.core.makeTransaction(item("hers"), "private", first);
          await waitFor(() =>
            expect(mine.list.toJSON()).toEqual(["mine 1", "hers"]),
          );
          await nextMillisecond();
          mine.list.core.makeTransaction(item("mine"), "private", first);
        },
      });
      const { read, list } = opened;

      expect(read(list.id)).toContain("mine");

      await groupArrives(opened);

      expect(read(list.id)).toContain("hers");
      expect(read(list.id)).not.toContain("mine");
    });

    test("what a reader of the folder wrote is never shown", async () => {
      const opened = await scene({
        role: "reader",
        whileShared: (hers) => {
          hers.list.append("not allowed");
        },
      });
      const { node, read, list } = opened;

      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3"]);
      expect(heldBack(node, list.id)).toBe(1);

      await groupArrives(opened);

      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3"]);
      expect(heldBack(node, list.id)).toBe(0);
    });

    test("it arrives by itself from a device that has it", async () => {
      const { ana, node, read, list, G } = await scene({
        whileShared: (hers) => {
          hers.list.append("hers");
        },
      });

      const { peer1, peer2 } = connectedPeersWithMessagesTracking({
        peer1: { id: ana.node.currentSessionID, role: "server", name: "ana" },
        peer2: { id: node.currentSessionID, role: "server", name: "beto" },
        persistent: true,
      });
      peer1.symmetric = true;
      peer2.symmetric = true;
      node.syncManager.addPeer(peer1);
      ana.node.syncManager.addPeer(peer2);

      await waitFor(() => {
        expect(node.getCoValue(G.id).isAvailable()).toBe(true);
        expect(read(list.id)).toEqual(["mine 1", "hers", "mine 2", "mine 3"]);
      });
    });

    test("asking somebody new for the group does not close what is open", async () => {
      const { node, read, folder, list, G } = await scene();

      node.getCoValue(G.id).markPending("somebody who never answers");
      expect(node.getCoValue(G.id).loadingState).toBe("loading");
      (await loadCoValueOrFail(node, list.id)).append("mine 4");

      expect(read(folder.id)).toBeDefined();
      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3", "mine 4"]);
    });

    test.each([
      ["still shared with it", { unshare: false }],
      ["it gave the roles it had", { role: "inherit" }],
      ["it made admins", { role: "admin" }],
      ["it made managers", { role: "manager" }],
    ] as const)("it stays closed: %s", async (_, opts) => {
      const opened = await scene(opts);
      const { read, list, inside } = opened;

      expect(read(list.id)).toBeUndefined();
      expect(read(inside.id)).toBeUndefined();

      await groupArrives(opened);

      expect(read(list.id)).toEqual(["mine 1", "mine 2", "mine 3"]);
      expect(read(inside.id)).toEqual(["inside 1", "inside 2"]);
    });
  },
);

describe("a parent that is gone, piece by piece", () => {
  /** A folder like the one above, for a node that is nobody in it and gets it by hand. */
  async function byHand(opts: { role?: Role; isPublic?: boolean } = {}) {
    setupTestNode({ isSyncServer: true });
    const ana = await setupTestAccount({ connected: true });
    const beto = await setupTestAccount({ connected: true });
    const G = ana.node.createGroup();
    G.addMember(await loadCoValueOrFail(ana.node, beto.accountID), "writer");
    const ofBeto = await loadCoValueOrFail(beto.node, G.id);

    const folder = beto.node.createGroup();
    if (opts.isPublic ?? true) folder.addMember("everyone", "reader");
    const list = folder.createList(["mine 1"]);
    await nextMillisecond();
    folder.extend(ofBeto, opts.role ?? "writer");
    await nextMillisecond();
    const hers = await loadCoValueOrFail(ana.node, list.id);
    hers.append("hers");
    await waitFor(() => expect(list.toJSON()).toEqual(["mine 1", "hers"]));
    await nextMillisecond();
    list.append("mine 2");
    await nextMillisecond();

    const shared = folder.core.knownState();
    const whileShared = folder.core.newContentSince()![0]!;
    folder.revokeExtend(ofBeto);
    const takenBack = folder.core.newContentSince(shared)![0]!;

    const { node, addStorage } = setupTestNode();
    addStorage();
    const give = (message: NewContentMessage) =>
      node.syncManager.handleNewContent(message, "import");
    give(beto.account.core.newContentSince()![0]!);
    give(ana.account.core.newContentSince()![0]!);
    const read = (id: RawCoID) => {
      const core = node.getCoValue(id);
      return core.isAvailable() ? core.getCurrentContent().toJSON() : undefined;
    };

    return {
      node,
      give,
      read,
      G,
      folder,
      list,
      hers,
      beto,
      whileShared,
      takenBack,
    };
  }

  test("the group waits for the piece that takes it back, and the ones before go in first", async () => {
    const { give, read, folder, whileShared, takenBack } = await byHand();

    give(whileShared);
    await settled();
    expect(read(folder.id)).toBeUndefined();

    give(takenBack);
    expect(read(folder.id)).toEqual(folder.toJSON());
  });

  test("it waits while somebody may still have the parent", async () => {
    const { node, give, read, G, folder, whileShared, takenBack } =
      await byHand();
    node.getCoValue(G.id).markPending("somebody");

    give(whileShared);
    give(takenBack);
    await settled();
    expect(read(folder.id)).toBeUndefined();

    node.getCoValue(G.id).markNotFoundInPeer("somebody");
    await settled();
    expect(read(folder.id)).toEqual(folder.toJSON());
  });

  test("an item that comes before the one it hangs from is shown when that one comes", async () => {
    const { give, read, list, beto, whileShared, takenBack } = await byHand();
    give(whileShared);
    give(takenBack);
    await settled();
    const message = list.core.newContentSince()![0]!;
    const { [beto.node.currentSessionID]: mine, ...hers } = message.new;

    give({ ...message, new: { [beto.node.currentSessionID]: mine! } });
    expect(read(list.id)).toEqual(["mine 1"]);

    give({ ...message, new: hers });
    expect(read(list.id)).toEqual(["mine 1", "mine 2"]);
  });

  test("only what was written while it was shared is held back", async () => {
    const { node, give, read, list, hers, whileShared, takenBack } =
      await byHand();
    await nextMillisecond();
    hers.append("too late");
    await waitFor(() =>
      expect(list.core.knownState()).toEqual(hers.core.knownState()),
    );

    give(whileShared);
    give(takenBack);
    await settled();
    give(list.core.newContentSince()![0]!);

    expect(read(list.id)).toEqual(["mine 1", "mine 2"]);
    expect(heldBack(node, list.id)).toBe(1);
  });

  test("whoever has no key to the folder reads nothing of it", async () => {
    const { give, read, folder, list, whileShared, takenBack } = await byHand({
      isPublic: false,
    });

    give(whileShared);
    give(takenBack);
    await settled();
    give(list.core.newContentSince()![0]!);

    expect(read(folder.id)).toEqual(folder.toJSON());
    expect(read(list.id)).toEqual([]);
  });

  test("a parent that could decide who is admin is never taken for one to do without", async () => {
    const { node, give, read, folder, whileShared, takenBack } = await byHand({
      role: "inherit",
    });
    // Without the gate that keeps such a group from being mounted.
    node.syncManager.disableTransactionVerification();

    give(whileShared);
    give(takenBack);

    expect(() => read(folder.id)).toThrow("Expected parent group to be loaded");
  });
});

describe("LackedParents", () => {
  const mine = "co_zMe_session_z1" as SessionID;
  const says = (...changes: [key: string, value: string, madeAt: number][]) => {
    const parents = new LackedParents();
    parents.read([
      [
        mine,
        changes.map(([key, value, madeAt]) => ({
          privacy: "trusting" as const,
          madeAt,
          changes: JSON.stringify([{ op: "set", key, value }]) as never,
        })),
      ],
    ]);
    return parents;
  };

  test.each([
    [
      true,
      "read and written, then revoked",
      [
        ["parent_co_zG", "reader", 1],
        ["parent_co_zG", "writer", 2],
        ["parent_co_zG", "revoked", 3],
      ],
    ],
    [
      true,
      "revoked, whatever comes first",
      [
        ["parent_co_zG", "revoked", 3],
        ["parent_co_zG", "writer", 2],
      ],
    ],
    [
      false,
      "shared again",
      [
        ["parent_co_zG", "writer", 1],
        ["parent_co_zG", "revoked", 2],
        ["parent_co_zG", "reader", 3],
      ],
    ],
    [
      false,
      "once with more than that",
      [
        ["parent_co_zG", "extend", 1],
        ["parent_co_zG", "writer", 2],
        ["parent_co_zG", "revoked", 3],
      ],
    ],
    [
      false,
      "a member too",
      [
        ["co_zG", "writer", 1],
        ["parent_co_zG", "reader", 2],
        ["parent_co_zG", "revoked", 3],
      ],
    ],
    [false, "another one", [["parent_co_zH", "revoked", 1]]],
  ] as const)("%s: %s", (expected, _, changes) => {
    expect(
      says(...(changes as never as [string, string, number][])).canDoWithout(
        "co_zG" as RawCoID,
      ),
    ).toBe(expected);
  });

  test("false: who wrote in the group", () => {
    expect(
      says(
        ["parent_co_zMe", "reader", 1],
        ["parent_co_zMe", "revoked", 2],
      ).canDoWithout("co_zMe" as RawCoID),
    ).toBe(false);
  });
});
