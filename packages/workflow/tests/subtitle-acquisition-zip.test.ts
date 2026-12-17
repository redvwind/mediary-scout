import { describe, expect, it, vi } from "vitest";
import zlib from "node:zlib";
import { acquireSubtitlesForTarget, type SubtitleAcquisitionPorts } from "../src/subtitle-acquisition.js";
import type { AssrtCandidate, AssrtSubtitleFile } from "../src/subtitle-provider.js";

/** Minimal STORE-method zip writer (no compression) — enough for extractSubtitlesFromZip. */
function crc32(buf: Buffer): number {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const byte of buf) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(0, 8); // STORE
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(nameBuf.byteLength, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(nameBuf.byteLength, 28);
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.byteLength + nameBuf.byteLength + data.byteLength;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function assLine(index: number, startSec: number): string {
  const toTime = (total: number) => {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.00`;
  };
  return `Dialogue: 0,${toTime(startSec)},${toTime(startSec + 4)},ZH,,0,0,0,,这是第 ${index} 条测试字幕，内容足够长。`;
}

function goodAss(prefix: string): Buffer {
  const lines = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: ZH,思源黑体,70,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,3,0,2,30,30,55,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  for (let i = 0; i < 60; i += 1) lines.push(assLine(i + 1, 10 + i * 40));
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

const target = {
  accountId: "acct_default",
  tmdbId: 261317,
  mediaType: "tv" as const,
  searchTitles: ["Slow Horses"],
  target: {
    titles: ["Slow Horses"],
    year: 2022,
    mediaType: "tv" as const,
    episodeCode: "S04E01",
    seasonNumber: 4,
  },
  targetSeasonNumber: 4,
  targetEpisodeCode: "S04E01",
};

function candidate(): AssrtCandidate {
  return { id: 1_003_546_100, title: "Slow Horses - Season 4 · Slow.Horses.S04E01", lang: "简 英 双语" };
}

function ports(overrides: Partial<SubtitleAcquisitionPorts> = {}): SubtitleAcquisitionPorts {
  const files: AssrtSubtitleFile[] = [
    { filename: "Slow.Horses.S04E01.zip", url: "https://subf2m.test/dl/3546100" },
  ];
  return {
    search: async () => [candidate()],
    detail: async () => files,
    fetchBytes: async () => Buffer.from("unused"),
    ingest: async () => ({ status: "landed", landedCount: 1 }),
    ...overrides,
  };
}

describe("acquireSubtitlesForTarget — zip-only packages", () => {
  it("unpacks a zip and verifies the member naming the target episode", async () => {
    const zip = buildZip([
      { name: "Slow.Horses.S04E02.cnen.ass", data: goodAss("e2") },
      { name: "Slow.Horses.S04E01.cnen.ass", data: goodAss("e1") },
    ]);
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const outcome = await acquireSubtitlesForTarget(
      ports({ fetchBytes: async () => zip, ingest }),
      target,
      { requireEpisodeMarker: true },
    );
    expect(outcome.status).toBe("landed");
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("rejects (does not land) when every member names a different episode", async () => {
    const zip = buildZip([{ name: "Slow.Horses.S04E09.cnen.ass", data: goodAss("e9") }]);
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const outcome = await acquireSubtitlesForTarget(
      ports({ fetchBytes: async () => zip, ingest }),
      target,
      { requireEpisodeMarker: true },
    );
    expect(ingest).not.toHaveBeenCalled();
    expect(outcome.status).toBe("no_verified_candidate");
  });

  it("reports a probe failure when the archive cannot be downloaded", async () => {
    const outcome = await acquireSubtitlesForTarget(
      ports({
        fetchBytes: async () => {
          throw new Error("404");
        },
      }),
      target,
    );
    expect(outcome.status).toBe("no_verified_candidate");
    expect(outcome.considered[0]!.findings[0]!.code).toBe("SUBTITLE_PROBE_ARCHIVE_FAILED");
  });

  it("reports a probe failure for a corrupt archive", async () => {
    const outcome = await acquireSubtitlesForTarget(
      ports({ fetchBytes: async () => Buffer.from("not a zip at all") }),
      target,
    );
    expect(outcome.status).toBe("no_verified_candidate");
    expect(outcome.considered[0]!.findings[0]!.code).toBe("SUBTITLE_PROBE_ARCHIVE_FAILED");
  });

  it("still verifies direct .ass files without touching the archive path", async () => {
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const fetchBytes = vi.fn(async () => goodAss("direct"));
    const outcome = await acquireSubtitlesForTarget(
      ports({
        detail: async () => [
          { filename: "Slow.Horses.S04E01.cnen.ass", url: "https://assrt.test/a.ass" },
        ],
        fetchBytes,
        ingest,
      }),
      target,
      { requireEpisodeMarker: true },
    );
    expect(outcome.status).toBe("landed");
    // 直链只取一次字节：没有被 zip 分支重复下载。
    expect(fetchBytes).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledTimes(1);
  });
});
