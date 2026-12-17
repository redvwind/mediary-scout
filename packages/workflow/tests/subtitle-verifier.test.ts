import { describe, expect, it } from "vitest";
import {
  episodeCodeFromName,
  episodeCodesAgree,
  matchAnyTitle,
  parseSrtCues,
  parseSubtitleCues,
  seasonNumberFromName,
  verifySubtitleAgainstTarget,
  yearFromName,
  VERIFICATION_LIMITS,
  type SubtitleTargetFacts,
} from "../src/subtitle-verifier.js";

function srt(cues: Array<{ start: string; end: string; text: string }>): string {
  return cues
    .map((cue, index) => `${index + 1}\n${cue.start} --> ${cue.end}\n${cue.text}`)
    .join("\n\n");
}

/** A subtitle that should pass every check for S01E02 of a 45-minute episode. */
function goodSrt(): string {
  const cues = [];
  for (let i = 0; i < 60; i += 1) {
    const startSec = 10 + i * 40;
    cues.push({
      start: `00:${String(Math.floor(startSec / 60)).padStart(2, "0")}:${String(startSec % 60).padStart(2, "0")},000`,
      end: `00:${String(Math.floor((startSec + 5) / 60)).padStart(2, "0")}:${String((startSec + 5) % 60).padStart(2, "0")},000`,
      text: `这是第 ${i + 1} 条测试字幕，内容足够长以避免被判为占位。`,
    });
  }
  return srt(cues);
}

const tvTarget: SubtitleTargetFacts = {
  titles: ["槲寄生谋杀案", "The Mistletoe Murder"],
  year: 2024,
  mediaType: "tv",
  episodeCode: "S01E02",
  seasonNumber: 1,
};

describe("parseSrtCues", () => {
  it("parses cues, counts CJK, and reports no timeline issues on clean input", () => {
    const doc = parseSrtCues(goodSrt());
    expect(doc.cues).toHaveLength(60);
    expect(doc.cjkRatio).toBeGreaterThan(0.5);
    expect(doc.characterCount).toBeGreaterThan(200);
    expect(doc.timelineIssues).toEqual([]);
  });

  it("strips a BOM and normalises CRLF", () => {
    const doc = parseSrtCues(`\uFEFF1\r\n00:00:01,000 --> 00:00:03,000\r\n你好\r\n`);
    expect(doc.cues).toHaveLength(1);
    expect(doc.cues[0]?.text).toBe("你好");
  });

  it("flags an inverted cue", () => {
    const doc = parseSrtCues(`1\n00:00:05,000 --> 00:00:01,000\n倒置\n`);
    expect(doc.timelineIssues.length).toBeGreaterThan(0);
  });

  it("records an unparseable timestamp rather than silently dropping the file", () => {
    const doc = parseSrtCues(`1\nnot a timestamp\n文本\n`);
    expect(doc.timelineIssues[0]).toContain("无法解析时间戳");
  });
});

describe("verifySubtitleAgainstTarget", () => {
  it("accepts a well-formed episode subtitle", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()),
      target: tvTarget,
      fileName: "槲寄生谋杀案.The.Mistletoe.Murder.S01E02.zh.srt",
      videoDurationMs: 45 * 60 * 1000,
    });
    expect(result.verdict).toBe("accept");
    expect(result.findings).toEqual([]);
  });

  it("rejects a subtitle with too few cues", () => {
    const doc = parseSrtCues(`1\n00:00:01,000 --> 00:00:03,000\n只有一条\n`);
    const result = verifySubtitleAgainstTarget({
      document: doc,
      target: tvTarget,
      fileName: "槲寄生谋杀案.S01E02.srt",
    });
    expect(result.verdict).toBe("reject");
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_TOO_FEW_CUES");
  });

  it("rejects an English-only subtitle for a Chinese target", () => {
    const englishOnly = parseSrtCues(
      srt(
        Array.from({ length: 60 }, (_, i) => ({
          start: `00:${String(i).padStart(2, "0")}:00,000`,
          end: `00:${String(i).padStart(2, "0")}:05,000`,
          text: "This is an English subtitle line for testing purposes only.",
        })),
      ),
    );
    const result = verifySubtitleAgainstTarget({
      document: englishOnly,
      target: tvTarget,
      fileName: "槲寄生谋杀案.S01E02.en.srt",
    });
    expect(result.verdict).toBe("reject");
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_NOT_CHINESE");
  });

  it("rejects a subtitle whose name says a different episode", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()),
      target: tvTarget,
      fileName: "槲寄生谋杀案.S01E05.zh.srt",
    });
    expect(result.verdict).toBe("reject");
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_EPISODE_MISMATCH");
  });

  it("only warns when the file name carries no episode marker", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()),
      target: tvTarget,
      fileName: "槲寄生谋杀案.zh.srt",
    });
    expect(result.verdict).toBe("uncertain");
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_NO_EPISODE_MARKER");
  });

  it("rejects a season mismatch", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()),
      target: tvTarget,
      fileName: "槲寄生谋杀案.S02E02.zh.srt",
    });
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_SEASON_MISMATCH");
    expect(result.verdict).toBe("reject");
  });

  it("rejects a year that is clearly another production", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()),
      target: tvTarget,
      fileName: "槲寄生谋杀案.The.Mistletoe.Murder.1998.S01E02.zh.srt",
    });
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_YEAR_MISMATCH");
  });

  it("rejects a truncated subtitle against a known video duration", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()), // ends around 40 minutes... but treat as 2h video
      target: tvTarget,
      fileName: "槲寄生谋杀案.S01E02.zh.srt",
      videoDurationMs: 180 * 60 * 1000,
    });
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_TRUNCATED");
  });

  it("blocks a tv target with no episode code at all", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()),
      target: (({ episodeCode: _omit, ...rest }) => rest)(tvTarget),
      fileName: "槲寄生谋杀案.S01E02.zh.srt",
    });
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_TARGET_MISSING_EPISODE");
    expect(result.verdict).toBe("reject");
  });

  it("does not enforce episode/series rules for a movie", () => {
    const result = verifySubtitleAgainstTarget({
      document: parseSrtCues(goodSrt()),
      target: { titles: ["低俗小说", "Pulp Fiction"], year: 1994, mediaType: "movie" },
      fileName: "Pulp.Fiction.1994.zh.srt",
    });
    expect(result.verdict).toBe("accept");
  });

  it("respects the exported limits", () => {
    const doc = parseSrtCues(goodSrt());
    expect(doc.cues.length).toBeGreaterThanOrEqual(VERIFICATION_LIMITS.minCues);
  });
});

describe("name helpers", () => {
  it("extracts S01E02 in several spellings", () => {
    expect(episodeCodeFromName("Show.S01E02.zh.srt")).toBe("S01E02");
    expect(episodeCodeFromName("Show s1e2.srt")).toBe("S01E02");
    expect(episodeCodeFromName("某剧 第07集.srt")).toBe("S??E07");
    expect(episodeCodeFromName("no code here.srt")).toBeNull();
  });

  it("extracts the season", () => {
    expect(seasonNumberFromName("Show.S03E01.srt")).toBe(3);
    expect(seasonNumberFromName("Show Season 2.srt")).toBe(2);
    expect(seasonNumberFromName("某剧 第4季.srt")).toBe(4);
    expect(seasonNumberFromName("Show.srt")).toBeNull();
  });

  it("extracts the year", () => {
    expect(yearFromName("Pulp.Fiction.1994.zh.srt")).toBe(1994);
    expect(yearFromName("no year.srt")).toBeNull();
  });

  it("matches a title regardless of punctuation and case", () => {
    expect(matchAnyTitle("PULP FICTION 1994.srt", ["Pulp Fiction"])).toBe("match");
    expect(matchAnyTitle("低俗小说.1994.srt", ["低俗小说"])).toBe("match");
    expect(matchAnyTitle("unrelated.srt", ["低俗小说"])).toBe("none");
  });
});

describe("episodeCodesAgree", () => {
  it("treats a wildcard season as compatible with any season", () => {
    expect(episodeCodesAgree("S??E01", "S03E01")).toBe(true);
    expect(episodeCodesAgree("S03E01", "S??E01")).toBe(true);
  });

  it("still rejects a different episode", () => {
    expect(episodeCodesAgree("S??E01", "S03E05")).toBe(false);
    expect(episodeCodesAgree("S01E02", "S01E03")).toBe(false);
  });

  it("rejects a different season when both are known", () => {
    expect(episodeCodesAgree("S01E02", "S03E02")).toBe(false);
  });

  it("is reflexive on identical codes", () => {
    expect(episodeCodesAgree("S01E02", "S01E02")).toBe(true);
  });
});

describe("Chinese-named captions (第N集) — real-world regression", () => {
  // Regression: 「万物生灵 第1集.srt」 belongs to S03E01, but encoding 第1集 as
  // S01E01 rejected it. A Chinese caption names the episode and no season, so the
  // season half must be a wildcard, not an assertion of season 1.
  it("accepts a 第N集 caption against season 3, episode 1", () => {
    const cues = [];
    for (let i = 0; i < 60; i += 1) {
      const s = 10 + i * 40;
      cues.push({
        start: `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")},000`,
        end: `00:${String(Math.floor((s + 5) / 60)).padStart(2, "0")}:${String((s + 5) % 60).padStart(2, "0")},000`,
        text: `这是第 ${i + 1} 条测试字幕，内容足够长以免被判为占位。`,
      });
    }
    const doc = parseSrtCues(srt(cues));
    const result = verifySubtitleAgainstTarget({
      document: doc,
      target: { titles: ["万物生灵"], year: 2020, mediaType: "tv", episodeCode: "S03E01", seasonNumber: 3 },
      fileName: "万物生灵 第1集.srt",
    });
    expect(result.findings.map((f) => f.code)).not.toContain("SUBTITLE_EPISODE_MISMATCH");
    expect(result.verdict).toBe("accept");
  });

  it("still rejects a 第N集 caption for the wrong episode number", () => {
    const doc = parseSrtCues(goodSrt());
    const result = verifySubtitleAgainstTarget({
      document: doc,
      target: { titles: ["万物生灵"], year: 2020, mediaType: "tv", episodeCode: "S03E05", seasonNumber: 3 },
      fileName: "万物生灵 第1集.srt",
    });
    expect(result.findings.map((f) => f.code)).toContain("SUBTITLE_EPISODE_MISMATCH");
  });
});

describe("ASS parsing", () => {
  function ass(lines: string[]): string {
    return [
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
      ...lines,
    ].join("\n");
  }

  function goodAssLines(count = 60): string[] {
    const out: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const s = 10 + i * 40;
      out.push(
        `Dialogue: 0,0:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.00,0:${String(
          Math.floor((s + 5) / 60),
        ).padStart(2, "0")}:${String((s + 5) % 60).padStart(2, "0")}.00,ZH,,0,0,0,,这是第 ${i + 1} 条测试字幕，内容足够长。`,
      );
    }
    return out;
  }

  it("parses Dialogue cues (previously counted as zero)", () => {
    const doc = parseSubtitleCues(ass(goodAssLines()));
    expect(doc.cues).toHaveLength(60);
    expect(doc.cues[0]!.startMs).toBe(10_000);
    expect(doc.cues[0]!.endMs).toBe(15_000);
    expect(doc.cjkRatio).toBeGreaterThan(0.5);
  });

  it("strips ASS override tags and turns \\N into a line break", () => {
    const doc = parseSubtitleCues(
      ass([
        "Dialogue: 0,0:00:01.00,0:00:04.00,ZH,,0,0,0,,{\\pos(960,980)}你好\\N世界，带逗号的文本",
      ]),
    );
    expect(doc.cues).toHaveLength(1);
    expect(doc.cues[0]!.text).toBe("你好\n世界，带逗号的文本");
  });

  it("does not let commas inside the Text field split the cue", () => {
    const doc = parseSubtitleCues(
      ass(["Dialogue: 0,0:00:01.00,0:00:04.00,ZH,,0,0,0,,一,二,三,四,五"]),
    );
    expect(doc.cues).toHaveLength(1);
    expect(doc.cues[0]!.text).toBe("一,二,三,四,五");
  });

  it("flags a single cue whose end precedes its start", () => {
    const doc = parseSubtitleCues(ass(["Dialogue: 0,0:00:05.00,0:00:01.00,ZH,,0,0,0,,倒置"]));
    expect(doc.timelineIssues.length).toBeGreaterThan(0);
  });

  it("does NOT flag cues that are merely listed out of playback order", () => {
    // Real subf2m file: a sign at 31:19 is authored FIRST, then the dialogue from
    // 02:27 onward. ASS authoring order is not playback order — treating it as an
    // error rejected every genuine ASS file (574 false hits out of 580 cues).
    const doc = parseSubtitleCues(
      ass([
        "Dialogue: 0,0:31:19.50,0:31:21.17,ZH,,0,0,0,,罗伯特迈克尔温特斯 英国公民",
        "Dialogue: 0,0:02:27.31,0:02:30.56,ZH,,0,0,0,,韦斯特艾克斯",
        "Dialogue: 0,0:12:35.04,0:12:37.13,ZH,,0,0,0,,根据米克·赫伦的著作改编",
      ]),
    );
    expect(doc.cues).toHaveLength(3);
    expect(doc.timelineIssues).toEqual([]);
  });
});
