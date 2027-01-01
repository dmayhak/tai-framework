import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { realRefreshGit } from "./real.js";

describe("realRefreshGit fast-forward (TAI-879)", () => {
    it("moves to the host's branch, not to a local branch named origin/main", async () => {
        const root = await mkdtemp(path.join(tmpdir(), "tai-refresh-"));
        const origin = path.join(root, "origin.git");
        const clone = path.join(root, "clone");
        const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
        const git = (...args: string[]): string => execFileSync("git", args, { cwd: clone, encoding: "utf8", env }).trim();
        try {
            execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
            execFileSync("git", ["clone", "-q", origin, clone], { stdio: "ignore" });
            await writeFile(path.join(clone, "a"), "1\n");
            git("add", "a");
            git("commit", "-q", "-m", "one");
            git("push", "-q", "origin", "main");
            const hosted = git("rev-parse", "HEAD");
            git("checkout", "-q", "-b", "origin/main");
            await writeFile(path.join(clone, "a"), "unmerged\n");
            git("commit", "-q", "-am", "unmerged");
            git("checkout", "-q", "main");

            await realRefreshGit(clone).fastForward("main");

            assert.equal(git("rev-parse", "HEAD"), hosted);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
