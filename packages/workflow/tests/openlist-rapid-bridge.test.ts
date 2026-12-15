import { describe, expect, it } from "vitest";
import type { VerifiedFile } from "../src/domain.js";
import { createRapidBridgeFromEnv, type RapidBridgeDriveView } from "../src/openlist-rapid-wiring.js";
import { RAPID_ENV_KEYS } from "../src/openlist-rapid-wiring.js";

function video(name: string, episodeCode: string | null): VerifiedFile {
  return {
    id: `f_${name}`,
    providerFileId: `f_${name}`,
    storageDirectoryId: "dir",
    name,
    sizeBytes: 1024,
    episodeCode,
  };
}

function view(overrides: Partial<RapidBridgeDriveView> = {}): RapidBridgeDriveView {
  return {
    targetStorageId: "cs_115",
    categoryKey: "tv",
    showDirectoryName: "Show (2024) {tmdb-1}",
    quark: {
      storageId: "cs_quark",
      listSeasonVideos: async () => [video("Show.S01E01.mkv", "S01E01")],
    },
    listTargetSeasonVideos: async () => [],
    ...overrides,
  };
}

const env = { [RAPID_ENV_KEYS.enabled]: "true", [RAPID_ENV_KEYS.token]: "tok" } as Record<string, string>;

describe("createRapidBridgeFromEnv", () => {
  it("returns null when the feature flag is off", () => {
    expect(createRapidBridgeFromEnv({ ...env, [RAPID_ENV_KEYS.enabled]: "false" }, view())).toBeNull();
  });

  it("returns null when no Quark drive is connected", () => {
    expect(createRapidBridgeFromEnv(env, view({ quark: null }))).toBeNull();
  });

  it("returns null without a token", () => {
    expect(createRapidBridgeFromEnv({ [RAPID_ENV_KEYS.enabled]: "true" }, view())).toBeNull();
  });

  it("returns false (never throws) when the Quark season dir is empty", async () => {
    const bridge = createRapidBridgeFromEnv(env, view({ quark: { storageId: "q", listSeasonVideos: async () => [] } }));
    await expect(
      bridge!.tryLand({ seasonNumber: 1, targetStorageId: "cs_115", targetSeasonDirId: "d" }),
    ).resolves.toBe(false);
  });

  it("returns false when the Quark season dir does not exist", async () => {
    const bridge = createRapidBridgeFromEnv(env, view({ quark: { storageId: "q", listSeasonVideos: async () => null } }));
    await expect(
      bridge!.tryLand({ seasonNumber: 1, targetStorageId: "cs_115", targetSeasonDirId: "d" }),
    ).resolves.toBe(false);
  });

  it("does not attempt an episode 115 already holds", async () => {
    const bridge = createRapidBridgeFromEnv(
      env,
      view({ listTargetSeasonVideos: async () => [video("Show.S01E01.mkv", "S01E01")] }),
    );
    // The only Quark file is S01E01, already present on 115 → nothing to land.
    await expect(
      bridge!.tryLand({ seasonNumber: 1, targetStorageId: "cs_115", targetSeasonDirId: "d" }),
    ).resolves.toBe(false);
  });

  it("never throws when the Quark listing itself fails", async () => {
    const bridge = createRapidBridgeFromEnv(
      env,
      view({
        quark: {
          storageId: "q",
          listSeasonVideos: async () => {
            throw new Error("boom");
          },
        },
      }),
    );
    await expect(
      bridge!.tryLand({ seasonNumber: 1, targetStorageId: "cs_115", targetSeasonDirId: "d" }),
    ).resolves.toBe(false);
  });

  it("returns false when the target listing fails (cannot confirm) — no false success", async () => {
    const bridge = createRapidBridgeFromEnv(
      env,
      view({
        quark: { storageId: "q", listSeasonVideos: async () => [video("Show.S01E02.mkv", "S01E02")] },
        listTargetSeasonVideos: async () => {
          throw new Error("target down");
        },
      }),
    );
    // Rapid call will also fail (no real OpenList) → must be false, not a throw.
    await expect(
      bridge!.tryLand({ seasonNumber: 1, targetStorageId: "cs_115", targetSeasonDirId: "d" }),
    ).resolves.toBe(false);
  });
});
