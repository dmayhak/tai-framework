/**
 * TAI Framework — the unattended Dev run, part 3: merge through the gate, verify, close (TAI-634, ADR page 64782337
 * decisions 4 and 5).
 *
 * `finishApproved` takes a PR the automated reviewer approved. It merges only through the same gate as `git-pr merge`, never
 * with force, says on the PR that the approval was automated, then has Tessa verify the Story or Bug against its acceptance
 * criteria and closes it only on a `Verified:` comment. Every stop is a `Handoff:` and a `waiting` outcome, so the batch goes on.
 */

import type { CommitStatus, GitHost, PullRequestRef } from "../git/interface.js";
import { ciVerdict, findLinkedIssueForPR } from "./git-pr.js";
import { checkMergeGate } from "../git/merge-gate.js";
import { mergeBlockersWithCheck } from "../git/local-check.js";
import { Status } from "../schema/story-schema.js";
import type { HumanRef, IssueKey, WorkTracker } from "../storage/interface.js";
import type { DevTask, DevTaskOutcome } from "./do-dev-tasks.js";
import { DirtyTreeError } from "./dev-tasks-git.js";
import { isMergeConflict } from "./git-pr.js";
import { yoloHandoff, type ConflictStop } from "./dev-yolo.js";
import { describeVerificationStop, type RunEnd } from "./stop-reason.js";
import { stampedAs } from "../storage/stamp.js";
import { DEFINITIONS_DIR } from "./container-run.js";

/** TAI-714: the bounded wait for a CI run. The elapsed time is the sum of the sleeps, so no clock is involved. */
export interface CiWait {
    readonly maxMs: number;
    readonly intervalMs: number;
    readonly sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_CI_WAIT: CiWait = { maxMs: 5 * 60_000, intervalMs: 15_000, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

function minutes(ms: number): string {
    const m = ms / 60_000;
    return m >= 1 ? `${Number.isInteger(m) ? m : m.toFixed(1)} minute${m === 1 ? "" : "s"}` : `${Math.round(ms / 1000)} seconds`;
}

export interface FinishDeps {
    readonly gitHost: Pick<GitHost, "getPullRequest" | "getCommitStatuses" | "listPullRequestActivity" | "mergePullRequest" | "addPullRequestComment">;
    readonly workTracker: Pick<WorkTracker, "search" | "getRemoteLinks" | "getIssue" | "transition" | "addComment">;
    readonly projectKey: string;
    /** The PR for this ticket, as found for the review. */
    readonly pullRequest: (task: DevTask) => Promise<PullRequestRef>;
    /** The project's check command (`TAI_CHECK_COMMAND`), or null: with one, a commit with no check result blocks the merge. */
    readonly checkCommand: string | null;
    readonly requiredApprovals?: number;
    /** TAI-714: the `require-ci` setting. Default true: the merge needs a finished, successful CI run on the commit. */
    readonly requireCi?: boolean;
    /** TAI-714: how long to wait for CI to appear and finish. Defaults to `DEFAULT_CI_WAIT`; the sleep is injectable for tests. */
    readonly ciWait?: CiWait;
    /** TAI-871: the paths the PR changes against the default branch. A failure to list them stops the merge. */
    readonly changedPaths: (pr: PullRequestRef) => Promise<readonly string[]>;
    /** The automated reviewer's account, named in the merge comment. */
    readonly reviewer: () => Promise<Pick<HumanRef, "id" | "displayName">>;
    /** Signs a comment as the Developer persona. */
    readonly stamp: (body: string) => string;
    /** Throws when the working tree is not clean. Asked before the merge, so a dirty tree stops the ticket while the PR is still open. */
    readonly assertClean: () => Promise<void>;
    /** Brings the working tree to the updated default branch, so the verification runs on what was merged. Throws when it cannot. */
    readonly prepare: () => Promise<void>;
    /** The Tessa run: it posts one `Verified:` or `Not verified:` comment on the Story or Bug. */
    readonly verify: (task: DevTask) => Promise<RunEnd & { readonly ok: boolean }>;
    readonly handoff: (key: string, body: string) => Promise<void>;
    /** TAI-733: when set, a merge refused for a conflict is answered `conflict` (no hand-off) so the run can resolve it and ask for a fresh review. */
    readonly resolveConflicts?: boolean;
}

/** Whether a host's reason for refusing a merge is a conflict with the default branch: the same test `git-pr merge` uses. */
export function isConflictRefusal(reason: string): boolean {
    return isMergeConflict(reason);
}

/** The merge comment: it says the approval was automated, by whom, and on which commit. */
export function automatedMergeComment(reviewer: Pick<HumanRef, "id" | "displayName">, commit: string): string {
    return `Merged by an unattended DEV-YOLO run. The approval was automated: it was cast by ${reviewer.displayName} (${String(reviewer.id)}), the automated reviewer, on commit ${commit}. The merge went through the merge gate; nothing was forced.`;
}

/** TAI-808: the label that keeps an unattended run from closing a Story or Bug: a person closes it after the run has merged and verified it. */
export const HUMAN_CLOSE_LABEL = "human-close";

/** TAI-808: the comment an unattended run leaves on a Story or Bug it closed. */
export function automatedCloseComment(prUrl: string): string {
    return `Closed by an unattended DEV-YOLO run after a Verified: comment on this ticket, with no other work on it open. The merged PR: ${prUrl}. To keep a ticket open for a person next time, give it the \`${HUMAN_CLOSE_LABEL}\` label.`;
}

/** The verdict in a comment: `Verified:` or `Not verified:` as the comment's first line (blank lines or markup may precede it); a later line never counts. */
export function verificationVerdict(body: string): "verified" | "not-verified" | null {
    const m = /^\s*[ \t>*_]*(Not verified|Verified):/i.exec(body);
    if (!m) return null;
    return m[1]!.toLowerCase().startsWith("not") ? "not-verified" : "verified";
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export function finishApproved(deps: FinishDeps): (task: DevTask, prUrl: string) => Promise<DevTaskOutcome | ConflictStop> {
    return async (task, prUrl) => {
        const key = task.issue.key;
        let merged = false;
        let devDone = false;
        let devKey: string = key;
        const notes: string[] = [];
        // Before the merge the Dev ticket carries the hand-off. After it the Dev ticket is Done and drops out of the open work, so
        // the hand-off goes on the Story or Bug that stays open, and says what the Dev ticket did.
        const say = async (stoppedAt: string, next: string, why?: { readonly cause: string; readonly output: string }): Promise<DevTaskOutcome> => {
            const done = devDone
                ? `Dev ticket ${devKey} is Done: its PR was reviewed and approved by the automated reviewer and merged: ${prUrl}.`
                : merged
                  ? `The PR was reviewed and approved by the automated reviewer and merged by this run: ${prUrl}. Dev ticket ${devKey} is not Done.`
                  : `The PR was reviewed and approved by the automated reviewer and was not merged by this run: ${prUrl}.`;
            try {
                await deps.handoff(devDone ? task.parent.key : devKey, yoloHandoff(notes.length ? `${done} Note: ${notes.join("; ")}.` : done, stoppedAt, next, why));
            } catch (err) {
                return { state: "waiting", reason: `${stoppedAt} (and the hand-off comment could not be posted: ${errorText(err)})` };
            }
            return { state: "waiting", reason: stoppedAt };
        };
        try {
            const pr = await deps.pullRequest(task);
            const live = await deps.gitHost.getPullRequest(pr.repo, pr.id);
            if (!live || live.state !== "open") return await say("the PR is no longer open.", "check what happened to it.");
            const linked = (await findLinkedIssueForPR(deps.workTracker, deps.projectKey, live.url).catch(() => null)) ?? key;
            devKey = linked;
            // The gate's own rules, read from the PR as it is now. The approval that carries the merge must be the automated reviewer's own, on this commit.
            const reviewer = await deps.reviewer();
            const gateRefusal = async (pull: PullRequestRef): Promise<string | null> => {
                const verdict = await checkMergeGate({ gitHost: deps.gitHost, workTracker: deps.workTracker, ...(deps.requiredApprovals !== undefined ? { requiredApprovals: deps.requiredApprovals } : {}) }, pull, linked as IssueKey);
                const gateBlockers = verdict.freshApprovals.some((h) => String(h.id).toLowerCase() === String(reviewer.id).toLowerCase())
                    ? verdict.blockers
                    : [...verdict.blockers, `The automated reviewer (${String(reviewer.id)}) has no approval on the current commit (${pull.sourceCommit}).`];
                return gateBlockers.length > 0 ? `the merge gate refused: ${gateBlockers.map((b) => b.replace(/\.$/, "")).join("; ")}.` : null;
            };
            // TAI-714 (PR 58 review): a ticket the gate refuses anyway stops now, without waiting for CI first.
            const refusedEarly = await gateRefusal(live);
            if (refusedEarly) return await say(refusedEarly, "meet what the gate names, then merge it.");
            // TAI-871: a change to the container definitions changes the box an unattended run works in, so a person merges it.
            let paths: readonly string[];
            try {
                paths = await deps.changedPaths(live);
            } catch (err) {
                return await say(`the files this PR changes could not be listed (${errorText(err)}), so it was not merged: a change to ${DEFINITIONS_DIR} must be merged by a person.`, "merge it by hand after checking that it does not change the container definitions.");
            }
            const definitions = paths.filter((p) => p.startsWith(DEFINITIONS_DIR));
            if (definitions.length > 0) {
                return await say(`the PR changes the container definitions (${definitions.join(", ")}), which a person merges: an unattended run does not merge a change to the box it runs in.`, "review the change to the container definitions and merge the PR yourself.");
            }
            const requireCi = deps.requireCi !== false;
            const wait = deps.ciWait ?? DEFAULT_CI_WAIT;
            // TAI-714: a CI run that has not appeared or has not finished is waited for, up to a bound; one that failed stops at once.
            let statuses: readonly CommitStatus[] = await deps.gitHost.getCommitStatuses(live.repo, live.sourceCommit);
            // The check-result rule does not depend on the wait (CI appearing cannot supply TAI's own result), so it stops first.
            const { blockers, proceed } = mergeBlockersWithCheck({ gateBlockers: [], checkCommand: deps.checkCommand, statuses, commit: live.sourceCommit, force: false });
            if (!proceed) return await say(`the merge gate refused: ${blockers.map((b) => b.replace(/\.$/, "")).join("; ")}.`, "meet what the gate names, then merge it.");
            let ci = ciVerdict(statuses, requireCi, live.sourceCommit);
            let waited = 0;
            while (!ci.ok && (ci.kind === "no-ci" || ci.kind === "waiting") && waited < wait.maxMs) {
                await wait.sleep(wait.intervalMs);
                waited += wait.intervalMs;
                statuses = await deps.gitHost.getCommitStatuses(live.repo, live.sourceCommit);
                ci = ciVerdict(statuses, requireCi, live.sourceCommit);
            }
            if (!ci.ok) {
                const list = statuses.map((s) => `${s.key}: ${s.state}`).join(", ");
                if (ci.kind === "failed" || ci.kind === "check-unfinished") return await say(`the check is not green on ${live.sourceCommit} (${list}).`, "fix the check and merge through the gate.");
                // The wait is the sum of the sleeps, so the real time is a little longer (each status read takes some): say "at least".
                const bound = `after waiting at least ${minutes(waited)} (the bound is ${minutes(wait.maxMs)})`;
                return ci.kind === "no-ci"
                    ? await say(`CI has not started on ${live.sourceCommit} ${bound}.`, "start or fix CI and merge through the gate, or turn `require-ci` off if CI cannot run on this account.")
                    : await say(`CI did not finish on ${live.sourceCommit} ${bound} (${list}).`, "wait for CI to finish, then merge through the gate.");
            }
            // The wait can last minutes: a request for changes, a withdrawn approval or a push made meanwhile must be seen before the merge, so the PR and the gate are read again.
            if (waited > 0) {
                const fresh = await deps.gitHost.getPullRequest(live.repo, live.id);
                if (!fresh || fresh.state !== "open") return await say("the PR is no longer open.", "check what happened to it.");
                if (fresh.sourceCommit !== live.sourceCommit) return await say(`the PR moved to ${fresh.sourceCommit} while waiting for CI on ${live.sourceCommit}.`, "run the ticket again so the new commit is reviewed.");
                const refusedLate = await gateRefusal(fresh);
                if (refusedLate) return await say(refusedLate, "meet what the gate names, then merge it.");
            }
            // A tree the earlier runs left dirty is found now, while the PR is still open, and not after the merge.
            try {
                await deps.assertClean();
            } catch (err) {
                return await say(`the working tree is not clean, so the verification could not run after a merge: ${err instanceof DirtyTreeError ? err.porcelain.trim() : errorText(err)}.`, "commit or discard the changes, then run the ticket again.");
            }
            // Only on the commit the gate was checked against, and never forced.
            let result: Awaited<ReturnType<FinishDeps["gitHost"]["mergePullRequest"]>>;
            try {
                result = await deps.gitHost.mergePullRequest(live.repo, live.id, undefined, { expectedHead: live.sourceCommit });
            } catch (err) {
                // A timeout or a dropped answer can come after the host did merge, so look at the host before treating the merge as failed.
                const after = await deps.gitHost.getPullRequest(live.repo, live.id).catch(() => null);
                if (after?.state !== "merged") throw err;
                notes.push(`the merge call failed (${errorText(err)}) but the host shows the PR merged`);
                result = { ok: true, pullRequest: after };
            }
            if (!result.ok && deps.resolveConflicts && isConflictRefusal(result.reason)) return { state: "conflict", reason: result.reason };
            if (!result.ok) return await say(`the merge was refused: ${result.reason}.`, "read the reason and merge it by hand.");
            merged = true;
            try {
                await deps.gitHost.addPullRequestComment(live.repo, live.id, deps.stamp(automatedMergeComment(reviewer, live.sourceCommit)));
            } catch (err) {
                notes.push(`the merge comment could not be posted: ${errorText(err)}`);
            }
            try {
                await deps.workTracker.transition(linked as IssueKey, Status.Done);
                devDone = true;
            } catch (err) {
                return await say(`the PR merged, but ${linked} could not be moved to Done: ${errorText(err)}.`, "move it to Done and run /tai-verify on the Story.");
            }
            try {
                await deps.prepare();
            } catch (err) {
                return await say(`the PR merged, but the checkout could not be updated for the verification: ${errorText(err)}.`, "update the default branch and run /tai-verify on the Story.");
            }
            // Only a comment that appeared during the verification run counts, never an older verdict.
            const before = new Set(((await deps.workTracker.getIssue(task.parent.key))?.comments ?? []).map((c) => c.id));
            const ran = await deps.verify(task);
            // TAI-858: a verification run that left no verdict says why as far as known and carries the end of its own output, as a build run's hand-off does.
            if (!ran.ok) {
                const stop = describeVerificationStop(ran, "unfinished", task.parent.key);
                return await say(stop.what, stop.next, { cause: stop.cause, output: stop.output });
            }
            const story = await deps.workTracker.getIssue(task.parent.key);
            // Only the Tester's own new comments count (a stamped "(tester)"), and any Not verified: among them keeps the Story open.
            const verdicts = (story?.comments ?? [])
                .filter((c) => !before.has(c.id) && /\(tester\)/.test(stampedAs(c.body) ?? ""))
                .map((c) => verificationVerdict(c.body))
                .filter((v) => v !== null);
            const last = verdicts.includes("not-verified") ? "not-verified" : verdicts[verdicts.length - 1];
            if (last === undefined) {
                const stop = describeVerificationStop(ran, "no-comment", task.parent.key);
                return await say(stop.what, stop.next, { cause: stop.cause, output: stop.output });
            }
            if (last === "not-verified") return await say(`${task.parent.key} was not verified against its criteria, so it stays open.`, `read the Not verified: comment on ${task.parent.key}.`);
            // Verified from this PR alone is not enough while other work on the Story is still open.
            const openSiblings = (await deps.workTracker.search({ projectKey: deps.projectKey, parentKey: task.parent.key, exhaustive: true, readYourWrites: true })).filter((i) => i.status !== Status.Done && i.status !== Status.Canceled);
            if (openSiblings.length > 0) {
                return await say(`${task.parent.key} was verified, but other work on it is still open (${openSiblings.map((i) => i.key).join(", ")}), so it stays open.`, "finish that work, then close the Story.");
            }
            // TAI-808: a ticket labelled for a person to close is verified and left open, and the stop names it.
            if (story?.labels.some((l) => l.toLowerCase() === HUMAN_CLOSE_LABEL)) {
                return await say(`${task.parent.key} was merged and verified, but it carries the ${HUMAN_CLOSE_LABEL} label: verified, close it yourself.`, `close ${task.parent.key} when you have looked at it.`);
            }
            try {
                await deps.workTracker.transition(task.parent.key, Status.Done);
            } catch (err) {
                return await say(`${task.parent.key} was verified but could not be closed: ${errorText(err)}.`, `close ${task.parent.key} by hand.`);
            }
            // TAI-808: a close the run made is said on the ticket; a comment that cannot be posted does not undo the close.
            try {
                await deps.workTracker.addComment(task.parent.key, deps.stamp(automatedCloseComment(prUrl)));
            } catch (err) {
                notes.push(`the close comment could not be posted: ${errorText(err)}`);
            }
            return { state: "handed-on", note: `merged ${prUrl}, verified and closed ${task.parent.key}${notes.length ? ` (${notes.join("; ")})` : ""}` };
        } catch (err) {
            return await say(`an error: ${errorText(err)}.`, merged ? "check the PR and the ticket, then run /tai-verify on the Story." : "merge it by hand if it is ready.");
        }
    };
}
