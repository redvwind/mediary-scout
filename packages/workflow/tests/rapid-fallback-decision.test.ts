import { describe, expect, it, vi } from "vitest";
import type { ResourceCandidate } from "../src/domain.js";
import { Storage115Executor, type RapidFallbackPort } from "../src/storage-115-executor.js";
import type { Pan115StorageApi } from "../src/pan115-cookie-client.js";

/**
 * These tests pin the ONE thing the rapid branch must get right: a hit must
 * bypass the 115 transfer calls entirely (they cost quota), and a miss must be
 * invisible — it may not fail the transfer, change the status, or poison the
 * dead-link recorder.
 */

function candidate(overrides: Partial<ResourceCandidate> = {}): ResourceCandidate {
  return {
    id: "cand_1",
    snapshotId: "snap_1",
    index: 0,
    title: "低俗小说 (1994)",
    type: "share",
    source: "pansou",
    providerPayload: { url: "https://115.com/s/abc123?password=x" },
    ...overrides,
  };
}

/** A 115 API that records what was called. */
function fakeApi() {
  const calls: string[] = [];
  const api = {
    listItems: vi.fn(async () => []),
    receiveShare: vi.fn(async () => {
      calls.push("receiveShare");
      return { ok: true, message: "" };
    }),
    addOfflineTask: vi.fn(async () => {
      calls.push("addOfflineTask");
      return { ok: true, message: "" };
    }),
    getSpace: undefined,
  };
  return { api: api as unknown as Pan115StorageApi, spies: api, calls };
}

describe("Storage115Executor rapid fallback", () => {
  it("returns the rapid result without ever calling receiveShare", async () => {
    const { api, spies } = fakeApi();
    const rapid: RapidFallbackPort = {
      canHandle: () => true,
      tryRapid: async () => ({
        materializedFileIds: ["fid_landed"],
        providerMessage: "openlist rapid upload hit",
      }),
    };
    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["dir_show"],
      rapidFallback: rapid,
      sleep: async () => {},
    });

    const attempt = await executor.transfer({
      workflowRunId: "run_1",
      directoryId: "dir_show",
      candidate: candidate(),
    });

    expect(attempt.status).toBe("succeeded");
    expect(attempt.materializedFileIds).toEqual(["fid_landed"]);
    expect(attempt.providerMessage).toContain("rapid upload");
    // The whole point: no quota was spent on a real transfer.
    expect(spies.receiveShare).not.toHaveBeenCalled();
    expect(spies.addOfflineTask).not.toHaveBeenCalled();
  });

  it("falls through to receiveShare when rapid reports no hit", async () => {
    const { api, spies } = fakeApi();
    const rapid: RapidFallbackPort = {
      canHandle: () => true,
      tryRapid: async () => null,
    };
    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["dir_show"],
      rapidFallback: rapid,
      sleep: async () => {},
    });

    await executor.transfer({
      workflowRunId: "run_1",
      directoryId: "dir_show",
      candidate: candidate(),
    });

    expect(spies.receiveShare).toHaveBeenCalledTimes(1);
  });

  it("falls through when the rapid port throws — a rapid bug never fails a transfer", async () => {
    const { api, spies } = fakeApi();
    const rapid: RapidFallbackPort = {
      canHandle: () => true,
      tryRapid: async () => {
        throw new Error("OPENLIST_NETWORK: connection refused");
      },
    };
    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["dir_show"],
      rapidFallback: rapid,
      sleep: async () => {},
    });

    const attempt = await executor.transfer({
      workflowRunId: "run_1",
      directoryId: "dir_show",
      candidate: candidate(),
    });

    expect(spies.receiveShare).toHaveBeenCalledTimes(1);
    expect(attempt.status).toBe("no_target_change");
  });

  it("skips the rapid path entirely when canHandle says no", async () => {
    const { api, spies } = fakeApi();
    const tryRapid = vi.fn(async () => ({
      materializedFileIds: ["never"],
      providerMessage: "should not run",
    }));
    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["dir_show"],
      rapidFallback: { canHandle: () => false, tryRapid },
      sleep: async () => {},
    });

    await executor.transfer({
      workflowRunId: "run_1",
      directoryId: "dir_show",
      candidate: candidate(),
    });

    expect(tryRapid).not.toHaveBeenCalled();
    expect(spies.receiveShare).toHaveBeenCalledTimes(1);
  });

  it("behaves exactly as before when no rapid port is configured", async () => {
    const { api, spies } = fakeApi();
    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["dir_show"],
      sleep: async () => {},
    });

    const attempt = await executor.transfer({
      workflowRunId: "run_1",
      directoryId: "dir_show",
      candidate: candidate(),
    });

    expect(spies.receiveShare).toHaveBeenCalledTimes(1);
    expect(attempt.status).toBe("no_target_change");
  });

  it("still enforces the write scope on the rapid path", async () => {
    const { api, spies } = fakeApi();
    const tryRapid = vi.fn(async () => ({
      materializedFileIds: ["x"],
      providerMessage: "hit",
    }));
    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["dir_show"],
      rapidFallback: { canHandle: () => true, tryRapid },
      sleep: async () => {},
    });

    await expect(
      executor.transfer({
        workflowRunId: "run_1",
        directoryId: "dir_outside_scope",
        candidate: candidate(),
      }),
    ).rejects.toThrow();

    expect(tryRapid).not.toHaveBeenCalled();
    expect(spies.receiveShare).not.toHaveBeenCalled();
  });

  it("treats an empty-fileIds rapid result as a miss", async () => {
    const { api, spies } = fakeApi();
    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["dir_show"],
      rapidFallback: {
        canHandle: () => true,
        tryRapid: async () => ({ materializedFileIds: [], providerMessage: "nothing landed" }),
      },
      sleep: async () => {},
    });

    await executor.transfer({
      workflowRunId: "run_1",
      directoryId: "dir_show",
      candidate: candidate(),
    });

    expect(spies.receiveShare).toHaveBeenCalledTimes(1);
  });
});
