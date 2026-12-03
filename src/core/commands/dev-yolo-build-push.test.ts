import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runYolo, type YoloDeps } from "./dev-yolo.js";
import type { DevTask } from "./do-dev-tasks.js";
import { buildDevPrompt } from "./headless-claude.js";
import { unpushedOnCheckout } from "./dev-tasks-git.js";

// TAI-803: a finished build whose push was refused leaves commits only in the clone; the stop says so.
const task = { issue: { key: "TAI-9" }, parent: { key: "TAI-8" } } as unknown as DevTask;

function deps(handoffs: string[], over: Partial<YoloDeps> = {}): YoloDeps {
    return {
        rounds: 2,
        build: async () => ({ ok: true, summary: "done", output: "someone needs to run git push" }),
        findPullRequest: async () => ({ prUrl: null, checkRecorded: null }),
        review: async () => ({ ok: false, reason: "not reached" }),
        fix: async () => ({ ok: true, summary: "" }),
        head: async () => "same",
        handoff: async (_k, body) => void handoffs.push(body),
        ...over,
    };
}

describe("a build that ended with no PR (TAI-803)", () => {
    it("names the unpushed commits and the push to run, instead of 'cause not known'", async () => {
        const handoffs: string[] = [];
        const out = await runYolo(task, deps(handoffs, { unpushedOnCheckout: async () => ({ branch: "TAI-8-x", commits: ["b6e1292"] }) }));
        assert.equal(out.state, "waiting");
        assert.match(handoffs[0]!, /the checkout has 1 commit \(b6e1292\) on TAI-8-x that is not on the git host/);
        assert.match(handoffs[0]!, /git push origin TAI-8-x/);
        assert.doesNotMatch(handoffs[0]!, /not known/);
        assert.match(handoffs[0]!, /someone needs to run git push/, "the agent's own output is still kept");
    });

    it("on main or master it says to move the commits to a new branch and never prints a push of the default branch (TAI-804)", async () => {
        for (const branch of ["main", "master"]) {
            const handoffs: string[] = [];
            await runYolo(task, deps(handoffs, { unpushedOnCheckout: async () => ({ branch, commits: ["b6e1292"] }) }));
            assert.match(handoffs[0]!, /move them onto a new branch/);
            assert.doesNotMatch(handoffs[0]!, new RegExp(`git push origin ${branch}`));
        }
    });

    it("on a default branch with another name (origin/HEAD says so) it also says to move the commits (TAI-804)", async () => {
        const handoffs: string[] = [];
        await runYolo(task, deps(handoffs, { unpushedOnCheckout: async () => ({ branch: "develop", commits: ["b6e1292"], onDefault: true }) }));
        assert.match(handoffs[0]!, /move them onto a new branch/);
        assert.doesNotMatch(handoffs[0]!, /git push origin develop/);
    });

    it("keeps the old reason when the checkout has nothing unpushed or the check is not wired", async () => {
        for (const over of [{ unpushedOnCheckout: async () => ({ branch: "b", commits: [] }) }, {}]) {
            const handoffs: string[] = [];
            await runYolo(task, deps(handoffs, over));
            assert.match(handoffs[0]!, /no open PR/);
            assert.match(handoffs[0]!, /not known/);
        }
    });

    it("the build prompt names the one push form and what to do when it is refused", () => {
        const p = buildDevPrompt("TAI-9", "tai");
        assert.match(p, /push with exactly `git push origin <branch>`/);
        assert.match(p, /no flag such as -q/);
        assert.match(p, /If the push is refused, say the exact command and the refusal in your Handoff: comment/);
    });

    it("unpushedOnCheckout measures a never-pushed branch against the default branch, and a pushed one against its own remote ref", async () => {
        const root = mkdtempSync(path.join(tmpdir(), "tai-build-push-"));
        const git = (cwd: string, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" }).toString();
        git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
        git(root, "clone", "-q", "remote.git", "work");
        const work = path.join(root, "work");
        writeFileSync(path.join(work, "a"), "0");
        git(work, "add", "a");
        git(work, "commit", "-q", "-m", "base");
        git(work, "push", "-q", "origin", "main");
        git(work, "checkout", "-q", "-b", "feat");
        assert.deepEqual((await unpushedOnCheckout(work)).commits, []);
        writeFileSync(path.join(work, "a"), "1");
        git(work, "commit", "-q", "-am", "one");
        const never = await unpushedOnCheckout(work);
        assert.equal(never.branch, "feat");
        assert.equal(never.commits.length, 1);
        git(work, "push", "-q", "origin", "feat");
        assert.deepEqual((await unpushedOnCheckout(work)).commits, []);
        writeFileSync(path.join(work, "a"), "2");
        git(work, "commit", "-q", "-am", "two");
        assert.equal((await unpushedOnCheckout(work)).commits.length, 1);
        assert.equal((await unpushedOnCheckout(work)).onDefault, false);
        git(work, "checkout", "-q", "main");
        writeFileSync(path.join(work, "a"), "3");
        git(work, "commit", "-q", "-am", "on main");
        const onMain = await unpushedOnCheckout(work);
        assert.equal(onMain.onDefault, true);
        assert.equal(onMain.commits.length, 1);
    });

    it("unpushedOnCheckout reads a default branch not named main from origin/HEAD", async () => {
        const root = mkdtempSync(path.join(tmpdir(), "tai-build-push-"));
        const git = (cwd: string, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" }).toString();
        git(root, "init", "-q", "--bare", "-b", "trunk", "remote.git");
        git(root, "clone", "-q", "remote.git", "work");
        const work = path.join(root, "work");
        writeFileSync(path.join(work, "a"), "0");
        git(work, "add", "a");
        git(work, "commit", "-q", "-m", "base");
        git(work, "push", "-q", "origin", "HEAD:trunk");
        git(work, "fetch", "-q", "origin");
        git(work, "remote", "set-head", "origin", "trunk");
        git(work, "checkout", "-q", "-B", "trunk", "origin/trunk");
        writeFileSync(path.join(work, "a"), "1");
        git(work, "commit", "-q", "-am", "one");
        const r = await unpushedOnCheckout(work);
        assert.equal(r.branch, "trunk");
        assert.equal(r.onDefault, true);
        assert.equal(r.commits.length, 1);
    });
});
