/**
 * TAI Framework — the working-tree guard for "Do all dev tasks" (TAI-633).
 *
 * Each ticket's run starts from a clean tree on the default branch, so one ticket's leftovers can never end up in the
 * next one's commit.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readWorkingTree } from "../git/local-check.js";
import { runRemoteGit } from "../git/remote-git.js";
import { assertSafeBranchName } from "../git/review-prep.js";

const execFileAsync = promisify(execFile);

/** Preparing the branch failed for a reason that is not the ticket's: the run stops instead of failing each ticket in turn. */
export class PrepareStopError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PrepareStopError";
    }
}

/** The working tree has uncommitted changes. Not a fault of the ticket about to start, so it is not reported against it. */
export class DirtyTreeError extends PrepareStopError {
    constructor(readonly porcelain: string, because = "") {
        super(`${because}The working tree has uncommitted changes, so a new run cannot start on a clean branch:\n${porcelain}`);
        this.name = "DirtyTreeError";
    }
}

/** The default branch name from `origin/HEAD`, or `main` when the clone does not record one. */
export async function defaultBranch(cwd: string): Promise<string> {
    try {
        const ref = (await execFileAsync("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], { cwd })).stdout.trim();
        // The full name is read: `--short` answers `remotes/origin/main` when a local ref is also called `origin/main`.
        return ref.replace(/^refs\/remotes\/origin\//, "") || "main";
    } catch {
        return "main";
    }
}

/**
 * TAI-871: the paths a PR changes against the default branch, read in the service's clone: both branches are fetched, then the
 * names are listed for the PR's head commit (`--no-renames`, so a file moved out of a folder is listed under its old path too).
 * Throws when the fetch or the diff fails, so a caller never takes "could not tell" for "nothing changed".
 */
export async function changedPaths(cwd: string, pr: { readonly sourceBranch: string; readonly sourceCommit: string }): Promise<string[]> {
    const base = await defaultBranch(cwd);
    assertSafeBranchName(base);
    assertSafeBranchName(pr.sourceBranch);
    if (!/^[0-9a-f]{7,64}$/i.test(pr.sourceCommit)) throw new Error(`"${pr.sourceCommit}" is not a commit id`);
    await runRemoteGit(["fetch", "-q", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`, `+refs/heads/${pr.sourceBranch}:refs/remotes/origin/${pr.sourceBranch}`], cwd);
    const { stdout } = await execFileAsync("git", ["diff", "--name-only", "--no-renames", "-z", `refs/remotes/origin/${base}...${pr.sourceCommit}`], { cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout.split("\0").filter((p) => p !== "");
}

/** Throws a `DirtyTreeError` unless the working tree is clean. */
export async function assertCleanTree(cwd: string, taiRoot: string): Promise<void> {
    const { porcelain } = await readWorkingTree(cwd, taiRoot);
    if (porcelain.trim() !== "") {
        throw new DirtyTreeError(porcelain);
    }
}

/**
 * TAI-706: the branch a ticket whose run was cut off mid-build continues on, or null. It is the checked-out branch when that is the
 * ticket's Story branch (`<STORY>-slug`, brief §6), whether the run left uncommitted work or only local commits: either way the next
 * build carries on from there, not from the default branch.
 */
export async function cutOffBranch(cwd: string, storyKey: string): Promise<string | null> {
    let branch: string;
    try {
        branch = (await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd })).stdout.trim();
    } catch {
        return null;
    }
    return branch !== "HEAD" && (branch === storyKey || branch.startsWith(`${storyKey}-`)) ? branch : null;
}

/** The branch a build continues on: the cut-off Story branch when the ticket was paused on a limit, else null (a fresh build). Both build paths use this one rule. */
export async function resumeBranchFor(cwd: string, storyKey: string, pausedOnLimit: boolean): Promise<string | null> {
    return pausedOnLimit ? cutOffBranch(cwd, storyKey) : null;
}

/** Where the checkout stands, "<branch>@<short commit>", or undefined when git cannot say. Recorded in a pause note, compared by the next run. */
export async function checkoutPosition(cwd: string): Promise<string | undefined> {
    try {
        const branch = (await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd })).stdout.trim();
        const head = (await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd })).stdout.trim();
        return branch && head ? `${branch}@${head}` : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Starts a ticket: continues on its own branch when THIS ticket was paused on a usage limit (`pausedOnLimit`, read from its own
 * hand-off) and that branch is checked out, otherwise from a clean default branch. A dirty tree that no pause explains, such as a
 * sibling ticket's failed run on the Story's branch, still stops the run.
 */
export async function prepareForTicket(cwd: string, taiRoot: string, storyKey: string, pausedOnLimit: boolean): Promise<void> {
    if (pausedOnLimit && (await cutOffBranch(cwd, storyKey)) !== null) return;
    try {
        await prepareCleanDefaultBranch(cwd, taiRoot);
    } catch (err) {
        // The ticket's note says its run continues, but the cut-off came before its branch existed, so the uncommitted work is on another branch: say so.
        if (pausedOnLimit && err instanceof DirtyTreeError) {
            throw new DirtyTreeError(err.porcelain, `This ticket was paused on a usage limit, but its Story branch (${storyKey}-...) is not checked out, so its cut-off work cannot be continued from here: commit, stash or discard what is in the tree, then run it again. `);
        }
        throw err;
    }
}

/** Throws unless the tree is clean; then checks out the default branch and brings it up to date. */
export async function prepareCleanDefaultBranch(cwd: string, taiRoot: string): Promise<void> {
    await assertCleanTree(cwd, taiRoot);
    const branch = await defaultBranch(cwd);
    try {
        await execFileAsync("git", ["checkout", branch], { cwd });
        await execFileAsync("git", ["pull", "--ff-only"], { cwd });
    } catch (err) {
        const detail = (err as { stderr?: string }).stderr?.trim() || (err instanceof Error ? err.message : String(err));
        throw new PrepareStopError(`Could not bring ${branch} up to date, so no run can start: ${detail}`);
    }
}

/**
 * TAI-777: whether the branch on `origin` has commits the checkout did not have when a pause note recorded `commit` (a short hash):
 * someone committed to the ticket's branch from outside the clone. `false` when the branch is not on `origin` (nothing was pushed);
 * `null` when git cannot say (the recorded commit is not in this clone), which the caller treats as "cannot tell".
 */
export async function branchHasCommitsBeyond(cwd: string, branch: string, commit: string): Promise<boolean | null> {
    try {
        await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], { cwd });
    } catch {
        return false;
    }
    try {
        const ahead = (await execFileAsync("git", ["rev-list", "--count", `${commit}..refs/remotes/origin/${branch}`], { cwd })).stdout.trim();
        return Number(ahead) > 0;
    } catch {
        return null;
    }
}

/**
 * TAI-799: the short hashes of the commits on the local `branch` that `origin` does not have, newest first as git prints them. Every such commit, including any that predate a run: a caller that wants only a run's own takes this before and after and drops the first set (TAI-800).
 * Empty when everything is pushed, when the branch does not exist here, or when git cannot say: a failed read must not stop a run.
 */
export async function unpushedCommits(cwd: string, branch: string): Promise<string[]> {
    try {
        await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd });
        await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], { cwd });
        const out = (await execFileAsync("git", ["rev-list", "--abbrev-commit", `refs/remotes/origin/${branch}..refs/heads/${branch}`], { cwd })).stdout;
        return out.split("\n").map((l) => l.trim()).filter(Boolean);
    } catch {
        return [];
    }
}

/**
 * TAI-803: the branch the checkout is on and its commits the git host lacks, for a build run that ended with no PR. A branch that was
 * never pushed is measured against the default branch on `origin`. Empty (and no branch) when git cannot say or HEAD is detached.
 */
export async function unpushedOnCheckout(cwd: string): Promise<{ readonly branch: string; readonly commits: string[]; readonly onDefault?: boolean }> {
    const none = { branch: "", commits: [] as string[] };
    try {
        const branch = (await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd })).stdout.trim();
        if (!branch || branch === "HEAD") return none;
        const def = await defaultBranch(cwd);
        let base = `refs/remotes/origin/${branch}`;
        try {
            await execFileAsync("git", ["rev-parse", "--verify", "--quiet", base], { cwd });
        } catch {
            base = `refs/remotes/origin/${def}`;
        }
        const out = (await execFileAsync("git", ["rev-list", "--abbrev-commit", `${base}..HEAD`], { cwd })).stdout;
        return { branch, commits: out.split("\n").map((l) => l.trim()).filter(Boolean), onDefault: branch === def };
    } catch {
        return none;
    }
}
