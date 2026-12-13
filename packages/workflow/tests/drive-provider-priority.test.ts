import { describe, expect, it } from "vitest";
import {
  DEFAULT_DRIVE_PROVIDER_PRIORITY,
  DRIVE_PROVIDER_PRIORITY_SETTING_KEY,
  parseDriveProviderPriority,
  sortDrivesByProviderPriority,
} from "../src/index.js";

/** Stage 2 of the fork roadmap: prefer 115 as the landing drive.
 *
 *  The rules under test:
 *  - No `drive_order` configured → brand priority decides (115 first by default).
 *  - Explicit `drive_order` names storageIds → wins outright, never overridden here.
 *  - `drive_provider_priority` unset → DEFAULT_DRIVE_PROVIDER_PRIORITY.
 *  - `drive_provider_priority` explicitly `[]` → pure connection order, no brand bias.
 *  - Absent / malformed setting → parsed as `null` (caller then applies the default),
 *    which is what keeps upgrades non-destructive.
 */
describe("drive provider priority (115 first)", () => {
  const drives = [
    { id: "cs_quark", provider: "quark", createdAt: "2026-06-01T00:00:00.000Z" },
    { id: "cs_115", provider: "pan115", createdAt: "2026-06-02T00:00:00.000Z" },
    { id: "cs_uc", provider: "uc", createdAt: "2026-06-03T00:00:00.000Z" },
    { id: "cs_123", provider: "pan123", createdAt: "2026-06-04T00:00:00.000Z" },
  ];

  it("default priority puts 115 first even though it was connected later", () => {
    const ordered = sortDrivesByProviderPriority(drives, DEFAULT_DRIVE_PROVIDER_PRIORITY);
    expect(ordered.map((d) => d.id)).toEqual(["cs_115", "cs_123", "cs_quark", "cs_uc"]);
  });

  it("providers absent from the priority list keep connection order and sort last", () => {
    const ordered = sortDrivesByProviderPriority(drives, ["pan115"]);
    expect(ordered.map((d) => d.id)).toEqual(["cs_115", "cs_quark", "cs_uc", "cs_123"]);
  });

  it("an explicit empty priority disables brand bias and falls back to connection order", () => {
    const ordered = sortDrivesByProviderPriority(drives, []);
    expect(ordered.map((d) => d.id)).toEqual(["cs_quark", "cs_115", "cs_uc", "cs_123"]);
  });

  it("a custom priority reorders accordingly", () => {
    const ordered = sortDrivesByProviderPriority(drives, ["quark", "pan115"]);
    expect(ordered.map((d) => d.id)).toEqual(["cs_quark", "cs_115", "cs_uc", "cs_123"]);
  });

  it("is stable for drives sharing a provider, and never drops a drive", () => {
    const twoOn115 = [
      { id: "cs_115_b", provider: "pan115", createdAt: "2026-07-01T00:00:00.000Z" },
      { id: "cs_115_a", provider: "pan115", createdAt: "2026-06-01T00:00:00.000Z" },
      { id: "cs_quark", provider: "quark", createdAt: "2026-05-01T00:00:00.000Z" },
    ];
    const ordered = sortDrivesByProviderPriority(twoOn115, DEFAULT_DRIVE_PROVIDER_PRIORITY);
    expect(ordered).toHaveLength(3);
    // Both 115 rows outrank quark; among themselves they keep createdAt order.
    expect(ordered.map((d) => d.id)).toEqual(["cs_115_a", "cs_115_b", "cs_quark"]);
  });

  it("does not mutate the input array", () => {
    const snapshot = drives.map((d) => d.id);
    sortDrivesByProviderPriority(drives, DEFAULT_DRIVE_PROVIDER_PRIORITY);
    expect(drives.map((d) => d.id)).toEqual(snapshot);
  });

  describe("parseDriveProviderPriority", () => {
    it("treats absent / empty / whitespace as not-configured (null)", () => {
      expect(parseDriveProviderPriority(null)).toBeNull();
      expect(parseDriveProviderPriority(undefined)).toBeNull();
      expect(parseDriveProviderPriority("")).toBeNull();
      expect(parseDriveProviderPriority("   ")).toBeNull();
    });

    it("treats malformed JSON as not-configured rather than crashing", () => {
      expect(parseDriveProviderPriority("{not json")).toBeNull();
      expect(parseDriveProviderPriority('{"a":1}')).toBeNull();
      expect(parseDriveProviderPriority("42")).toBeNull();
    });

    it("preserves an explicit empty array (no brand preference)", () => {
      expect(parseDriveProviderPriority("[]")).toEqual([]);
    });

    it("drops non-string and blank entries", () => {
      expect(parseDriveProviderPriority('["pan115", 1, "", "  ", null, "quark"]')).toEqual([
        "pan115",
        "quark",
      ]);
    });
  });

  it("uses a stable setting key so existing deployments are unaffected", () => {
    expect(DRIVE_PROVIDER_PRIORITY_SETTING_KEY).toBe("drive_provider_priority");
  });
});
