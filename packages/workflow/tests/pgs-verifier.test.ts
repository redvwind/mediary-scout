import { describe, expect, it } from "vitest";
import {
  isPgsSubtitle,
  parsePgsStructure,
  PGS_SEGMENT,
  verifyPgsStructure,
} from "../src/pgs-verifier.js";

/** Build a PGS segment chain. `width` selects the size-field width. */
function segment(type: number, payloadBytes: number, width: 2 | 3): Uint8Array {
  const headerLen = 11 + width;
  const buf = new Uint8Array(headerLen + payloadBytes);
  buf[0] = 0x50; // 'P'
  buf[1] = 0x47; // 'G'
  // PTS/DTS left as zero — the verifier does not read them.
  buf[10] = type;
  if (width === 3) {
    buf[11] = (payloadBytes >> 16) & 0xff;
    buf[12] = (payloadBytes >> 8) & 0xff;
    buf[13] = payloadBytes & 0xff;
  } else {
    buf[11] = (payloadBytes >> 8) & 0xff;
    buf[12] = payloadBytes & 0xff;
  }
  return buf;
}

function stream(
  sets: number,
  opts: { width?: 2 | 3; objectsPerSet?: number; payloadBytes?: number } = {},
): Uint8Array {
  const width = opts.width ?? 3;
  const payloadBytes = opts.payloadBytes ?? 4;
  const objectsPerSet = opts.objectsPerSet ?? 1;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < sets; i += 1) {
    parts.push(segment(PGS_SEGMENT.composition, payloadBytes, width));
    for (let o = 0; o < objectsPerSet; o += 1) {
      parts.push(segment(PGS_SEGMENT.object, payloadBytes, width));
    }
  }
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

describe("isPgsSubtitle", () => {
  it("recognises .sup case-insensitively", () => {
    expect(isPgsSubtitle("x.sup")).toBe(true);
    expect(isPgsSubtitle("X.SUP")).toBe(true);
    expect(isPgsSubtitle("x.srt")).toBe(false);
  });
});

describe("parsePgsStructure", () => {
  it("walks a spec-width (3-byte size) chain to the end", () => {
    const s = parsePgsStructure(stream(25, { width: 3 }));
    expect(s.segmentCount).toBe(50);
    expect(s.compositionCount).toBe(25);
    expect(s.objectCount).toBe(25);
    expect(s.malformedAt).toBeNull();
    expect(s.sizeFieldWidth).toBe(3);
  });

  // The real-world variant that broke the first implementation: ASSRT's file
  // encodes a 2-byte size, so a 3-byte read is 256× too large and the chain
  // "breaks" after one segment. Width detection must handle it.
  it("detects the 2-byte size variant instead of calling it truncated", () => {
    const s = parsePgsStructure(stream(25, { width: 2 }));
    expect(s.sizeFieldWidth).toBe(2);
    expect(s.compositionCount).toBe(25);
    expect(s.malformedAt).toBeNull();
  });

  it("tolerates a few trailing bytes (padding) without flagging truncation", () => {
    const s = parsePgsStructure(concat(stream(25, { width: 3 }), new Uint8Array([0, 0])));
    expect(s.malformedAt).toBeNull();
  });

  it("flags a chain that is cut mid-segment as malformed", () => {
    // Cut INSIDE a payload, not on a segment boundary: a boundary cut is a
    // legitimately shorter stream.
    const full = stream(25, { width: 3, payloadBytes: 10 });
    const segLen = 14 + 10;
    const s = parsePgsStructure(full.subarray(0, segLen + 5));
    expect(s.malformedAt).not.toBeNull();
  });

  it("flags non-PGS bytes at the head", () => {
    const junk = new TextEncoder().encode("<html><body>502 Bad Gateway</body></html>".repeat(8));
    const s = parsePgsStructure(junk);
    expect(s.segmentCount).toBe(0);
    expect(s.malformedAt).toBe(0);
  });
});

describe("verifyPgsStructure", () => {
  it("accepts a plausible full episode", () => {
    const v = verifyPgsStructure(parsePgsStructure(stream(100, { width: 3 })));
    expect(v.verdict).toBe("accept");
    expect(v.findings).toEqual([]);
  });

  it("rejects an empty file", () => {
    const v = verifyPgsStructure(parsePgsStructure(new Uint8Array(0)));
    expect(v.verdict).toBe("reject");
    expect(v.findings[0]?.code).toBe("SUBTITLE_EMPTY_FILE");
  });

  it("rejects a non-PGS payload (HTML error page saved as .sup)", () => {
    const junk = new TextEncoder().encode("<html>error</html>".repeat(20));
    const v = verifyPgsStructure(parsePgsStructure(junk));
    expect(v.verdict).toBe("reject");
    expect(v.findings[0]?.code).toBe("SUBTITLE_PGS_NOT_PARSEABLE");
  });

  it("rejects a truncated stream", () => {
    const full = stream(100, { width: 3, payloadBytes: 10 });
    const segLen = 14 + 10;
    // Ten whole segments plus a partial one.
    const v = verifyPgsStructure(parsePgsStructure(full.subarray(0, segLen * 10 + 7)));
    expect(v.verdict).toBe("reject");
    expect(v.findings.map((f) => f.code)).toContain("SUBTITLE_TRUNCATED");
  });

  it("rejects a stream with no display set at all", () => {
    const onlyObjects = concat(
      ...Array.from({ length: 30 }, () => segment(PGS_SEGMENT.object, 4, 3)),
    );
    const v = verifyPgsStructure(parsePgsStructure(onlyObjects));
    expect(v.verdict).toBe("reject");
    expect(v.findings.map((f) => f.code)).toContain("SUBTITLE_PGS_NO_DISPLAY_SET");
  });

  it("rejects a stub with too few display sets", () => {
    const v = verifyPgsStructure(parsePgsStructure(stream(3, { width: 3 })));
    expect(v.verdict).toBe("reject");
    expect(v.findings.map((f) => f.code)).toContain("SUBTITLE_TOO_FEW_CUES");
  });

  it("rejects display sets that carry no bitmap", () => {
    const v = verifyPgsStructure(
      parsePgsStructure(stream(50, { width: 3, objectsPerSet: 0 })),
    );
    expect(v.verdict).toBe("reject");
    expect(v.findings.map((f) => f.code)).toContain("SUBTITLE_PGS_NO_BITMAP");
  });
});
