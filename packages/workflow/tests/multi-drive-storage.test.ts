import { describe, expect, it } from "vitest";
import {
  MULTI_DRIVE_STAGING_HANDLE,
  MultiDriveStorageV2,
  multiDriveSeasonHandle,
  Storage115Simulator,
  type AcquisitionDriveContext,
  type StorageExecutor,
} from "../src/index.js";

function makeDrive(options: {
  storageId: string;
  provider: string;
  label: string;
  sim: Storage115Simulator;
  space?: { totalBytes: number; usedBytes: number } | null;
  createdDirs?: string[];
  removedDirs?: string[];
}): AcquisitionDriveContext {
  const createdDirs = options.createdDirs ?? [];
  const removedDirs = options.removedDirs ?? [];
  const executor: StorageExecutor = {
    createDirectory: async (input) => {
      createdDirs.push(`${options.storageId}:${input.name}`);
      return options.sim.createDirectory(input);
    },
    listChildDirectories: async () => [],
    listVideoFiles: async (directoryId) => options.sim.listVideoFiles(directoryId),
    listUnparsedVideoFiles: async () => [],
    renameFile: async (input) => options.sim.renameFile(input),
    transfer: async () => ({
      id: "t1",
      workflowRunId: "r1",
      candidateId: "c1",
      status: "succeeded",
      providerMessage: "",
      materializedFileIds: [],
    }),
    flattenDirectory: async () => ({ moved: [], removed: [] }),
    deleteFiles: async (input) => options.sim.deleteFiles(input),
    removeDirectory: async (directoryId) => {
      removedDirs.push(`${options.storageId}:${directoryId}`);
      await options.sim.removeDirectory({ directoryId });
      return { removed: true };
    },
    listTree: async () => [],
    listSubdirectories: async () => [],
    moveFiles: async (input) => options.sim.moveFiles(input),
  };
  return {
    storageId: options.storageId,
    provider: options.provider,
    label: options.label,
    storage: executor,
    parents: { tv: "root", anime: "root", movies: "root" },
    space: options.space ?? { totalBytes: 20 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
  };
}

describe("MultiDriveStorageV2 — lazy per-drive staging, brand/storageId routing, and hard space gate (C4)", () => {
  it("lazily creates staging and season directories only on the drive that actually receives transfers", async () => {
    const sim115 = new Storage115Simulator({
      packs: { c115: { files: [{ path: "Show.S01E01.mkv", sizeBytes: 1000 }] } },
    });
    const sim123 = new Storage115Simulator({
      packs: { c123: { files: [{ path: "Show.S01E02.mkv", sizeBytes: 1000 }] } },
    });
    const simUc = new Storage115Simulator({ packs: {} });

    const created115: string[] = [];
    const created123: string[] = [];
    const createdUc: string[] = [];

    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115 网盘", sim: sim115, createdDirs: created115 });
    const drive123 = makeDrive({ storageId: "cs_123", provider: "pan123", label: "123网盘", sim: sim123, createdDirs: created123 });
    const driveUc = makeDrive({ storageId: "cs_uc", provider: "uc", label: "UC网盘", sim: simUc, createdDirs: createdUc });

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, drive123, driveUc],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "琅琊榜",
        year: 2015,
        tmdbId: 65756,
        seasons: [1],
        workflowRunId: "run_lazy",
      },
      buildDriveAdapter: (drive) => {
        if (drive.storageId === "cs_115") return sim115;
        if (drive.storageId === "cs_123") return sim123;
        return simUc;
      },
      resolveCandidate: (id) => {
        if (id === "c115") return { url: "https://115.com/s/sw3abcd1234" };
        if (id === "c123") return { url: "https://www.123pan.com/s/Ab-cD_12" };
        return undefined;
      },
    });

    // Before any transfer: ZERO directories created on any drive.
    expect(created115).toEqual([]);
    expect(created123).toEqual([]);
    expect(createdUc).toEqual([]);

    // Transfer 115 candidate → only 115 creates show + staging; Season 01 not created yet!
    const t1 = await coordinator.transferCandidate({
      candidateId: "c115",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    expect(t1.status).toBe("succeeded");
    expect(created115).toEqual([
      "cs_115:琅琊榜 (2015) {tmdb-65756}",
      "cs_115:staging-run_lazy",
    ]);
    expect(created123).toEqual([]);
    expect(createdUc).toEqual([]);

    // Transfer 123 candidate → 123 lazily creates show + staging; UC still untouched!
    const t2 = await coordinator.transferCandidate({
      candidateId: "c123",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    expect(t2.status).toBe("succeeded");
    expect(created123).toEqual([
      "cs_123:琅琊榜 (2015) {tmdb-65756}",
      "cs_123:staging-run_lazy",
    ]);
    expect(createdUc).toEqual([]);

    // inspectStaging via MULTI_DRIVE_STAGING_HANDLE returns scoped file IDs and clean relative paths.
    const stagingTree = await coordinator.listTree({ directoryId: MULTI_DRIVE_STAGING_HANDLE });
    expect(stagingTree.map((f) => ({ id: f.id, path: f.path }))).toEqual([
      { id: "cs_115::file_3", path: "Show.S01E01.mkv" },
      { id: "cs_123::file_3", path: "Show.S01E02.mkv" },
    ]);

    // Move files to Season 01 → each file moves into its own drive's lazily-created Season 01 dir.
    const moved = await coordinator.moveFiles({
      fileIds: [...t1.materializedFileIds, ...t2.materializedFileIds],
      targetDirectoryId: multiDriveSeasonHandle(1),
    });
    expect(moved.moved.length).toBe(2);
    expect(created115).toContain("cs_115:Season 01");
    expect(created123).toContain("cs_123:Season 01");
    expect(createdUc).toEqual([]);
  });

  it("enforces the hard space gate: refuses over-quota drives (negative remaining) and oversized candidates", async () => {
    const simQuark = new Storage115Simulator({
      packs: { cQuark: { files: [{ path: "Ep01.mkv", sizeBytes: 1000 }] } },
    });
    const sim115Small = new Storage115Simulator({
      packs: { cBig115: { files: [{ path: "Remux.mkv", sizeBytes: 50 * 1024 ** 3 }] } },
    });
    const sim115Large = new Storage115Simulator({
      packs: { cBig115: { files: [{ path: "Remux.mkv", sizeBytes: 50 * 1024 ** 3 }] } },
    });

    const createdQuark: string[] = [];
    // Quark over-quota (-1368 GB), like production.
    const driveQuark = makeDrive({
      storageId: "cs_quark",
      provider: "quark",
      label: "夸克网盘",
      sim: simQuark,
      createdDirs: createdQuark,
      space: { totalBytes: 10 * 1024 ** 3, usedBytes: 1378 * 1024 ** 3 },
    });
    // First 115 drive has only 5 GB left; second 115 drive has 20 TB left.
    const drive115Small = makeDrive({
      storageId: "cs_115_small",
      provider: "pan115",
      label: "115 网盘（小号）",
      sim: sim115Small,
      space: { totalBytes: 15 * 1024 ** 3, usedBytes: 10 * 1024 ** 3 },
    });
    const drive115Large = makeDrive({
      storageId: "cs_115_large",
      provider: "pan115",
      label: "115 网盘（大号）",
      sim: sim115Large,
      space: { totalBytes: 40 * 1024 ** 4, usedBytes: 20 * 1024 ** 4 },
    });

    const coordinator = new MultiDriveStorageV2({
      drives: [driveQuark, drive115Small, drive115Large],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "三体",
        year: 2023,
        tmdbId: 12345,
        seasons: [1],
        workflowRunId: "run_space",
      },
      buildDriveAdapter: (drive) => {
        if (drive.storageId === "cs_quark") return simQuark;
        if (drive.storageId === "cs_115_small") return sim115Small;
        return sim115Large;
      },
      resolveCandidate: (id) => {
        if (id === "cQuark") return { url: "https://pan.quark.cn/s/1a2B3c4D" };
        if (id === "cBig115") return { url: "https://115.com/s/sw3abcd1234", sizeBytes: 50 * 1024 ** 3 };
        return undefined;
      },
    });

    // Quark is over-quota → hard rejection before any directory is created!
    await expect(
      coordinator.transferCandidate({
        candidateId: "cQuark",
        intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
      }),
    ).rejects.toThrow(/SANDBOX_DRIVE_OUT_OF_SPACE.*夸克网盘/);
    expect(createdQuark).toEqual([]);

    // Explicit transfer of 50 GB pack onto the 5 GB 115 drive → hard rejection!
    await expect(
      coordinator.transferCandidate({
        candidateId: "cBig115",
        intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
        storageId: "cs_115_small",
      }),
    ).rejects.toThrow(/SANDBOX_DRIVE_OUT_OF_SPACE.*115 网盘（小号）/);

    // Auto-routed transfer of 50 GB pack skips the 5 GB 115 drive and lands on the 20 TB 115 drive!
    const landed = await coordinator.transferCandidate({
      candidateId: "cBig115",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    expect(landed.status).toBe("succeeded");
    expect(coordinator.driveOfFile(landed.materializedFileIds[0]!)).toBe("cs_115_large");
  });

  it("protects unmovedFileIds per drive during cleanupMaterializedStagings", async () => {
    const sim115 = new Storage115Simulator({
      packs: { c115: { files: [{ path: "Ep01.mkv", sizeBytes: 1000 }] } },
    });
    const sim123 = new Storage115Simulator({
      packs: { c123: { files: [{ path: "Ep02.mkv", sizeBytes: 1000 }] } },
    });
    const removed115: string[] = [];
    const removed123: string[] = [];

    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: sim115, removedDirs: removed115 });
    const drive123 = makeDrive({ storageId: "cs_123", provider: "pan123", label: "123", sim: sim123, removedDirs: removed123 });

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, drive123],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "狂飙",
        year: 2023,
        tmdbId: 999,
        seasons: [1],
        workflowRunId: "run_cleanup",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? sim115 : sim123),
      resolveCandidate: (id) =>
        id === "c115"
          ? { url: "https://115.com/s/sw3abcd1234" }
          : { url: "https://www.123pan.com/s/Ab-cD_12" },
    });

    const t1 = await coordinator.transferCandidate({
      candidateId: "c115",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    const t2 = await coordinator.transferCandidate({
      candidateId: "c123",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });

    // Suppose 115's file failed to move (in unmovedFileIds), while 123's file moved cleanly.
    const keptEvents: Array<{ stagingDirectoryId: string; fileCount: number }> = [];
    await coordinator.cleanupMaterializedStagings({
      unmovedFileIds: new Set(t1.materializedFileIds),
      onLeak: () => {},
      onCleanupUnverified: () => {},
      onKept: (e) => keptEvents.push(e),
    });

    // 115 staging was KEPT (not removed) because it holds an unmoved file; 123 staging was removed!
    expect(removed115).toEqual([]);
    expect(removed123.length).toBe(1);
    expect(keptEvents.length).toBe(1);
    expect(keptEvents[0]!.fileCount).toBe(1);
    expect(t2.materializedFileIds.length).toBe(1);
  });

  it("deduplicates concurrent directory creation on the same drive and disambiguates transferAttempt IDs across drives", async () => {
    const sim115 = new Storage115Simulator({
      packs: {
        c115_a: { files: [{ path: "Show.S01E01.mkv", sizeBytes: 1000 }] },
        c115_b: { files: [{ path: "Show.S01E02.mkv", sizeBytes: 1000 }] },
      },
    });
    const sim123 = new Storage115Simulator({
      packs: {
        c123_a: { files: [{ path: "Show.S01E03.mkv", sizeBytes: 1000 }] },
        c123_b: { files: [{ path: "Show.S01E04.mkv", sizeBytes: 1000 }] },
      },
    });
    const created123: string[] = [];
    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: sim115 });
    const drive123 = makeDrive({ storageId: "cs_123", provider: "pan123", label: "123", sim: sim123, createdDirs: created123 });

    const attempts115 = [
      { id: "run_dup_transfer_1", workflowRunId: "run_dup", candidateId: "c115_a", status: "succeeded" as const, providerMessage: "", materializedFileIds: ["f1"] },
    ];
    const attempts123 = [
      { id: "run_dup_transfer_1", workflowRunId: "run_dup", candidateId: "c123_a", status: "succeeded" as const, providerMessage: "", materializedFileIds: ["f3"] },
    ];

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, drive123],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "幻视任务",
        year: 2026,
        tmdbId: 213375,
        seasons: [1],
        workflowRunId: "run_dup",
      },
      buildDriveAdapter: (d) => {
        const base = d.storageId === "cs_115" ? sim115 : sim123;
        return {
          createDirectory: (i) => base.createDirectory(i),
          transferCandidate: (i) => base.transferCandidate(i),
          listTree: (i) => base.listTree(i),
          listSubdirectories: (i) => base.listSubdirectories(i),
          moveFiles: (i) => base.moveFiles(i),
          renameFile: (i) => base.renameFile(i),
          deleteFiles: (i) => base.deleteFiles(i),
          removeDirectory: (i) => base.removeDirectory(i),
          candidateLinkKind: (c) => base.candidateLinkKind(c),
          attempts: () => (d.storageId === "cs_115" ? attempts115 : attempts123),
        };
      },
      resolveCandidate: (id) =>
        id.startsWith("c115")
          ? { url: `https://115.com/s/sw3abcd${id}` }
          : { url: `https://www.123pan.com/s/Ab-cD_${id}` },
    });

    // Fire two concurrent transfers onto drive 123 (simulating parallel tool calls in one LLM turn)
    await Promise.all([
      coordinator.transferCandidate({ candidateId: "c123_a", intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE, storageId: "cs_123" }),
      coordinator.transferCandidate({ candidateId: "c123_b", intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE, storageId: "cs_123" }),
    ]);

    // Show directory and staging directory on 123 must each be created ONLY ONCE (no 5060 duplicate folder race)
    expect(created123).toEqual([
      "cs_123:幻视任务 (2026) {tmdb-213375}",
      "cs_123:staging-run_dup",
    ]);

    // TransferAttempt IDs from both drives must be globally unique (no transfer_attempts_pkey collision)
    const allAttempts = coordinator.attempts();
    expect(allAttempts.map((a) => a.id)).toEqual([
      "run_dup_transfer_cs_115_1",
      "run_dup_transfer_cs_123_1",
    ]);
  });

  it("discovers pre-existing season files on a secondary drive when primaryStorageId has none (issue #359: Tianyi primary + Quark already holds S01E01-E04)", async () => {
    const simTianyi = new Storage115Simulator({ packs: {} });
    const simQuark = new Storage115Simulator({
      packs: {
        preseed: {
          files: [
            { path: "S01E01.mp4", sizeBytes: 1400 },
            { path: "S01E02.mp4", sizeBytes: 1400 },
            { path: "S01E03.mp4", sizeBytes: 1400 },
            { path: "S01E04.mp4", sizeBytes: 1400 },
          ],
        },
      },
    });

    // Pre-seed Quark with 731部队 (2026) {tmdb-999999}/Season 01 holding S01E01-S01E04
    const quarkShowDir = await simQuark.createDirectory({
      name: "731部队 (2026) {tmdb-999999}",
      parentId: "root",
    });
    const quarkSeasonDir = await simQuark.createDirectory({
      name: "Season 01",
      parentId: quarkShowDir,
    });
    await simQuark.transferCandidate({ candidateId: "preseed", intoDirectoryId: quarkSeasonDir });

    const driveTianyi = makeDrive({ storageId: "cs_tianyi", provider: "tianyi", label: "天翼云盘", sim: simTianyi });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克网盘", sim: simQuark });
    // Wire listChildDirectories on Quark so findExistingSeasonDirReadOnly can see the pre-existing folders
    driveQuark.storage.listChildDirectories = async (parentId) => {
      if (parentId === "root") return [{ id: quarkShowDir, name: "731部队 (2026) {tmdb-999999}" }];
      if (parentId === quarkShowDir) return [{ id: quarkSeasonDir, name: "Season 01" }];
      return [];
    };

    const coordinator = new MultiDriveStorageV2({
      drives: [driveTianyi, driveQuark],
      primaryStorageId: "cs_tianyi",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "731部队",
        year: 2026,
        tmdbId: 999999,
        seasons: [1],
        workflowRunId: "run_731",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_tianyi" ? simTianyi : simQuark),
      resolveCandidate: () => undefined,
    });

    const files = await coordinator.listTree({ directoryId: multiDriveSeasonHandle(1) });
    expect(files.map((f) => f.path)).toEqual([
      "S01E01.mp4",
      "S01E02.mp4",
      "S01E03.mp4",
      "S01E04.mp4",
    ]);
    expect(files.every((f) => f.id.startsWith("cs_quark::"))).toBe(true);
  });
});

describe("MultiDriveStorageV2 — a source drive's files must not pass as the target drive's landings", () => {
  /**
   * Regression for the 2026-12-15巴西篇 field failure:
   * run queued on 115 (primary, empty season dir), Quark (source drive) already had
   * the same 8 episodes. `listTree(seasonHandle)` unioned every drive, so the agent
   * saw 8 files "already in the target", marked them obtained and finished — the run
   * reported "all 8 episodes obtained" while 115 received nothing and no transfer
   * ever happened.
   *
   * Requirement: when the target drive HAS the season dir, only that drive's files
   * are the target's contents. The issue #359 fallback (primary has NO season dir →
   * look at other drives) stays reachable via `otherDrivesHaveSeason`.
   */
  it("lists only the primary drive when the primary already has the season dir", async () => {
    const simTarget = new Storage115Simulator({ packs: {} });
    const simSource = new Storage115Simulator({
      packs: {
        preseed: {
          files: [
            { path: "S02E01.mp4", sizeBytes: 1200 },
            { path: "S02E02.mp4", sizeBytes: 1200 },
          ],
        },
      },
    });

    // Target drive: the show + an EMPTY Season 02, exactly like 115 in the field run.
    const targetShowDir = await simTarget.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
    const targetSeasonDir = await simTarget.createDirectory({ name: "Season 02", parentId: targetShowDir });

    // Source drive: the same show/season, already holding the two episodes.
    const sourceShowDir = await simSource.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
    const sourceSeasonDir = await simSource.createDirectory({ name: "Season 02", parentId: sourceShowDir });
    await simSource.transferCandidate({ candidateId: "preseed", intoDirectoryId: sourceSeasonDir });

    const driveTarget = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: simTarget });
    const driveSource = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克", sim: simSource });
    for (const [drive, showDir, seasonDir] of [
      [driveTarget, targetShowDir, targetSeasonDir],
      [driveSource, sourceShowDir, sourceSeasonDir],
    ] as const) {
      drive.storage.listChildDirectories = async (parentId) => {
        if (parentId === "root") return [{ id: showDir, name: "巴西篇 (2021) {tmdb-128251}" }];
        if (parentId === showDir) return [{ id: seasonDir, name: "Season 02" }];
        return [];
      };
    }

    const coordinator = new MultiDriveStorageV2({
      drives: [driveTarget, driveSource],
      primaryStorageId: "cs_115",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "巴西篇",
        year: 2021,
        tmdbId: 128251,
        seasons: [2],
        workflowRunId: "run_brazil",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? simTarget : simSource),
      resolveCandidate: () => undefined,
    });

    // inspectTargetDir reads listTargetTree: the target drive's season dir exists but is
    // EMPTY, so the target holds NO files. The source drive's two episodes must NOT be
    // reported as the target's contents (they stay visible via listTree, so the run can
    // still record them as Quark's copies — issue #359).
    const files = await coordinator.listTargetTree({ directoryId: multiDriveSeasonHandle(2) });
    expect(files).toEqual([]);

    // The union is still available for attribution.
    const union = await coordinator.listTree({ directoryId: multiDriveSeasonHandle(2) });
    expect(union.map((f) => f.path).sort()).toEqual(["S02E01.mp4", "S02E02.mp4"]);
  });

  it("listTargetTree still reports the target drive's own files", async () => {
    const simTarget = new Storage115Simulator({
      packs: { preseed: { files: [{ path: "S02E01.mp4", sizeBytes: 1000 }] } },
    });
    const simSource = new Storage115Simulator({ packs: {} });

    const targetShowDir = await simTarget.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
    const targetSeasonDir = await simTarget.createDirectory({ name: "Season 02", parentId: targetShowDir });
    await simTarget.transferCandidate({ candidateId: "preseed", intoDirectoryId: targetSeasonDir });

    const driveTarget = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: simTarget });
    const driveSource = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克", sim: simSource });
    driveTarget.storage.listChildDirectories = async (parentId) => {
      if (parentId === "root") return [{ id: targetShowDir, name: "巴西篇 (2021) {tmdb-128251}" }];
      if (parentId === targetShowDir) return [{ id: targetSeasonDir, name: "Season 02" }];
      return [];
    };

    const coordinator = new MultiDriveStorageV2({
      drives: [driveTarget, driveSource],
      primaryStorageId: "cs_115",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "巴西篇",
        year: 2021,
        tmdbId: 128251,
        seasons: [2],
        workflowRunId: "run_brazil_2",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? simTarget : simSource),
      resolveCandidate: () => undefined,
    });

    const files = await coordinator.listTargetTree({ directoryId: multiDriveSeasonHandle(2) });
    expect(files.map((f) => f.path)).toEqual(["S02E01.mp4"]);
  });

  it("mirrors a Quark-only season onto 115 once the episodes reach their season dir (the field run that delivered nothing to 115)", async () => {
    // The field failure: 欲罢不能：巴西篇 S02 queued on 115 whose only candidates are
    // Quark share links. A Quark link can only land on Quark, so the run finished
    // "successfully" with all 8 episodes on Quark and NOTHING on 115 — no show dir
    // was ever created there. The bridge must carry each episode across once it
    // sits in the Quark season dir (NOT at transfer time: staging has no season path).
    const sim115 = new Storage115Simulator({
      packs: { quark_candidate: { files: [{ path: "S02E01.mp4", sizeBytes: 1500 }] } },
    });
    const simQuark = new Storage115Simulator({
      packs: { quark_candidate: { files: [{ path: "S02E01.mp4", sizeBytes: 1500 }] } },
    });

    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: sim115 });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克", sim: simQuark });
    const quarkShow = await simQuark.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
    const quarkS2 = await simQuark.createDirectory({ name: "Season 02", parentId: quarkShow });
    driveQuark.storage.listChildDirectories = async (parentId) => {
      if (parentId === "root") return [{ id: quarkShow, name: "巴西篇 (2021) {tmdb-128251}" }];
      if (parentId === quarkShow) return [{ id: quarkS2, name: "Season 02" }];
      return [];
    };

    const mirrored: Array<{ seasonNumber: number; fileName: string }> = [];
    const ensureCalls: number[] = [];
    let target115SeasonDir: string | null = null;

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, driveQuark],
      primaryStorageId: "cs_115",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "巴西篇",
        year: 2021,
        tmdbId: 128251,
        seasons: [2],
        workflowRunId: "run_mirror",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? sim115 : simQuark),
      resolveCandidate: () => ({ url: "https://pan.quark.cn/s/abcdef123456" }),
      rapidBridge: {
        tryLand: async () => false,
        ensureTargetDirs: async ({ seasonNumber }) => {
          ensureCalls.push(seasonNumber);
          const show = await sim115.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
          target115SeasonDir = await sim115.createDirectory({ name: "Season 02", parentId: show });
          return target115SeasonDir;
        },
        mirrorEpisode: async ({ seasonNumber, fileName }) => {
          mirrored.push({ seasonNumber, fileName });
          await sim115.transferCandidate({ candidateId: "quark_candidate", intoDirectoryId: target115SeasonDir! });
          return { landedNames: [fileName] };
        },
      },
    });

    // Transfer lands on Quark (its own brand), then the episode moves into Season 02.
    const attempt = await coordinator.transferCandidate({
      candidateId: "quark_candidate",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    expect(attempt.status).toBe("succeeded");
    // Nothing mirrored yet: the file is still in staging, not at a season path.
    expect(mirrored).toEqual([]);

    await coordinator.moveFiles({ fileIds: attempt.materializedFileIds, targetDirectoryId: multiDriveSeasonHandle(2) });

    expect(mirrored).toEqual([{ seasonNumber: 2, fileName: "S02E01.mp4" }]);
    expect(ensureCalls).toEqual([2]);

    // 115 now really holds the episode — that is the whole point.
    const on115 = await sim115.listVideoFiles(target115SeasonDir!);
    expect(on115.map((f) => f.name)).toEqual(["S02E01.mp4"]);
  });

  it("mirrors one copy per episode when the source season dir holds (1) variants", async () => {
    // A Quark share can land `E01.mp4` and `E01 (1).mp4` side by side. Mirroring
    // both wastes a seed run and may attempt the duplicate first, so the dedupe
    // keeps the clean name and mirrors each episode exactly once.
    const sim115 = new Storage115Simulator({ packs: {} });
    const simQuark = new Storage115Simulator({
      packs: {
        dup: {
          files: [
            { path: "巴西篇S02E01.mp4", sizeBytes: 1500 },
            { path: "巴西篇S02E01 (1).mp4", sizeBytes: 1500 },
          ],
        },
      },
    });

    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: sim115 });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克", sim: simQuark });
    const qShow = await simQuark.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
    const qS2 = await simQuark.createDirectory({ name: "Season 02", parentId: qShow });
    driveQuark.storage.listChildDirectories = async (parentId) => {
      if (parentId === "root") return [{ id: qShow, name: "巴西篇 (2021) {tmdb-128251}" }];
      if (parentId === qShow) return [{ id: qS2, name: "Season 02" }];
      return [];
    };

    const mirrored: string[] = [];
    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, driveQuark],
      primaryStorageId: "cs_115",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "巴西篇",
        year: 2021,
        tmdbId: 128251,
        seasons: [2],
        workflowRunId: "run_dedupe",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? sim115 : simQuark),
      resolveCandidate: () => ({ url: "https://pan.quark.cn/s/abcdef123456" }),
      rapidBridge: {
        tryLand: async () => false,
        ensureTargetDirs: async () => {
          const show = await sim115.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
          return sim115.createDirectory({ name: "Season 02", parentId: show });
        },
        mirrorEpisode: async ({ fileName }) => {
          mirrored.push(fileName);
          return { landedNames: [fileName] };
        },
      },
    });

    const attempt = await coordinator.transferCandidate({
      candidateId: "dup",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    await coordinator.moveFiles({
      fileIds: attempt.materializedFileIds,
      targetDirectoryId: multiDriveSeasonHandle(2),
    });

    expect(mirrored).toEqual(["巴西篇S02E01.mp4"]);
  });

  it("does not mirror when the home drive is not 115 (a Quark landing stays a Quark landing)", async () => {
    const simQuark = new Storage115Simulator({
      packs: { quark_candidate: { files: [{ path: "S02E01.mp4", sizeBytes: 1500 }] } },
    });
    const simUc = new Storage115Simulator({ packs: {} });

    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克", sim: simQuark });
    const driveUc = makeDrive({ storageId: "cs_uc", provider: "uc", label: "UC", sim: simUc });
    const qShow = await simQuark.createDirectory({ name: "巴西篇 (2021) {tmdb-128251}", parentId: "root" });
    const qS2 = await simQuark.createDirectory({ name: "Season 02", parentId: qShow });
    driveQuark.storage.listChildDirectories = async (parentId) => {
      if (parentId === "root") return [{ id: qShow, name: "巴西篇 (2021) {tmdb-128251}" }];
      if (parentId === qShow) return [{ id: qS2, name: "Season 02" }];
      return [];
    };

    let mirrorCalls = 0;
    const coordinator = new MultiDriveStorageV2({
      drives: [driveQuark, driveUc],
      primaryStorageId: "cs_uc",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "巴西篇",
        year: 2021,
        tmdbId: 128251,
        seasons: [2],
        workflowRunId: "run_no_mirror",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_quark" ? simQuark : simUc),
      resolveCandidate: () => ({ url: "https://pan.quark.cn/s/abcdef123456" }),
      rapidBridge: {
        tryLand: async () => false,
        mirrorEpisode: async () => {
          mirrorCalls += 1;
          return { landedNames: ["S02E01.mp4"] };
        },
      },
    });

    const result = await coordinator.transferCandidate({
      candidateId: "quark_candidate",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });

    expect(mirrorCalls).toBe(0);
    for (const id of result.materializedFileIds) expect(id.startsWith("cs_quark::")).toBe(true);
  });

  it("refusing a cross-brand transfer on a 115 home drive tells the agent to land on the link's own drive", async () => {
    // The agent asked to put a Quark link straight into 115 and got a bare refusal,
    // so it reported no_coverage while the show sat on Quark. The refusal must point
    // at the working path: omit storageId, Scout mirrors onto 115.
    const sim115 = new Storage115Simulator({ packs: {} });
    const simQuark = new Storage115Simulator({ packs: {} });
    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: sim115 });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克", sim: simQuark });

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, driveQuark],
      primaryStorageId: "cs_115",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "巴西篇",
        year: 2021,
        tmdbId: 128251,
        seasons: [2],
        workflowRunId: "run_refusal",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? sim115 : simQuark),
      resolveCandidate: () => ({ url: "https://pan.quark.cn/s/abcdef123456" }),
    });

    await expect(
      coordinator.transferCandidate({
        candidateId: "quark_link",
        intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
        storageId: "cs_115",
      }),
    ).rejects.toThrow(/mirrors the episode onto 115 automatically/);
  });
});
