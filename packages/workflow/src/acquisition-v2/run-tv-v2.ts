import type { AgentMemoryStore } from "../agent-memory.js";
import type { LanguageModel } from "ai";
import type { MediaTitle } from "../domain.js";
import type { AcquisitionDriveContext, ResourceProvider, StorageExecutor } from "../ports.js";
import {
  bridgeV2WorkflowToResult,
  type BridgedV2Result,
  type V2BridgeMode,
  type V2BridgeSeasonIntent,
} from "./workflow-v2-bridge.js";
import type { DeadLinkStore } from "./dead-links.js";
import type { JevJudge } from "../jev-judge.js";
import type { LocalSubtitleLandingPort } from "../local-subtitles.js";
import { runAcquisitionV2Workflow, type RunAcquisitionV2WorkflowRequest } from "./workflow-v2.js";
import { getQualityGuidance, getSearchRecipe, searchProfile } from "./search-profile.js";
import { cleanSelectionPreferenceForPrompt } from "../selection-preference.js";
import type { AgentToolEvent } from "./activity.js";
import {
  episodesFromObtained,
  sweepSubtitlesForLandedEpisodes,
} from "../subtitle-sweep.js";
import type { SubtitleAcquisitionPorts } from "../subtitle-acquisition.js";

function defaultNowIso(): string {
  return new Date().toISOString();
}

/**
 * Phase 7d — the single TV/anime acquisition entry on the V2 engine. type2 init,
 * series init, and type3 patrol are all the SAME resource-sync workflow
 * (verify-or-create dirs → sync need → strong agent → reconcile); they differ
 * only in the notification framing, captured by `mode`. Returns the bridged
 * per-season WorkflowResult facts; persistence is the runner's job.
 */
export interface RunTvAcquisitionV2Request {
  title: MediaTitle;
  mode: V2BridgeMode;
  seasons: V2BridgeSeasonIntent[];
  /** Library category parent (Movies/TV/Anime), chosen by title.type upstream. */
  categoryParentId: string;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  workflowRunId: string;
  /** 实有 = the DB obtained marks (agent's prior markObtained); empty for a first
   *  acquisition, the type-3 patrol passes the DB obtained codes. */
  priorObtained?: string[];
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  /** Global quality preference ("high"/"medium"); undefined = 不限 (no guidance). */
  qualityPreference?: "high" | "medium";
  /** User-authored standing selection preference (supersedes qualityPreference when non-empty). */
  selectionPreference?: string;
  /** The run's drive brand ("pan115" | "quark") — selects brand-specific skill. */
  storageProvider?: string;
  /** assrt token (Settings → 字幕来源). Undefined = 字幕流程不触发。 */
  assrtToken?: string;
  /** Local persistent-volume subtitle landing port (shared across all 6 drives). */
  localSubtitlePort?: LocalSubtitleLandingPort;
  /** Extra subtitle sources beyond assrt (subf2m needs no token). */
  subtitleSources?: { subf2m?: boolean };
  /** Optional Jev candidate prefilter (Settings); resolved per account by the worker. */
  jevJudge?: JevJudge;
  deadLinkStore?: DeadLinkStore;
  /** Agent memory (see orchestrator.memory). */
  memory?: { store: AgentMemoryStore; accountId: string; drive?: string };
  /** A replace_request run (see orchestrator.userRequest). */
  userRequest?: RunAcquisitionV2WorkflowRequest["userRequest"];
  /** See orchestrator.protectExisting. */
  protectExisting?: RunAcquisitionV2WorkflowRequest["protectExisting"];
  /** See orchestrator.rejectedLookup. */
  rejectedLookup?: RunAcquisitionV2WorkflowRequest["rejectedLookup"];
  /** See orchestrator.linkHistory. */
  linkHistory?: RunAcquisitionV2WorkflowRequest["linkHistory"];
  /** Leftover staging dir adopted as this run's staging. See workflow-v2. */
  stagingRecovery?: RunAcquisitionV2WorkflowRequest["stagingRecovery"];
  /** Web-reference tools (alternate titles, fan-season ↔ TMDB episode mapping). */
  titleResearch?: RunAcquisitionV2WorkflowRequest["titleResearch"];
  /** Ordered active drives for this account in unified multi-drive mode. */
  drives?: AcquisitionDriveContext[];
  /** What `inspectTargetDir` may report as the target's contents.
   *
   *  "target" (default): only the drive this run lands on. An ACQUISITION run must see
   *  its own target's files — reading a source drive's copies as already-landed ones
   *  made the agent mark 8 episodes obtained and finish without transferring anything
   *  (巴西篇 S02, 2026-12-15: 115 empty, Quark held the same 8, run reported "all 8
   *  obtained", 115 stayed empty).
   *
   *  "all": every connected drive. A PATROL (type3) is read-only by design: an episode
   *  genuinely sitting on another drive must stay visible so it is recorded as THAT
   *  drive's copy instead of re-reporting as new every day (issue #359). */
  inspectionScope?: "target" | "all";
  /** Persisted proof that this season's 追完 was already published on a drive. */
  completionAlreadyNotified?: boolean;
  /** Automatic post-run subtitle sweep. Undefined = no sweep (the default).
   *  Runs AFTER the run result is bridged, is best-effort, and never changes the
   *  acquisition outcome. Skipped for replacement runs. */
  subtitleSweep?: {
    ports: SubtitleAcquisitionPorts;
    accountId: string;
    /** Cap episodes examined per run (subtitle-source quota). Default 6. */
    maxEpisodes?: number;
  };
  onProgress?: (event: AgentToolEvent) => void;
  now?: () => string;
}

export async function runTvAcquisitionV2(request: RunTvAcquisitionV2Request): Promise<BridgedV2Result> {
  if (request.seasons.length === 0) {
    throw new Error("runTvAcquisitionV2 requires at least one season in scope");
  }
  // The fine-grained profile drives BOTH the keyword recipe and the quality
  // guidance (e.g. anime → "4K is scarce, don't over-search for it").
  const profile = searchProfile({
    type: request.title.type,
    originCountries: request.title.originCountries ?? [],
  });
  // The built-in per-profile guidance and a user preference are mutually exclusive;
  // that precedence is enforced in the orchestrator (single choke point) so every
  // caller — TV, movie, replace, patrol — behaves identically.
  const cleanSelectionPref = cleanSelectionPreferenceForPrompt(request.selectionPreference);
  const qualityGuidance = getQualityGuidance(profile, request.qualityPreference);
  const v2 = await runAcquisitionV2Workflow({
    provider: request.resourceProvider,
    executor: request.storage,
    model: request.model,
    workflowRunId: request.workflowRunId,
    title: {
      name: request.title.title,
      year: request.title.year ?? 0,
      aliases: request.title.aliases ?? [],
      tmdbId: request.title.tmdbId,
    },
    categoryParentId: request.categoryParentId,
    seasons: request.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      latestAiredEpisode: season.latestAiredEpisode,
    })),
    qualityPreference: request.seasons[0]!.qualityPreference,
    searchHints: getSearchRecipe(profile),
    searchProfile: profile,
    ...(qualityGuidance === "" ? {} : { qualityGuidance }),
    ...(cleanSelectionPref === "" ? {} : { selectionPreference: cleanSelectionPref }),
    ...(request.priorObtained === undefined ? {} : { priorObtained: request.priorObtained }),
    ...(request.searchBudget === undefined ? {} : { searchBudget: request.searchBudget }),
    ...(request.maxSteps === undefined ? {} : { maxSteps: request.maxSteps }),
    ...(request.preferredLanguage === undefined ? {} : { preferredLanguage: request.preferredLanguage }),
    ...(request.title.originCountries === undefined ? {} : { originCountries: request.title.originCountries }),
    ...(request.storageProvider === undefined ? {} : { storageProvider: request.storageProvider }),
    ...(request.assrtToken === undefined ? {} : { assrtToken: request.assrtToken }),
    ...(request.localSubtitlePort === undefined ? {} : { localSubtitlePort: request.localSubtitlePort }),
    ...(request.subtitleSources === undefined ? {} : { subtitleSources: request.subtitleSources }),
    ...(request.jevJudge === undefined ? {} : { jevJudge: request.jevJudge }),
    ...(request.deadLinkStore ? { deadLinkStore: request.deadLinkStore } : {}),
    ...(request.memory ? { memory: request.memory } : {}),
    ...(request.userRequest ? { userRequest: request.userRequest } : {}),
    ...(request.protectExisting ? { protectExisting: request.protectExisting } : {}),
    ...(request.rejectedLookup ? { rejectedLookup: request.rejectedLookup } : {}),
    ...(request.linkHistory ? { linkHistory: request.linkHistory } : {}),
    ...(request.stagingRecovery ? { stagingRecovery: request.stagingRecovery } : {}),
    ...(request.titleResearch === undefined ? {} : { titleResearch: request.titleResearch }),
    ...(request.drives === undefined ? {} : { drives: request.drives }),
    ...(request.inspectionScope === undefined ? {} : { inspectionScope: request.inspectionScope }),
    ...(request.onProgress ? { onProgress: request.onProgress } : {}),
  });

  const bridged = bridgeV2WorkflowToResult({
    title: request.title,
    mode: request.stagingRecovery ? "staging_recovery" : request.mode,
    seasons: request.seasons,
    v2,
    workflowRunId: request.workflowRunId,
    now: request.now ?? defaultNowIso,
    ...(request.completionAlreadyNotified === undefined
      ? {}
      : { completionAlreadyNotified: request.completionAlreadyNotified }),
  });

  // Automatic subtitle sweep for what this run actually landed.
  //
  // Deliberately AFTER the bridge and deliberately best-effort: subtitles are an
  // enhancement to a finished acquisition and must never change its outcome. It
  // is also skipped for a replacement run (the user asked about one episode) and
  // when no subtitle sweep port is configured.
  if (request.subtitleSweep && !v2.replacement && v2.obtained.length > 0) {
    try {
      const results = [];
      for (const season of request.seasons) {
        const seasonEpisodes = episodesFromObtained(v2.obtained, season.seasonNumber);
        if (seasonEpisodes.length === 0) {
          continue;
        }
        results.push(
          await sweepSubtitlesForLandedEpisodes(
            request.subtitleSweep.ports,
            {
              accountId: request.subtitleSweep.accountId,
              tmdbId: request.title.tmdbId,
              mediaType: request.title.type === "anime" ? "anime" : "tv",
              searchTitles: [request.title.title, ...(request.title.aliases ?? [])].filter(
                (title) => title.trim().length > 0,
              ),
              ...(request.title.year ? { year: request.title.year } : {}),
              episodes: seasonEpisodes,
              allowedSeasons: request.seasons.map((entry) => entry.seasonNumber),
            },
            request.subtitleSweep.maxEpisodes === undefined
              ? {}
              : { maxEpisodes: request.subtitleSweep.maxEpisodes },
          ),
        );
      }
      for (const result of results) {
        for (const note of result.notes) {
          console.log(`[subtitle-sweep] run=${request.workflowRunId} ${note}`);
        }
      }
    } catch (error) {
      // A sweep failure is noise, not a run failure.
      console.log(
        `[subtitle-sweep] run=${request.workflowRunId} skipped: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
      );
    }
  }

  return v2.replacement ? { ...bridged, replacement: v2.replacement } : bridged;
}
