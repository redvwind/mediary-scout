import { describe, expect, it } from "vitest";
import type { ResourceCandidate, VerifiedFile } from "../src/domain.js";
import {
  createRapidFallbackFromEnv,
  resolveRapidFacts,
  QUARK_PATH_PAYLOAD_KEY,
  RAPID_ENV_KEYS,
  DEFAULT_SEED_WORK_DIR,
} from "../src/openlist-rapid-wiring.js";

function candidate(payload: Record<string, unknown> = {}): ResourceCandidate {
  return {
    id: "cand_1",
    snapshotId: "snap_1",
    index: 0,
    title: "低俗小说 (1994)",
    type: "115",
    source: "pansou",
    providerPayload: { url: "https://115.com/s/abc", ...payload },
  };
}

const listLanded = async (): Promise<VerifiedFile[]> => [];

describe("resolveRapidFacts", () => {
  it("splits a movie path (no season) into category + show + file", () => {
    const facts = resolveRapidFacts(
      candidate({ [QUARK_PATH_PAYLOAD_KEY]: "Movies/低俗小说 (1994) {tmdb-680}/低俗小说 (1994) - 2160p.mkv" }),
    );
    expect(facts).toEqual({
      categoryDirectory: "Movies",
      showDirectory: "低俗小说 (1994) {tmdb-680}",
      fileName: "低俗小说 (1994) - 2160p.mkv",
      targetDirectory: "Movies/低俗小说 (1994) {tmdb-680}",
    });
  });

  it("detects a trailing Season NN and keeps it out of the show dir", () => {
    const facts = resolveRapidFacts(
      candidate({ [QUARK_PATH_PAYLOAD_KEY]: "TV/Show (2024) {tmdb-1}/Season 01/ep01.mkv" }),
    );
    expect(facts).toEqual({
      categoryDirectory: "TV",
      showDirectory: "Show (2024) {tmdb-1}",
      seasonDirectory: "Season 01",
      fileName: "ep01.mkv",
      targetDirectory: "TV/Show (2024) {tmdb-1}/Season 01",
    });
  });

  it("tolerates a leading slash and stray separators", () => {
    const facts = resolveRapidFacts(
      candidate({ [QUARK_PATH_PAYLOAD_KEY]: "/TV//Show/Season 02/ep02.mkv" }),
    );
    expect(facts?.fileName).toBe("ep02.mkv");
    expect(facts?.seasonDirectory).toBe("Season 02");
    expect(facts?.showDirectory).toBe("Show");
  });

  it("returns null when the candidate carries no quarkPath (normal PanSou hit)", () => {
    expect(resolveRapidFacts(candidate())).toBeNull();
  });

  it("returns null for a non-string, empty, or too-shallow path", () => {
    expect(resolveRapidFacts(candidate({ [QUARK_PATH_PAYLOAD_KEY]: 42 }))).toBeNull();
    expect(resolveRapidFacts(candidate({ [QUARK_PATH_PAYLOAD_KEY]: "   " }))).toBeNull();
    expect(resolveRapidFacts(candidate({ [QUARK_PATH_PAYLOAD_KEY]: "just-a-file.mkv" }))).toBeNull();
    expect(resolveRapidFacts(candidate({ [QUARK_PATH_PAYLOAD_KEY]: "Movies/onlyfile.mkv" }))).toBeNull();
  });
});

describe("createRapidFallbackFromEnv", () => {
  const base = {
    [RAPID_ENV_KEYS.enabled]: "true",
    [RAPID_ENV_KEYS.token]: "tok",
  } as Record<string, string>;

  it("returns null when the feature flag is off", () => {
    expect(
      createRapidFallbackFromEnv({ ...base, [RAPID_ENV_KEYS.enabled]: "false" }, { listLanded }),
    ).toBeNull();
  });

  it("returns null when the flag is absent", () => {
    expect(createRapidFallbackFromEnv({ [RAPID_ENV_KEYS.token]: "tok" }, { listLanded })).toBeNull();
  });

  it("returns null when the token is missing (fail-closed)", () => {
    expect(
      createRapidFallbackFromEnv({ [RAPID_ENV_KEYS.enabled]: "true" }, { listLanded }),
    ).toBeNull();
  });

  it("builds a fallback when enabled + token present, using deployment defaults", () => {
    const fallback = createRapidFallbackFromEnv(base, { listLanded });
    expect(fallback).not.toBeNull();
    // canHandle only consults the candidate payload, so a pathless candidate is skipped.
    expect(fallback?.canHandle(candidate())).toBe(false);
    expect(fallback?.canHandle(candidate({ [QUARK_PATH_PAYLOAD_KEY]: "TV/Show/Season 01/e.mkv" }))).toBe(
      true,
    );
  });

  it("treats the flag case-insensitively", () => {
    const fallback = createRapidFallbackFromEnv(
      { ...base, [RAPID_ENV_KEYS.enabled]: "TRUE" },
      { listLanded },
    );
    expect(fallback).not.toBeNull();
  });

  // Regression: OpenList has no bare `/Local` mount, only sub-mounts. A default
  // pointing at `/Local/ScoutSeeds` fails the async seed task with
  // "storage not found" (observed on the real NAS on 2026-12-15).
  it("defaults the seed dir to an EXISTING OpenList sub-mount", () => {
    expect(DEFAULT_SEED_WORK_DIR).toBe("/Local/TV");
    expect(DEFAULT_SEED_WORK_DIR.startsWith("/Local/")).toBe(true);
    expect(DEFAULT_SEED_WORK_DIR).not.toBe("/Local");
  });
});
