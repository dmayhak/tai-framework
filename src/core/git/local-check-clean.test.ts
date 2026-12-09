import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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

    it("run from a subfolder, links the top level's node_modules and runs in the same subfolder", async () => {
        const { dir } = await repoWithUntracked();
        try {
            const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
            await mkdir(path.join(dir, "sub"));
            await writeFile(path.join(dir, "sub", "b.txt"), "b");
            git("add", ".");
            git("commit", "-q", "-m", "two");
            const head = git("rev-parse", "HEAD").trim();
            const run = await runCheckInCleanCheckout("test -f b.txt && test -f ../node_modules/dep.txt", path.join(dir, "sub"), head);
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

    it("a real child process that looks for the clone's .env finds none", async () => {
        const { dir, head } = await repoWithUntracked();
        try {
            const probe = `node -e "process.exit(require('node:fs').existsSync('.env') || require('node:fs').existsSync('.tai') ? 1 : 0)"`;
            const run = await runCheckInCleanCheckout(probe, dir, head);
            assert.equal(run.passed, true, run.outputTail);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("says so when the clone has no node_modules and the check fails", async () => {
        const { dir, head } = await repoWithUntracked();
        try {
            await rm(path.join(dir, "node_modules"), { recursive: true });
            const run = await runCheckInCleanCheckout("echo boom; false", dir, head);
            assert.equal(run.passed, false);
            assert.match(run.outputTail, /no node_modules/);
            assert.match(run.outputTail, /boom/);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("says what went wrong when the commit is not in the clone, and leaves nothing behind", async () => {
        const { dir } = await repoWithUntracked();
        try {
            await assert.rejects(runCheckInCleanCheckout("true", dir, "0".repeat(40)), /Could not make a clean checkout of 000000000000/);
            assert.equal(execFileSync("git", ["worktree", "list"], { cwd: dir, encoding: "utf8" }).trim().split("\n").length, 1);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("git-pr check runs the command through the clean checkout, not the clone", async () => {
        const source = await readFile(new URL("../../hosts/cli.ts", import.meta.url), "utf8");
        const action = source.slice(source.indexOf('if (action === "check")'), source.indexOf('if (action === "comments")'));
        assert.match(action, /run: \(cmd\) => runCheckInCleanCheckout\(cmd, cwd, pr\.sourceCommit\)/);
        assert.doesNotMatch(action, /runCheckCommand/);
    });

    it("leaves no worktree behind and does not touch the clone", async () => {
        const { dir, head } = await repoWithUntracked();
        try {
            await runCheckInCleanCheckout("true", dir, head);
            assert.equal(execFileSync("git", ["worktree", "list"], { cwd: dir, encoding: "utf8" }).trim().split("\n").length, 1);
            assert.equal((await readWorkingTree(dir, ".tai")).porcelain.trim(), "");
            assert.equal(await readFile(path.join(dir, "node_modules", "dep.txt"), "utf8"), "d");
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
