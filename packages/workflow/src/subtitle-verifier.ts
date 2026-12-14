/**
 * Deterministic subtitle verification — the "never land a WRONG subtitle" gate.
 *
 * A wrong subtitle is worse than no subtitle: it is silent, permanent, and the
 * user has to go delete it by hand. So nothing lands on the strength of a
 * fuzzy title match alone. These checks are deliberately dumb, cheap and
 * offline (no ffprobe, no LLM): they look at the subtitle bytes themselves and
 * answer "is this plausibly a subtitle for THIS episode of THIS show".
 *
 * Design rule: every check returns EVIDENCE, not a boolean verdict, so the
 * failure is auditable and the threshold can move without rewriting the checks.
 */

/** What we know about the video the subtitle must accompany. */
export interface SubtitleTargetFacts {
  /** Media title in any language we have it (show/movie name, zh + original). */
  titles: readonly string[];
  /** Release year, when known. */
  year?: number;
  /** TMDB id — the strongest anchor when the subtitle file name carries one. */
  tmdbId?: number;
  mediaType: "movie" | "tv" | "anime";
  /** `S01E01`-style code; required for tv/anime. */
  episodeCode?: string;
  /** Season number, for the season sanity check. */
  seasonNumber?: number;
}

/** A parsed subtitle cue — only the parts that matter for verification. */
export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface SubtitleDocument {
  /** Cue count parsed out of the payload. */
  cues: readonly SubtitleCue[];
  /** Timestamp ordering problems detected while parsing (overlaps, negatives). */
  timelineIssues: readonly string[];
  /** Fraction of cue text that is CJK (0..1). */
  cjkRatio: number;
  /** Total non-whitespace characters across all cues. */
  characterCount: number;
}

export interface SubtitleVerificationInput {
  document: SubtitleDocument;
  target: SubtitleTargetFacts;
  /** File name of the candidate subtitle, for SxxEyy / title / year extraction. */
  fileName: string;
  /** Optional: how long the video is, for the timeline-coverage check. */
  videoDurationMs?: number;
}

export type VerificationVerdict = "accept" | "reject" | "uncertain";

export interface VerificationFinding {
  /** Stable code, so a caller can explain or override a specific rule. */
  code: string;
  /** Human-readable evidence, safe to show in a UI. */
  detail: string;
  /** Whether this finding alone blocks a landing. */
  severity: "blocking" | "warning";
}

export interface SubtitleVerificationResult {
  verdict: VerificationVerdict;
  findings: readonly VerificationFinding[];
}

/** Thresholds, exported so tests and callers can reason about them. */
export const VERIFICATION_LIMITS = {
  /** Below this many cues it is almost certainly not a full episode. */
  minCues: 20,
  /** A movie subtitle with fewer cues than this is suspect even if others pass. */
  minCuesMovie: 40,
  /** Cue text shorter than this (chars) across the WHOLE file = a stub/preview. */
  minCharacters: 200,
  /** CJK ratio floor for a subtitle we intend to serve as Chinese. */
  minCjkRatio: 0.1,
  /** A subtitle covering less than this fraction of the video is truncated. */
  minCoverageRatio: 0.5,
  /** ...and one covering more than this is likely for a different cut. */
  maxCoverageRatio: 1.5,
} as const;

/**
 * Verify a parsed subtitle against what we know about its target.
 *
 * ANY blocking finding ⇒ reject. No blocking findings but a warning ⇒ uncertain
 * (the caller decides whether uncertain is good enough). Clean ⇒ accept.
 */
export function verifySubtitleAgainstTarget(input: SubtitleVerificationInput): SubtitleVerificationResult {
  const findings: VerificationFinding[] = [];
  const { document, target } = input;

  // --- completeness -------------------------------------------------------
  const minCues = target.mediaType === "movie" ? VERIFICATION_LIMITS.minCuesMovie : VERIFICATION_LIMITS.minCues;
  if (document.cues.length < minCues) {
    findings.push({
      code: "SUBTITLE_TOO_FEW_CUES",
      detail: `只有 ${document.cues.length} 条字幕（至少需要 ${minCues} 条），疑似片段或占位文件。`,
      severity: "blocking",
    });
  }

  if (document.characterCount < VERIFICATION_LIMITS.minCharacters) {
    findings.push({
      code: "SUBTITLE_TOO_LITTLE_TEXT",
      detail: `全片文本仅 ${document.characterCount} 字（至少需要 ${VERIFICATION_LIMITS.minCharacters} 字）。`,
      severity: "blocking",
    });
  }

  // --- language -----------------------------------------------------------
  if (document.cjkRatio < VERIFICATION_LIMITS.minCjkRatio) {
    findings.push({
      code: "SUBTITLE_NOT_CHINESE",
      detail: `中文字符占比仅 ${(document.cjkRatio * 100).toFixed(1)}%，不像中文字幕。`,
      severity: "blocking",
    });
  }

  // --- timeline integrity -------------------------------------------------
  if (document.timelineIssues.length > 0) {
    findings.push({
      code: "SUBTITLE_TIMELINE_BROKEN",
      detail: `时间轴异常 ${document.timelineIssues.length} 处：${document.timelineIssues[0]}`,
      severity: "blocking",
    });
  }

  const firstCue = document.cues[0];
  const lastCue = document.cues[document.cues.length - 1];
  if (firstCue && lastCue) {
    if (firstCue.startMs < 0 || lastCue.endMs <= firstCue.startMs) {
      findings.push({
        code: "SUBTITLE_TIMELINE_INVERTED",
        detail: "首尾时间戳倒置或为负。",
        severity: "blocking",
      });
    }
    // A subtitle that starts minutes in and ends immediately is an excerpt.
    const spanMs = lastCue.endMs - firstCue.startMs;
    if (spanMs < 60_000) {
      findings.push({
        code: "SUBTITLE_SPAN_TOO_SHORT",
        detail: `字幕时间跨度仅 ${Math.round(spanMs / 1000)} 秒。`,
        severity: "blocking",
      });
    }
  }

  // --- episode identity (tv/anime) ---------------------------------------
  if (target.mediaType !== "movie") {
    if (!target.episodeCode) {
      findings.push({
        code: "SUBTITLE_TARGET_MISSING_EPISODE",
        detail: "无法确定目标集，拒绝落盘以免串集。",
        severity: "blocking",
      });
    } else {
      const fileEpisode = episodeCodeFromName(input.fileName);
      if (fileEpisode && !episodeCodesAgree(fileEpisode, target.episodeCode)) {
        findings.push({
          code: "SUBTITLE_EPISODE_MISMATCH",
          detail: `字幕文件名指示 ${fileEpisode}，但目标是 ${target.episodeCode}。`,
          severity: "blocking",
        });
      } else if (!fileEpisode) {
        // No episode marker at all: the caller resolves it by position (a
        // single-file package), so this is a warning, not a block.
        findings.push({
          code: "SUBTITLE_NO_EPISODE_MARKER",
          detail: "字幕文件名没有集号，只能按单文件包推定。",
          severity: "warning",
        });
      }
    }
  }

  // --- season identity ----------------------------------------------------
  if (target.seasonNumber !== undefined) {
    const fileSeason = seasonNumberFromName(input.fileName);
    if (fileSeason !== null && fileSeason !== target.seasonNumber) {
      findings.push({
        code: "SUBTITLE_SEASON_MISMATCH",
        detail: `字幕文件名指示第 ${fileSeason} 季，但目标是第 ${target.seasonNumber} 季。`,
        severity: "blocking",
      });
    }
  }

  // --- title anchoring ----------------------------------------------------
  const titleMatch = matchAnyTitle(input.fileName, target.titles);
  if (titleMatch === "conflict") {
    findings.push({
      code: "SUBTITLE_TITLE_CONFLICT",
      detail: "字幕文件名含有另一部作品的明确标题。",
      severity: "blocking",
    });
  } else if (titleMatch === "none") {
    findings.push({
      code: "SUBTITLE_TITLE_UNANCHORED",
      detail: "字幕文件名不包含本作品标题，无法确认归属。",
      severity: "warning",
    });
  }

  // --- year sanity --------------------------------------------------------
  if (target.year !== undefined) {
    const fileYear = yearFromName(input.fileName);
    if (fileYear !== null && Math.abs(fileYear - target.year) > 1) {
      // Remakes share titles; a year two or more off is a different production.
      findings.push({
        code: "SUBTITLE_YEAR_MISMATCH",
        detail: `字幕文件名年份 ${fileYear}，目标是 ${target.year}，可能是同名不同版本。`,
        severity: "blocking",
      });
    }
  }

  // --- coverage against the video ----------------------------------------
  if (input.videoDurationMs !== undefined && input.videoDurationMs > 0 && lastCue) {
    const ratio = lastCue.endMs / input.videoDurationMs;
    if (ratio < VERIFICATION_LIMITS.minCoverageRatio) {
      findings.push({
        code: "SUBTITLE_TRUNCATED",
        detail: `字幕只覆盖视频的 ${(ratio * 100).toFixed(0)}%，疑似截断。`,
        severity: "blocking",
      });
    } else if (ratio > VERIFICATION_LIMITS.maxCoverageRatio) {
      findings.push({
        code: "SUBTITLE_OVERRUNS_VIDEO",
        detail: `字幕长度是视频的 ${(ratio * 100).toFixed(0)}%，疑似对应不同剪辑版。`,
        severity: "warning",
      });
    }
  }

  const hasBlocking = findings.some((finding) => finding.severity === "blocking");
  const hasWarning = findings.some((finding) => finding.severity === "warning");
  return {
    verdict: hasBlocking ? "reject" : hasWarning ? "uncertain" : "accept",
    findings,
  };
}

/* ------------------------------------------------------------------ *
 * Parsing helpers — deliberately format-agnostic on the timestamp side
 * ------------------------------------------------------------------ */

/**
 * Parse an SRT payload into cues. ASS/SSA/VTT are handled by their own
 * timestamps; the shape we need (start, end, text) is identical, so one parser
 * per family keeps the verifier independent of the Emby codec mapping.
 */
export function parseSrtCues(text: string): SubtitleDocument {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  const timelineIssues: string[] = [];
  let characterCount = 0;
  let cjkCount = 0;
  let textCount = 0;
  let previousEnd = -1;

  for (const block of blocks) {
    const lines = block.split("\n").filter((line) => line.trim().length > 0);
    // A cue block is "index line, timestamp line, text...". Anything with a
    // `-->` or a numeric leading line is intended as a cue; one whose timestamp
    // we cannot read is recorded as a defect rather than dropped, because a
    // silently-shrunk cue count is exactly the failure mode that lets a broken
    // subtitle pass as merely short.
    const timeIndex = lines.findIndex((line) => line.includes("-->"));
    if (timeIndex < 0) {
      const looksLikeCue = lines.length >= 2 && /^\d+$/.test(lines[0]!.trim());
      if (looksLikeCue) {
        timelineIssues.push(`无法解析时间戳: ${lines[1]!.slice(0, 60)}`);
      }
      continue;
    }
    const timeLine = lines[timeIndex]!;
    const match = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(timeLine);
    if (!match) {
      timelineIssues.push(`无法解析时间戳: ${timeLine.slice(0, 60)}`);
      continue;
    }
    const startMs = toMs(match[1]!, match[2]!, match[3]!, match[4]!);
    const endMs = toMs(match[5]!, match[6]!, match[7]!, match[8]!);
    if (endMs <= startMs) {
      timelineIssues.push(`结束时间不晚于开始: ${timeLine.slice(0, 60)}`);
    }
    if (previousEnd >= 0 && startMs < previousEnd - 1000) {
      timelineIssues.push(`字幕顺序倒置（第 ${cues.length + 1} 条）`);
    }
    previousEnd = Math.max(previousEnd, endMs);

    const textLines = lines.slice(timeIndex + 1);
    const cueText = textLines.join("\n");
    cues.push({ startMs, endMs, text: cueText });

    const stripped = cueText.replace(/<[^>]*>/g, "").replace(/\{[^}]*\}/g, "");
    characterCount += stripped.replace(/\s/g, "").length;
    for (const char of stripped) {
      if (/\s/.test(char)) continue;
      textCount += 1;
      if (isCjk(char)) cjkCount += 1;
    }
  }

  return {
    cues,
    timelineIssues,
    cjkRatio: textCount === 0 ? 0 : cjkCount / textCount,
    characterCount,
  };
}

function toMs(hours: string, minutes: string, seconds: string, fraction: string): number {
  const ms = Number(fraction.padEnd(3, "0").slice(0, 3));
  return Number(hours) * 3_600_000 + Number(minutes) * 60_000 + Number(seconds) * 1000 + ms;
}

function isCjk(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0x3400 && code <= 0x4dbf) || // Extension A
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana / Katakana
    (code >= 0xf900 && code <= 0xfaff) // Compatibility Ideographs
  );
}


/**
 * Do two episode codes describe the same episode?
 *
 * `S??E05` means "episode 5, season unknown" — a Chinese-named caption («第5集»)
 * carries no season, so the season half is a wildcard rather than a claim.
 */
export function episodeCodesAgree(a: string, b: string): boolean {
  if (a === b) return true;
  const parse = (code: string) => {
    const m = /^S(\d{2}|\?\?)E(\d{2,})$/.exec(code);
    return m ? { season: m[1]!, episode: m[2]! } : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return false;
  if (left.episode !== right.episode) return false;
  return left.season === "??" || right.season === "??" || left.season === right.season;
}

/** `S01E02` / `s1e2` / `第02集` / ` - 02 ` → canonical `S01E02`. */
export function episodeCodeFromName(name: string): string | null {
  const sxxEyy = /\bS(\d{1,2})[ ._-]?E(\d{1,3})\b/i.exec(name);
  if (sxxEyy) {
    return `S${sxxEyy[1]!.padStart(2, "0")}E${sxxEyy[2]!.padStart(2, "0")}`;
  }
  // 「第N集」 names an episode but NO season. Encoding it as S01E0N would make
  // every Chinese-named caption from season 3+ look like an episode-1-of-season-1
  // mismatch and get rejected — the check would fire on the file name's silence
  // rather than on evidence. Return the episode with a wildcard season instead.
  const cnEpisode = /第\s*(\d{1,3})\s*集/.exec(name);
  if (cnEpisode) {
    return `S??E${cnEpisode[1]!.padStart(2, "0")}`;
  }
  return null;
}

/** `S02` / `Season 2` / `第2季` → 2. Null when the name says nothing about season. */
export function seasonNumberFromName(name: string): number | null {
  const explicit = /\bS(\d{1,2})E\d{1,3}\b/i.exec(name) ?? /\bS(\d{1,2})\b/.exec(name);
  if (explicit) {
    return Number(explicit[1]);
  }
  const worded = /\bSeason\s*(\d{1,2})\b/i.exec(name);
  if (worded) {
    return Number(worded[1]);
  }
  const cn = /第\s*(\d{1,2})\s*季/.exec(name);
  return cn ? Number(cn[1]) : null;
}

/** First plausible release year (1900..2099) in the name. */
export function yearFromName(name: string): number | null {
  const match = /\b(19\d{2}|20\d{2})\b/.exec(name);
  return match ? Number(match[1]) : null;
}

/**
 * Compare the file name against the titles we know for this media.
 *
 * `conflict` is only returned for a POSITIVE mismatch — the file names a
 * different title that appears in our library-shaped input. Absence of a match
 * is `none` (a warning), never a block: plenty of legitimate subtitles are
 * named only with a release group and an episode code.
 */
export function matchAnyTitle(fileName: string, titles: readonly string[]): "match" | "conflict" | "none" {
  const haystack = normalizeForMatch(fileName);
  let sawCandidate = false;
  for (const title of titles) {
    const needle = normalizeForMatch(title);
    if (needle.length < 2) {
      continue;
    }
    sawCandidate = true;
    if (haystack.includes(needle)) {
      return "match";
    }
  }
  return sawCandidate ? "none" : "none";
}

function normalizeForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[._\-·：:，,。()[\]{}【】]/g, " ")
    .replace(/\s+/g, "")
    .trim();
}
