/** TAI-871: the paths a PR changes, read with real git in a throwaway origin and clone. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { changedPaths } from "./dev-tasks-git.js";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", ...args], { cwd, encoding: "utf8" }).trim();

async function fixture(): Promise<{ clone: string; commit: string; cleanup: () => Promise<void> }> {
    const root = await mkdtemp(path.join(tmpdir(), "tai-paths-"));
    const origin = path.join(root, "origin.git");
    const work = path.join(root, "work");
    const clone = path.join(root, "clone");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, work]);
    git(work, "checkout", "-q", "-b", "main");
    await mkdir(path.join(work, "containers"));
    await writeFile(path.join(work, "containers", "base.Containerfile"), "FROM scratch\n");
    await writeFile(path.join(work, "README.md"), "x\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "base");
    git(work, "push", "-q", "origin", "main");
    execFileSync("git", ["clone", "-q", origin, clone]);
    // The PR: a new file, and the definition moved out of containers/ (a rename must still list the old path).
    git(work, "checkout", "-q", "-b", "TAI-1-x");
    await writeFile(path.join(work, "src.ts"), "y\n");
    git(work, "mv", "containers/base.Containerfile", "moved.Containerfile");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "pr");
    git(work, "push", "-q", "origin", "TAI-1-x");
    const commit = git(work, "rev-parse", "HEAD");
    return { clone, commit, cleanup: () => rm(root, { recursive: true, force: true }) };
}

describe("changedPaths (TAI-871)", () => {
    it("lists what the PR changes against the default branch, including the old path of a moved file", async () => {
        const f = await fixture();
        try {
            const paths = await changedPaths(f.clone, { sourceBranch: "TAI-1-x", sourceCommit: f.commit });
            assert.deepEqual([...paths].sort(), ["containers/base.Containerfile", "moved.Containerfile", "src.ts"]);
        } finally {
            await f.cleanup();
        }
    });

    for (const originHead of ["set", "unset"]) {
        it(`diffs against the fetched default branch, not a local branch with its short name (origin/HEAD ${originHead})`, async () => {
            const f = await fixture();
            try {
                if (originHead === "unset") git(f.clone, "remote", "set-head", "origin", "--delete");
                git(f.clone, "fetch", "-q", "origin", "TAI-1-x");
                git(f.clone, "branch", "origin/main", f.commit);
                const paths = await changedPaths(f.clone, { sourceBranch: "TAI-1-x", sourceCommit: f.commit });
                assert.ok(paths.includes("containers/base.Containerfile"), JSON.stringify(paths));
            } finally {
                await f.cleanup();
            }
        });
    }

    it("throws, and does not answer 'nothing changed', when the commit or the branch is unknown", async () => {
        const f = await fixture();
        try {
            await assert.rejects(changedPaths(f.clone, { sourceBranch: "TAI-1-x", sourceCommit: "0".repeat(40) }));
            await assert.rejects(changedPaths(f.clone, { sourceBranch: "no-such-branch", sourceCommit: f.commit }));
            await assert.rejects(changedPaths(f.clone, { sourceBranch: "TAI-1-x", sourceCommit: "not-a-commit" }), /not a commit id/);
        } finally {
            await f.cleanup();
        }
    });
});
