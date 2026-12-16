/**
 * OpenList rapid-upload client (夸克 → 115 秒传，零重传).
 *
 * Why this exists: 115's rapid upload is driven by the whole-file SHA1 plus the
 * SHA1 of the leading 128 KiB block. A Quark→115 transfer therefore does not
 * need to move the bytes at all IF 115 already holds them — but the hashes have
 * to come from somewhere. The Quark cookie driver Scout talks to exposes no
 * hash info (`/api/fs/list` returns `hashinfo: null`), so Scout cannot compute
 * them cheaply itself.
 *
 * OpenList can: its `seed/generate` reads the file through its own mount,
 * hashes it, and wraps the result in a seed; `seed/rapid_upload` then hands that
 * seed to the 115 driver, which performs the two-step 115 handshake (whole-file
 * SHA1 as `fileid`, 128 KiB SHA1 as `preid`, plus the status 6/7/8 SignKey
 * round-trip). Both hops are already implemented and load-tested.
 *
 * THE PITFALL THIS FILE EXISTS TO ENCODE: `seed/generate` MUST be called with
 * `include_direct_source: true`. Without it the seed carries no `sources` array,
 * `seedContentOpener()` returns nil, the 115 driver sees `req.Open == nil`, and
 * the API answers `required hash is unavailable` — a message that sends you
 * hunting for a missing hash when the hash was in the seed all along. See
 * docs/design-openlist-rapid.md §3.5.
 *
 * Failure here is normal business outcome, not an exception: 115 simply may not
 * have the content. Every method reports it structurally so callers can fall
 * back to a real transfer without a try/catch.
 */

/** Where Scout's Quark transfers live, as seen from OpenList. */
export interface OpenListRapidOptions {
  /** OpenList base URL, e.g. `http://172.22.22.222:2999`. Trailing slash tolerated. */
  baseUrl: string;
  /** OpenList API token (`x_setting_items.token`). Sent as `Authorization: <token>`
   *  with NO `Bearer` prefix — OpenList rejects the prefixed form. */
  token: string;
  /** OpenList mount that exposes the SAME Quark account Scout writes to.
   *  Default `/QuarkCookies` (the cookie driver). */
  quarkMount?: string;
  /** OpenList mount for the 115 destination. Default `/115`. */
  targetMount?: string;
  /** A writable OpenList path for the generated seed artifact. Must be an EXISTING
   *  storage mount — `/Local` alone does not exist, only its sub-mounts. */
  seedWorkDir?: string;
  /** Per-call HTTP timeout (ms). Rapid upload of a large file includes the
   *  sign-range read, so this is generous. */
  timeoutMs?: number;
  /** Async seed-generation poll interval / ceiling (ms). */
  pollIntervalMs?: number;
  pollCeilingMs?: number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface RapidUploadOutcome {
  ok: boolean;
  /** OpenList's reported method: `"rapid_upload"` on a hit, `"unavailable"` otherwise. */
  method: string;
  /** Present when !ok — OpenList's per-file error string. */
  error?: string;
  /** The file name OpenList reports it landed. */
  name?: string;
}

export interface SeedArtifact {
  /** base64 of the seed container — opaque to us, passed straight to rapid_upload. */
  seedData: string;
  fileName: string;
}

/** A relative path inside a mount, split for safety checks. */
export interface RelativeTarget {
  /** Path relative to the mount root, WITHOUT a leading slash. May contain
   *  `/`-separated directories. Empty string means the mount root itself. */
  relativePath: string;
}

export class OpenListRapidError extends Error {
  constructor(
    message: string,
    readonly kind: "network" | "auth" | "api" | "timeout" | "config",
  ) {
    super(message);
    this.name = "OpenListRapidError";
  }
}

/* ------------------------------------------------------------------ *
 * Pure helpers (unit-tested without a network)
 * ------------------------------------------------------------------ */

/**
 * Join a mount with a relative path, normalising slashes and rejecting anything
 * that would escape the mount. Returns the absolute OpenList path.
 *
 * Traversal is refused rather than clamped: a candidate that tries to walk out of
 * its mount is a bug or an attack, and silently landing the file somewhere else
 * would be worse than failing.
 */
export function joinMountPath(mount: string, relativePath: string): string {
  const cleanMount = `/${mount.replace(/^\/+|\/+$/g, "")}`;
  const segments = relativePath.split("/").filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new OpenListRapidError(
        `OPENLIST_PATH_TRAVERSAL: ${JSON.stringify(relativePath)} escapes ${cleanMount}`,
        "config",
      );
    }
    if (segment.includes("\u0000") || segment.includes("\\")) {
      throw new OpenListRapidError(
        `OPENLIST_PATH_INVALID: ${JSON.stringify(relativePath)} contains an illegal character`,
        "config",
      );
    }
  }
  return segments.length === 0 ? cleanMount : `${cleanMount}/${segments.join("/")}`;
}

/**
 * Derive the OpenList path of a file Scout transferred into Quark.
 *
 * Scout's directory layout is deterministic (`acquisition-v2/directory-lifecycle.ts`):
 *
 *   <categoryParent>/<Title (Year) {tmdb-N}>/Season NN/<file>
 *
 * so the only unknowns are the category directory name (TV / Movies / Anime) and
 * the file name — both of which the caller knows at transfer time.
 */
export function deriveQuarkRelativePath(input: {
  categoryDirectory: string;
  showDirectory: string;
  seasonDirectory?: string;
  fileName: string;
}): RelativeTarget {
  const parts = [input.categoryDirectory, input.showDirectory];
  if (input.seasonDirectory) {
    parts.push(input.seasonDirectory);
  }
  parts.push(input.fileName);
  return { relativePath: parts.filter((part) => part.length > 0).join("/") };
}

/**
 * Did OpenList actually land the file, versus politely declining?
 *
 * The API answers 200 with a `results` array either way; a miss shows up as
 * `method: "unavailable"` plus an `error`. Treating any 200 as success would
 * turn every miss into a phantom transfer.
 */
export function parseRapidUploadResponse(body: unknown): RapidUploadOutcome {
  const data = isRecord(body) ? body.data : undefined;
  if (!isRecord(data)) {
    return { ok: false, method: "unavailable", error: "response carried no data" };
  }
  const results = Array.isArray(data.results) ? data.results : [];
  const first = results.find(isRecord);
  if (!first) {
    // A SUCCESSFUL upload of a fresh file reports no results entry at all —
    // OpenList only fills `results` for files it had to report on. Absence of an
    // entry is therefore not a failure signal here; the caller distinguishes by
    // checking the destination directory.
    return { ok: true, method: "unknown" };
  }
  const method = typeof first.method === "string" ? first.method : "unavailable";
  const error = typeof first.error === "string" ? first.error : undefined;
  const name = typeof first.name === "string" ? first.name : undefined;
  if (method === "rapid_upload") {
    return name === undefined ? { ok: true, method } : { ok: true, method, name };
  }
  return name === undefined
    ? { ok: false, method, error: error ?? "rapid upload did not hit" }
    : { ok: false, method, error: error ?? "rapid upload did not hit", name };
}

/** Extract the seed artifact from a `seed/generate` body. */
export function parseSeedGenerateResponse(body: unknown): SeedArtifact | null {
  const data = isRecord(body) ? body.data : undefined;
  if (!isRecord(data)) {
    return null;
  }
  const artifacts = Array.isArray(data.artifacts) ? data.artifacts : [];
  for (const artifact of artifacts) {
    if (!isRecord(artifact)) {
      continue;
    }
    const seedData = artifact.seed_data;
    if (typeof seedData === "string" && seedData.length > 0) {
      return {
        seedData,
        fileName: typeof artifact.file_name === "string" ? artifact.file_name : "seed.oss",
      };
    }
  }
  return null;
}

/** The `tid` of an async seed-generation task, or null when it completed inline. */
export function parseSeedTaskId(body: unknown): string | null {
  const data = isRecord(body) ? body.data : undefined;
  if (!isRecord(data)) {
    return null;
  }
  // OpenList has returned this two ways across builds: a top-level `tid`, and an
  // async envelope `data.task.id`. Accept both so a shape change does not look
  // like "generate failed" (it silently did, 巴西篇 S02 field run 2026-12-16).
  const topLevel = data.tid;
  if (typeof topLevel === "string" && topLevel.length > 0) {
    return topLevel;
  }
  const task = data.task;
  if (isRecord(task)) {
    const nested = task.id;
    if (typeof nested === "string" && nested.length > 0) {
      return nested;
    }
  }
  return null;
}

/** Task states OpenList uses: 2 = done, 7 = failed; anything else = keep waiting. */
export function parseSeedTaskState(body: unknown): { state: number; error?: string } | null {
  const data = isRecord(body) ? body.data : undefined;
  if (!isRecord(data)) {
    return null;
  }
  const state = typeof data.state === "number" ? data.state : Number(data.state);
  if (!Number.isFinite(state)) {
    return null;
  }
  const error = typeof data.error === "string" && data.error.length > 0 ? data.error : undefined;
  return error === undefined ? { state } : { state, error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The seed basename OpenList derives from a source path: the file name with its
 *  final extension dropped. `…/巴西篇S02E01.mp4` → `巴西篇S02E01`. */
function seedBasename(sourcePath: string): string {
  const name = sourcePath.replace(/\/+$/, "").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** URL-encode each path segment, keeping the `/` separators. */
function encodePath(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/** Pull the `.oss` seed files out of a `fs/list` body. Anything else in the
 *  directory belongs to the user and is never considered. */
export function listSeedEntries(
  body: unknown,
): Array<{ name: string; size: number; modifiedMs: number }> {
  const data = isRecord(body) ? body.data : undefined;
  const content = isRecord(data) && Array.isArray(data.content) ? data.content : [];
  const out: Array<{ name: string; size: number; modifiedMs: number }> = [];
  for (const entry of content) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = entry.name;
    if (typeof name !== "string" || !name.toLowerCase().endsWith(".oss")) {
      continue;
    }
    if (entry.is_dir === true) {
      continue;
    }
    const size = typeof entry.size === "number" && Number.isFinite(entry.size) ? entry.size : 0;
    const modified = entry.modified;
    const modifiedMs = typeof modified === "string" ? Date.parse(modified) : Number.NaN;
    out.push({ name, size, modifiedMs: Number.isFinite(modifiedMs) ? modifiedMs : 0 });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * HTTP client
 * ------------------------------------------------------------------ */

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_POLL_CEILING_MS = 600_000;

export class OpenListRapidClient {
  private readonly baseUrl: string;
  private readonly quarkMount: string;
  private readonly targetMount: string;
  private readonly seedWorkDir: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollCeilingMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: OpenListRapidOptions) {
    if (!options.baseUrl || !options.token) {
      throw new OpenListRapidError("OPENLIST_RAPID_CONFIG: baseUrl and token are required", "config");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.quarkMount = options.quarkMount ?? "/QuarkCookies";
    this.targetMount = options.targetMount ?? "/115";
    this.seedWorkDir = options.seedWorkDir ?? "/Local/Movies";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.pollCeilingMs = options.pollCeilingMs ?? DEFAULT_POLL_CEILING_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Try to land `fileRelativePath` (inside the Quark mount) into
   * `targetRelativePath` (inside the 115 mount) without transferring content.
   *
   * Returns a structural outcome. A miss is reported as `ok: false` — never
   * thrown — because "115 does not have this file" is the common case.
   */
  async rapidTransfer(input: {
    quarkFilePath: RelativeTarget;
    targetDirectory: RelativeTarget;
    /** Skip the generate/upload pair entirely when the destination is known to
     *  already hold a file of this name. The caller owns that check. */
    overwrite?: boolean;
  }): Promise<RapidUploadOutcome> {
    const sourcePath = joinMountPath(this.quarkMount, input.quarkFilePath.relativePath);
    const targetPath = joinMountPath(this.targetMount, input.targetDirectory.relativePath);

    const seed = await this.generateSeed(sourcePath).catch((error: unknown) => {
      // Generation failing is a miss, not a crash: the caller falls back.
      if (error instanceof OpenListRapidError) {
        throw error;
      }
      throw new OpenListRapidError(
        `OPENLIST_SEED_GENERATE_FAILED: ${errorMessage(error)}`,
        "api",
      );
    });

    const body = await this.request("/api/fs/seed/rapid_upload", {
      seed_data: seed.seedData,
      path: targetPath,
    });
    const outcome = parseRapidUploadResponse(body);
    // The .oss artifact is a by-product, never something the user wants to keep:
    // delete it as soon as the upload attempt is over (hit OR miss — a miss means
    // the seed is useless too). Best-effort: a failure here must not turn a
    // successful landing into an error.
    await this.removeSeedArtifact(seed.fileName);
    return outcome;
  }

  /** Delete one generated `.oss` artifact from the seed work dir. Best-effort. */
  private async removeSeedArtifact(fileName: string): Promise<void> {
    if (!fileName || fileName.includes("/")) {
      return;
    }
    try {
      await this.request("/api/fs/remove", {
        dir: this.seedWorkDir,
        names: [fileName],
      });
    } catch {
      // Leftover seeds are cleaned by the sweep below, so this is not fatal.
    }
  }

  /**
   * Sweep stale seed artifacts from the work dir.
   *
   * Two independent limits, because either can be the binding one:
   *  - `maxAgeMs`: a seed older than this is dead weight (the transfer it was
   *    generated for finished long ago).
   *  - `maxTotalBytes`: even young seeds must not grow without bound.
   *
   * Only `*.oss` files are touched — the work dir is a REAL user directory
   * (`/Local/TV`), so anything that is not a seed artifact is out of scope.
   * Returns what it deleted, for logging. Never throws.
   */
  async sweepSeedArtifacts(options: {
    maxAgeMs: number;
    maxTotalBytes: number;
    now?: number;
  }): Promise<{ deleted: string[]; freedBytes: number }> {
    const now = options.now ?? Date.now();
    let entries: Array<{ name: string; size: number; modifiedMs: number }> = [];
    try {
      const body = await this.request("/api/fs/list", {
        path: this.seedWorkDir,
        page: 1,
        per_page: 500,
        refresh: true,
      });
      entries = listSeedEntries(body);
    } catch {
      return { deleted: [], freedBytes: 0 };
    }

    const withAge = entries
      .map((e) => ({ ...e, ageMs: now - e.modifiedMs }))
      .sort((a, b) => b.ageMs - a.ageMs);

    const doomed = new Set<string>();
    let keptBytes = 0;
    for (const entry of withAge) {
      if (entry.ageMs > options.maxAgeMs) {
        doomed.add(entry.name);
      } else {
        keptBytes += entry.size;
      }
    }
    // Then enforce the size cap, oldest-first, among what age did not already free.
    for (const entry of withAge) {
      if (keptBytes <= options.maxTotalBytes) {
        break;
      }
      if (doomed.has(entry.name)) {
        continue;
      }
      doomed.add(entry.name);
      keptBytes -= entry.size;
    }
    if (doomed.size === 0) {
      return { deleted: [], freedBytes: 0 };
    }

    const names = [...doomed];
    try {
      await this.request("/api/fs/remove", { dir: this.seedWorkDir, names });
    } catch {
      return { deleted: [], freedBytes: 0 };
    }
    const freedBytes = withAge
      .filter((e) => doomed.has(e.name))
      .reduce((sum, e) => sum + e.size, 0);
    return { deleted: names, freedBytes };
  }

  /**
   * Hash the source file through OpenList and return the seed container.
   *
   * `include_direct_source: true` IS NOT OPTIONAL — see the file header.
   */
  async generateSeed(sourcePath: string): Promise<SeedArtifact> {
    const startedAt = Date.now();
    const body = await this.request("/api/fs/seed/generate", {
      paths: [sourcePath],
      format: "oss",
      output_path: this.seedWorkDir,
      // Without this the seed has no `sources`, the 115 driver's `req.Open` is
      // nil, and the API answers `required hash is unavailable`. The hash is in
      // the seed either way; what is missing is the content stream 115 needs to
      // compute `preid` (128 KiB SHA1) and the SignKey range.
      include_direct_source: true,
    });

    const inline = parseSeedGenerateResponse(body);
    if (inline) {
      return inline;
    }

    const tid = parseSeedTaskId(body);
    // OpenList's async task-info endpoint answers `code:404 task not found` (which
    // `request()` turns into a thrown error) even while — and after — the seed is
    // being written to the work dir. So a task poll is a hint, never the source of
    // truth. The `.oss` file on disk is. Always fall back to reading it.
    const baseName = seedBasename(sourcePath);
    if (tid) {
      try {
        return await this.awaitSeedTask(tid);
      } catch (e) {
        // Only the ambiguous "task not found" (OpenList answers the async task
        // endpoint with code:404 even after the seed is written) is worth a disk
        // fallback. A DEFINITIVE failure (state 7 / auth / poll-ceiling timeout)
        // is surfaced as-is — falling back there would hang for the whole ceiling
        // and mask a real error.
        const message = String((e as Error)?.message ?? e);
        if (!/task not found/i.test(message)) {
          throw e;
        }
      }
    }
    return this.awaitSeedOnDisk(baseName, startedAt);
  }

  /** Poll the seed work dir for `<basename>.oss` (written by an async generate)
   *  and read it. OpenList names the seed after the source FILE's basename with
   *  the media extension dropped (`巴西篇S02E01.mp4` → `巴西篇S02E01.oss`). */
  private async awaitSeedOnDisk(baseName: string, notBeforeMs: number): Promise<SeedArtifact> {
    const fileName = `${baseName}.oss`;
    const startedAt = Date.now();
    while (Date.now() - startedAt < this.pollCeilingMs) {
      await this.sleep(this.pollIntervalMs);
      try {
        const body = await this.request("/api/fs/list", {
          path: this.seedWorkDir,
          page: 1,
          per_page: 500,
          refresh: true,
        });
        const entry = listSeedEntries(body).find(
          (e) => e.name === fileName && e.modifiedMs >= notBeforeMs - 1000,
        );
        if (!entry) {
          continue;
        }
        const seedData = await this.downloadSeed(fileName);
        if (seedData) {
          return { seedData, fileName };
        }
      } catch {
        // keep polling until the ceiling
      }
    }
    throw new OpenListRapidError(
      `OPENLIST_SEED_GENERATE_FAILED: ${fileName} never appeared in ${this.seedWorkDir}`,
      "timeout",
    );
  }

  /** Read a `.oss` from the seed work dir as base64 (the shape rapid_upload wants). */
  private async downloadSeed(fileName: string): Promise<string | null> {
    const path = `${this.seedWorkDir.replace(/\/+$/, "")}/${fileName}`;
    const url = `${this.baseUrl}/d${encodePath(path)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Authorization: this.options.token },
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const buf = Buffer.from(await response.arrayBuffer());
      return buf.length === 0 ? null : buf.toString("base64");
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Poll an async seed-generation task until it finishes or the ceiling elapses. */
  async awaitSeedTask(tid: string): Promise<SeedArtifact> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < this.pollCeilingMs) {
      await this.sleep(this.pollIntervalMs);
      const body = await this.request("/api/task/seed_generate/info", { tid });
      const parsed = parseSeedTaskState(body);
      if (!parsed) {
        continue;
      }
      if (parsed.state === 2) {
        const artifact = parseSeedGenerateResponse(body);
        if (artifact) {
          return artifact;
        }
        // Some builds report completion without re-sending artifacts; the task
        // record itself is then the only source, which we cannot read here.
        throw new OpenListRapidError(
          "OPENLIST_SEED_GENERATE_FAILED: task finished without returning a seed",
          "api",
        );
      }
      if (parsed.state === 7) {
        throw new OpenListRapidError(
          `OPENLIST_SEED_GENERATE_FAILED: ${parsed.error ?? "task reported failure"}`,
          "api",
        );
      }
    }
    throw new OpenListRapidError(
      `OPENLIST_SEED_GENERATE_TIMEOUT: task ${tid} did not finish within ${this.pollCeilingMs} ms`,
      "timeout",
    );
  }

  /** Ask OpenList whether it can net this file into the 115 mount at all. */
  async canRapid(): Promise<boolean> {
    try {
      const body = await this.request("/api/fs/seed/capabilities", { path: this.targetMount });
      const data = isRecord(body) ? body.data : undefined;
      return isRecord(data) ? data.supported !== false : true;
    } catch {
      return false;
    }
  }

  private async request(path: string, payload: Record<string, unknown>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          // OpenList wants the raw token; `Bearer <token>` is rejected.
          Authorization: this.options.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        throw new OpenListRapidError(
          `OPENLIST_AUTH_FAILED: HTTP ${response.status} on ${path}`,
          "auth",
        );
      }
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new OpenListRapidError(
          `OPENLIST_BAD_RESPONSE: ${path} returned non-JSON (HTTP ${response.status})`,
          "api",
        );
      }
      if (isRecord(body) && typeof body.code === "number" && body.code !== 200) {
        throw new OpenListRapidError(
          `OPENLIST_API_ERROR: ${path} → ${String(body.message ?? "unknown")}`,
          "api",
        );
      }
      return body;
    } catch (error) {
      if (error instanceof OpenListRapidError) {
        throw error;
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw new OpenListRapidError(`OPENLIST_TIMEOUT: ${path} exceeded ${this.timeoutMs} ms`, "timeout");
      }
      throw new OpenListRapidError(`OPENLIST_NETWORK: ${path} → ${errorMessage(error)}`, "network");
    } finally {
      clearTimeout(timer);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
