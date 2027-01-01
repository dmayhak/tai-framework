import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Persona, Status, StoryType, SubtaskType } from "../schema/story-schema.js";
import { createFilesystemBackend } from "../storage/filesystem-backend.js";
import { toHumanId, type HumanRef } from "../storage/interface.js";
import { stampComment } from "../storage/stamp.js";
import type { GitHost, PullRequestRef } from "../git/interface.js";
import type { DevTask } from "./do-dev-tasks.js";
import { DirtyTreeError } from "./dev-tasks-git.js";
import { automatedCloseComment, automatedMergeComment, finishApproved, HUMAN_CLOSE_LABEL, isConflictRefusal, verificationVerdict, type FinishDeps } from "./dev-yolo-finish.js";

const TESTER = { id: "tester", displayName: "Tessa" };
const ME: HumanRef = { id: toHumanId("a@b.co"), displayName: "A", email: "a@b.co" };
const BOT = { id: toHumanId("bot"), displayName: "Bot" } as HumanRef;
const HEAD = "abc1234def";

interface Run {
    deps: FinishDeps;
    task: DevTask;
    log: string[];
    handoffs: string[];
    keys: string[];
    pr: { sourceCommit: string; state: string; statuses: { key: string; state: string }[]; approvedBy: HumanRef[]; mergeResult: { ok: boolean; reason?: string }; mergeThrows?: boolean; mergedAfterThrow?: boolean; commentFails?: boolean; paths: string[]; pathsFail?: boolean };
    verdict: { text: string | null; ok: boolean };
    tracker: ReturnType<typeof createFilesystemBackend>["workTracker"];
}

async function world(run: (r: Run) => Promise<void>, over: { subtask?: SubtaskType; subtaskStatus?: Status } = {}): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), "tai-finish-"));
    try {
        const backend = createFilesystemBackend(dir, ME);
        const mk = (o: Record<string, unknown>) => backend.workTracker.createIssue({ projectKey: "TAI", persona: Persona.Developer, summary: "s", ...o } as never);
        const story = await mk({ issueType: StoryType.Story });
        const dev = await mk({ issueType: SubtaskType.Dev, parentKey: story.key, assignee: ME });
        await backend.workTracker.transition(dev.key, Status.InProgress);
        if (over.subtask) {
            const t = await mk({ issueType: over.subtask, parentKey: story.key });
            if (over.subtaskStatus) await backend.workTracker.transition(t.key, over.subtaskStatus);
        }
        const log: string[] = [];
        const handoffs: string[] = [];
        const keys: string[] = [];
        const state: Run["pr"] = { paths: ["src/a.ts"], sourceCommit: HEAD, state: "open", statuses: [{ key: "ci", state: "successful" }, { key: "tai-check", state: "successful" }], approvedBy: [BOT], mergeResult: { ok: true } };
        const verdict: Run["verdict"] = { text: "Verified: all 1 criteria met", ok: true };
        const ref = () => ({
            id: 7, repo: "o/r", title: "t", sourceCommit: state.sourceCommit, state: state.state, url: "https://pr/7", sourceBranch: "b", destinationBranch: "main", author: ME, createdAt: "", updatedAt: "",
            reviewers: state.approvedBy.map((human) => ({ human, status: "approved" })),
        }) as unknown as PullRequestRef;
        const gitHost = {
            getPullRequest: async () => ref(),
            getCommitStatuses: async () => state.statuses,
            listPullRequestActivity: async () => [{ kind: "update", at: "t", sourceCommit: state.sourceCommit }, ...state.approvedBy.map((human) => ({ kind: "approval", at: "t", human }))],
            mergePullRequest: async (_r: unknown, _i: unknown, _s: unknown, o: { expectedHead?: string }) => {
                log.push(`merge expected=${o.expectedHead}`);
                if (state.mergeThrows) {
                    if (state.mergedAfterThrow) state.state = "merged";
                    throw new Error("socket hang up");
                }
                return state.mergeResult.ok ? { ok: true, pullRequest: ref() } : { ok: false, reason: state.mergeResult.reason ?? "no" };
            },
            addPullRequestComment: async (_r: unknown, _i: unknown, body: string) => {
                if (state.commentFails) throw new Error("comment refused");
                log.push(`comment: ${body}`);
            },
        } as unknown as GitHost;
        const deps: FinishDeps = {
            gitHost,
            workTracker: backend.workTracker,
            projectKey: "TAI",
            pullRequest: async () => ref(),
            changedPaths: async () => {
                if (state.pathsFail) throw new Error("git fetch failed");
                return state.paths;
            },
            checkCommand: "npm test",
            // TAI-714: no real waiting in a test; each sleep is logged so a test can count them.
            ciWait: { maxMs: 60_000, intervalMs: 20_000, sleep: async (ms) => void log.push(`sleep ${ms}`) },
            reviewer: async () => BOT,
            stamp: (b) => `${b}\n\n[stamp]`,
            prepare: async () => void log.push("prepare"),
            verify: async () => {
                log.push("verify");
                if (verdict.text) await backend.workTracker.addComment(story.key, stampComment(verdict.text, TESTER));
                return { ok: verdict.ok, summary: "verify failed" };
            },
            assertClean: async () => void log.push("clean"),
            handoff: async (k, b) => {
                keys.push(k);
                handoffs.push(b);
            },
        };
        await run({ deps, task: { issue: dev, parent: story }, log, handoffs, keys, pr: state, verdict, tracker: backend.workTracker });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

describe("finishApproved CI wait (TAI-714)", () => {
    it("stops with 'CI has not started' after the bounded wait when no CI status ever appears", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "successful" }];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), ["sleep 20000", "sleep 20000", "sleep 20000"]);
            assert.ok(!log.some((l) => l.startsWith("merge")));
            assert.match(handoffs[0]!, /CI has not started on abc1234def after waiting at least 1 minute \(the bound is 1 minute\)/);
        }));

    it("stops with 'CI did not finish' when CI stays running", () =>
        world(async ({ deps, task, handoffs, pr }) => {
            pr.statuses = [{ key: "ci", state: "inProgress" }, { key: "tai-check", state: "successful" }];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.match(handoffs[0]!, /CI did not finish on abc1234def after waiting at least 1 minute .*ci: inProgress/);
        }));

    it("goes on to merge when CI appears and succeeds during the wait", () =>
        world(async ({ deps, task, log, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "successful" }];
            const base = deps.ciWait!;
            const withArrival: FinishDeps = {
                ...deps,
                ciWait: {
                    ...base,
                    sleep: async (ms) => {
                        await base.sleep(ms);
                        pr.statuses = [{ key: "ci", state: "successful" }, { key: "tai-check", state: "successful" }];
                    },
                },
            };
            const out = await finishApproved(withArrival)(task, "https://pr/7");
            assert.equal(out.state, "handed-on");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), ["sleep 20000"]);
            assert.ok(log.some((l) => l.startsWith("merge")));
        }));

    it("a ticket the merge gate refuses stops before any CI wait", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [];
            pr.approvedBy = [];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), []);
            assert.match(handoffs[0]!, /the merge gate refused/);
        }));

    it("a commit with no check result stops before any CI wait when the project has a check command", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), []);
            assert.match(handoffs[0]!, /No check result is recorded for the current commit/);
        }));

    it("a successful CI run with no tai-check result stops at the check rule, before any wait", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "ci", state: "successful" }];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), []);
            assert.ok(!log.some((l) => l.startsWith("merge")));
            assert.match(handoffs[0]!, /No check result is recorded for the current commit/);
        }));

    it("does not wait for a tai-check that is recorded but unfinished", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "ci", state: "successful" }, { key: "tai-check", state: "inProgress" }];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), []);
            assert.match(handoffs[0]!, /tai-check: inProgress/);
        }));

    const duringWait = (deps: FinishDeps, change: () => void): FinishDeps => {
        const base = deps.ciWait!;
        return {
            ...deps,
            ciWait: {
                ...base,
                sleep: async (ms) => {
                    await base.sleep(ms);
                    change();
                },
            },
        };
    };

    it("reads the gate again after a wait: an approval withdrawn meanwhile stops the merge", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "successful" }];
            const out = await finishApproved(
                duringWait(deps, () => {
                    pr.statuses = [{ key: "ci", state: "successful" }, { key: "tai-check", state: "successful" }];
                    pr.approvedBy = [];
                })
            )(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.ok(!log.some((l) => l.startsWith("merge")));
            assert.match(handoffs[0]!, /the merge gate refused/);
        }));

    it("a push made during the wait stops the ticket, naming both commits", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "successful" }];
            const out = await finishApproved(
                duringWait(deps, () => {
                    pr.statuses = [{ key: "ci", state: "successful" }, { key: "tai-check", state: "successful" }];
                    pr.sourceCommit = "fff9999aaa";
                })
            )(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.ok(!log.some((l) => l.startsWith("merge")));
            assert.match(handoffs[0]!, /moved to fff9999aaa while waiting for CI on abc1234def/);
        }));

    it("a PR closed during the wait is not merged", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "successful" }];
            const out = await finishApproved(
                duringWait(deps, () => {
                    pr.statuses = [{ key: "ci", state: "successful" }, { key: "tai-check", state: "successful" }];
                    pr.state = "closed";
                })
            )(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.ok(!log.some((l) => l.startsWith("merge")));
            assert.match(handoffs[0]!, /the PR is no longer open/);
        }));

    it("does not wait for a CI status that already failed", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "ci", state: "failed" }, { key: "tai-check", state: "successful" }];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), []);
            assert.match(handoffs[0]!, /the check is not green on abc1234def \(ci: failed, tai-check: successful\)/);
        }));

    it("require-ci off: no CI status needs no wait and the merge goes ahead; a failed one still stops", () =>
        world(async ({ deps, task, log, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "successful" }];
            const out = await finishApproved({ ...deps, requireCi: false })(task, "https://pr/7");
            assert.equal(out.state, "handed-on");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), []);
        }));
});

describe("finishApproved and the container definitions (TAI-871)", () => {
    it("does not merge a PR that changes the container definitions, and names the files", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.paths = ["src/a.ts", "containers/base.Containerfile", "containers/review.Containerfile"];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.ok(!log.some((l) => l.startsWith("merge")), "no merge call");
            assert.ok(!log.includes("verify"));
            assert.match(handoffs[0]!, /containers\/base\.Containerfile, containers\/review\.Containerfile/);
            assert.match(handoffs[0]!, /a person merges/);
            assert.ok(!handoffs[0]!.includes("src/a.ts"), "only the definitions are named");
        }));

    it("merges a PR that does not touch them, as before (a folder with a similar name is not the definitions)", () =>
        world(async ({ deps, task, log, pr }) => {
            pr.paths = ["src/a.ts", "docs/containers/notes.md", "containers-old/x"];
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.notEqual(out.state, "waiting");
            assert.ok(log.some((l) => l.startsWith("merge")));
        }));

    it("does not merge when the changed files cannot be listed, and says why", () =>
        world(async ({ deps, task, log, handoffs, pr }) => {
            pr.pathsFail = true;
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.ok(!log.some((l) => l.startsWith("merge")));
            assert.match(handoffs[0]!, /could not be listed \(git fetch failed\)/);
        }));

    it("stops before waiting for CI, so a definitions change does not cost a wait", () =>
        world(async ({ deps, task, log, pr }) => {
            pr.paths = ["containers/base.Containerfile"];
            pr.statuses = [{ key: "tai-check", state: "successful" }]; // no CI result yet, so without the stop the run would wait
            await finishApproved(deps)(task, "https://pr/7");
            assert.deepEqual(log.filter((l) => l.startsWith("sleep")), []);
        }));
});

describe("finishApproved (TAI-634)", () => {
    it("merges through the gate on the checked commit, says the approval was automated, verifies, and closes the Story only on Verified:", () =>
        world(async ({ deps, task, log, handoffs, tracker }) => {
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "handed-on");
            assert.match((out as { note: string }).note, /merged https:\/\/pr\/7, verified and closed/);
            assert.deepEqual(handoffs, []);
            assert.deepEqual(log.slice(0, 2), ["clean", `merge expected=${HEAD}`]);
            assert.match(log[2]!, /comment: Merged by an unattended DEV-YOLO run. The approval was automated: it was cast by Bot \(bot\)/);
            assert.deepEqual(log.slice(3), ["prepare", "verify"]);
            assert.equal((await tracker.getIssue(task.issue.key))!.status, Status.Done);
            assert.equal((await tracker.getIssue(task.parent.key))!.status, Status.Done);
        }));

    it("TAI-808: a Story without the human-close label closes and gets a comment naming the run and the PR", () =>
        world(async ({ deps, task, tracker }) => {
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "handed-on");
            assert.equal((await tracker.getIssue(task.parent.key))!.status, Status.Done);
            const bodies = (await tracker.getIssue(task.parent.key))!.comments.map((c) => c.body);
            assert.ok(bodies.includes(`${automatedCloseComment("https://pr/7")}\n\n[stamp]`), "the close comment is on the Story");
            assert.match(automatedCloseComment("https://pr/7"), /Closed by an unattended DEV-YOLO run after a Verified: comment.*https:\/\/pr\/7/s);
        }));

    it("TAI-808: a Story with the human-close label is merged and verified but left open, and the stop says to close it", () =>
        world(async ({ deps, task, handoffs, tracker, log }) => {
            await tracker.addLabel(task.parent.key, HUMAN_CLOSE_LABEL);
            const out = await finishApproved(deps)(task, "https://pr/7");
            assert.equal(out.state, "waiting");
            assert.ok(log.some((l) => l.startsWith("merge")) && log.includes("verify"), "it was merged and verified");
            assert.match(handoffs[0]!, new RegExp(`${task.parent.key} was merged and verified, but it carries the human-close label: verified, close it yourself`));
            assert.notEqual((await tracker.getIssue(task.parent.key))!.status, Status.Done);
            assert.ok(!(await tracker.getIssue(task.parent.key))!.comments.some((c) => /Closed by an unattended/.test(c.body)), "no close comment");
        }));

    it("TAI-808: the label does not rescue a ticket that was not verified, and does not change the stops", () =>
        world(async ({ deps, task, handoffs, tracker, verdict }) => {
            await tracker.addLabel(task.parent.key, HUMAN_CLOSE_LABEL);
            verdict.text = "Not verified: 1 of 2 criteria not met";
            await finishApproved(deps)(task, "u");
            assert.match(handoffs[0]!, /was not verified against its criteria, so it stays open/);
        }));

    it("TAI-808: a close comment that cannot be posted does not undo the close", () =>
        world(async ({ deps, task, tracker }) => {
            const failing = { ...deps, workTracker: new Proxy(deps.workTracker, { get: (t, k, r) => (k === "addComment" ? async (key: string, body: string) => { if (/Closed by an unattended/.test(body)) throw new Error("no"); return (t as never as { addComment: (a: string, b: string) => Promise<unknown> }).addComment(key, body); } : Reflect.get(t, k, r)) }) };
            const out = await finishApproved(failing as FinishDeps)(task, "u");
            assert.equal(out.state, "handed-on");
            assert.match((out as { note: string }).note, /the close comment could not be posted: no/);
            assert.equal((await tracker.getIssue(task.parent.key))!.status, Status.Done);
        }));

    it("leaves the Story open on Not verified: and says so", () =>
        world(async ({ deps, task, handoffs, tracker, verdict }) => {
            verdict.text = "Not verified: 1 of 2 criteria not met";
            const out = await finishApproved(deps)(task, "u");
            assert.equal(out.state, "waiting");
            assert.match(handoffs[0]!, /was not verified against its criteria, so it stays open/);
            assert.notEqual((await tracker.getIssue(task.parent.key))!.status, Status.Done);
        }));

    it("does not close on an older verdict: only a comment from this verification run counts", () =>
        world(async ({ deps, task, handoffs, tracker, verdict }) => {
            await tracker.addComment(task.parent.key, stampComment("Verified: all 1 criteria met", TESTER));
            verdict.text = null;
            const out = await finishApproved(deps)(task, "u");
            assert.equal(out.state, "waiting");
            assert.match(handoffs[0]!, /left no Verified: or Not verified: comment/);
            assert.notEqual((await tracker.getIssue(task.parent.key))!.status, Status.Done);
        }));

    it("stops, without merging, when the check is not green, the PR is closed, or the gate refuses", async () => {
        await world(async ({ deps, task, log, handoffs, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "failed" }];
            await finishApproved(deps)(task, "u");
            assert.match(handoffs[0]!, /the check is not green/);
            assert.deepEqual(log, []);
        });
        await world(async ({ deps, task, log, handoffs, pr }) => {
            pr.state = "merged";
            await finishApproved(deps)(task, "u");
            assert.match(handoffs[0]!, /no longer open/);
            assert.deepEqual(log, []);
        });
        await world(async ({ deps, task, log, handoffs }) => {
            await finishApproved({ ...deps, checkCommand: "npm test", requiredApprovals: 2 })(task, "u");
            assert.match(handoffs[0]!, /merge gate refused: Needs 2 approvals/);
            assert.deepEqual(log, []);
        });
    });

    it("refuses when an open test tier is on the Story, and when the approval is not the automated reviewer's", async () => {
        await world(
            async ({ deps, task, log, handoffs }) => {
                await finishApproved(deps)(task, "u");
                assert.match(handoffs[0]!, /Test tier .* is Backlog, not Done\.$/m);
                assert.deepEqual(log, []);
            },
            { subtask: SubtaskType.IntegrationTest }
        );
        await world(async ({ deps, task, log, handoffs, pr }) => {
            pr.approvedBy = [ME];
            await finishApproved(deps)(task, "u");
            assert.match(handoffs[0]!, /automated reviewer \(bot\) has no approval on the current commit/);
            assert.deepEqual(log, []);
        });
    });

    it("stops when the merge is refused, never forcing", () =>
        world(async ({ deps, task, handoffs, pr }) => {
            pr.mergeResult = { ok: false, reason: "head moved" };
            const out = await finishApproved(deps)(task, "u");
            assert.equal(out.state, "waiting");
            assert.match(handoffs[0]!, /not merged by this run.*the merge was refused: head moved/s);
        }));

    it("answers a conflict, with no hand-off, when it may be resolved; any other refusal, or a run that cannot resolve, stops as before (TAI-733)", async () => {
        await world(async ({ deps, task, handoffs, pr }) => {
            pr.mergeResult = { ok: false, reason: "Pull Request has merge conflicts" };
            assert.deepEqual(await finishApproved({ ...deps, resolveConflicts: true })(task, "u"), { state: "conflict", reason: "Pull Request has merge conflicts" });
            assert.deepEqual(handoffs, []);
            pr.mergeResult = { ok: false, reason: "head moved" };
            assert.equal((await finishApproved({ ...deps, resolveConflicts: true })(task, "u")).state, "waiting");
        });
        await world(async ({ deps, task, handoffs, pr }) => {
            pr.mergeResult = { ok: false, reason: "Pull Request has merge conflicts" };
            assert.equal((await finishApproved(deps)(task, "u")).state, "waiting");
            assert.match(handoffs[0]!, /the merge was refused: Pull Request has merge conflicts/);
        });
    });

    it("reads a refusal as a conflict only when it names one (TAI-733)", () => {
        for (const yes of ["Pull Request has merge conflicts", "Pull Request is not mergeable", "The branch conflicts with main", "You can't merge until you resolve all merge conflicts."]) assert.equal(isConflictRefusal(yes), true, yes);
        for (const no of ["head moved", "At least 1 approving review is required", "Repository rule violations found"]) assert.equal(isConflictRefusal(no), false, no);
    });

    it("says the PR merged when a later step stops: the checkout cannot be updated, or the verification run fails", async () => {
        await world(async ({ deps, task, handoffs }) => {
            await finishApproved({ ...deps, prepare: async () => { throw new Error("dirty tree"); } })(task, "u");
            assert.match(handoffs[0]!, /Dev ticket TAI-\d+ is Done: its PR was reviewed and approved by the automated reviewer and merged/);
            assert.match(handoffs[0]!, /checkout could not be updated for the verification: dirty tree/);
        });
        await world(async ({ deps, task, handoffs, verdict }) => {
            verdict.ok = false;
            await finishApproved(deps)(task, "u");
            assert.match(handoffs[0]!, /The verification run did not finish\.[\s\S]*verify failed/);
        });
    });

    it("still reports a stop when the hand-off cannot be posted", () =>
        world(async ({ deps, task, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "failed" }];
            const out = await finishApproved({ ...deps, handoff: async () => { throw new Error("jira down"); } })(task, "u");
            assert.match((out as { reason: string }).reason, /hand-off comment could not be posted: jira down/);
        }));
});

describe("finishApproved hardening (PR 23 review)", () => {
    it("keeps the Story open when any new verdict is Not verified:, even with a Verified: after it", () =>
        world(async ({ deps, task, handoffs, tracker }) => {
            const verify = deps.verify;
            const out = await finishApproved({
                ...deps,
                verify: async (t) => {
                    await tracker.addComment(task.parent.key, stampComment("Not verified: 1 of 2 criteria not met", TESTER));
                    return verify(t);
                },
            })(task, "u");
            assert.equal(out.state, "waiting");
            assert.match(handoffs[0]!, /was not verified against its criteria/);
        }));

    it("ignores a verdict that is not from the Tester, or is not the comment's first line", () =>
        world(async ({ deps, task, handoffs, verdict, tracker }) => {
            verdict.text = null;
            const out = await finishApproved({
                ...deps,
                verify: async () => {
                    await tracker.addComment(task.parent.key, "Verified: all 1 criteria met"); // a person's, unstamped
                    await tracker.addComment(task.parent.key, stampComment("Notes\nVerified: all 1 criteria met", TESTER)); // not the first line
                    return { ok: true, summary: "" };
                },
            })(task, "u");
            assert.equal(out.state, "waiting");
            assert.match(handoffs[0]!, /left no Verified: or Not verified: comment from the Tester/);
        }));

    it("puts the end of the run's output in the hand-off when the run posted no verdict (TAI-858)", () =>
        world(async ({ deps, task, handoffs, verdict }) => {
            verdict.text = null;
            const out = await finishApproved({
                ...deps,
                verify: async () => ({ ok: true, summary: "x", output: "Checked AC-1 and AC-2.\nAll criteria look met." }),
            })(task, "u");
            assert.equal(out.state, "waiting");
            const note = handoffs[0]!;
            assert.match(note, /left no Verified: or Not verified: comment from the Tester/);
            assert.match(note, /Cause: not known; the end of the run's output is below/);
            assert.match(note, /The end of the run's own output:\n\{noformat\}\nChecked AC-1 and AC-2\.\nAll criteria look met\.\n\{noformat\}/);
            assert.match(note, /Next: .*run \/tai-verify TAI-\d+ by hand/);
        }));

    it("names the command the permission system refused when the run's output says so (TAI-858)", () =>
        world(async ({ deps, task, handoffs, verdict }) => {
            verdict.text = null;
            await finishApproved({
                ...deps,
                verify: async () => ({
                    ok: true,
                    summary: "x",
                    output: "I could not post the comment.\nPermission to use Bash with command `tai --as tester issue comment TAI-1 \"x\"` was denied.",
                }),
            })(task, "u");
            assert.match(handoffs[0]!, /permission system looks to have refused \{\{tai --as tester issue comment/);
            assert.match(handoffs[0]!, /was denied\./);
        }));

    it("carries the output of a verification run that did not finish, and says what happened to it (TAI-858)", () =>
        world(async ({ deps, task, handoffs }) => {
            const out = await finishApproved({
                ...deps,
                verify: async () => ({ ok: false, summary: "the run timed out. Last output:\nrunning tests", what: "the run timed out", output: "running tests" }),
            })(task, "u");
            assert.match((out as { reason: string }).reason, /^The verification run did not finish: the run timed out\.$/);
            assert.match(handoffs[0]!, /The end of the run's own output:\n\{noformat\}\nrunning tests\n\{noformat\}/);
            assert.doesNotMatch(handoffs[0]!, /Last output/);
        }));

    it("does not close a verified Story while other work on it is open", () =>
        world(
            async ({ deps, task, handoffs, tracker }) => {
                const out = await finishApproved(deps)(task, "u");
                assert.equal(out.state, "waiting");
                assert.match(handoffs[0]!, /was verified, but other work on it is still open \(TAI-\d+\)/);
                assert.notEqual((await tracker.getIssue(task.parent.key))!.status, Status.Done);
            },
            { subtask: SubtaskType.Infra }
        ));

    it("carries the note about a missing merge comment into a later stop", () =>
        world(async ({ deps, task, handoffs, pr }) => {
            pr.commentFails = true;
            await finishApproved({ ...deps, prepare: async () => { throw new Error("dirty tree"); } })(task, "u");
            assert.match(handoffs[0]!, /Note: the merge comment could not be posted: comment refused\./);
        }));

    it("goes on as merged when the merge call threw after the host merged, and stops with the error when it did not", async () => {
        await world(async ({ deps, task, handoffs, pr }) => {
            pr.mergeThrows = true;
            pr.mergedAfterThrow = true;
            const out = await finishApproved(deps)(task, "u");
            assert.equal(out.state, "handed-on");
            assert.match((out as { note: string }).note, /the merge call failed \(socket hang up\) but the host shows the PR merged/);
            assert.deepEqual(handoffs, []);
        });
        await world(async ({ deps, task, handoffs, pr }) => {
            pr.mergeThrows = true;
            await finishApproved(deps)(task, "u");
            assert.match(handoffs[0]!, /not merged by this run.*an error: socket hang up/s);
        });
    });
});

describe("finishApproved hand-off placement (TAI-664)", () => {
    it("posts a stop before the merge on the Dev ticket, and one after the merge on the Story that stays open", async () => {
        await world(async ({ deps, task, keys, pr }) => {
            pr.statuses = [{ key: "tai-check", state: "failed" }];
            await finishApproved(deps)(task, "u");
            assert.deepEqual(keys, [task.issue.key]);
        });
        await world(async ({ deps, task, keys, handoffs }) => {
            await finishApproved({ ...deps, prepare: async () => { throw new Error("pull failed"); } })(task, "u");
            assert.deepEqual(keys, [task.parent.key]);
            assert.match(handoffs[0]!, new RegExp(`Dev ticket ${task.issue.key} is Done`));
        });
        await world(async ({ deps, task, keys, verdict }) => {
            verdict.text = "Not verified: 1 of 2 criteria not met";
            await finishApproved(deps)(task, "u");
            assert.deepEqual(keys, [task.parent.key]);
        });
    });

    it("states the dirty files once when the real DirtyTreeError stops the ticket", () =>
        world(async ({ deps, task, handoffs }) => {
            await finishApproved({ ...deps, assertClean: async () => { throw new DirtyTreeError(" M a.ts\n"); } })(task, "u");
            assert.match(handoffs[0]!, /working tree is not clean.*M a\.ts/s);
            assert.doesNotMatch(handoffs[0]!, /uncommitted changes|new run/);
        }));

    it("does not call the Dev ticket Done when the move to Done failed, and posts the hand-off on the Dev ticket", () =>
        world(async ({ deps, task, keys, handoffs }) => {
            const failing = { ...deps.workTracker, transition: async () => { throw new Error("jira down"); } } as typeof deps.workTracker;
            await finishApproved({ ...deps, workTracker: failing })(task, "u");
            assert.deepEqual(keys, [task.issue.key]);
            assert.match(handoffs[0]!, /merged by this run.*is not Done/s);
            assert.doesNotMatch(handoffs[0]!, /is Done:/);
            assert.match(handoffs[0]!, /could not be moved to Done: jira down/);
        }));

    it("stops before the merge when the working tree is dirty, with the PR still open", () =>
        world(async ({ deps, task, log, keys, handoffs }) => {
            const out = await finishApproved({ ...deps, assertClean: async () => { throw new Error("M a.ts"); } })(task, "u");
            assert.equal(out.state, "waiting");
            assert.deepEqual(log, []);
            assert.deepEqual(keys, [task.issue.key]);
            assert.match(handoffs[0]!, /not merged by this run.*working tree is not clean.*M a\.ts/s);
        }));

    it("never says the PR is open", () =>
        world(async ({ deps, task, handoffs, pr }) => {
            pr.state = "merged";
            await finishApproved(deps)(task, "u");
            assert.doesNotMatch(handoffs[0]!, /The PR is open/);
        }));
});

describe("verificationVerdict and the merge comment", () => {
    it("reads Verified: and Not verified: as a comment's first line, with or without markup", () => {
        assert.equal(verificationVerdict("Verified: all 3 criteria met\n\n* AC-1 — met"), "verified");
        assert.equal(verificationVerdict("Not verified: 1 of 3 criteria not met"), "not-verified");
        assert.equal(verificationVerdict("*Verified:* ok"), "verified");
        assert.equal(verificationVerdict("\n\nVerified: after blank lines"), "verified");
        assert.equal(verificationVerdict("Intro\nVerified: later line"), null);
        assert.equal(verificationVerdict("Handoff: it was Verified: before"), null);
        assert.equal(verificationVerdict("> Verified: quoted"), "verified");
    });
    it("names the automated reviewer and the commit, and says nothing was forced", () => {
        const c = automatedMergeComment(BOT, HEAD);
        assert.match(c, /approval was automated/);
        assert.match(c, /Bot \(bot\)/);
        assert.match(c, new RegExp(HEAD));
        assert.match(c, /nothing was forced/);
    });
});
