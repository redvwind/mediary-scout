/**
 * Automatic subtitle acquisition — the layer that closes the loop from
 * "an episode landed on a drive" to "a verified Chinese subtitle sits in
 * local_subtitles".
 *
 * Everything below is orchestration over parts that already exist and are
 * already tested:
 *   - `AssrtProviderPort`            (search + detail; never throws)
 *   - `resolveSubtitleTargetForFile` (SxxEyy mapping, the hard part)
 *   - `ingestAssrtSubtitlePackage`   (download → decode → dedupe → atomic write)
 * plus `subtitle-verifier` for the gate.
 *
 * The philosophy is the one the whole subtitle effort is built on: NO SUBTITLE
 * IS BETTER THAN A WRONG SUBTITLE. So the flow is search → rank → VERIFY →
 * land, and a candidate that cannot be verified is simply not landed.
 */

import type { MediaType } from "./domain.js";
import type { AssrtCandidate, AssrtSubtitleFile } from "./subtitle-provider.js";
import {
  episodeCodesAgree,
  episodeCodeFromName,
  parseSubtitleCues,
  seasonNumberFromName,
  verifySubtitleAgainstTarget,
  type SubtitleTargetFacts,
  type SubtitleVerificationResult,
} from "./subtitle-verifier.js";
import { isPgsSubtitle, parsePgsStructure, verifyPgsStructure } from "./pgs-verifier.js";
import { extractSubtitlesFromZip } from "./local-subtitles.js";

/** Text subtitles are fetched whole and parsed, so keep this modest. */
const MAX_VERIFY_BYTES = 4 * 1024 * 1024;

/** `.sup` needs a much bigger ceiling: a real PGS subtitle is BITMAP data, not
 *  text. Measured on ASSRT id=695078 (万物生灵 S05E02): 24,669,860 bytes for one
 *  episode. The 4 MiB text ceiling would skip every genuine PGS file. */
const MAX_VERIFY_BYTES_PGS = 96 * 1024 * 1024;

export interface SubtitleAcquisitionTarget {
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  /** Titles we can search with, best first (zh name, then original). */
  searchTitles: readonly string[];
  target: SubtitleTargetFacts;
  /** Episode/season context, when the caller has it. */
  targetSeasonNumber?: number;
  targetEpisodeCode?: string;
  allowedSeasons?: readonly number[];
  defaultSeasonNumber?: number;
}

export interface SubtitleAcquisitionPorts {
  search(keyword: string): Promise<AssrtCandidate[]>;
  detail(candidateId: number): Promise<AssrtSubtitleFile[]>;
  /** Fetch bytes for verification only (the landing path re-downloads). */
  fetchBytes(url: string): Promise<Buffer>;
  /** The existing ingest. Returns at least a landed count. */
  ingest(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    candidateId: number;
    files: readonly AssrtSubtitleFile[];
    targetSeasonNumber?: number;
    targetEpisodeCode?: string;
    allowedSeasons?: readonly number[];
    defaultSeasonNumber?: number;
  }): Promise<{ status: string; landedCount: number; error?: string }>;
}

export interface SubtitleAcquisitionOutcome {
  status: "landed" | "no_verified_candidate" | "no_candidate";
  landedCount: number;
  /** Why the run ended as it did — always populated for no_/failed outcomes. */
  reason: string;
  /** Verification trail, kept so a bad auto-decision can be audited. */
  considered: Array<{
    candidateId: number;
    title: string;
    lang: string;
    verdict: string | "error";
    findings: readonly { code: string; detail: string }[];
  }>;
}

export interface SubtitleAcquisitionOptions {
  /** Cap candidates examined per title — ASSRT is rate limited. */
  maxCandidates?: number;
  /** Stop looking after this many verifications pass. */
  maxLandings?: number;
  /** Reject a subtitle whose file name omits the episode code, when the caller
   *  knows the target episode. Off by default: single-file packages are normal. */
  requireEpisodeMarker?: boolean;
  /** Guarantee at least this many candidates from EACH source (when the source
   *  has that many) inside the maxCandidates window. Without it a high-scoring
   *  first source can push the second source out of the window entirely. Only
   *  applies to candidates carrying `source`; other candidates are unaffected. */
  perSourceFloor?: number;
}

/**
 * Search → rank → verify → land. Never throws for "found nothing"; that is a
 * normal outcome the caller reports.
 */
export async function acquireSubtitlesForTarget(
  ports: SubtitleAcquisitionPorts,
  input: SubtitleAcquisitionTarget,
  options: SubtitleAcquisitionOptions = {},
): Promise<SubtitleAcquisitionOutcome> {
  const maxCandidates = options.maxCandidates ?? 6;
  const maxLandings = options.maxLandings ?? 1;
  const considered: SubtitleAcquisitionOutcome["considered"] = [];

  // --- search: try each title until something comes back ----------------
  const candidates: AssrtCandidate[] = [];
  for (const title of input.searchTitles) {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let found: AssrtCandidate[] = [];
    try {
      found = await ports.search(trimmed);
    } catch {
      found = [];
    }
    candidates.push(...found);
    if (candidates.length >= maxCandidates) {
      break;
    }
  }

  if (candidates.length === 0) {
    return {
      status: "no_candidate",
      landedCount: 0,
      reason: "字幕源未返回任何候选",
      considered,
    };
  }

  const ranked = selectCandidates(
    rankCandidates(dedupeById(candidates), input.target),
    maxCandidates,
    options.perSourceFloor ?? 1,
  );

  let landedCount = 0;
  // --- verify then land, best candidate first --------------------------
  for (const candidate of ranked) {
    let files: AssrtSubtitleFile[] = [];
    try {
      files = await ports.detail(candidate.id);
    } catch {
      considered.push({
        candidateId: candidate.id,
        title: candidate.title,
        lang: candidate.lang,
        verdict: "error",
        findings: [{ code: "SUBTITLE_DETAIL_FAILED", detail: "无法获取字幕文件列表" }],
      });
      continue;
    }
    if (files.length === 0) {
      considered.push({
        candidateId: candidate.id,
        title: candidate.title,
        lang: candidate.lang,
        verdict: "error",
        findings: [{ code: "SUBTITLE_DETAIL_EMPTY", detail: "字幕包内没有文件" }],
      });
      continue;
    }

    // Verification needs the bytes of ONE representative file. Direct subtitle
    // files are probed as-is; a whole-package `.zip` (subf2m's only shape) is
    // unpacked first, because refusing every archive would make a zip-only
    // source unusable no matter how good its captions are.
    let probe = pickProbeFile(files);
    let archiveBytes: Buffer | null = null;
    if (!probe) {
      const zip = files.find((file) => /\.zip$/i.test(file.filename.trim()));
      if (zip) {
        const unpacked = await probeArchive(zip, ports, input.targetEpisodeCode);
        if (unpacked) {
          probe = unpacked.probe;
          archiveBytes = unpacked.bytes;
        } else {
          considered.push({
            candidateId: candidate.id,
            title: candidate.title,
            lang: candidate.lang,
            verdict: "error",
            findings: [{ code: "SUBTITLE_PROBE_ARCHIVE_FAILED", detail: "压缩包下载或解压失败" }],
          });
          continue;
        }
      }
    }
    if (!probe) {
      considered.push({
        candidateId: candidate.id,
        title: candidate.title,
        lang: candidate.lang,
        verdict: "error",
        findings: [{ code: "SUBTITLE_PROBE_UNSUPPORTED", detail: "包内无可直接检验的文本字幕" }],
      });
      continue;
    }

    let verification: SubtitleVerificationResult;
    try {
      const bytes = archiveBytes ?? (await ports.fetchBytes(probe.url));
      const sizeCeiling = isPgsSubtitle(probe.filename) ? MAX_VERIFY_BYTES_PGS : MAX_VERIFY_BYTES;
      if (bytes.byteLength > sizeCeiling) {
        considered.push({
          candidateId: candidate.id,
          title: candidate.title,
          lang: candidate.lang,
          verdict: "error",
          findings: [{ code: "SUBTITLE_PROBE_TOO_LARGE", detail: "字幕文件过大，跳过检验" }],
        });
        continue;
      }
      // A PGS stream is bitmaps, not text: every text rule (cue count, CJK
      // ratio, timeline) is inapplicable. Verify its STRUCTURE instead and keep
      // the identity checks on the file name (below), so 「宁缺毋错」 still holds.
      if (isPgsSubtitle(probe.filename)) {
        const pgs = verifyPgsStructure(parsePgsStructure(bytes));
        verification = { verdict: pgs.verdict, findings: pgs.findings };
      } else {
        const document = parseSubtitleCues(decodeSubtitleText(bytes));
        verification = verifySubtitleAgainstTarget({
          document,
          target: input.target,
          fileName: probe.filename,
        });
      }
    } catch {
      considered.push({
        candidateId: candidate.id,
        title: candidate.title,
        lang: candidate.lang,
        verdict: "error",
        findings: [{ code: "SUBTITLE_PROBE_FAILED", detail: "下载或解析字幕失败" }],
      });
      continue;
    }

    considered.push({
      candidateId: candidate.id,
      title: candidate.title,
      lang: candidate.lang,
      verdict: verification.verdict,
      findings: verification.findings.map((finding) => ({ code: finding.code, detail: finding.detail })),
    });

    if (verification.verdict === "reject") {
      continue;
    }
    // Identity gate runs for EVERY format, PGS included: a `.sup` whose name
    // says a different episode must not land just because its bytes look fine.
    if (options.requireEpisodeMarker && input.targetEpisodeCode) {
      const marker = episodeCodeFromName(probe.filename);
      if (!marker || !episodeCodesAgree(marker, input.targetEpisodeCode)) {
        continue;
      }
    }

    // --- land it --------------------------------------------------------
    let result: { status: string; landedCount: number; error?: string };
    try {
      result = await ports.ingest({
        accountId: input.accountId,
        tmdbId: input.tmdbId,
        mediaType: input.mediaType,
        candidateId: candidate.id,
        files,
        ...(input.targetSeasonNumber !== undefined ? { targetSeasonNumber: input.targetSeasonNumber } : {}),
        ...(input.targetEpisodeCode !== undefined ? { targetEpisodeCode: input.targetEpisodeCode } : {}),
        ...(input.allowedSeasons !== undefined ? { allowedSeasons: input.allowedSeasons } : {}),
        ...(input.defaultSeasonNumber !== undefined ? { defaultSeasonNumber: input.defaultSeasonNumber } : {}),
      });
    } catch {
      result = { status: "failed", landedCount: 0, error: "落盘异常" };
    }

    if (result.landedCount > 0) {
      landedCount += result.landedCount;
      if (landedCount >= maxLandings) {
        return { status: "landed", landedCount, reason: "已落盘校验通过的字幕", considered };
      }
    }
  }

  return {
    status: landedCount > 0 ? "landed" : "no_verified_candidate",
    landedCount,
    reason:
      landedCount > 0
        ? "已落盘校验通过的字幕"
        : "所有候选均未通过校验（宁缺毋错），未落盘任何字幕",
    considered,
  };
}

/**
 * Rank candidates best-first using only signals we actually have.
 *
 * Deliberately NOT an LLM judgement: the verifier is what decides. Ranking only
 * decides the ORDER we spend verifications in, so a cheap heuristic is correct
 * here and keeps the module deterministic.
 */
export function rankCandidates(
  candidates: readonly AssrtCandidate[],
  target: SubtitleTargetFacts,
): AssrtCandidate[] {
  const scored = candidates.map((candidate) => {
    let score = 0;
    // Chinese caption preference: 双语/简/中 beat 英.
    if (/双语|简体|简|中/.test(candidate.lang)) score += 30;
    if (/繁/.test(candidate.lang)) score += 10;
    if (/英|english/i.test(candidate.lang) && !/中/.test(candidate.lang)) score -= 20;
    // Community votes are the closest thing to "this one is right".
    score += Math.min(candidate.voteScore ?? 0, 20);
    // Episode/season agreement in the TITLE string is a strong hint.
    if (target.episodeCode) {
      const titleEpisode = episodeCodeFromName(candidate.title);
      if (titleEpisode === target.episodeCode) score += 40;
    }
    if (target.seasonNumber !== undefined) {
      const titleSeason = seasonNumberFromName(candidate.title);
      if (titleSeason === target.seasonNumber) score += 15;
    }
    return { candidate, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.candidate);
}

/** Take the top `maxCandidates` by rank, then claw back a floor for any source
 *  that the cut would otherwise drop entirely. Pure so it can be tested with
 *  plain arrays; preserves rank order of the final list. */
export function selectCandidates(
  ranked: readonly AssrtCandidate[],
  maxCandidates: number,
  perSourceFloor: number,
): AssrtCandidate[] {
  if (maxCandidates <= 0) return [];
  const selected = ranked.slice(0, maxCandidates);
  if (perSourceFloor <= 0) return selected;
  const selectedIds = new Set(selected.map((candidate) => candidate.id));
  const selectedCountBySource = new Map<string, number>();
  for (const candidate of selected) {
    if (candidate.source) {
      selectedCountBySource.set(candidate.source, (selectedCountBySource.get(candidate.source) ?? 0) + 1);
    }
  }
  for (const source of new Set(ranked.map((candidate) => candidate.source).filter(Boolean))) {
    const key = source!;
    const have = selectedCountBySource.get(key) ?? 0;
    const shortage = Math.min(perSourceFloor, ranked.filter((c) => c.source === key).length) - have;
    for (let i = 0; i < shortage; i += 1) {
      const best = ranked.find((candidate) => candidate.source === key && !selectedIds.has(candidate.id));
      if (!best) break;
      // Replace the lowest-ranked non-protected tail entry so the window size holds.
      const victimIndex = findReplaceableIndex(selected, selectedCountBySource, perSourceFloor);
      if (victimIndex === -1) break;
      const victim = selected[victimIndex]!;
      selectedIds.delete(victim.id);
      if (victim.source) {
        selectedCountBySource.set(victim.source, (selectedCountBySource.get(victim.source) ?? 1) - 1);
      }
      selected.splice(victimIndex, 1, best);
      selectedIds.add(best.id);
      selectedCountBySource.set(key, (selectedCountBySource.get(key) ?? 0) + 1);
    }
  }
  // Restore rank order: replacements are spliced in at the victim's slot, which
  // can put a clawed-back candidate ahead of a higher-ranked one.
  const rankIndex = new Map(ranked.map((candidate, index) => [candidate.id, index]));
  return selected
    .slice()
    .sort((a, b) => (rankIndex.get(a.id) ?? 0) - (rankIndex.get(b.id) ?? 0));
}

/** Last entry whose source can lose one more candidate without breaking its floor. */
function findReplaceableIndex(
  selected: readonly AssrtCandidate[],
  countsBySource: Map<string, number>,
  perSourceFloor: number,
): number {
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const candidate = selected[i]!;
    if (!candidate.source) return i;
    const count = countsBySource.get(candidate.source) ?? 0;
    if (count > perSourceFloor) return i;
  }
  return -1;
}

function dedupeById(candidates: readonly AssrtCandidate[]): AssrtCandidate[] {
  const seen = new Set<number>();
  const out: AssrtCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    out.push(candidate);
  }
  return out;
}

/** Download a whole-package `.zip` and pick ONE member to verify.
 *
 *  Why not verify the archive as a black box: every text rule (cue count, CJK
 *  ratio, timeline) and the episode identity gate read a FILE NAME + its bytes.
 *  A zip has neither at the top level, so we open it and pick the member that
 *  names the target episode; a pack whose members all name a different episode
 *  is rejected here (returns null) rather than silently landing wrong captions.
 *
 *  Returns null on any failure — download error, bad archive, no usable member.
 *  The archive's own bytes are kept in memory so the probe does not fetch twice. */
async function probeArchive(
  zip: AssrtSubtitleFile,
  ports: SubtitleAcquisitionPorts,
  targetEpisodeCode?: string,
): Promise<{ probe: AssrtSubtitleFile; bytes: Buffer } | null> {
  let archive: Buffer;
  try {
    archive = await ports.fetchBytes(zip.url);
  } catch {
    return null;
  }
  let members: ReturnType<typeof extractSubtitlesFromZip>;
  try {
    members = extractSubtitlesFromZip(archive);
  } catch {
    return null;
  }
  if (members.length === 0) return null;

  // Prefer a member that names the target episode; otherwise take the first
  // text member and let the existing verifier + identity gate judge it.
  const text = members.filter((m) => /\.(srt|ass|ssa|vtt|sup)$/i.test(m.fileName));
  const candidates = text.length > 0 ? text : members;
  let chosen = candidates.find((m) => {
    if (!targetEpisodeCode) return false;
    const marker = episodeCodeFromName(m.fileName);
    return marker !== null && episodeCodesAgree(marker, targetEpisodeCode);
  });
  // A pack that names episodes but none of them is ours must not be probed with
  // a foreign member: the identity gate would reject it anyway, but failing here
  // avoids the misleading "verification passed" trail.
  if (!chosen && targetEpisodeCode) {
    const namesAnyEpisode = candidates.some((m) => episodeCodeFromName(m.fileName) !== null);
    if (namesAnyEpisode) return null;
  }
  chosen = chosen ?? candidates[0];
  if (!chosen) return null;
  return {
    probe: { filename: chosen.fileName, url: zip.url },
    bytes: chosen.data,
  };
}

function pickProbeFile(files: readonly AssrtSubtitleFile[]): AssrtSubtitleFile | null {
  // Text formats first: they carry the richest evidence (cue count, CJK ratio,
  // timeline), so a pack offering both is judged on the text one.
  for (const file of files) {
    if (/\.(srt|ass|ssa|vtt)$/i.test(file.filename)) {
      return file;
    }
  }
  // Then PGS: verified structurally (see pgs-verifier.ts). Without this branch a
  // `.sup`-only pack — common on high-quality WEB-DL releases — was rejected
  // wholesale as SUBTITLE_PROBE_UNSUPPORTED.
  for (const file of files) {
    if (/\.sup$/i.test(file.filename)) {
      return file;
    }
  }
  return null;
}

/** Subtitle bytes → text. BOM-sniffed; GB18030 guessed via the decode fallback. */
export function decodeSubtitleText(bytes: Buffer): string {
  const head = bytes.subarray(0, 4);
  if (head[0] === 0xff && head[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (head[0] === 0xfe && head[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // GB18030 supersedes GBK/GB2312 and is what most Chinese subtitle sites emit.
    try {
      return new TextDecoder("gb18030").decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}
