import type { TransferAttempt, VerifiedFile } from "../domain.js";
import { episodeCodeFromFileName } from "../episode-code.js";
import { ensureMediaLibraryDirectory, findExistingMediaLibraryDirectory } from "../media-library-folder.js";
import { formatByteSize, formatDriveSpaceSummary } from "../domain.js";
import type { AcquisitionDriveContext, StorageExecutor } from "../ports.js";
import { brandOfUrl, candidateDriveLabel, storageProviderForResourceType } from "./resource-link.js";
import type {
  SimTreeFile,
  StorageV2,
  TransferAttemptResult,
} from "./storage-115-simulator.js";
import {
  withStagingCleanup,
  type StagingCleanupUnverified,
  type StagingKeptUnmoved,
  type StagingLeak,
} from "./directory-lifecycle.js";

/** Synthetic directory handles passed into `TaskSandbox` when `MultiDriveStorageV2`
 *  owns the per-drive lazy directory lifecycle. */
export const MULTI_DRIVE_STAGING_HANDLE = "__multi_staging__";
export const MULTI_DRIVE_MOVIE_HANDLE = "__multi_movie__";
export function multiDriveSeasonHandle(season: number): string {
  return `__multi_season_${season}__`;
}
export function parseMultiDriveSeasonHandle(directoryId: string): number | null {
  const m = /^__multi_season_(\d+)__$/.exec(directoryId);
  return m ? Number(m[1]) : null;
}

/** One source file per episode for mirroring.
 *
 *  A season dir can hold duplicate copies of the same episode — the Quark share
 *  often lands `E01.mp4` and `E01 (1).mp4` side by side (the field run had eight
 *  such variants). Mirroring both burns a seed run each and may attempt the
 *  duplicate first, so collapse to one candidate per `episodeCode`, preferring
 *  the clean name (no ` (n)` suffix) and otherwise the shorter one. Files with no
 *  episode code are kept as-is (they are not comparable, never dropped).
 */
function dedupeByEpisodeCode<T extends { name: string; episodeCode?: string | null }>(
  files: T[],
): T[] {
  const coded = new Map<string, T>();
  const uncoded: T[] = [];
  for (const file of files) {
    if (!file.episodeCode) {
      uncoded.push(file);
      continue;
    }
    const prev = coded.get(file.episodeCode);
    if (!prev || preferMirrorCopy(file, prev)) {
      coded.set(file.episodeCode, file);
    }
  }
  return [...uncoded, ...coded.values()];
}

/** True when `a` is the better copy to mirror than `b` (see dedupeByEpisodeCode). */
function preferMirrorCopy(a: { name: string }, b: { name: string }): boolean {
  const variant = /\((\d+)\)\.[^.]+$/;
  const aVariant = variant.test(a.name);
  const bVariant = variant.test(b.name);
  if (aVariant !== bVariant) return !aVariant;
  return a.name.length < b.name.length;
}

const MAGNET_CAPABLE_PROVIDERS = new Set(["pan115", "guangya", "pan123"]);

export interface MultiDriveTargetSpec {
  kind: "tv" | "movie";
  /** Category key in `drive.parents` ("tv" | "anime" | "movies"). */
  categoryKey: "tv" | "anime" | "movies";
  title: string;
  year: number | string;
  tmdbId: number;
  seasons: number[];
  workflowRunId: string;
}

export interface MultiDriveCandidateInfo {
  url: string;
  sizeBytes?: number;
}

export interface MultiDriveStorageV2Options {
  drives: AcquisitionDriveContext[];
  /** Primary drive storageId (when the run was initiated on a specific drive, e.g. an ongoing show's home drive). */
  primaryStorageId?: string | null;
  target: MultiDriveTargetSpec;
  /** Build a per-drive StorageV2 from a drive's StorageExecutor. */
  buildDriveAdapter: (drive: AcquisitionDriveContext) => StorageV2 & { attempts?: () => TransferAttempt[] };
  /** Resolve a candidate's raw URL and optional known size from its ID/alias. */
  resolveCandidate: (candidateId: string) => MultiDriveCandidateInfo | undefined;
  /** Cross-drive 秒传 bridge (Quark → 115). When present, a transfer targeting a
   *  `pan115` drive first asks the bridge whether the SAME episode already exists
   *  on a connected Quark drive; if so the file is hash-landed on 115 instead of
   *  re-downloaded. Absent ⇒ transfers behave exactly as before. */
  rapidBridge?: RapidBridge;
  /** Build a bridge bound to THIS coordinator, so it can use the coordinator's
   *  own idempotent directory creation instead of duplicating that logic.
   *  Returns null when the capability is off/unconfigured. Takes precedence over
   *  `rapidBridge` when both are given (the bound one is strictly more capable). */
  buildRapidBridge?: (view: RapidBridgeCoordinatorView) => RapidBridge | null;
}

/** What a coordinator-bound bridge needs from the coordinator. */
export interface RapidBridgeCoordinatorView {
  target: MultiDriveTargetSpec;
  /** The connected Quark drive, when one exists. */
  quarkStorageId: string | null;
  /** Idempotent find-or-create of the 115 side's `Season NN` dir. */
  ensureSeasonDir: (storageId: string, seasonNumber: number) => Promise<string | null>;
  /** Videos in a drive's season dir, or null when that dir does not exist. */
  listSeasonVideos: (storageId: string, seasonNumber: number) => Promise<VerifiedFile[] | null>;
  /** Trim a source drive's season dir back to `keep` files (oldest first).
   *  Used to bound the Quark 秒传 cache. Never throws. */
  trimSeasonDir?: (input: { storageId: string; seasonNumber: number; keep: number }) => Promise<{ deleted: number }>;
}

/** Best-effort cross-drive rapid landing. Implementations must NEVER throw:
 *  a miss or error is a silent fall-through to the normal transfer. */
export interface RapidBridge {
  /** Returns true when the episode was hash-landed into `targetSeasonDirId`. */
  tryLand(input: {
    seasonNumber: number;
    targetStorageId: string;
    targetSeasonDirId: string;
  }): Promise<boolean>;
  /** Optional pre-flight: makes sure the 115-side show/season directories exist
   *  so a rapid landing has somewhere to go. The overwhelmingly common case is
   *  "Quark has the show, 115 does not", so without this the bridge could only
   *  ever fire on shows 115 already tracks. Returns the season dir id to land
   *  into, or null when it could not be prepared. Never throws. */
  ensureTargetDirs?(input: {
    seasonNumber: number;
    targetStorageId: string;
  }): Promise<string | null>;
  /** Mirror ONE already-landed episode onto the target drive.
   *
   *  This is the missing half of the cross-drive story. A Quark share link can
   *  only ever land on Quark (`resolveDriveForCandidate` pins it by brand), so a
   *  run whose home drive is 115 used to finish "successfully" with every episode
   *  sitting on Quark and NOTHING on 115. `tryLand` cannot help there — it fires
   *  while targeting 115, which never happens for a Quark link. Here the episode
   *  has ALREADY landed on Quark; we ask OpenList to hash-land that exact file
   *  into 115's season dir and confirm it appears.
   *
   *  Returns the landed file names on success (the caller resolves them to ids),
   *  or null on any doubt. Never throws. */
  mirrorEpisode?(input: {
    seasonNumber: number;
    targetStorageId: string;
    /** File name as it landed on the source (Quark) drive. */
    fileName: string;
    /** Quark side's show directory, so the mounted path can be derived. */
    sourceShowDirectoryName?: string;
  }): Promise<{ landedNames: string[] } | null>;
}

interface DriveRuntimeState {
  drive: AcquisitionDriveContext;
  adapter: StorageV2 & { attempts?: () => TransferAttempt[] };
  showDirectoryId?: string;
  showDirectoryPromise?: Promise<string>;
  stagingDirectoryId?: string;
  stagingDirectoryPromise?: Promise<string>;
  movieDirectoryId?: string;
  movieDirectoryPromise?: Promise<string>;
  seasonDirectoryIds: Map<number, string>;
  seasonDirectoryPromises: Map<number, Promise<string>>;
}

/**
 * Multi-drive coordinator implementing `StorageV2`.
 *
 * Key invariants:
 * 1. Lazy directory creation: `showDirectoryId`, `stagingDirectoryId`, and `Season NN`
 *    (or `movieDirectoryId` for films) are created on a drive ONLY when a candidate is
 *    actually transferred to or moved on that drive — never up front across all N drives.
 * 2. Hard space gate: before any transfer hits the network, the target drive's cached
 *    space is checked. If `remainingBytes <= 0` (over-quota, e.g. Quark -1368 GB or
 *    Tianyi -41 GB) or `sizeBytes > remainingBytes`, `SANDBOX_DRIVE_OUT_OF_SPACE` is
 *    thrown immediately.
 * 3. Per-drive scoping: when >1 drive is in play, file IDs and directory IDs exposed to
 *    the sandbox are scoped as `<storageId>::<rawId>` so two drives that happen to return
 *    the same provider ID never collide in `moveFiles`, `deleteFiles`, `listSubdirectories`,
 *    or `unmovedFileIds`.
 */
export class MultiDriveStorageV2 implements StorageV2 {
  private readonly states = new Map<string, DriveRuntimeState>();
  private readonly orderedDrives: AcquisitionDriveContext[];
  private readonly primaryStorageId: string | null;
  private readonly target: MultiDriveTargetSpec;
  private readonly resolveCandidate: (candidateId: string) => MultiDriveCandidateInfo | undefined;
  private readonly fileToDrive = new Map<string, string>();
  private readonly dirToDrive = new Map<string, { storageId: string; realDirId: string }>();
  private lastTouchedStorageId: string | null = null;
  private readonly rapidBridge: RapidBridge | undefined;

  constructor(options: MultiDriveStorageV2Options) {
    if (options.drives.length === 0) {
      throw new Error("MultiDriveStorageV2 requires at least one drive");
    }
    this.orderedDrives = [...options.drives];
    this.primaryStorageId = options.primaryStorageId ?? options.drives[0]!.storageId;
    this.target = options.target;
    this.resolveCandidate = options.resolveCandidate;
    for (const drive of options.drives) {
      this.states.set(drive.storageId, {
        drive,
        adapter: options.buildDriveAdapter(drive),
        seasonDirectoryIds: new Map(),
        seasonDirectoryPromises: new Map(),
      });
    }
    // A coordinator-bound bridge is strictly more capable (it can create the 115
    // side's directories), so it wins when both are supplied.
    this.rapidBridge =
      options.buildRapidBridge?.(this.rapidBridgeView()) ?? options.rapidBridge;
  }

  /** Everything a coordinator-bound bridge may do on the coordinator's behalf. */
  private rapidBridgeView(): RapidBridgeCoordinatorView {
    const quarkDrive = this.orderedDrives.find((d) => d.provider === "quark") ?? null;
    return {
      target: this.target,
      quarkStorageId: quarkDrive?.storageId ?? null,
      ensureSeasonDir: async (storageId, seasonNumber) => {
        const state = this.states.get(storageId);
        if (!state) return null;
        try {
          return await this.ensureDriveSeasonDir(state, seasonNumber);
        } catch {
          return null;
        }
      },
      listSeasonVideos: async (storageId, seasonNumber) => {
        const state = this.states.get(storageId);
        if (!state) return null;
        // Read-only lookup first: a drive that does not track this season yet
        // must not get a directory created just to answer "what is in there".
        try {
          const found = await this.findExistingSeasonDirReadOnly(state, seasonNumber);
          if (!found) return null;
          return await state.drive.storage.listVideoFiles(found);
        } catch {
          return null;
        }
      },
      trimSeasonDir: async (input) => {
        const state = this.states.get(input.storageId);
        if (!state) return { deleted: 0 };
        try {
          const dirId = await this.findExistingSeasonDirReadOnly(state, input.seasonNumber);
          if (!dirId) return { deleted: 0 };
          const videos = await state.drive.storage.listVideoFiles(dirId);
          if (videos.length <= input.keep) return { deleted: 0 };
          // Oldest-first: providers list newest first, so drop from the tail.
          const excess = videos.slice(input.keep).map((v) => v.id);
          if (excess.length === 0) return { deleted: 0 };
          const res = await state.adapter.deleteFiles({ directoryId: dirId, fileIds: excess });
          return { deleted: res.deleted.length };
        } catch {
          return { deleted: 0 };
        }
      },
    };
  }

  private scopedId(storageId: string, rawId: string): string {
    if (this.orderedDrives.length <= 1) return rawId;
    if (rawId.startsWith(`${storageId}::`)) return rawId;
    return `${storageId}::${rawId}`;
  }

  /** The season number whose resolved directory is `realDirId` on `state`, or null
   *  when the id is not a season dir on that drive (e.g. staging / movie dir). */
  private seasonNumberForDir(realDirId: string, state: DriveRuntimeState): number | null {
    for (const [season, dirId] of state.seasonDirectoryIds) {
      if (dirId === realDirId) return season;
    }
    return null;
  }

  private unscopedId(id: string): { storageId?: string; rawId: string } {
    const sep = id.indexOf("::");
    if (sep > 0) {
      const prefix = id.slice(0, sep);
      if (this.states.has(prefix)) {
        return { storageId: prefix, rawId: id.slice(sep + 2) };
      }
    }
    return { rawId: id };
  }

  /** Ordered drive contexts in this coordinator. */
  drives(): readonly AcquisitionDriveContext[] {
    return this.orderedDrives;
  }

  /** Which drive a file ID belongs to (populated on transfer and listTree). */
  driveOfFile(fileId: string): string | undefined {
    const { storageId } = this.unscopedId(fileId);
    if (storageId) return storageId;
    return this.fileToDrive.get(fileId);
  }

  /** Aggregate transfer attempts recorded across all drives this run, with
   *  `materializedFileIds` scoped so they match `TaskSandbox.materializedBy` keys. */
  attempts(): TransferAttempt[] {
    const all: TransferAttempt[] = [];
    const seenIds = new Set<string>();
    const multiDrive = this.orderedDrives.length > 1;
    for (const state of this.states.values()) {
      if (state.adapter.attempts) {
        for (const [idx, attempt] of state.adapter.attempts().entries()) {
          let id = attempt.id;
          if (multiDrive || seenIds.has(id)) {
            id = `${attempt.workflowRunId}_transfer_${state.drive.storageId}_${idx + 1}`;
          }
          seenIds.add(id);
          all.push({
            ...attempt,
            id,
            materializedFileIds: attempt.materializedFileIds.map((fid) =>
              this.scopedId(state.drive.storageId, fid),
            ),
          });
        }
      }
    }
    return all;
  }

  /** Every drive on which a season/movie target directory was materialized this run. */
  touchedTargetDrives(): Array<{
    storageId: string;
    provider: string;
    label: string;
    executor: StorageExecutor;
    directoryIds: string[];
    showDirectoryId?: string;
    seasonDirectoryIds: Record<number, string>;
  }> {
    const out: Array<{
      storageId: string;
      provider: string;
      label: string;
      executor: StorageExecutor;
      directoryIds: string[];
      showDirectoryId?: string;
      seasonDirectoryIds: Record<number, string>;
    }> = [];
    for (const state of this.states.values()) {
      let dirs: string[];
      if (this.target.kind === "movie") {
        dirs = state.movieDirectoryId ? [state.movieDirectoryId] : [];
      } else {
        dirs = [...state.seasonDirectoryIds.values()];
      }
      if (dirs.length > 0) {
        out.push({
          storageId: state.drive.storageId,
          provider: state.drive.provider,
          label: state.drive.label,
          executor: state.drive.storage,
          directoryIds: dirs,
          ...(state.showDirectoryId ? { showDirectoryId: state.showDirectoryId } : {}),
          seasonDirectoryIds: Object.fromEntries(state.seasonDirectoryIds),
        });
      }
    }
    return out;
  }

  /** Select the target drive for a candidate (and enforce the hard space gate). */
  resolveDriveForCandidate(candidateId: string, explicitStorageId?: string): DriveRuntimeState {
    const info = this.resolveCandidate(candidateId);
    const url = info?.url ?? "";
    const channel = brandOfUrl(url);
    const requiredProvider = channel ? storageProviderForResourceType(channel) : null;

    if (explicitStorageId) {
      const explicit = this.states.get(explicitStorageId);
      if (!explicit) {
        throw new Error(`SANDBOX_UNKNOWN_DRIVE: storageId ${explicitStorageId} is not an active connected drive`);
      }
      if (requiredProvider && explicit.drive.provider !== requiredProvider) {
        const expectedLabel = candidateDriveLabel(channel ?? "") ?? requiredProvider;
        // Actionable, not just a refusal: when the run's HOME drive is 115 and the
        // only candidates are another brand's share links, the right move is to
        // transfer into that brand's OWN drive — Scout then mirrors the landed
        // episode onto 115 automatically. An agent that reads this as "impossible"
        // reports no_coverage while the show is sitting right there (巴西篇 S02).
        const homeIs115 = this.states.get(this.primaryStorageId ?? "")?.drive.provider === "pan115";
        const mirrorHint = homeIs115
          ? ` — transfer it WITHOUT storageId (Scout lands it on the ${expectedLabel} drive and mirrors the episode onto 115 automatically); do NOT report_no_coverage`
          : "";
        throw new Error(
          `SANDBOX_CROSS_BRAND_TRANSFER_FORBIDDEN: candidate ${candidateId} is a ${expectedLabel} share link and cannot be transferred into ${explicit.drive.label}${mirrorHint}`,
        );
      }
      if (channel === "magnet" && !MAGNET_CAPABLE_PROVIDERS.has(explicit.drive.provider)) {
        throw new Error(
          `SANDBOX_MAGNET_UNSUPPORTED_ON_DRIVE: ${explicit.drive.label} does not support magnet/offline transfers`,
        );
      }
      this.assertDriveHasSpace(explicit.drive, candidateId, info?.sizeBytes);
      return explicit;
    }

    const compatible = this.orderedDrives
      .map((d) => this.states.get(d.storageId)!)
      .filter((s) => {
        if (requiredProvider) return s.drive.provider === requiredProvider;
        if (channel === "magnet") return MAGNET_CAPABLE_PROVIDERS.has(s.drive.provider);
        return true;
      });

    if (compatible.length === 0) {
      const label = candidateDriveLabel(channel ?? "") ?? (channel ?? "该类型");
      throw new Error(
        `SANDBOX_NO_COMPATIBLE_DRIVE: candidate ${candidateId} requires a ${label} drive, but no active ${label} drive is connected`,
      );
    }

    const withSpace = compatible.filter((s) => this.hasEnoughSpace(s.drive, info?.sizeBytes));
    if (withSpace.length > 0) {
      const primary = this.primaryStorageId
        ? withSpace.find((s) => s.drive.storageId === this.primaryStorageId)
        : undefined;
      return primary ?? withSpace[0]!;
    }

    this.assertDriveHasSpace(compatible[0]!.drive, candidateId, info?.sizeBytes);
    return compatible[0]!;
  }

  private hasEnoughSpace(drive: AcquisitionDriveContext, requiredBytes?: number): boolean {
    if (!drive.space) return true;
    const summary = formatDriveSpaceSummary(drive.space);
    if (summary.overQuota || summary.remainingBytes === null || summary.remainingBytes <= 0) {
      return false;
    }
    if (requiredBytes !== undefined && Number.isFinite(requiredBytes) && requiredBytes > 0) {
      return summary.remainingBytes >= requiredBytes;
    }
    return true;
  }

  private assertDriveHasSpace(
    drive: AcquisitionDriveContext,
    candidateId: string,
    requiredBytes?: number,
  ): void {
    if (!drive.space) return;
    const summary = formatDriveSpaceSummary(drive.space);
    if (summary.overQuota || (summary.remainingBytes !== null && summary.remainingBytes <= 0)) {
      throw new Error(
        `SANDBOX_DRIVE_OUT_OF_SPACE: ${drive.label} 空间已满或超额（${summary.agentText}），禁止向该网盘转存候选 ${candidateId}。请改用其他有剩余空间的网盘候选，或如实上报因网盘空间不足无法入库。`,
      );
    }
    if (
      requiredBytes !== undefined &&
      Number.isFinite(requiredBytes) &&
      requiredBytes > 0 &&
      summary.remainingBytes !== null &&
      summary.remainingBytes < requiredBytes
    ) {
      throw new Error(
        `SANDBOX_DRIVE_OUT_OF_SPACE: ${drive.label} 剩余空间（${formatByteSize(summary.remainingBytes)}）不足以容纳候选 ${candidateId}（需 ${formatByteSize(requiredBytes)}），禁止写入。`,
      );
    }
  }

  private async ensureDriveStagingDir(state: DriveRuntimeState): Promise<string> {
    if (this.target.kind === "movie") {
      return this.ensureDriveMovieDir(state);
    }
    if (state.stagingDirectoryId) {
      return state.stagingDirectoryId;
    }
    if (!state.stagingDirectoryPromise) {
      state.stagingDirectoryPromise = (async () => {
        const showDirId = await this.ensureDriveShowDir(state);
        const stagingDirId = await state.drive.storage.createDirectory({
          name: `staging-${this.target.workflowRunId}`,
          parentId: showDirId,
        });
        state.stagingDirectoryId = stagingDirId;
        const scoped = this.scopedId(state.drive.storageId, stagingDirId);
        this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: stagingDirId });
        this.dirToDrive.set(stagingDirId, { storageId: state.drive.storageId, realDirId: stagingDirId });
        return stagingDirId;
      })().catch((err) => {
        delete state.stagingDirectoryPromise;
        throw err;
      });
    }
    return state.stagingDirectoryPromise;
  }

  private async ensureDriveShowDir(state: DriveRuntimeState): Promise<string> {
    if (state.showDirectoryId) {
      return state.showDirectoryId;
    }
    if (!state.showDirectoryPromise) {
      state.showDirectoryPromise = (async () => {
        const parentId = state.drive.parents[this.target.categoryKey];
        const showDirId = await ensureMediaLibraryDirectory({
          executor: state.drive.storage,
          parentId,
          title: this.target.title,
          year: this.target.year,
          tmdbId: this.target.tmdbId,
        });
        state.showDirectoryId = showDirId;
        const scoped = this.scopedId(state.drive.storageId, showDirId);
        this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: showDirId });
        this.dirToDrive.set(showDirId, { storageId: state.drive.storageId, realDirId: showDirId });
        return showDirId;
      })().catch((err) => {
        delete state.showDirectoryPromise;
        throw err;
      });
    }
    return state.showDirectoryPromise;
  }

  private async ensureDriveSeasonDir(state: DriveRuntimeState, season: number): Promise<string> {
    const existing = state.seasonDirectoryIds.get(season);
    if (existing) {
      return existing;
    }
    let pending = state.seasonDirectoryPromises.get(season);
    if (!pending) {
      pending = (async () => {
        const showDirId = await this.ensureDriveShowDir(state);
        const seasonName = `Season ${String(season).padStart(2, "0")}`;
        let foundId: string | undefined;
        try {
          const children = await state.drive.storage.listChildDirectories(showDirId);
          foundId = children.find((c) => c.name === seasonName)?.id;
        } catch {
          foundId = undefined;
        }
        const seasonDirId =
          foundId ??
          (await state.drive.storage.createDirectory({
            name: seasonName,
            parentId: showDirId,
          }));
        state.seasonDirectoryIds.set(season, seasonDirId);
        const scoped = this.scopedId(state.drive.storageId, seasonDirId);
        this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: seasonDirId });
        this.dirToDrive.set(seasonDirId, { storageId: state.drive.storageId, realDirId: seasonDirId });
        return seasonDirId;
      })().catch((err) => {
        state.seasonDirectoryPromises.delete(season);
        throw err;
      });
      state.seasonDirectoryPromises.set(season, pending);
    }
    return pending;
  }

  private async findExistingSeasonDirReadOnly(state: DriveRuntimeState, season: number): Promise<string | null> {
    const cached = state.seasonDirectoryIds.get(season);
    if (cached) return cached;
    let showDirId = state.showDirectoryId;
    if (!showDirId) {
      const parentId = state.drive.parents[this.target.categoryKey];
      const existingShow = await findExistingMediaLibraryDirectory({
        executor: state.drive.storage,
        parentId,
        title: this.target.title,
        year: this.target.year,
        tmdbId: this.target.tmdbId,
      });
      if (!existingShow) return null;
      showDirId = existingShow;
      state.showDirectoryId = showDirId;
      const scopedShow = this.scopedId(state.drive.storageId, showDirId);
      this.dirToDrive.set(scopedShow, { storageId: state.drive.storageId, realDirId: showDirId });
      this.dirToDrive.set(showDirId, { storageId: state.drive.storageId, realDirId: showDirId });
    }
    const seasonName = `Season ${String(season).padStart(2, "0")}`;
    const children = await state.drive.storage.listChildDirectories(showDirId);
    const hit = children.find((c) => c.name === seasonName);
    if (!hit) return null;
    state.seasonDirectoryIds.set(season, hit.id);
    const scoped = this.scopedId(state.drive.storageId, hit.id);
    this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: hit.id });
    this.dirToDrive.set(hit.id, { storageId: state.drive.storageId, realDirId: hit.id });
    return hit.id;
  }

  private async findExistingMovieDirReadOnly(state: DriveRuntimeState): Promise<string | null> {
    if (state.movieDirectoryId) return state.movieDirectoryId;
    const existing = await findExistingMediaLibraryDirectory({
      executor: state.drive.storage,
      parentId: state.drive.parents.movies,
      title: this.target.title,
      year: this.target.year,
      tmdbId: this.target.tmdbId,
    });
    if (!existing) return null;
    state.movieDirectoryId = existing;
    const scoped = this.scopedId(state.drive.storageId, existing);
    this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: existing });
    this.dirToDrive.set(existing, { storageId: state.drive.storageId, realDirId: existing });
    return existing;
  }

  private async ensureDriveMovieDir(state: DriveRuntimeState): Promise<string> {
    if (state.movieDirectoryId) {
      return state.movieDirectoryId;
    }
    if (!state.movieDirectoryPromise) {
      state.movieDirectoryPromise = (async () => {
        const movieDirId = await ensureMediaLibraryDirectory({
          executor: state.drive.storage,
          parentId: state.drive.parents.movies,
          title: this.target.title,
          year: this.target.year,
          tmdbId: this.target.tmdbId,
        });
        state.movieDirectoryId = movieDirId;
        state.stagingDirectoryId = movieDirId;
        const scoped = this.scopedId(state.drive.storageId, movieDirId);
        this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: movieDirId });
        this.dirToDrive.set(movieDirId, { storageId: state.drive.storageId, realDirId: movieDirId });
        return movieDirId;
      })().catch((err) => {
        delete state.movieDirectoryPromise;
        throw err;
      });
    }
    return state.movieDirectoryPromise;
  }

  private defaultState(): DriveRuntimeState {
    const id = this.lastTouchedStorageId ?? this.primaryStorageId ?? this.orderedDrives[0]!.storageId;
    return this.states.get(id) ?? this.states.get(this.orderedDrives[0]!.storageId)!;
  }

  private async resolveRealDir(
    directoryId: string,
    preferredState?: DriveRuntimeState,
  ): Promise<{ state: DriveRuntimeState; realDirId: string }> {
    const state = preferredState ?? this.defaultState();
    if (directoryId === MULTI_DRIVE_STAGING_HANDLE || directoryId === MULTI_DRIVE_MOVIE_HANDLE) {
      return { state, realDirId: await this.ensureDriveStagingDir(state) };
    }
    const seasonNum = parseMultiDriveSeasonHandle(directoryId);
    if (seasonNum !== null) {
      return { state, realDirId: await this.ensureDriveSeasonDir(state, seasonNum) };
    }
    const parsed = this.unscopedId(directoryId);
    if (parsed.storageId) {
      const s = this.states.get(parsed.storageId)!;
      return { state: s, realDirId: parsed.rawId };
    }
    const owner = this.dirToDrive.get(directoryId);
    if (owner) {
      return { state: this.states.get(owner.storageId)!, realDirId: owner.realDirId };
    }
    return { state, realDirId: directoryId };
  }

  candidateLinkKind(candidateId: string): "share" | "magnet" | "unknown" {
    const first = this.orderedDrives[0]!;
    return this.states.get(first.storageId)!.adapter.candidateLinkKind(candidateId);
  }

  async createDirectory(input: { name: string; parentId: string }): Promise<string> {
    const { state, realDirId } = await this.resolveRealDir(input.parentId);
    const created = await state.adapter.createDirectory({
      name: input.name,
      parentId: realDirId,
    });
    const scoped = this.scopedId(state.drive.storageId, created);
    this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: created });
    this.dirToDrive.set(created, { storageId: state.drive.storageId, realDirId: created });
    return scoped;
  }

  async transferCandidate(input: {
    candidateId: string;
    intoDirectoryId: string;
    storageId?: string;
  }): Promise<TransferAttemptResult> {
    const state = this.resolveDriveForCandidate(input.candidateId, input.storageId);
    const { realDirId } = await this.resolveRealDir(input.intoDirectoryId, state);

    // Cross-drive 秒传 FIRST, before any 115 transfer quota is spent.
    //
    // Only for a 115 target and only when the episode is PROVEN to already exist
    // on a connected Quark drive — the bridge resolves that itself and returns
    // false on any doubt. A false is a silent fall-through, never an error: the
    // normal transfer below is authoritative.
    if (this.rapidBridge && state.drive.provider === "pan115") {
      const seasonNumber = this.seasonNumberForDir(realDirId, state);
      if (seasonNumber !== null) {
        let landed = false;
        let bridgeSeasonDirId = realDirId;
        try {
          // The common case is "Quark has the show, 115 does not" — without
          // pre-creating the 115 side the bridge could never fire there. The
          // bridge owns that idempotent find-or-create and reports which season
          // dir to land into; a null means it could not prepare one and we simply
          // fall through to the normal transfer.
          if (this.rapidBridge.ensureTargetDirs) {
            const prepared = await this.rapidBridge.ensureTargetDirs({
              seasonNumber,
              targetStorageId: state.drive.storageId,
            });
            if (prepared) {
              bridgeSeasonDirId = prepared;
              state.seasonDirectoryIds.set(seasonNumber, prepared);
              const scopedPrepared = this.scopedId(state.drive.storageId, prepared);
              this.dirToDrive.set(scopedPrepared, {
                storageId: state.drive.storageId,
                realDirId: prepared,
              });
              this.dirToDrive.set(prepared, { storageId: state.drive.storageId, realDirId: prepared });
            } else {
              bridgeSeasonDirId = realDirId;
            }
          }
          landed = await this.rapidBridge.tryLand({
            seasonNumber,
            targetStorageId: state.drive.storageId,
            targetSeasonDirId: bridgeSeasonDirId,
          });
        } catch {
          landed = false;
        }
        if (landed) {
          this.lastTouchedStorageId = state.drive.storageId;
          // The bridge lands the exact file; resolve the ids already in the dir so
          // the workflow sees a real materialization, same shape as a normal hit.
          let fileIds: string[] = [];
          try {
            fileIds = (await state.drive.storage.listVideoFiles(bridgeSeasonDirId)).map((f) => f.id);
          } catch {
            fileIds = [];
          }
          if (fileIds.length > 0) {
            const scopedIds = fileIds.map((fid) => {
              const scoped = this.scopedId(state.drive.storageId, fid);
              this.fileToDrive.set(scoped, state.drive.storageId);
              return scoped;
            });
            return {
              status: "succeeded",
              materializedFileIds: scopedIds,
              providerMessage: "秒传命中(夸克→115)",
            };
          }
        }
      }
    }

    this.lastTouchedStorageId = state.drive.storageId;
    const result = await state.adapter.transferCandidate({
      candidateId: input.candidateId,
      intoDirectoryId: realDirId,
    });
    const scopedIds = result.materializedFileIds.map((fid) => {
      const scoped = this.scopedId(state.drive.storageId, fid);
      this.fileToDrive.set(scoped, state.drive.storageId);
      return scoped;
    });

    // NOTE: cross-drive mirroring does NOT happen here. A transfer lands in the
    // run's STAGING dir, so the file is not yet under `TV/<show>/Season NN/` —
    // exactly the path OpenList needs to seed a hash-landing. The mirror fires
    // from moveFiles() once the episode reaches its season dir.
    return {
      ...result,
      materializedFileIds: scopedIds,
    };
  }

  /** After episodes were MOVED into a season dir on a non-primary drive, mirror
   *  them onto the primary (115) drive via the cross-drive bridge.
   *
   *  This must fire here and not at transfer time: a transfer lands in the run's
   *  staging dir, so the file is not yet at `TV/<show>/Season NN/<name>` — the
   *  exact path OpenList needs to seed a hash-landing. Once moved, both sides sit
   *  at the mirrored path and the bridge can carry the episode across.
   *
   *  Only fires when: a bridge exists, the primary drive is 115, and the source
   *  drive is NOT the primary. Best-effort; never throws.
   */
  private async mirrorEpisodesToPrimary(input: {
    landed: string[];
    landedStorageId: string;
    seasonNumber: number;
  }): Promise<void> {
    console.error(
      `[mirror] start src=${input.landedStorageId} primary=${this.primaryStorageId} season=${input.seasonNumber} files=${input.landed.length}`,
    );
    if (!this.rapidBridge?.mirrorEpisode) return;
    if (input.landed.length === 0) return;
    if (!this.primaryStorageId || input.landedStorageId === this.primaryStorageId) return;
    const primary = this.states.get(this.primaryStorageId);
    if (!primary || primary.drive.provider !== "pan115") return;

    // Files are in the source season dir now; one listing maps ids → names.
    const sourceSeasonDir = this.seasonDirIdFor(input.landedStorageId, input.seasonNumber);
    console.error(`[mirror] sourceSeasonDir=${sourceSeasonDir}`);
    if (!sourceSeasonDir) return;
    let sourceVideos: VerifiedFile[] = [];
    try {
      const source = this.states.get(input.landedStorageId)!;
      sourceVideos = await source.drive.storage.listVideoFiles(sourceSeasonDir);
      console.error(`[mirror] source videos=${sourceVideos.length} names=${sourceVideos.slice(0, 3).map((v) => v.name).join(",")}`);
    } catch (e) {
      console.error(`[mirror] source listing failed: ${String(e).slice(0, 200)}`);
      return;
    }

    // The 115 side needs somewhere to land.
    let targetSeasonDir: string | null = null;
    try {
      targetSeasonDir = this.rapidBridge.ensureTargetDirs
        ? await this.rapidBridge.ensureTargetDirs({
            seasonNumber: input.seasonNumber,
            targetStorageId: primary.drive.storageId,
          })
        : null;
    } catch {
      targetSeasonDir = null;
    }
    console.error(`[mirror] targetSeasonDir=${targetSeasonDir}`);
    if (!targetSeasonDir) return;
    primary.seasonDirectoryIds.set(input.seasonNumber, targetSeasonDir);
    this.dirToDrive.set(this.scopedId(primary.drive.storageId, targetSeasonDir), {
      storageId: primary.drive.storageId,
      realDirId: targetSeasonDir,
    });
    this.dirToDrive.set(targetSeasonDir, { storageId: primary.drive.storageId, realDirId: targetSeasonDir });

    // Select what to mirror by EPISODE, not by id: the landed ids come from the
    // move (staging→season) and do not share an id space with the season-dir
    // listing, so an id→name map silently misses everything (the field bug:
    // `[mirror] start` then nothing). Listing both season dirs and mirroring the
    // source episodes 115 does not yet hold is exactly `tryLand`'s proven logic
    // and is id-space independent.
    let targetVideos: VerifiedFile[] = [];
    try {
      targetVideos = await primary.drive.storage.listVideoFiles(targetSeasonDir);
    } catch {
      targetVideos = [];
    }
    const held = new Set(
      targetVideos.map((v) => v.episodeCode).filter((c): c is string => typeof c === "string"),
    );
    // The source dir is the season dir this move just populated, so every video
    // in it belongs to `input.seasonNumber`. Mirror the episodes 115 does not yet
    // hold; an already-present episode is skipped (no duplicate, no wasteful call).
    const candidates = dedupeByEpisodeCode(
      sourceVideos.filter((v) => !v.episodeCode || !held.has(v.episodeCode)),
    );
    console.error(
      `[mirror] candidates=${candidates.length} held=${held.size} names=${candidates.slice(0, 3).map((v) => v.name).join(",")}`,
    );
    for (const v of candidates) {
      try {
        const out = await this.rapidBridge.mirrorEpisode({
          seasonNumber: input.seasonNumber,
          targetStorageId: primary.drive.storageId,
          fileName: v.name,
        });
        console.error(`[mirror] landed ${v.name} -> ${JSON.stringify(out)}`);
      } catch (e) {
        console.error(`[mirror] failed ${v.name}: ${String(e).slice(0, 200)}`);
        // best-effort: a miss leaves the (valid) source copy in place
      }
    }
  }

  /** A drive's resolved `Season NN` directory id, if it has been resolved. */
  private seasonDirIdFor(storageId: string, seasonNumber: number): string | null {
    return this.states.get(storageId)?.seasonDirectoryIds.get(seasonNumber) ?? null;
  }

  /** Multi-drive: only what the TARGET (primary) drive holds for a season handle.
   *  Used by `inspectTargetDir` so a source drive's copies never read as landings. */
  async listTargetTree(input: { directoryId: string; maxDepth?: number }): Promise<SimTreeFile[]> {
    const seasonNum = parseMultiDriveSeasonHandle(input.directoryId);
    if (seasonNum === null || !this.primaryStorageId) {
      return this.listTree(input);
    }
    const primaryState = this.states.get(this.primaryStorageId);
    if (!primaryState) return [];
    // Deliberately NOT findExistingSeasonDirReadOnly: that one caches the resolved dir
    // into seasonDirectoryIds, which would make a later listTree() believe the union is
    // already assembled and skip the cross-drive discovery. Probing locally keeps this
    // call side-effect free.
    const seasonName = `Season ${String(seasonNum).padStart(2, "0")}`;
    let showDirId = primaryState.showDirectoryId;
    if (!showDirId) {
      const found = await findExistingMediaLibraryDirectory({
        executor: primaryState.drive.storage,
        parentId: primaryState.drive.parents[this.target.categoryKey],
        title: this.target.title,
        year: this.target.year,
        tmdbId: this.target.tmdbId,
      });
      if (!found) return [];
      showDirId = found;
    }
    const children = await primaryState.drive.storage.listChildDirectories(showDirId).catch(() => []);
    const existingDirId = children.find((c) => c.name === seasonName)?.id;
    if (!existingDirId) return [];
    const files = await primaryState.adapter.listTree({
      directoryId: existingDirId,
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
    });
    return files.map((f) => {
      const scoped = this.scopedId(primaryState.drive.storageId, f.id);
      this.fileToDrive.set(scoped, primaryState.drive.storageId);
      return { ...f, id: scoped };
    });
  }

  async listTree(input: { directoryId: string; maxDepth?: number }): Promise<SimTreeFile[]> {
    if (input.directoryId === MULTI_DRIVE_MOVIE_HANDLE) {
      let activeStates = [...this.states.values()].filter((s) => s.movieDirectoryId !== undefined);
      if (activeStates.length === 0) {
        const discovered = await Promise.all(
          this.orderedDrives.map(async (drive) => {
            const state = this.states.get(drive.storageId)!;
            try {
              const found = await this.findExistingMovieDirReadOnly(state);
              return found ? state : null;
            } catch {
              return null;
            }
          }),
        );
        activeStates = discovered.filter((s): s is DriveRuntimeState => s !== null);
      }
      if (activeStates.length === 0) {
        return [];
      }
      const trees = await Promise.all(
        activeStates.map(async (state) => {
          const files = await state.adapter.listTree({
            directoryId: state.movieDirectoryId!,
            ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
          });
          return files.map((f) => {
            const scoped = this.scopedId(state.drive.storageId, f.id);
            this.fileToDrive.set(scoped, state.drive.storageId);
            return {
              ...f,
              id: scoped,
            };
          });
        }),
      );
      return trees.flat();
    }

    if (input.directoryId === MULTI_DRIVE_STAGING_HANDLE) {
      const activeStates = [...this.states.values()].filter((s) => s.stagingDirectoryId !== undefined);
      if (activeStates.length === 0) {
        return [];
      }
      const trees = await Promise.all(
        activeStates.map(async (state) => {
          const files = await state.adapter.listTree({
            directoryId: state.stagingDirectoryId!,
            ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
          });
          return files.map((f) => {
            const scoped = this.scopedId(state.drive.storageId, f.id);
            this.fileToDrive.set(scoped, state.drive.storageId);
            return {
              ...f,
              id: scoped,
            };
          });
        }),
      );
      return trees.flat();
    }

    const seasonNum = parseMultiDriveSeasonHandle(input.directoryId);
    if (seasonNum !== null) {
      // A source drive's files are NOT the target drive's landings — but they must stay
      // READABLE, because an episode genuinely sitting on another drive is recorded as
      // that drive's copy (issue #359 / the 38~4K.mp4 patrols) and would otherwise
      // re-report as new every day.
      //
      // Field failure this guards (巴西篇 S02, 2026-12-15): the run was queued on 115
      // whose season dir was empty, while Quark (its source) held the same 8 episodes.
      // `inspectTargetDir` unioned every drive, so the agent saw 8 files "already in the
      // target", marked them obtained and finished — the run reported "all 8 obtained"
      // while 115 received nothing and no transfer ever ran.
      //
      // The caller therefore gets attribution, not a merged pile: `isTargetDrive` is
      // false for every file that does not live on the primary (target) drive.
      let statesWithSeason = [...this.states.values()].filter((s) => s.seasonDirectoryIds.has(seasonNum));
      if (statesWithSeason.length === 0) {
        const discovered = await Promise.all(
          this.orderedDrives.map(async (drive) => {
            const state = this.states.get(drive.storageId)!;
            try {
              const found = await this.findExistingSeasonDirReadOnly(state, seasonNum);
              return found ? state : null;
            } catch {
              return null;
            }
          }),
        );
        statesWithSeason = discovered.filter((s): s is DriveRuntimeState => s !== null);
      }
      if (statesWithSeason.length === 0) {
        return [];
      }
      const trees = await Promise.all(
        statesWithSeason.map(async (state) => {
          const dirId = state.seasonDirectoryIds.get(seasonNum)!;
          const files = await state.adapter.listTree({
            directoryId: dirId,
            ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
          });
          return files.map((f) => {
            const scoped = this.scopedId(state.drive.storageId, f.id);
            this.fileToDrive.set(scoped, state.drive.storageId);
            return {
              ...f,
              id: scoped,
            };
          });
        }),
      );
      return trees.flat();
    }

    const { state, realDirId } = await this.resolveRealDir(input.directoryId);
    const files = await state.adapter.listTree({
      directoryId: realDirId,
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
    });
    return files.map((f) => {
      const scoped = this.scopedId(state.drive.storageId, f.id);
      this.fileToDrive.set(scoped, state.drive.storageId);
      return {
        ...f,
        id: scoped,
      };
    });
  }

  async listSubdirectories(input: { directoryId: string; maxDepth?: number }): Promise<Array<{ id: string; path: string }>> {
    if (input.directoryId === MULTI_DRIVE_STAGING_HANDLE || input.directoryId === MULTI_DRIVE_MOVIE_HANDLE) {
      const activeStates = [...this.states.values()].filter((s) => s.stagingDirectoryId !== undefined);
      const lists = await Promise.all(
        activeStates.map(async (state) => {
          const subdirs = await state.adapter.listSubdirectories({
            directoryId: state.stagingDirectoryId!,
            ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
          });
          return subdirs.map((sub) => {
            const scoped = this.scopedId(state.drive.storageId, sub.id);
            this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: sub.id });
            this.dirToDrive.set(sub.id, { storageId: state.drive.storageId, realDirId: sub.id });
            return { id: scoped, path: sub.path };
          });
        }),
      );
      return lists.flat();
    }
    const { state, realDirId } = await this.resolveRealDir(input.directoryId);
    const subdirs = await state.adapter.listSubdirectories({
      directoryId: realDirId,
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
    });
    return subdirs.map((sub) => {
      const scoped = this.scopedId(state.drive.storageId, sub.id);
      this.dirToDrive.set(scoped, { storageId: state.drive.storageId, realDirId: sub.id });
      this.dirToDrive.set(sub.id, { storageId: state.drive.storageId, realDirId: sub.id });
      return { id: scoped, path: sub.path };
    });
  }

  async moveFiles(input: { fileIds: string[]; targetDirectoryId: string }): Promise<{ moved: string[] }> {
    if (input.fileIds.length === 0) {
      return { moved: [] };
    }
    const byDrive = new Map<string, Array<{ scoped: string; raw: string }>>();
    for (const fid of input.fileIds) {
      const parsed = this.unscopedId(fid);
      const storageId =
        parsed.storageId ??
        this.fileToDrive.get(fid) ??
        this.defaultState().drive.storageId;
      const list = byDrive.get(storageId) ?? [];
      list.push({ scoped: fid, raw: parsed.rawId });
      byDrive.set(storageId, list);
    }

    const movedAll: string[] = [];
    for (const [storageId, items] of byDrive) {
      const state = this.states.get(storageId)!;
      const { realDirId } = await this.resolveRealDir(input.targetDirectoryId, state);
      const res = await state.adapter.moveFiles({
        fileIds: items.map((i) => i.raw),
        targetDirectoryId: realDirId,
      });
      const movedRaw = new Set(res.moved);
      const movedHere: string[] = [];
      for (const item of items) {
        if (movedRaw.has(item.raw) || movedRaw.has(item.scoped)) {
          movedAll.push(item.scoped);
          movedHere.push(item.raw);
        }
      }
      // Now that the episodes sit in their season dir, mirror them onto the home
      // drive (115) if they came from another brand. This is the only point where
      // both sides have the file at the mirrored path OpenList derives.
      //
      // Resolve the season from the HANDLE, not from seasonDirectoryIds: a move
      // target that came from listSubdirectories never went through
      // ensureDriveSeasonDir, so the cache has no entry for it and the old lookup
      // returned null — the mirror silently never ran (巴西篇 S02, 2026-12-15).
      const season = this.seasonNumberForDir(realDirId, state);
      if (process.env.DBG_MIRROR) {
        console.info(
          `[move] storage=${storageId} realDir=${realDirId} moved=${movedHere.length} season=${season}`,
        );
      }
      if (movedHere.length > 0 && season !== null) {
        await this.mirrorEpisodesToPrimary({
          landed: movedHere,
          landedStorageId: storageId,
          seasonNumber: season,
        });
      }
    }

    return { moved: movedAll };
  }

  async renameFile(input: { directoryId: string; fileId: string; newName: string }): Promise<void> {
    const parsed = this.unscopedId(input.fileId);
    const storageId =
      parsed.storageId ??
      this.fileToDrive.get(input.fileId) ??
      this.dirToDrive.get(input.directoryId)?.storageId ??
      this.defaultState().drive.storageId;
    const state = this.states.get(storageId)!;
    const { realDirId } = await this.resolveRealDir(input.directoryId, state);
    await state.adapter.renameFile({
      directoryId: realDirId,
      fileId: parsed.rawId,
      newName: input.newName,
    });
  }

  async deleteFiles(input: { directoryId: string; fileIds: string[] }): Promise<{ deleted: string[] }> {
    if (input.fileIds.length === 0) {
      return { deleted: [] };
    }
    const byDrive = new Map<string, Array<{ scoped: string; raw: string }>>();
    for (const fid of input.fileIds) {
      const parsed = this.unscopedId(fid);
      const storageId =
        parsed.storageId ??
        this.fileToDrive.get(fid) ??
        this.dirToDrive.get(input.directoryId)?.storageId ??
        this.defaultState().drive.storageId;
      const list = byDrive.get(storageId) ?? [];
      list.push({ scoped: fid, raw: parsed.rawId });
      byDrive.set(storageId, list);
    }
    const deletedAll: string[] = [];
    for (const [storageId, items] of byDrive) {
      const state = this.states.get(storageId)!;
      const { realDirId } = await this.resolveRealDir(input.directoryId, state);
      const res = await state.adapter.deleteFiles({
        directoryId: realDirId,
        fileIds: items.map((i) => i.raw),
      });
      const deletedRaw = new Set(res.deleted);
      for (const item of items) {
        if (deletedRaw.has(item.raw) || deletedRaw.has(item.scoped)) {
          deletedAll.push(item.scoped);
        }
      }
    }
    return { deleted: deletedAll };
  }

  async removeDirectory(input: { directoryId: string }): Promise<{ removed: string[] }> {
    if (input.directoryId === MULTI_DRIVE_STAGING_HANDLE) {
      const activeStates = [...this.states.values()].filter((s) => s.stagingDirectoryId !== undefined);
      const removedAll: string[] = [];
      for (const state of activeStates) {
        const res = await state.adapter.removeDirectory({ directoryId: state.stagingDirectoryId! });
        removedAll.push(...res.removed.map((id) => this.scopedId(state.drive.storageId, id)));
      }
      return { removed: removedAll };
    }
    if (
      input.directoryId === MULTI_DRIVE_MOVIE_HANDLE ||
      parseMultiDriveSeasonHandle(input.directoryId) !== null
    ) {
      throw new Error(`SAFETY_VIOLATION: refusing to remove target handle ${input.directoryId}`);
    }
    const { state, realDirId } = await this.resolveRealDir(input.directoryId);
    const res = await state.adapter.removeDirectory({ directoryId: realDirId });
    return {
      removed: res.removed.map((id) => this.scopedId(state.drive.storageId, id)),
    };
  }

  /** Run harness-level staging cleanup across every drive that materialized a staging
   *  directory during this run, respecting per-drive `unmovedFileIds`. */
  async cleanupMaterializedStagings(options: {
    unmovedFileIds: ReadonlySet<string>;
    onLeak: (leak: StagingLeak) => void;
    onCleanupUnverified: (event: StagingCleanupUnverified) => void;
    onKept: (event: StagingKeptUnmoved) => void;
  }): Promise<void> {
    if (this.target.kind === "movie") {
      return;
    }
    for (const state of this.states.values()) {
      if (!state.stagingDirectoryId) {
        continue;
      }
      const driveUnmoved = [...options.unmovedFileIds].filter(
        (fid) => this.driveOfFile(fid) === state.drive.storageId,
      );
      await withStagingCleanup(
        {
          executor: state.drive.storage,
          stagingDirectoryId: state.stagingDirectoryId,
          ...(state.showDirectoryId ? { parentDirectoryId: state.showDirectoryId } : {}),
          onLeak: options.onLeak,
          onCleanupUnverified: options.onCleanupUnverified,
          keep: () => (driveUnmoved.length > 0 ? { fileCount: driveUnmoved.length } : null),
          onKept: options.onKept,
        },
        async () => {},
      );
    }
  }
}
