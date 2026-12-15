/**
 * Structural verification for PGS (`.sup`) subtitles.
 *
 * WHY this exists, and why it does NOT try to read text:
 * `.sup` is a GRAPHICAL subtitle stream — a sequence of bitmap "presentation
 * composition segments", not text cues. Every text-based check in
 * `subtitle-verifier.ts` (cue count, character count, CJK ratio, timeline) is
 * inapplicable by construction. Pretending otherwise would either reject every
 * valid `.sup` or accept every corrupt one.
 *
 * So this module answers a narrower, honest question: "is this a structurally
 * plausible, non-truncated PGS stream that actually carries display sets?" That
 * catches the failures we really see in the wild — a failed/partial download, an
 * HTML error page saved as `.sup`, a zero-byte placeholder — without claiming to
 * know what the subtitle SAYS.
 *
 * The identity checks (episode code, season, year) are NOT relaxed: they run on
 * the FILE NAME exactly as they do for text subtitles, so 「宁缺毋错」 holds.
 *
 * PGS container format (HDMV, from the Blu-ray spec):
 *   Each segment:  "PG" (0x50 0x47) | PTS(4, BE) | DTS(4, BE) | type(1) | size(3, BE) | payload
 *
 * REAL-WORLD VARIANT, verified on an ASSRT file (2026-12-15): the spec says the
 * size is 3 bytes, but this `.sup` encodes it as **2 bytes big-endian** and the
 * payload starts right after — a 13-byte header. Parsing it as 3 bytes yields a
 * size 256× too large, so the chain "breaks" after the first segment and every
 * valid file would be rejected as truncated. So the width is DETECTED: a stream
 * that walks cleanly end-to-end under one width is taken, and only a stream that
 * fails outright is judged broken.
 * Segment types that matter here: 0x14 (PDS), 0x15 (ODS), 0x16 (PCS), 0x17 (WDS).
 * A display set is PCS-led; without at least one PCS there is nothing to render.
 */

/** PGS segment type codes we care about. */
export const PGS_SEGMENT = {
  /** Palette Definition Segment — colours for the bitmaps. */
  palette: 0x14,
  /** Object Definition Segment — the bitmap data itself. */
  object: 0x15,
  /** Presentation Composition Segment — leads a display set. */
  composition: 0x16,
  /** Window Definition Segment — where to draw. */
  window: 0x17,
} as const;

export interface PgsStructure {
  /** Total segments whose header parsed cleanly. */
  segmentCount: number;
  /** How many display sets (PCS segments) were seen. */
  compositionCount: number;
  /** Object-definition segments (the actual bitmaps). */
  objectCount: number;
  /** Segments that failed header/structure validation before the stream ended. */
  malformedAt: number | null;
  /** Bytes actually consumed; a truncated tail is < total length. */
  consumedBytes: number;
  totalBytes: number;
  /** Which size-field width the chain was walked with (1 = detected 2-byte
   *  variant, 3 = the spec's 3-byte field). */
  sizeFieldWidth: 2 | 3;
}

/** Largest payload we will walk through. A real `.sup` for one episode is a few
 *  MB; anything past this is a mislabelled video or an attack, and the walk is
 *  not worth the time. */
export const PGS_MAX_SCAN_BYTES = 64 * 1024 * 1024;

/** A `.sup` carrying fewer display sets than this cannot be a whole episode —
 *  an hour-long show has hundreds. Mirrors the spirit of `minCues`. */
export const PGS_MIN_DISPLAY_SETS = 20;

/** Parse the PGS segment chain. Pure and bounded: never throws, never reads past
 *  the buffer, and stops at the first structural violation (reporting where). */
export function parsePgsStructure(bytes: Uint8Array, options: { maxScanBytes?: number } = {}): PgsStructure {
  // Walk with the spec's 3-byte field first; if that leaves segments unparsed
  // while the 2-byte variant walks cleanly, the file is the real-world variant.
  const spec = walkPgs(bytes, options, 3);
  if (spec.malformedAt === null) {
    return spec;
  }
  const variant = walkPgs(bytes, options, 2);
  // Only fall back to the variant when it accounts for the WHOLE input. That is
  // the property that distinguishes "this build writes a 2-byte size" from "the
  // file is truncated": a truncated stream can still happen to walk cleanly
  // under a narrower size field, and accepting that would silently pass a
  // half-downloaded subtitle. A real chain also ends within a couple of padding
  // bytes, so the tolerance stays tight.
  const remainder = bytes.length - variant.consumedBytes;
  if (variant.malformedAt === null && variant.segmentCount > 0 && remainder <= 2) {
    return variant;
  }
  return spec;
}

/** One pass over the segment chain with a FIXED size-field width. */
function walkPgs(
  bytes: Uint8Array,
  options: { maxScanBytes?: number },
  sizeFieldWidth: 2 | 3,
): PgsStructure {
  const limit = Math.min(bytes.length, options.maxScanBytes ?? PGS_MAX_SCAN_BYTES);
  let offset = 0;
  let segmentCount = 0;
  let compositionCount = 0;
  let objectCount = 0;
  let malformedAt: number | null = null;
  const headerLen = 11 + sizeFieldWidth;

  while (offset < limit) {
    // Need the full header to make any judgement.
    if (offset + headerLen > bytes.length) {
      // A short tail that cannot hold a header is trailing padding, not a
      // truncation — only complain if it is long enough to have been a segment.
      if (bytes.length - offset > 2) {
        malformedAt = offset;
      }
      break;
    }
    if (bytes[offset] !== 0x50 || bytes[offset + 1] !== 0x47) {
      // Trailing padding (< one segment header) is not a broken chain.
      if (bytes.length - offset < headerLen) {
        break;
      }
      // Not "PG" — the chain is broken (HTML saved as .sup, a zip, junk).
      malformedAt = offset;
      break;
    }
    const type = bytes[offset + 10] as number;
    const size =
      sizeFieldWidth === 3
        ? ((bytes[offset + 11] as number) << 16) |
          ((bytes[offset + 12] as number) << 8) |
          (bytes[offset + 13] as number)
        : ((bytes[offset + 11] as number) << 8) | (bytes[offset + 12] as number);
    const payloadStart = offset + headerLen;
    if (payloadStart + size > bytes.length) {
      // Declared payload runs past EOF → truncated file.
      malformedAt = offset;
      break;
    }
    segmentCount += 1;
    if (type === PGS_SEGMENT.composition) {
      compositionCount += 1;
    } else if (type === PGS_SEGMENT.object) {
      objectCount += 1;
    }
    offset = payloadStart + size;
  }

  return {
    segmentCount,
    compositionCount,
    objectCount,
    malformedAt,
    consumedBytes: offset,
    totalBytes: bytes.length,
    sizeFieldWidth,
  };
}

/** Findings a structural check can raise, mirroring the verifier's vocabulary. */
export interface PgsFinding {
  code: string;
  detail: string;
  severity: "blocking" | "warning";
}

/**
 * Judge a PGS structure. Same contract as the text verifier: EVIDENCE, not a
 * boolean, so the thresholds can move without rewriting the parse.
 */
export function verifyPgsStructure(structure: PgsStructure): {
  verdict: "accept" | "uncertain" | "reject";
  findings: PgsFinding[];
} {
  const findings: PgsFinding[] = [];

  if (structure.totalBytes === 0) {
    findings.push({
      code: "SUBTITLE_EMPTY_FILE",
      detail: "字幕文件为空。",
      severity: "blocking",
    });
    return { verdict: "reject", findings };
  }

  if (structure.segmentCount === 0) {
    findings.push({
      code: "SUBTITLE_PGS_NOT_PARSEABLE",
      detail: "不是有效的 PGS 流（首个 segment 头部不合法），可能是下载失败或非字幕文件。",
      severity: "blocking",
    });
    return { verdict: "reject", findings };
  }

  if (structure.malformedAt !== null) {
    // A broken chain partway through is a truncated download: the head parses,
    // the tail does not. That is exactly the case that silently produces a
    // subtitle which works for ten minutes and then stops.
    findings.push({
      code: "SUBTITLE_TRUNCATED",
      detail: `PGS 流在第 ${structure.malformedAt} 字节处断裂（已解析 ${structure.segmentCount} 个 segment，共 ${structure.totalBytes} 字节），疑似下载不完整。`,
      severity: "blocking",
    });
    return { verdict: "reject", findings };
  }

  if (structure.compositionCount === 0) {
    findings.push({
      code: "SUBTITLE_PGS_NO_DISPLAY_SET",
      detail: "PGS 流中没有任何显示组（PCS），无法渲染出字幕。",
      severity: "blocking",
    });
    return { verdict: "reject", findings };
  }

  if (structure.compositionCount < PGS_MIN_DISPLAY_SETS) {
    findings.push({
      code: "SUBTITLE_TOO_FEW_CUES",
      detail: `只有 ${structure.compositionCount} 个显示组（至少需要 ${PGS_MIN_DISPLAY_SETS} 个），疑似片段或占位文件。`,
      severity: "blocking",
    });
  }

  if (structure.objectCount === 0) {
    findings.push({
      code: "SUBTITLE_PGS_NO_BITMAP",
      detail: "PGS 流中没有位图对象（ODS），显示组是空的。",
      severity: "blocking",
    });
  }

  return {
    verdict: findings.some((f) => f.severity === "blocking") ? "reject" : "accept",
    findings,
  };
}

/** Is this file name a PGS subtitle? */
export function isPgsSubtitle(fileName: string): boolean {
  return /\.sup$/i.test(fileName);
}
