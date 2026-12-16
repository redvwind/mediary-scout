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

  // The overwhelmingly common case is "Quark has the show, 115 does not", so the
  // bridge must be able to create the 115 side. Without this it could only ever
  // fire on shows 115 already tracks.
  describe("ensureTargetDirs", () => {
    it("delegates to the view and returns the prepared dir id", async () => {
      const bridge = createRapidBridgeFromEnv(
        env,
        view({ ensureTargetSeasonDir: async (s) => `/115/Season${s}` }),
      );
      await expect(
        bridge!.ensureTargetDirs!({ seasonNumber: 3, targetStorageId: "cs_115" }),
      ).resolves.toBe("/115/Season3");
    });

    it("returns null when the view offers no creator (auto-create off)", async () => {
      const bridge = createRapidBridgeFromEnv(env, view());
      await expect(
        bridge!.ensureTargetDirs!({ seasonNumber: 1, targetStorageId: "cs_115" }),
      ).resolves.toBeNull();
    });

    it("never throws when creation fails — caller falls through", async () => {
      const bridge = createRapidBridgeFromEnv(
        env,
        view({
          ensureTargetSeasonDir: async () => {
            throw new Error("mkdir boom");
          },
        }),
      );
      await expect(
        bridge!.ensureTargetDirs!({ seasonNumber: 1, targetStorageId: "cs_115" }),
      ).resolves.toBeNull();
    });
  });

  // The other half of the cross-drive story: a Quark-branded link lands on Quark
  // (tryLand never fires because it only runs while TARGETING 115), so a
  // Quark-only season must be MIRRORED onto 115 afterwards. The production
  // regression this guards: the bridge factory is what actually ships, and a
  // missing `mirrorEpisode` there made the coordinator bail at its `?.mirrorEpisode`
  // guard after printing `[mirror] start` — a silent, empty 115. Test mocks that
  // supply their own mirrorEpisode never catch that; these run against the real
  // factory.
  describe("mirrorEpisode", () => {
    it("is present on the production bridge (the wiring actually implements it)", () => {
      const bridge = createRapidBridgeFromEnv(env, view());
      expect(typeof bridge!.mirrorEpisode).toBe("function");
    });

    it("degrades to null (never throws) when OpenList is unreachable", async () => {
      const bridge = createRapidBridgeFromEnv(
        env,
        view({ listTargetSeasonVideos: async () => [] }),
      );
      await expect(
        bridge!.mirrorEpisode!({
          seasonNumber: 2,
          targetStorageId: "cs_115",
          fileName: "巴西篇S02E01.mp4",
        }),
      ).resolves.toBeNull();
    });
  });
});
