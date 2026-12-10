import { describe, expect, test } from "vitest";

import type { RawCoID } from "../ids";
import type { StorageAPI } from "../exports";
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
