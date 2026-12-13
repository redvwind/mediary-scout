import { describe, expect, it } from "vitest";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import type { ResourceSnapshotV2 } from "../src/acquisition-v2/fake-provider.js";

/** Stage 3 groundwork: mark candidates that cannot land on any connected drive.
 *
 *  Scenario the fork cares about: the user runs "115 only" (per the stage-1 publish
 *  whitelist). PanSou still returns 夸克/天翼/UC shares for the same title. Before
 *  this, the agent would happily try to transfer a 夸克 share into the 115-only
 *  account and get `SANDBOX_NO_COMPATIBLE_DRIVE` — a wasted attempt and a confusing
 *  error. Now the candidate is flagged up front so the agent skips it.
 *
 *  Crucially this is *only* a marking: the candidate still appears in the list (so
 *  "this title exists, but only on a drive I don't have" remains visible). Omitting
 *  `connectedProviders` reproduces the old behavior exactly.
 */

function snapshotOf(id: string, rows: Array<{ id: string; title: string; url: string }>): ResourceSnapshotV2 {
  return {
    id,
    keyword: "奥德赛",
    candidates: rows.map((r) => ({
      id: r.id,
      title: r.title,
      type: "manual",
    })) as never,
  };
}

function providerReturning(rows: Array<{ id: string; title: string; url: string }>) {
  return {
    search: async (): Promise<ResourceSnapshotV2> => {
      const snap = snapshotOf("snap_1", rows);
      // The adapter reads providerPayload.url off the DOMAIN candidate; the fake
      // provider above only carries the V2 view, so hand the payload through here.
      (snap.candidates as never as Array<{ providerPayload: Record<string, unknown> }>).forEach((c, i) => {
        c.providerPayload = { url: rows[i]!.url };
      });
      return snap;
    },
  };
}

describe("noCompatibleDrive marking (115-only account)", () => {
  const rows = [
    { id: "c115", title: "奥德赛 2026 115", url: "https://115.com/s/abcd1234" },
    { id: "cquark", title: "奥德赛 2026 夸克", url: "https://pan.quark.cn/s/9z8Y7x6W" },
    { id: "cmagnet", title: "奥德赛 2026 磁力", url: "magnet:?xt=urn:btih:0000000000000000000000000000000000000000" },
  ];

  it("flags the 夸克 share when only 115 is connected, leaves 115 + magnet alone", async () => {
    const adapter = new RealResourceProviderV2({
      provider: providerReturning(rows) as never,
      registry: new CandidateRegistry(),
      workflowRunId: "r",
      connectedProviders: ["pan115"],
    });
    const view = await adapter.search("奥德赛");
    const byTitle = new Map(view.candidates.map((c) => [c.title, c]));
    expect(byTitle.get("奥德赛 2026 115")?.noCompatibleDrive).toBeUndefined();
    expect(byTitle.get("奥德赛 2026 夸克")?.noCompatibleDrive).toBe(true);
    // 115 supports magnets, so a magnet is landable — must NOT be flagged.
    expect(byTitle.get("奥德赛 2026 磁力")?.noCompatibleDrive).toBeUndefined();
    // Marking is not filtering: every candidate is still shown.
    expect(view.candidates).toHaveLength(3);
  });

  it("flags a magnet when no connected drive supports magnets", async () => {
    // 天翼 has no magnet/offline API — the only connected drive here.
    const adapter = new RealResourceProviderV2({
      provider: providerReturning(rows) as never,
      registry: new CandidateRegistry(),
      workflowRunId: "r",
      connectedProviders: ["tianyi"],
    });
    const view = await adapter.search("奥德赛");
    const byTitle = new Map(view.candidates.map((c) => [c.title, c]));
    expect(byTitle.get("奥德赛 2026 磁力")?.noCompatibleDrive).toBe(true);
    // 115 and 夸克 shares both unlandable on a 天翼-only account.
    expect(byTitle.get("奥德赛 2026 115")?.noCompatibleDrive).toBe(true);
    expect(byTitle.get("奥德赛 2026 夸克")?.noCompatibleDrive).toBe(true);
  });

  it("omitting connectedProviders reproduces the old behavior (nothing flagged)", async () => {
    const adapter = new RealResourceProviderV2({
      provider: providerReturning(rows) as never,
      registry: new CandidateRegistry(),
      workflowRunId: "r",
    });
    const view = await adapter.search("奥德赛");
    expect(view.candidates.every((c) => c.noCompatibleDrive === undefined)).toBe(true);
  });

  it("flags nothing when the matching drive is connected", async () => {
    const adapter = new RealResourceProviderV2({
      provider: providerReturning(rows) as never,
      registry: new CandidateRegistry(),
      workflowRunId: "r",
      connectedProviders: ["pan115", "quark"],
    });
    const view = await adapter.search("奥德赛");
    expect(view.candidates.every((c) => c.noCompatibleDrive === undefined)).toBe(true);
  });
});
