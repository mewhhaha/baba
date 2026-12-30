import type { Diagnostic, GeneratedBundle, GeneratedFile } from "./ast.ts";
import { BabaError } from "./errors.ts";

const manifestName = ".baba-manifest.json";
const lockName = ".baba-lock";
const encoder = new TextEncoder();

interface OutputManifest {
  generator: string;
  manifestVersion: 1;
  files: Record<
    string,
    {
      hash: string;
      ownership: "generated";
      encoding?: "utf-8" | "binary";
      kind?: GeneratedFile["kind"];
    }
  >;
}

/** Finish a target's owned file list in deterministic output order. */
export function generatedBundle(files: GeneratedFile[]): GeneratedBundle {
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { files };
}

/** Applies a generated bundle to a directory using baba ownership manifests. */
export async function applyBundle(
  { files, cleanupPaths = [] }: GeneratedBundle,
  { root }: { root: string },
): Promise<void> {
  if (!root) throw new BabaError(invalidPathDiagnostic(root));
  const [problem] = collectBundlePathDiagnostics(files);
  if (problem) throw new BabaError(problem);

  const manifestPath = `${root}/${manifestName}`;
  const previous = await readManifest(manifestPath);
  const next: OutputManifest = {
    generator: "@mewhhaha/baba",
    manifestVersion: 1,
    files: Object.create(null),
  };
  const directories = new Set<string>();
  const writes = new Map<string, Uint8Array>();
  const removals = new Set([...Object.keys(previous.files), ...cleanupPaths]);

  for (const file of files) {
    removals.delete(file.path);
    let bytes: Uint8Array<ArrayBuffer>;
    if (file.encoding === "binary") bytes = new Uint8Array(file.content);
    else bytes = encoder.encode(file.content);
    const hash = await hashBytes(bytes);
    const current = await ownedHash(file.path, "overwrite", hash);
    next.files[file.path] = {
      hash,
      ownership: "generated",
      encoding: file.encoding,
      kind: file.kind,
    };
    if (hash !== current) writes.set(`${root}/${file.path}`, bytes);
  }
  for (const path of removals) {
    if (!isSafeOutputPath(path)) {
      throw new BabaError(invalidPathDiagnostic(path));
    }
    if (!await ownedHash(path, "remove")) removals.delete(path);
  }

  // Stage all changes before replacing any outputs. Commit the manifest last.
  const source = `${JSON.stringify(next, null, 2)}\n`;
  if (source !== previous.source) {
    writes.set(manifestPath, encoder.encode(source));
  }
  if (!writes.size && !removals.size) return;

  // Serialize commits across processes sharing this output root. Validate
  // the manifest again in case another writer finished during preflight.
  const lock = `${root}/${lockName}`;
  await Deno.mkdir(root, { recursive: true });
  directories.add(root);
  try {
    await Deno.mkdir(lock);
  } catch (error) {
    if (error instanceof Deno.errors.AlreadyExists) busy();
    throw error;
  }
  const staged = new Map<string, string>();
  try {
    if ((await readManifest(manifestPath)).source !== previous.source) busy();
    for (const [path, bytes] of writes) {
      const parent = path.slice(0, path.lastIndexOf("/"));
      if (!directories.has(parent)) {
        await Deno.mkdir(parent, { recursive: true });
        directories.add(parent);
      }
      const temp = `${parent}/.baba-${crypto.randomUUID()}.tmp`;
      try {
        await Deno.writeFile(temp, bytes, { createNew: true });
      } catch (error) {
        if (!(error instanceof Deno.errors.AlreadyExists)) {
          await removeIfExists(temp);
        }
        throw error;
      }
      staged.set(path, temp);
    }
    for (const path of removals) await removeIfExists(`${root}/${path}`);
    for (const [path, temp] of staged) await Deno.rename(temp, path);
  } catch (error) {
    for (const temp of staged.values()) await removeIfExists(temp);
    throw error;
  } finally {
    await Deno.remove(lock);
  }

  function busy(): never {
    throw new BabaError({
      code: "OUTPUT_BUSY",
      severity: "error",
      message:
        `Another generator is writing or has just updated '${root}'. Retry after it finishes.`,
    });
  }

  // Never follow a linked generated directory or leaf when checking ownership.
  async function ownedHash(
    path: string,
    action: "overwrite" | "remove",
    replacement?: string,
  ): Promise<string | undefined> {
    let dir = root;
    try {
      for (const part of path.split("/").slice(0, -1)) {
        dir += `/${part}`;
        if (directories.has(dir)) continue;
        if (!(await Deno.lstat(dir)).isDirectory) refuse(action, path);
        directories.add(dir);
      }
      const file = `${root}/${path}`;
      const entry = previous.files[path];
      if (
        !(await Deno.lstat(file)).isFile || entry?.ownership !== "generated"
      ) {
        refuse(action, path);
      }
      // An interrupted commit may have installed these exact bytes before
      // replacing the manifest. Cleanup still requires the recorded hash.
      const hash = await hashBytes(await Deno.readFile(file));
      if (hash !== entry.hash && hash !== replacement) refuse(action, path);
      return hash;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
  }
}

/** Bundle paths are relative, slash-separated and cannot occupy the manifest. */
export function isSafeOutputPath(path: string): boolean {
  if (path.includes("\0") || path.includes("\\") || /^[A-Za-z]:/.test(path)) {
    return false;
  }
  const parts = path.split("/");
  const first = parts[0].toLowerCase();
  return first !== manifestName && first !== lockName &&
    parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function invalidPathDiagnostic(path: string): Diagnostic {
  return {
    code: "OUTPUT_INVALID_PATH",
    severity: "error",
    message: `Refusing unsafe generated path '${path}'.`,
  };
}

/** Checks paths at both the compiler and public bundle writer boundaries. */
export function collectBundlePathDiagnostics(
  files: readonly GeneratedFile[],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const paths = files.map((file) => file.path).sort();
  const seen = new Set<string>();
  for (const path of paths) {
    if (!isSafeOutputPath(path)) diagnostics.push(invalidPathDiagnostic(path));
    if (seen.has(path)) {
      diagnostics.push({
        code: "OUTPUT_PATH_COLLISION",
        severity: "error",
        message: `Generated output path '${path}' is produced more than once.`,
      });
    }
    seen.add(path);
    for (
      let end = path.indexOf("/");
      end >= 0;
      end = path.indexOf("/", end + 1)
    ) {
      const ancestor = path.slice(0, end);
      if (seen.has(ancestor)) {
        diagnostics.push({
          code: "OUTPUT_PATH_COLLISION",
          severity: "error",
          message:
            `Generated output path '${ancestor}' collides with nested path '${path}'.`,
        });
      }
    }
  }
  return diagnostics;
}

function refuse(action: "overwrite" | "remove", path: string): never {
  throw new BabaError({
    code: "OUTPUT_REFUSED",
    message:
      `Refusing to ${action} modified or unowned file '${path}'. Move it aside or delete it before regenerating.`,
  });
}

async function readManifest(
  path: string,
): Promise<{ source: string; files: OutputManifest["files"] }> {
  try {
    if (!(await Deno.lstat(path)).isFile) refuse("overwrite", manifestName);
    const source = await Deno.readTextFile(path);
    const parsed: OutputManifest = JSON.parse(source);
    if (
      parsed?.generator !== "@mewhhaha/baba" ||
      parsed.manifestVersion !== 1 ||
      typeof parsed.files !== "object" || parsed.files === null ||
      Array.isArray(parsed.files) ||
      Object.values(parsed.files).some((entry) =>
        entry?.ownership !== "generated" || typeof entry.hash !== "string" ||
        !/^[0-9a-f]{64}$/.test(entry.hash)
      )
    ) refuse("overwrite", manifestName);
    return { source, files: parsed.files };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { source: "", files: {} };
    if (error instanceof SyntaxError) refuse("overwrite", manifestName);
    throw error;
  }
}

async function hashBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest).toHex();
}

async function removeIfExists(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
}
