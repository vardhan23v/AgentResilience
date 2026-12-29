import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FileEntry, FileStatus } from "./types.js";

interface GitError {
  stderr?: Buffer | string;
  stdout?: Buffer | string;
  message?: string;
  status?: number | null;
}

function gitErrorText(e: unknown): string {
  const err = e as GitError;
  const stderr = err.stderr ? String(err.stderr).trim() : "";
  return stderr || (err.message ?? String(e));
}

function gitText(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch (e) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${gitErrorText(e)}`);
  }
}

export function isGitRepo(startDir: string = process.cwd()): boolean {
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd: startDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

export function repoRoot(startDir: string = process.cwd()): string {
  if (!isGitRepo(startDir)) {
    throw new Error(`not a git repository (or any parent): ${startDir}`);
  }
  const root = gitText(["rev-parse", "--show-toplevel"], startDir);
  if (!root) throw new Error(`could not determine git toplevel for: ${startDir}`);
  return root;
}

/** HEAD sha, or null for an unborn/detached-unresolvable HEAD. */
export function headSha(startDir: string = process.cwd()): string | null {
  try {
    const sha = gitText(["rev-parse", "--verify", "HEAD"], startDir);
    return sha || null;
  } catch {
    return null;
  }
}

/** Current branch name, or null when detached / unborn / not a repo. */
export function branch(startDir: string = process.cwd()): string | null {
  try {
    const b = gitText(["rev-parse", "--abbrev-ref", "HEAD"], startDir);
    return !b || b === "HEAD" ? null : b;
  } catch {
    return null;
  }
}

/**
 * Parse `git status --porcelain=v1 -z` output. Renames/copies carry a second
 * NUL-terminated token (the source path; in -z mode order is path, then origpath).
 */
export function parseStatusPorcelainZ(raw: Buffer | string): FileEntry[] {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : raw;
  const tokens = text.split("\0");
  const out: FileEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.length < 3) throw new Error(`git status: malformed entry ${JSON.stringify(tok)}`);
    const x = tok[0];
    const y = tok[1];
    const p = tok.slice(3);
    let from: string | undefined;
    if (x === "R" || y === "R" || x === "C" || y === "C") {
      const orig = tokens[++i];
      if (orig === undefined) throw new Error(`git status: rename without source for ${p}`);
      from = orig;
    }
    let status: FileStatus;
    if (x === "?" && y === "?") status = "untracked";
    else if (x === "R" || y === "R") status = "renamed";
    else if (x === "D" || y === "D") status = "deleted";
    else if (x === "A" || x === "C" || y === "C") status = "added";
    else status = "modified";
    const entry: FileEntry = { path: p, status };
    if (from !== undefined) entry.from = from;
    out.push(entry);
  }
  return out;
}

/** Porcelain entries relative to the repo root (sha256/mode are filled in by checkpoint capture). */
export function statusEntries(startDir: string = process.cwd()): FileEntry[] {
  const root = repoRoot(startDir);
  let raw: Buffer;
  try {
    raw = execFileSync(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
    ) as Buffer;
  } catch (e) {
    throw new Error(`git status failed in ${root}: ${gitErrorText(e)}`);
  }
  return parseStatusPorcelainZ(raw);
}

export function worktreeAdd(dir: string, sha: string, cwd: string = process.cwd()): string {
  if (!sha || sha.startsWith("-")) throw new Error(`worktreeAdd: invalid ref ${JSON.stringify(sha)}`);
  const root = repoRoot(cwd);
  const absDir = path.resolve(cwd, dir);
  fs.mkdirSync(path.dirname(absDir), { recursive: true });
  gitText(["worktree", "add", absDir, sha], root);
  return absDir;
}
