import { describe, expect, test, vi } from "vitest";

import { WasmCrypto } from "../crypto/WasmCrypto";
import type { RawCoID } from "../ids";
import { LocalNode, type StorageAPI } from "../exports";
import { createAsyncStorage, createSyncStorage } from "./testStorage";
import {
  loadCoValueOrFail,
  setupTestAccount,
  setupTestNode,
  waitFor,
} from "./testUtils";

/**
 * (DFP) `eraseLocallyHangingFrom` is what an account does when it forgets a group it was in: what
 * it read only through that group leaves its disk, and nobody else hears of it. What has to keep
 * holding:
 * - what reaches a group it is still in, or its own data, stays — and so does every group that
 *   something staying extends, or cojson could not mount it again;
 * - nothing is written, so the others keep theirs, and the erased can arrive again.
 */

type Account = Awaited<ReturnType<typeof setupTestAccount>>;

const storages = [
  ["sync", async (account: Account) => account.addStorage()],
  ["async", (account: Account) => account.addAsyncStorage()],
] as const;

const storedIds = (storage: StorageAPI) =>
  new Promise<Set<RawCoID>>((resolve) =>
    storage.getStoredHeaders((rows) => resolve(new Set(rows.map((r) => r.id)))),
  );

const foundOnDisk = (storage: StorageAPI, id: RawCoID) =>
  new Promise<boolean>((resolve) =>
    storage.load(
      id,
      () => {},
      (found) => resolve(found),
    ),
  );

async function setup(
  addStorage: (account: Account) => Promise<{ storage: StorageAPI }>,
) {
  setupTestNode({ isSyncServer: true });
  const ana = await setupTestAccount({ connected: true });
  const beto = await setupTestAccount({ connected: true });
  const { storage } = await addStorage(beto);
  const betoAccount = await loadCoValueOrFail(ana.node, beto.accountID);

  // Ana's groups: G is forgotten, H stays. A1 is the folder above hers, which Beto is not in.
  const G = ana.node.createGroup();
  G.addMember(betoAccount, "writer");
  const H = ana.node.createGroup();
  H.addMember(betoAccount, "writer");
  const A1 = ana.node.createGroup();

  // A folder shared only in G, with an element inside it in chain (D4).
  const F1 = ana.node.createGroup();
  F1.extend(A1);
  F1.extend(G);
  const onlyG = F1.createMap({ name: "only in G" });
  const I1 = ana.node.createGroup();
  I1.extend(F1);
  const insideOnlyG = I1.createMap({ name: "inside" });

  // A folder shared in G and in H.
  const F2 = ana.node.createGroup();
  F2.extend(A1);
  F2.extend(G);
  F2.extend(H);
  const alsoH = F2.createMap({ name: "also in H" });

  const info = G.createMap({ name: "Familia" });

  // Beto's own folder, which he shared in G, and something of his account.
  const R = beto.node.createGroup();
  const BF = beto.node.createGroup();
  BF.extend(R);
  BF.extend(await loadCoValueOrFail(beto.node, G.id));
  const mine = BF.createMap({ name: "mine, shared in G" });
  const ofMyAccount = beto.account.createMap({ name: "of my account" });

  for (const value of [onlyG, insideOnlyG, alsoH, info]) {
    await loadCoValueOrFail(beto.node, value.id);
  }
  await waitFor(async () => {
    const ids = await storedIds(storage);
    expect(
      ids.has(insideOnlyG.id) && ids.has(alsoH.id) && ids.has(mine.id),
    ).toBe(true);
  });

  return {
    ana,
    beto,
    storage,
    ids: {
      G,
      H,
      A1,
      F1,
      I1,
      F2,
      R,
      BF,
      onlyG,
      insideOnlyG,
      alsoH,
      info,
      mine,
      ofMyAccount,
    },
  };
}

describe.each(storages)(
  "eraseLocallyHangingFrom, %s storage",
  (_, addStorage) => {
    test("erases what only G reaches, and keeps what H or my own data reaches", async () => {
      const { beto, storage, ids } = await setup(addStorage);

      const erased = await beto.node.eraseLocallyHangingFrom([ids.G.id]);

      expect(new Set(erased)).toEqual(
        new Set([
          ids.onlyG.id,
          ids.insideOnlyG.id,
          ids.I1.id,
          ids.F1.id,
          ids.info.id,
        ]),
      );
      const onDisk = await storedIds(storage);
      for (const value of [
        ids.onlyG,
        ids.insideOnlyG,
        ids.I1,
        ids.F1,
        ids.info,
      ]) {
        expect(onDisk.has(value.id)).toBe(false);
        expect(await foundOnDisk(storage, value.id)).toBe(false);
        expect(beto.node.getCoValue(value.id).isAvailable()).toBe(false);
      }
      // G stays because F2 and BF, which stay, extend it.
      for (const value of [
        ids.alsoH,
        ids.F2,
        ids.H,
        ids.G,
        ids.mine,
        ids.BF,
        ids.R,
        ids.ofMyAccount,
      ]) {
        expect(onDisk.has(value.id)).toBe(true);
      }
      // The elements go before their groups: a run cut short leaves what still leads to G.
      expect(erased.indexOf(ids.insideOnlyG.id)).toBeLessThan(
        erased.indexOf(ids.I1.id),
      );
      expect(erased.indexOf(ids.I1.id)).toBeLessThan(erased.indexOf(ids.F1.id));
    });

    test("G goes too once nothing that stays extends it", async () => {
      const { beto, storage, ids } = await setup(addStorage);

      const erased = await beto.node.eraseLocallyHangingFrom([
        ids.G.id,
        ids.H.id,
      ]);

      expect(erased).toContain(ids.F2.id);
      expect(erased).not.toContain(ids.G.id); // BF, Beto's own folder, still extends it
      expect(erased).not.toContain(ids.mine.id);
      expect(erased.at(-1)).toBe(ids.H.id);
      expect((await storedIds(storage)).has(ids.H.id)).toBe(false);
    });

    test("a parent this disk does not have gives no access", async () => {
      const { beto, ids } = await setup(addStorage);
      // Ana's folder above: cojson loads it with F1, but a disk can lack it (cut short, or erased).
      await beto.node.eraseLocally(ids.A1.id);

      const erased = await beto.node.eraseLocallyHangingFrom([ids.G.id]);

      expect(erased).toContain(ids.F1.id);
      expect(erased).toContain(ids.onlyG.id);
      expect(erased).not.toContain(ids.alsoH.id);
    });

    test("nobody hears of it, and what was erased can arrive again", async () => {
      const { ana, beto, ids } = await setup(addStorage);
      const before = ana.node.getCoValue(ids.onlyG.id).knownState();

      await beto.node.eraseLocallyHangingFrom([ids.G.id]);

      expect(ana.node.getCoValue(ids.onlyG.id).knownState()).toEqual(before);
      const again = await loadCoValueOrFail(beto.node, ids.onlyG.id);
      expect(again.get("name")).toBe("only in G");
    });
  },
);

/**
 * A reload with nobody connected: only what the disk has can be mounted. Found on 2026-12-11 in an
 * app whose boot repeated the sweep for ever: four folders could not be opened.
 */
const newStorages = [
  [
    "sync",
    async () => createSyncStorage({ nodeName: "beto", storageName: "disk" }),
  ],
  [
    "async",
    () => createAsyncStorage({ nodeName: "beto", storageName: "disk" }),
  ],
] as const;

describe.each(newStorages)(
  "eraseLocallyHangingFrom after a reload, %s storage",
  (_, createStorage) => {
    async function betoAlone() {
      setupTestNode({ isSyncServer: true });
      const storage: StorageAPI = await createStorage();
      const ana = await setupTestAccount({ connected: true });
      const beto = await setupTestAccount({ connected: true, storage });

      const group = async () => {
        const G = ana.node.createGroup();
        G.addMember(
          await loadCoValueOrFail(ana.node, beto.accountID),
          "writer",
        );
        return { G, ofBeto: await loadCoValueOrFail(beto.node, G.id) };
      };
      /** A folder of Beto's, below his root, as `folderShare` leaves it. */
      const root = beto.node.createGroup();
      const folder = (name: string) => {
        const owner = beto.node.createGroup();
        owner.extend(root);
        return { owner, content: owner.createMap({ name }) };
      };
      const stored = (ids: RawCoID[]) =>
        Promise.all(
          ids.map((id) => beto.node.syncManager.waitForStorageSync(id)),
        );
      /** Another node on the same disk, with nobody to ask. */
      const reload = async () => {
        await beto.node.gracefulShutdown();
        return LocalNode.withLoadedAccount({
          peers: [],
          crypto: await WasmCrypto.create(),
          storage: reopened(storage),
          accountID: beto.accountID,
          accountSecret: beto.node.getCurrentAgent().agentSecret,
          sessionID: beto.node.crypto.newRandomSessionID(beto.accountID),
        });
      };
      return { ana, beto, storage, group, folder, stored, reload };
    }

    /** The same rows behind a storage that remembers nothing, as a page that has just opened. */
    const reopened = (storage: StorageAPI): StorageAPI =>
      // @ts-expect-error both storages take their client, which is private
      new storage.constructor(storage.dbClient);

    test("a folder no longer shared with the forgotten group still opens", async () => {
      const { storage, group, folder, stored, reload } = await betoAlone();
      const { G, ofBeto } = await group();
      const { owner, content } = folder("mine, shared once");
      owner.extend(ofBeto);
      owner.revokeExtend(ofBeto);
      await stored([G.id, owner.id, content.id]);

      const node = await reload();
      const erased = await node.eraseLocallyHangingFrom([G.id]);

      expect(erased).toEqual([]);
      expect((await storedIds(storage)).has(G.id)).toBe(true);
      const again = await (await reload()).load(content.id);
      expect(again !== "unavailable" && again.get("name")).toBe(
        "mine, shared once",
      );
    });

    test("a group that cannot be mounted does not hold the sweep, and stays", async () => {
      const { storage, beto, group, folder, stored, reload } =
        await betoAlone();
      const { G, ofBeto } = await group();
      const gone = await group();
      const info = ofBeto.createMap({ name: "Familia" });

      // Shared with both, and one of them is not on this disk: cojson cannot mount it.
      const broken = folder("broken");
      broken.owner.extend(ofBeto);
      broken.owner.extend(gone.ofBeto);
      const below = beto.node.createGroup();
      below.extend(broken.owner);
      const inside = below.createMap({ name: "inside" });
      await stored([
        info.id,
        broken.owner.id,
        broken.content.id,
        below.id,
        inside.id,
        gone.G.id,
      ]);
      await beto.node.eraseLocally(gone.G.id);

      const node = await reload();
      // On screen already: its group is being read, and that read never ends in a mounted group.
      void node.load(broken.content.id);
      const erased = await node.eraseLocallyHangingFrom([G.id]);

      expect(erased).toEqual([info.id]);
      const onDisk = await storedIds(storage);
      for (const { id } of [G, broken.owner, broken.content, below, inside]) {
        expect(onDisk.has(id)).toBe(true);
      }
    });

    test("it mounts only what has to do with the forgotten group, and reads a few at a time", async () => {
      const { storage, beto, group, folder, stored, reload } =
        await betoAlone();
      const { G, ofBeto } = await group();
      const info = ofBeto.createMap({ name: "Familia" });
      const others = Array.from({ length: 200 }, (_, i) => folder(`${i}`));
      await stored([info.id, ...others.map(({ content }) => content.id)]);

      const node = await reload();
      let reading = 0;
      let most = 0;
      const read = node.storage!.readNextPieceSince.bind(node.storage);
      vi.spyOn(node.storage!, "readNextPieceSince").mockImplementation(
        async (...args) => {
          most = Math.max(most, ++reading);
          try {
            return await read(...args);
          } finally {
            reading--;
          }
        },
      );
      const erased = await node.eraseLocallyHangingFrom([G.id]);

      expect(new Set(erased)).toEqual(new Set([info.id, G.id]));
      expect(most).toBeGreaterThan(0);
      expect(most).toBeLessThanOrEqual(50);
      expect(
        others.filter(({ owner }) => node.getCoValue(owner.id).isAvailable()),
      ).toEqual([]);
      expect((await storedIds(storage)).has(others[0]!.owner.id)).toBe(true);
      expect(beto.accountID).toBe(node.getCurrentAccountOrAgentID());
    });
  },
);
