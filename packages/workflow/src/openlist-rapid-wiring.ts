/**
 * Production wiring for the OpenList 秒传 (rapid-upload) fallback.
 *
 * The pieces (`OpenListRapidClient`, `OpenListRapidFallback`) shipped in #5 but
 * nothing ever CONSTRUCTED them — so the capability had no caller and could not
 * fire in production. This module is that caller's factory: it reads the
 * connection facts from env and builds a ready-to-inject `RapidFallbackPort`,
 * or returns `null` when the feature is off/unconfigured so the 115 executor
 * behaves EXACTLY as before (opt-in, zero behaviour change by default).
 *
 * Design notes:
 *  - All-or-nothing: if the feature flag is off, or any REQUIRED fact is blank,
 *    we return `null` rather than a half-configured fallback. A partially wired
 *    rapid path would fail at transfer time for every candidate — worse than
 *    simply not having it.
 *  - Target resolution is by path (`quarkPath` on the candidate payload), NOT by
 *    hashing: OpenList computes SHA1 itself from the mounted file (see
 *    `.work/design-openlist-rapid.md` §3.4). Scout only says WHERE the file lives.
 */

import type { ResourceCandidate, VerifiedFile } from "./domain.js";
import { OpenListRapidClient } from "./openlist-rapid-client.js";
import { OpenListRapidFallback, type RapidCandidateFacts } from "./openlist-rapid-fallback.js";
import type { RapidBridge } from "./acquisition-v2/multi-drive-storage.js";

/** Env keys consumed by {@link createRapidFallbackFromEnv}. Kept as constants so
 *  the settings page / docs / tests all reference one spelling. */
export const RAPID_ENV_KEYS = {
  enabled: "OPENLIST_RAPID_ENABLED",
  baseUrl: "OPENLIST_BASE_URL",
  token: "OPENLIST_TOKEN",
  quarkMount: "OPENLIST_QUARK_MOUNT",
  targetMount: "OPENLIST_TARGET_MOUNT",
  seedWorkDir: "OPENLIST_SEED_WORK_DIR",
  /** How many mirrored episodes to keep on the Quark drive as a 秒传 cache.
   *  0 (default) = delete each episode right after it lands on 115; N > 0 = keep
   *  the N most recent and roll the rest off oldest-first on every mirror. */
  quarkCacheMaxFiles: "OPENLIST_QUARK_CACHE_MAX_FILES",
} as const;

/** Default seed landing dir. OpenList has NO bare `/Local` mount — only its
 *  sub-mounts exist (`/Local/Movies`, `/Local/TV`, ...). A path under a missing
 *  mount fails the async seed task with `storage not found`, so the default must
 *  point at a real one. Override with OPENLIST_SEED_WORK_DIR. */
export const DEFAULT_SEED_WORK_DIR = "/Local/TV";

/** Seed-artifact retention. Measured on real data: a `.oss` seed for a 1.5 GiB
 *  file is 859 bytes, so the cap is about COUNT safety, not disk pressure —
 *  8 MiB ≈ 9,700 seeds, far beyond any realistic backlog, while still bounding a
 *  runaway loop. Age is the primary limit: a seed older than a week belongs to a
 *  transfer that finished long ago. Both overridable via env. */
export const SEED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const SEED_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

export interface RapidWiringDeps {
  /** List the 115 destination directory so a hit can be resolved to file ids.
   *  Injected because listing is the caller's executor, not OpenList. */
  listLanded: (directoryId: string) => Promise<VerifiedFile[]>;
  /** Optional hook for observability/telemetry on a confirmed hit. */
  onRapidHit?: (input: {
    candidateId: string;
    fileName: string;
    outcome: { ok: boolean; method: string };
  }) => void;
}

/** Trimmed, non-empty env read. */
function read(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? "").trim();
}

/** A candidate carries the Quark-side location under this payload key once the
 *  Quark executor has landed (or matched) the file. Kept as a string constant so
 *  the writer and the reader cannot drift. */
export const QUARK_PATH_PAYLOAD_KEY = "quarkPath";

/** Resolve a candidate's Quark location into the facts the fallback needs.
 *
 *  `quarkPath` is a MOUNT-RELATIVE path shaped `CategoryDirectory/ShowDir[...]/file.ext`
 *  (e.g. `TV/Show (2024) {tmdb-1}/Season 01/ep01.mkv`). We split off the file name
 *  and the trailing season dir, and pass the rest through as the 115 target so the
 *  two sides mirror each other. Returns null (→ skip rapid, silently) when the
 *  candidate has no location, which is the common case for a plain PanSou hit. */
export function resolveRapidFacts(
  candidate: ResourceCandidate,
): RapidCandidateFacts | null {
  const raw = candidate.providerPayload?.[QUARK_PATH_PAYLOAD_KEY];
  if (typeof raw !== "string") {
    return null;
  }
  const path = raw.trim().replace(/^\/+/, "");
  if (path.length === 0) {
    return null;
  }
  const segments = path.split("/").filter((s) => s.length > 0);
  if (segments.length < 2) {
    // Need at least `<category>/<file>`; a bare file has no category to mirror.
    return null;
  }
  const fileName = segments[segments.length - 1] as string;
  const categoryDirectory = segments[0] as string;
  const middle = segments.slice(1, -1);
  // A trailing `Season NN` segment is treated as the season dir; everything
  // between the category and that is the show directory.
  const last = middle[middle.length - 1];
  const hasSeason = typeof last === "string" && /^season\s*\d+$/i.test(last.trim());
  const seasonDirectory = hasSeason ? (last as string) : undefined;
  const showSegments = hasSeason ? middle.slice(0, -1) : middle;
  const showDirectory = showSegments.join("/");
  if (showDirectory.length === 0) {
    return null;
  }
  return {
    categoryDirectory,
    showDirectory,
    ...(seasonDirectory !== undefined ? { seasonDirectory } : {}),
    fileName,
    // The 115 side mirrors the Quark layout, so the target directory is the
    // Quark path minus the file name.
    targetDirectory: segments.slice(0, -1).join("/"),
  };
}

/**
 * Build a ready-to-inject rapid fallback, or `null` when disabled/unconfigured.
 *
 * Required when enabled: token (the one fact with no safe default). The rest have
 * defaults matching this deployment; a wrong mount still fails closed because the
 * OpenList call returns an error and the fallback falls through to a real transfer.
 * Missing the token → `null` (fail-closed: no rapid, normal transfer only).
 */
export function createRapidFallbackFromEnv(
  env: Record<string, string | undefined>,
  deps: RapidWiringDeps,
): OpenListRapidFallback | null {
  if (read(env, RAPID_ENV_KEYS.enabled).toLowerCase() !== "true") {
    return null;
  }
  const baseUrl = read(env, RAPID_ENV_KEYS.baseUrl) || "http://127.0.0.1:2999";
  const token = read(env, RAPID_ENV_KEYS.token);
  const quarkMount = read(env, RAPID_ENV_KEYS.quarkMount) || "/QuarkCookies";
  const targetMount = read(env, RAPID_ENV_KEYS.targetMount) || "/115";
  const seedWorkDir = read(env, RAPID_ENV_KEYS.seedWorkDir) || DEFAULT_SEED_WORK_DIR;
  if (token.length === 0) {
    return null;
  }

  const client = new OpenListRapidClient({
    baseUrl,
    token,
    seedWorkDir,
    quarkMount,
    targetMount,
  });

  return new OpenListRapidFallback({
    client,
    resolveTarget: resolveRapidFacts,
    listLanded: deps.listLanded,
    ...(deps.onRapidHit ? { onRapidHit: deps.onRapidHit } : {}),
  });
}

/** What the bridge needs to know about the run's drives, resolved lazily so the
 *  storage coordinator can hand it over at construction while the season
 *  directories are still being created on demand. */
export interface RapidBridgeDriveView {
  /** Drive that must receive the file (`pan115`). */
  targetStorageId: string;
  /** Category key the show lives under on both drives ("tv" | "anime" | "movies"). */
  categoryKey: "tv" | "anime" | "movies";
  /** Show directory NAME as created on both drives (they mirror each other). */
  showDirectoryName: string;
  /** A connected Quark drive, or null when none is connected (→ no bridge). */
  quark: {
    storageId: string;
    /** Lists the Quark season dir's videos; null when the dir does not exist. */
    listSeasonVideos: (seasonNumber: number) => Promise<VerifiedFile[] | null>;
  } | null;
  /** Lists the 115 season dir's videos (used to confirm the landing). */
  listTargetSeasonVideos: (seasonNumber: number) => Promise<VerifiedFile[]>;
  /** Idempotent find-or-create of the 115 side's show + `Season NN` dirs.
   *  Supplied by the storage coordinator (it owns the executors and the
   *  category parent ids). Returns the season dir id, or null when it could not
   *  be prepared. Omitted ⇒ no auto-create, and the bridge only fires on shows
   *  115 already tracks. */
  ensureTargetSeasonDir?: (seasonNumber: number) => Promise<string | null>;
  /** Optional: trim the Quark season dir back to `keep` files (oldest-first).
   *  Supplied by the coordinator so the bridge stays free of executor details.
   *  Called after a successful mirror when the cache is bounded. */
  trimSourceSeasonDir?: (input: {
    seasonNumber: number;
    keep: number;
  }) => Promise<{ deleted: number }>;
}

/** Episode-code matcher: prefers an exact `SxxExx`, falls back to the season-
 *  agnostic `S??Exx` form the verifier produces for names without a season. */
function sameEpisode(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const episodeOf = (code: string): string | null => {
    const m = /^S(?:\d{2}|\?\?)E(\d{2,3})$/.exec(code);
    return m ? String(Number(m[1])) : null;
  };
  const ea = episodeOf(a);
  const eb = episodeOf(b);
  return ea !== null && ea === eb;
}

/** The mount-relative show + season directory both drives mirror.
 *  `TV|Anime|Movies/<show>` with a trailing `/Season NN` for non-movie
 *  categories (movies keep a single flat directory). Shared by `tryLand` and
 *  `mirrorEpisode` so the two never drift on the layout they ask OpenList to
 *  hash-land into. */
function showSeasonRelativeDir(
  view: Pick<RapidBridgeDriveView, "categoryKey" | "showDirectoryName">,
  seasonNumber: number,
): { showPath: string; seasonSegment: string } {
  const category =
    view.categoryKey === "movies" ? "Movies" : view.categoryKey === "anime" ? "Anime" : "TV";
  const showPath = `${category}/${view.showDirectoryName}`;
  const seasonSegment =
    view.categoryKey === "movies" ? "" : `/Season ${String(seasonNumber).padStart(2, "0")}`;
  return { showPath, seasonSegment };
}

/**
 * Build the Quark → 115 秒传 bridge, or `null` when the capability is off.
 *
 * Flow per transfer: list the Quark side's season dir → find a video whose
 * episode code matches one 115 does not already hold → ask OpenList to hash-land
 * that exact Quark file into the 115 season dir → confirm it appears. Any
 * uncertainty (no Quark drive, no matching file, API error) returns false so the
 * caller falls through to a normal transfer. It never throws.
 */
export function createRapidBridgeFromEnv(
  env: Record<string, string | undefined>,
  view: RapidBridgeDriveView,
): RapidBridge | null {
  if (read(env, RAPID_ENV_KEYS.enabled).toLowerCase() !== "true") {
    return null;
  }
  const token = read(env, RAPID_ENV_KEYS.token);
  if (token.length === 0 || !view.quark) {
    return null;
  }
  const baseUrl = read(env, RAPID_ENV_KEYS.baseUrl) || "http://127.0.0.1:2999";
  const quarkMount = read(env, RAPID_ENV_KEYS.quarkMount) || "/QuarkCookies";
  const targetMount = read(env, RAPID_ENV_KEYS.targetMount) || "/115";
  const seedWorkDir = read(env, RAPID_ENV_KEYS.seedWorkDir) || DEFAULT_SEED_WORK_DIR;
  // Quark episode cache bound. Default 0 = "115 is the only copy we keep" (delete
  // each episode the moment it lands on 115); N > 0 keeps the N newest so a re-run
  // can 秒传 again without re-transferring.
  const quarkCacheMax = (() => {
    const raw = read(env, RAPID_ENV_KEYS.quarkCacheMaxFiles).trim();
    if (raw === "") return 0;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  })();

  const client = new OpenListRapidClient({ baseUrl, token, seedWorkDir, quarkMount, targetMount });
  const quarkDrive = view.quark;

  return {
    async ensureTargetDirs(input): Promise<string | null> {
      if (!view.ensureTargetSeasonDir) {
        return null;
      }
      try {
        return await view.ensureTargetSeasonDir(input.seasonNumber);
      } catch {
        return null;
      }
    },
    async tryLand(input): Promise<boolean> {
      try {
        const quarkVideos = await quarkDrive.listSeasonVideos(input.seasonNumber);
        if (!quarkVideos || quarkVideos.length === 0) {
          return false;
        }
        let targetVideos: VerifiedFile[] = [];
        try {
          targetVideos = await view.listTargetSeasonVideos(input.seasonNumber);
        } catch {
          targetVideos = [];
        }
        const held = new Set(
          targetVideos.map((v) => v.episodeCode).filter((c): c is string => typeof c === "string"),
        );
        const candidateFile = quarkVideos.find(
          (v) => v.episodeCode !== null && ![...held].some((h) => sameEpisode(h, v.episodeCode)),
        );
        if (!candidateFile) {
          return false;
        }

        // Both sides mirror Scout's own layout, so the relative path is derivable.
        const { showPath, seasonSegment } = showSeasonRelativeDir(view, input.seasonNumber);
        const relativeDirectory = `${showPath}${seasonSegment}`;

        const outcome = await client.rapidTransfer({
          quarkFilePath: { relativePath: `${relativeDirectory}/${candidateFile.name}` },
          targetDirectory: { relativePath: relativeDirectory },
        });
        if (!outcome.ok) {
          return false;
        }

        // Confirm the landing rather than trust the API alone.
        const after = await view.listTargetSeasonVideos(input.seasonNumber).catch(() => []);
        const landed = after.some((v) => v.name === candidateFile.name);
        // Opportunistic seed cleanup: the per-transfer delete above covers the
        // common case, this catches leftovers from runs that died mid-flight.
        // Best-effort and rate-limited by its own cheapness (one list + maybe
        // one remove), never allowed to affect the transfer outcome.
        if (landed) {
          await client
            .sweepSeedArtifacts({
              maxAgeMs: SEED_MAX_AGE_MS,
              maxTotalBytes: SEED_MAX_TOTAL_BYTES,
            })
            .catch(() => ({ deleted: [], freedBytes: 0 }));
        }
        return landed;
      } catch {
        return false;
      }
    },
    async mirrorEpisode(input) {
      // `tryLand` only fires while TARGETING 115, which never happens for a
      // Quark-branded share link — so a Quark-only season lands entirely on
      // Quark and 115 stays empty. This is the other half: the episode has
      // ALREADY landed on Quark (it is in the source season dir); ask OpenList
      // to hash-land that exact file into 115's mirrored season dir, then
      // confirm it appears. Best-effort: any doubt returns null so the caller
      // keeps the valid source copy and never treats a miss as a hard error.
      try {
        const { showPath, seasonSegment } = showSeasonRelativeDir(view, input.seasonNumber);
        const relativeDirectory = `${showPath}${seasonSegment}`;
        const sourceRelative = `${relativeDirectory}/${input.fileName}`;

        const outcome = await client.rapidTransfer({
          quarkFilePath: { relativePath: sourceRelative },
          targetDirectory: { relativePath: relativeDirectory },
        });
        if (!outcome.ok) {
          console.error(`[mirror] rapid miss ${input.fileName}: method=${outcome.method} err=${outcome.error ?? ""}`);
          return null;
        }

        // Confirm the landing rather than trust the API alone: OpenList reports a
        // fresh upload with no `results` entry, so the destination listing is the
        // only authoritative check.
        const after = await view.listTargetSeasonVideos(input.seasonNumber).catch(() => []);
        const landed = after.some((v) => v.name === input.fileName);
        if (!landed) {
          console.error(`[mirror] confirm-fail ${input.fileName}: not in target listing (after ${after.length})`);
        }

        // Opportunistic seed cleanup, same rationale as `tryLand`.
        if (landed) {
          await client
            .sweepSeedArtifacts({
              maxAgeMs: SEED_MAX_AGE_MS,
              maxTotalBytes: SEED_MAX_TOTAL_BYTES,
            })
            .catch(() => ({ deleted: [], freedBytes: 0 }));
        }

        return landed ? { landedNames: [input.fileName] } : null;
      } catch (e) {
        console.error(`[mirror] mirrorEpisode error ${input.fileName}: ${String((e as Error)?.message ?? e).slice(0, 240)}`);
        return null;
      }
    },
  };
}
