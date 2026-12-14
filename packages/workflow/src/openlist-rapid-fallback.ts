/**
 * Adapter: OpenListRapidClient → the 115 executor's RapidFallbackPort.
 *
 * Keeps the executor ignorant of OpenList and keeps this file ignorant of 115's
 * API. The only interesting work is the path handshake: Scout knows where it
 * put the file on Quark (category/show/season/name), OpenList knows where that
 * account is mounted, and the 115 destination directory is already known to the
 * caller — so everything needed for a hash-only landing is available without a
 * single extra drive call.
 */

import type { ResourceCandidate } from "./domain.js";
import { OpenListRapidClient, deriveQuarkRelativePath, type RapidUploadOutcome } from "./openlist-rapid-client.js";
import type { RapidFallbackPort } from "./storage-115-executor.js";
import type { VerifiedFile } from "./domain.js";

/** The facts Scout has about a candidate once it has been transferred to Quark. */
export interface RapidCandidateFacts {
  /** Directory under the Quark category root, e.g. `低俗小说 (1994) {tmdb-680}`. */
  showDirectory: string;
  /** `TV` / `Movies` / `Anime` — the category directory name Scout created. */
  categoryDirectory: string;
  /** `Season 01` for series; omitted for movies. */
  seasonDirectory?: string;
  /** The file name as it landed on Quark. */
  fileName: string;
  /** The 115-side target directory, relative to the 115 mount,
   *  e.g. `Mediary Scout/TV/低俗小说 (1994) {tmdb-680}`. Omitted = same relative
   *  layout as the Quark side (which is the normal case — Scout mirrors it). */
  targetDirectory?: string;
}

/** Resolve the 115 destination for a candidate. Returns null to skip rapid. */
export type RapidTargetResolver = (candidate: ResourceCandidate) => RapidCandidateFacts | null;

export interface OpenListRapidFallbackOptions {
  client: OpenListRapidClient;
  resolveTarget: RapidTargetResolver;
  /** List the 115 destination directory to discover the ids of what landed.
   *  Called only after a positive OpenList result — a miss costs zero calls. */
  listLanded: (directoryId: string) => Promise<VerifiedFile[]>;
  /** Name-based match, since OpenList does not hand back a 115 file id. */
  onRapidHit?: (input: { candidateId: string; fileName: string; outcome: RapidUploadOutcome }) => void;
}

export class OpenListRapidFallback implements RapidFallbackPort {
  constructor(private readonly options: OpenListRapidFallbackOptions) {}

  canHandle(candidate: ResourceCandidate): boolean {
    return this.options.resolveTarget(candidate) !== null;
  }

  async tryRapid(input: {
    workflowRunId: string;
    directoryId: string;
    candidate: ResourceCandidate;
  }): Promise<{ materializedFileIds: string[]; providerMessage: string } | null> {
    const facts = this.options.resolveTarget(input.candidate);
    if (!facts) {
      return null;
    }

    const quarkFilePath = deriveQuarkRelativePath({
      categoryDirectory: facts.categoryDirectory,
      showDirectory: facts.showDirectory,
      ...(facts.seasonDirectory ? { seasonDirectory: facts.seasonDirectory } : {}),
      fileName: facts.fileName,
    });

    const targetDirectory = {
      relativePath: facts.targetDirectory ?? quarkFilePath.relativePath.split("/").slice(0, -1).join("/"),
    };

    let outcome: RapidUploadOutcome;
    try {
      outcome = await this.options.client.rapidTransfer({ quarkFilePath, targetDirectory });
    } catch {
      // Auth/network/timeout — all fall through to the real transfer. The
      // executor would swallow this anyway; doing it here keeps the log quiet
      // and the decision in one place.
      return null;
    }

    if (!outcome.ok) {
      return null;
    }

    // OpenList reports success but not a 115 file id, so the id has to be read
    // back from the destination tree. Match by name — an exact-name match is
    // strong here because we are looking at the directory the file just landed in.
    let files: VerifiedFile[] = [];
    try {
      files = await this.options.listLanded(input.directoryId);
    } catch {
      files = [];
    }
    const landedName = facts.fileName;
    const matched = files.filter((file) => baseName(file.name) === landedName);
    if (matched.length === 0) {
      // Rapid said yes but the listing does not show it (index lag). Fall through
      // rather than claim a success we cannot point at a file for.
      return null;
    }

    this.options.onRapidHit?.({
      candidateId: input.candidate.id,
      fileName: landedName,
      outcome,
    });

    return {
      materializedFileIds: matched.map((file) => file.id),
      providerMessage: "115 秒传命中 (OpenList rapid upload)；零重传落地",
    };
  }
}

function baseName(name: string): string {
  const index = name.lastIndexOf("/");
  return index < 0 ? name : name.slice(index + 1);
}
