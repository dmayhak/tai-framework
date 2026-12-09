import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { readWorkingTree, runCheckInCleanCheckout } from "./local-check.js";

describe("the check runs in a clean checkout of the head (TAI-854)", () => {
    async function repoWithUntracked(): Promise<{ dir: string; head: string }> {
        const dir = await mkdtemp(path.join(tmpdir(), "tai-clean-check-"));
        const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
        git("init", "-q", "-b", "master");
        git("config", "user.email", "t@example.com");
        git("config", "user.name", "T");
        await writeFile(path.join(dir, ".gitignore"), ".env\n.tai/\nnode_modules/\n");
        await writeFile(path.join(dir, "a.txt"), "a");
        git("add", ".");
        git("commit", "-q", "-m", "one");
        await writeFile(path.join(dir, ".env"), "TAI_PROJECT_KEY=X\n");
        await mkdir(path.join(dir, ".tai"));
        await mkdir(path.join(dir, "node_modules"));
        await writeFile(path.join(dir, "node_modules", "dep.txt"), "d");
        return { dir, head: git("rev-parse", "HEAD").trim() };
    }

    it("cannot see the clone's untracked .env or .tai, and still sees its node_modules and the tracked files", async () => {
        const { dir, head } = await repoWithUntracked();
        try {
            const run = await runCheckInCleanCheckout("test ! -e .env && test ! -e .tai && test -f a.txt && test -f node_modules/dep.txt", dir, head);
            assert.equal(run.passed, true, run.outputTail);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("fails a command that only passes because of the clone's .env", async () => {
        const { dir, head } = await repoWithUntracked();
        try {
            const run = await runCheckInCleanCheckout("test -e .env", dir, head);
            assert.equal(run.passed, false);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("leaves no worktree behind and does not touch the clone", async () => {
        const { dir, head } = await repoWithUntracked();
        try {
            await runCheckInCleanCheckout("true", dir, head);
            assert.equal(execFileSync("git", ["worktree", "list"], { cwd: dir, encoding: "utf8" }).trim().split("\n").length, 1);
            assert.equal((await readWorkingTree(dir, ".tai")).porcelain.trim(), "");
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
