/**
 * Post-acquisition subtitle sweep — the automatic trigger.
 *
 * `acquireSubtitlesForTarget` knows how to find and verify a subtitle, but
 * nothing called it after an acquisition finished: the subtitle code path was
 * reachable only from an API route or the LLM agent loop. This module closes
 * that gap, and does so WITHOUT touching the orchestrator's control flow.
 *
 * Design constraints that shaped it:
 *  - **Best effort, always.** A subtitle problem must never turn a finished
 *    acquisition into a failed run, so every failure is swallowed and reported
 *    in the summary.
 *  - **Only for what this run actually landed.** `obtained` is what the drive
 *    really holds after the run; sweeping `missingBefore` would mean spending
 *    subtitle-source quota hunting captions for episodes that do not exist yet.
 *  - **One sweep per run, not per episode, when possible.** ASSRT is rate
 *    limited; a season run that lands 10 episodes should not fan out 10 uncapped
 *    search loops. Callers can cap with `maxEpisodes`.
 */

import { acquireSubtitlesForTarget, type SubtitleAcquisitionPorts } from "./subtitle-acquisition.js";
import type { SubtitleTargetFacts } from "./subtitle-verifier.js";
import type { MediaType } from "./domain.js";

export interface SubtitleSweepEpisode {
  /** Canonical `S01E02`. */
  episodeCode: string;
  seasonNumber: number;
}

export interface SubtitleSweepRequest {
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  /** Titles to search with, best first. */
  searchTitles: readonly string[];
  /** Release year, when known. */
  year?: number;
  /** Episodes this run actually landed. */
  episodes: readonly SubtitleSweepEpisode[];
  /** Seasons in scope, used to reject a caption from the wrong season. */
  allowedSeasons?: readonly number[];
}

export interface SubtitleSweepResult {
  /** Episodes a verified subtitle was landed for. */
  landed: string[];
  /** Episodes examined and found nothing (or nothing verifiable). */
  skipped: string[];
  /** Episodes never examined because the cap was hit. */
  deferred: string[];
  /** Per-episode reason, for the run log. */
  notes: string[];
}

export interface SubtitleSweepOptions {
  /** Hard cap on episodes examined per run. ASSRT/search quota protection. */
  maxEpisodes?: number;
}

/**
 * Sweep every landed episode for a verified Chinese subtitle.
 *
 * Never throws. Returns what happened so the caller can log it.
 */
export async function sweepSubtitlesForLandedEpisodes(
  ports: SubtitleAcquisitionPorts,
  request: SubtitleSweepRequest,
  options: SubtitleSweepOptions = {},
): Promise<SubtitleSweepResult> {
  const maxEpisodes = options.maxEpisodes ?? 6;
  const landed: string[] = [];
  const skipped: string[] = [];
  const deferred: string[] = [];
  const notes: string[] = [];

  const episodes = dedupeEpisodes(request.episodes);
  const examined = episodes.slice(0, maxEpisodes);
  for (const episode of episodes.slice(maxEpisodes)) {
    deferred.push(episode.episodeCode);
  }
  if (deferred.length > 0) {
    notes.push(`本轮跳过 ${deferred.length} 集（单次上限 ${maxEpisodes} 集），待下次巡检补`);
  }

  for (const episode of examined) {
    const target: SubtitleTargetFacts = {
      titles: request.searchTitles,
      mediaType: request.mediaType,
      episodeCode: episode.episodeCode,
      seasonNumber: episode.seasonNumber,
      ...(request.year !== undefined ? { year: request.year } : {}),
    };

    let outcome;
    try {
      outcome = await acquireSubtitlesForTarget(
        ports,
        {
          accountId: request.accountId,
          tmdbId: request.tmdbId,
          mediaType: request.mediaType,
          searchTitles: request.searchTitles,
          target,
          targetSeasonNumber: episode.seasonNumber,
          targetEpisodeCode: episode.episodeCode,
          ...(request.allowedSeasons !== undefined ? { allowedSeasons: request.allowedSeasons } : {}),
        },
        { maxLandings: 1 },
      );
    } catch {
      // acquireSubtitlesForTarget is documented not to throw; if a port violates
      // that, the sweep still must not fail the run.
      skipped.push(episode.episodeCode);
      notes.push(`${episode.episodeCode}: 字幕流程异常，已跳过`);
      continue;
    }

    if (outcome.status === "landed" && outcome.landedCount > 0) {
      landed.push(episode.episodeCode);
      notes.push(`${episode.episodeCode}: 已落盘 ${outcome.landedCount} 条`);
    } else {
      skipped.push(episode.episodeCode);
      notes.push(`${episode.episodeCode}: ${outcome.reason}`);
    }
  }

  return { landed, skipped, deferred, notes };
}

function dedupeEpisodes(episodes: readonly SubtitleSweepEpisode[]): SubtitleSweepEpisode[] {
  const seen = new Set<string>();
  const out: SubtitleSweepEpisode[] = [];
  for (const episode of episodes) {
    if (seen.has(episode.episodeCode)) {
      continue;
    }
    seen.add(episode.episodeCode);
    out.push(episode);
  }
  return out;
}

/**
 * Turn a workflow result's `obtained` codes into sweep input.
 *
 * `obtained` is post-run truth from real storage, so this is the right source.
 * Codes that do not parse are dropped rather than guessed.
 */
export function episodesFromObtained(
  obtained: readonly string[],
  seasonNumber: number,
): SubtitleSweepEpisode[] {
  return obtained
    .map((code) => ({ episodeCode: code, seasonNumber }))
    .filter((episode) => /^S\d{2,}E\d{2,}$/.test(episode.episodeCode));
}
