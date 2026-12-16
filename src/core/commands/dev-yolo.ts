/**
 * TAI Framework — the unattended Dev run, part 2: build, review, decide, fix (TAI-634, ADR page 64782337 decisions 1, 3, 4).
 *
 * `runYolo` takes one Dev ticket from a build to a PR that an automated reviewer has approved. Every step that touches Claude,
 * the git host or the shell is injected, so the order of the steps, the round limit and every stop are tested without them.
 * It never throws and it never merges: a ticket that needs a person gets a `Handoff:` comment and a `waiting` outcome, so the
 * batch goes on. The gated merge, the verification and the close are part 3 (`afterApproved`).
 */

import type { PullRequestActivity } from "../git/interface.js";
import type { HumanRef } from "../storage/interface.js";
import type { ReviewFinding, ReviewFindings } from "../git/review-findings.js";
import type { DevTask, DevTaskOutcome, FoundPullRequest } from "./do-dev-tasks.js";
import { describeStop, forJira, outputSection, type RunEnd, type StopReason } from "./stop-reason.js";

export type ReviewDecision = "approve" | "requestChanges" | "none";

/** What one review round produced: the reviewer's structured findings and the decision it cast on the PR's head. */
export interface ReviewRound {
    readonly findings: ReviewFindings;
    readonly decision: ReviewDecision;
    /** The PR head commit the review was of. */
    readonly head: string;
}

/** The merge was refused because the PR conflicts with the default branch (TAI-733); the run may resolve it and ask for a fresh review. */
export interface ConflictStop {
    readonly state: "conflict";
    readonly reason: string;
}

export interface YoloDeps {
    /** The most review-and-fix rounds before the run stops for a person (the `review-rounds` setting). */
    readonly rounds: number;
    readonly build: (task: DevTask) => Promise<{ readonly ok: boolean; readonly summary: string } & Partial<RunEnd>>;
    /** The open PR the build left, or null. */
    readonly findPullRequest: (task: DevTask, headBefore: string | null) => Promise<FoundPullRequest>;
    /** TAI-828: the head of the Story's open PR before the build, when that is the ticket's PR (found by the Story key); else null. */
    readonly headBefore?: (task: DevTask) => Promise<string | null>;
    /** A fresh Claude run as the automated reviewer. Fails (ok: false) when it produced no readable findings. */
    readonly review: (task: DevTask, prUrl: string, round: number) => Promise<{ readonly ok: true; readonly review: ReviewRound } | { readonly ok: false; readonly reason: string }>;
    /** The building run decides each finding and posts one line per finding: a fix while a review round is left, otherwise a new ticket or a reason (TAI-739). */
    readonly fix: (task: DevTask, prUrl: string, findings: readonly ReviewFinding[], round: number) => Promise<{ readonly ok: boolean; readonly summary: string }>;
    /**
     * TAI-799: the commits a fix run made on the PR's branch that the git host does not have. A fix run that cannot push (a refused
     * command) can still end "ok", so the run asks the checkout instead of taking its word. Without it nothing is checked.
     */
    readonly unpushed?: (task: DevTask, prUrl: string) => Promise<readonly string[]>;
    /**
     * TAI-803: for a build run that ended with no PR, the branch the checkout is on and its commits the git host lacks. A finished build
     * whose push was refused leaves exactly this, so the stop can say so instead of "cause not known". Without it nothing is checked.
     */
    readonly unpushedOnCheckout?: () => Promise<{ readonly branch: string; readonly commits: readonly string[]; readonly onDefault?: boolean }>;
    /**
     * TAI-814, TAI-822: how many comments the run's own account has on the PR that are the decisions for `findings` (see
     * `isDecisionsComment`). A fix run that is asked to post one comment with a line per finding can have that refused and still end
     * "ok", so the run asks the host instead of taking its word: a count that did not grow means the decisions are not on the PR, and
     * an unrelated comment does not stand in for them. Without it nothing is checked.
     */
    readonly ownComments?: (task: DevTask, prUrl: string, findings: readonly ReviewFinding[]) => Promise<number>;
    /** The PR's head commit now. */
    readonly head: (task: DevTask, prUrl: string) => Promise<string>;
    readonly handoff: (key: string, body: string) => Promise<void>;
    /** Part 3: the gated merge, verification and close of an approved PR. Without it the run ends at the approval. */
    readonly afterApproved?: (task: DevTask, prUrl: string) => Promise<DevTaskOutcome | ConflictStop>;
    /**
     * TAI-733: brings the default branch into the PR's branch, resolves the conflicts that are mechanical and pushes. Pushes nothing when
     * a conflict needs a person. With it, `afterApproved` may answer `conflict`; without it a conflict is a stop like any other refusal.
     */
    readonly resolveConflict?: (task: DevTask, prUrl: string) => Promise<{ readonly ok: boolean; readonly summary: string }>;
}

/** What a person reads on the ticket when the run stops. */
export function yoloHandoff(done: string, stoppedAt: string, next: string, why?: { readonly cause: string; readonly output: string }): string {
    // TAI-858: a stop that has a cause and the end of the run's own output says them, as a build run's hand-off does.
    return why
        ? `Handoff: DEV-YOLO run. ${done}\n\nStopped: ${forJira(stoppedAt)}\nCause: ${forJira(why.cause)}\nNext: ${forJira(next)}${outputSection(why.output)}`
        : `Handoff: DEV-YOLO run. ${done}\n\nStopped: ${stoppedAt}\n\nNext: ${next}`;
}

/** The hand-off for a build run that stopped without a PR (TAI-710): three short lines, then the agent's own output apart from them. */
export function yoloStopHandoff(stop: StopReason): string {
    return `Handoff: DEV-YOLO run. ${forJira(stop.what)}\n\nCause: ${forJira(stop.cause)}\nNext: ${forJira(stop.next)}${outputSection(stop.output)}`;
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * The decision the automated reviewer cast on the PR's current head, from the git host's activity (oldest first). Only its own
 * entries count as its decision, so an approval from the developer's account, a person or another bot is ignored. A request for
 * changes from anyone after the last push is still a stop. "none" when the reviewer cast nothing after the last push.
 */
export function reviewDecisionOnHead(activity: readonly PullRequestActivity[], reviewer: Pick<HumanRef, "id">): ReviewDecision {
    const same = (h: Pick<HumanRef, "id">): boolean => String(h.id).toLowerCase() === String(reviewer.id).toLowerCase();
    let own: ReviewDecision = "none";
    let othersAskedForChanges = false;
    for (const entry of activity) {
        if (entry.kind === "update") {
            own = "none";
            othersAskedForChanges = false;
        } else if (same(entry.human)) {
            own = entry.kind === "approval" ? "approve" : "requestChanges";
        } else if (entry.kind === "changesRequested") {
            othersAskedForChanges = true;
        }
    }
    return othersAskedForChanges ? "requestChanges" : own;
}

/**
 * TAI-822: whether a comment is the decisions comment the fix prompt asks for: one line per finding that names the finding by its
 * title. Every finding must be named, so a comment about something else (a status note, a reply to a person) is not one.
 */
export function isDecisionsComment(body: string, findings: readonly Pick<ReviewFinding, "title">[]): boolean {
    const squash = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
    const lines = body.split("\n").map(squash).filter((l) => l !== "");
    return findings.length > 0 && findings.every((f) => {
        const title = squash(f.title);
        return title !== "" && lines.some((l) => l.includes(title));
    });
}

/** How many decisions the reviewer's own account has cast since the PR's last push. A decision from this run is one more than before it. */
export function ownDecisionCount(activity: readonly PullRequestActivity[], reviewer: Pick<HumanRef, "id">): number {
    let n = 0;
    for (const entry of activity) {
        if (entry.kind === "update") n = 0;
        else if (String(entry.human.id).toLowerCase() === String(reviewer.id).toLowerCase()) n++;
    }
    return n;
}

/** TAI-799: the stop line for commits a run left on the PR's branch that the host lacks; `after` names the run ("the fix run", "the conflict resolution"). */
function unpushedStop(left: readonly string[], after: string): string {
    const plural = left.length !== 1;
    return `the checkout has ${left.length} commit${plural ? "s" : ""} (${left.slice(0, 5).join(", ")}) that ${plural ? "are" : "is"} not on the PR after ${after}, so the push did not happen (a refused command is the usual cause).`;
}

export async function runYolo(task: DevTask, deps: YoloDeps): Promise<DevTaskOutcome> {
    const key = task.issue.key;
    const say = async (done: string, stoppedAt: string, next: string): Promise<DevTaskOutcome> => {
        try {
            await deps.handoff(key, yoloHandoff(done, stoppedAt, next));
        } catch (err) {
            return { state: "waiting", reason: `${stoppedAt} (and the hand-off comment could not be posted: ${errorText(err)})` };
        }
        return { state: "waiting", reason: stoppedAt };
    };
    const sayStop = async (stop: StopReason): Promise<DevTaskOutcome> => {
        const lines = { cause: stop.cause, next: stop.next };
        try {
            await deps.handoff(key, yoloStopHandoff(stop));
        } catch (err) {
            return { state: "waiting", reason: `${stop.what} (and the hand-off comment could not be posted: ${errorText(err)})`, ...lines };
        }
        return { state: "waiting", reason: stop.what, ...lines };
    };
    try {
        const headBefore = deps.headBefore ? await deps.headBefore(task) : null;
        const built = await deps.build(task);
        if (!built.ok) return await sayStop(describeStop(built, "unfinished"));
        const found = await deps.findPullRequest(task, headBefore);
        if (found.noWorkLanded) return await sayStop(describeStop(built, "no-work"));
        if (!found.prUrl) {
            const stop = describeStop(built, "no-pr");
            const left = deps.unpushedOnCheckout ? await deps.unpushedOnCheckout() : { branch: "", commits: [] };
            if (left.commits.length === 0) return await sayStop(stop);
            // The commits are read from the checkout, so they are a fact; the refused push is the usual cause, not a proven one.
            const n = left.commits.length;
            return await sayStop({
                ...stop,
                cause: `the checkout has ${n} commit${n === 1 ? "" : "s"} (${left.commits.slice(0, 5).join(", ")}) on ${left.branch} that ${n === 1 ? "is" : "are"} not on the git host, so the push did not happen (a refused command is the usual cause).`,
                next: left.onDefault || /^(main|master)$/.test(left.branch)
                    ? `the commits are on ${left.branch}, which is not pushed from here: move them onto a new branch named for the ticket (\`git switch -c <branch>\`), push that branch with \`git push origin <branch>\`, open the PR with \`git-pr create\`, and record the check with \`git-pr check\`; then put ${left.branch} back level with the host (\`git branch -f ${left.branch} origin/${left.branch}\` from the new branch) so the next run's pull of it does not carry those commits.`
                    : `push the branch with \`git push origin ${left.branch}\`, open the PR with \`git-pr create\`, and record the check with \`git-pr check\`.`,
            });
        }
        const prUrl = found.prUrl;
        if (found.checkRecorded === false) {
            return await say(`The PR is open: ${prUrl}.`, "the PR has no check result.", "run git-pr check on the PR, then run the ticket again.");
        }
        for (let round = 1; round <= deps.rounds; round++) {
            const reviewed = await deps.review(task, prUrl, round);
            if (!reviewed.ok) return await say(`The PR is open: ${prUrl}. Review round ${round} did not produce a review.`, reviewed.reason, "review the PR by hand.");
            const { findings, decision } = reviewed.review;
            const critical = findings.findings.filter((f) => f.severity === "critical");
            if (critical.length > 0 || decision === "requestChanges") {
                const what = critical.length > 0 ? `${critical.length} finding${critical.length === 1 ? "" : "s"} above Suggestion (${critical.map((f) => f.title).join("; ")})` : "the reviewer asked for changes";
                return await say(`The PR is open: ${prUrl}. Review round ${round} of ${deps.rounds}.`, what, "read the review on the PR and decide.");
            }
            if (decision !== "approve") {
                return await say(`The PR is open: ${prUrl}. Review round ${round} of ${deps.rounds}.`, "the reviewer cast no approval on the PR's current commit.", "review the PR by hand.");
            }
            // The bar is the whole rule here: no critical finding means approve. A leaning of "neither" offers a hold this flow does not have.
            if (findings.leaning !== "approve") {
                const why =
                    findings.leaning === "requestChanges"
                        ? `the reviewer approved, but its own findings lean "requestChanges": the review contradicts itself`
                        : `the reviewer approved, but its findings lean "${findings.leaning}", and with no finding above Suggestion an unattended review leans "approve"`;
                return await say(`The PR is open: ${prUrl}. Review round ${round} of ${deps.rounds}.`, why, "read the review on the PR and decide.");
            }
            const open = findings.findings.filter((f) => f.severity === "suggestion" || f.severity === "nitpick");
            if (open.length > 0) {
                const before = reviewed.review.head;
                // TAI-800: what the checkout already held unpushed, so only the run's own commits count.
                const had = deps.unpushed ? await deps.unpushed(task, prUrl) : [];
                // TAI-814: the run's own comments before the fix, so only a comment this fix run posted counts as its decisions.
                const commentsBefore = deps.ownComments ? await deps.ownComments(task, prUrl, open) : 0;
                const fixed = await deps.fix(task, prUrl, open, round);
                if (!fixed.ok) return await say(`The PR is open: ${prUrl}. Review round ${round} of ${deps.rounds} left ${open.length} Suggestion or Nitpick finding${open.length === 1 ? "" : "s"}.`, fixed.summary, "read the PR comments and finish the decisions by hand.");
                // TAI-799: a commit that never reached the PR is not a decision: the review would approve the old head and the fix would be lost.
                const left = deps.unpushed ? (await deps.unpushed(task, prUrl)).filter((c) => !had.includes(c)) : [];
                if (left.length > 0) {
                    const lastWords = fixed.summary.trim() ? ` The fix run's last words: ${fixed.summary.trim().slice(0, 400)}` : "";
                    return await say(
                        `The PR is open: ${prUrl}. Review round ${round} of ${deps.rounds} left ${open.length} Suggestion or Nitpick finding${open.length === 1 ? "" : "s"}.`,
                        `${unpushedStop(left, "the fix run")}${lastWords}`,
                        "push the branch by hand (the commits are in the run's checkout), or read the PR comments and finish the decisions by hand.",
                    );
                }
                // TAI-814: a fix run that could not post its decision comment still ends "ok"; the merge would then leave no decisions on the PR.
                if (deps.ownComments && (await deps.ownComments(task, prUrl, open)) <= commentsBefore) {
                    const lastWords = fixed.summary.trim() ? ` The fix run's last words: ${fixed.summary.trim().slice(0, 400)}` : "";
                    return await say(
                        `The PR is open: ${prUrl}. Review round ${round} of ${deps.rounds} left ${open.length} Suggestion or Nitpick finding${open.length === 1 ? "" : "s"}.`,
                        `the decisions were not posted: the run's account has no new comment on the PR after the fix run (a refused comment command is the usual cause).${lastWords}`,
                        "post the decisions on the PR by hand (one line per finding), then run the ticket again.",
                    );
                }
                // A push makes the approval stale, so only a fix that moved the head needs a fresh review.
                if ((await deps.head(task, prUrl)) !== before) {
                    if (round === deps.rounds) {
                        return await say(`The PR is open: ${prUrl}.`, `${deps.rounds} review round${deps.rounds === 1 ? "" : "s"} used, and the last fix has no fresh review.`, "review the newest commit by hand.");
                    }
                    continue;
                }
            }
            const finished = deps.afterApproved ? await deps.afterApproved(task, prUrl) : null;
            if (finished && finished.state === "conflict") {
                const stopped = `the PR conflicts with the default branch: ${finished.reason}`;
                const where = `The PR is open: ${prUrl}. Review round ${round} of ${deps.rounds}.`;
                if (!deps.resolveConflict) return await say(where, stopped, "resolve the conflict, then merge it through the gate.");
                // The resolution is a push, so it needs its own fresh review; with no round left for one, a person takes it from here. The fix prompt (`buildFixPrompt`) has the same rule for a fix push.
                if (round === deps.rounds) return await say(where, `${stopped}. No review round is left for a resolution.`, "resolve the conflict and review the newest commit by hand.");
                const before = await deps.head(task, prUrl);
                const had = deps.unpushed ? await deps.unpushed(task, prUrl) : [];
                const resolved = await deps.resolveConflict(task, prUrl);
                const moved = (await deps.head(task, prUrl)) !== before;
                const next = "read the conflicting files named above, resolve them and run the ticket again.";
                // TAI-799: a resolution that was committed but not pushed leaves the merge gate looking at the old, conflicted head.
                const left = deps.unpushed ? (await deps.unpushed(task, prUrl)).filter((c) => !had.includes(c)) : [];
                if (left.length > 0) {
                    const lastWords = resolved.summary.trim() ? ` The resolution run's last words: ${resolved.summary.trim().slice(0, 400)}` : "";
                    return await say(where, `${unpushedStop(left, "the conflict resolution")}${lastWords}`, "push the branch by hand (the commits are in the run's checkout), then run the ticket again.");
                }
                // The head is read first: a resolution that failed after pushing has still changed what is on the PR.
                if (!resolved.ok) {
                    return await say(where, `the PR conflicts with the default branch and the conflict could not be resolved${moved ? " (a commit was pushed before it stopped, so review the newest commit)" : ""}: ${resolved.summary}`, next);
                }
                if (!moved) {
                    // The host's "not mergeable" is also what a refusal for another reason can say, so the refusal is repeated here.
                    return await say(where, `the PR conflicts with the default branch, the conflict was not resolved and nothing was pushed (the refusal was "${finished.reason}", which may not be a conflict): ${resolved.summary}`, next);
                }
                continue;
            }
            return finished
                ? finished
                : await say(`The PR is open: ${prUrl}, reviewed and approved by the automated reviewer in ${round} round${round === 1 ? "" : "s"}.`, "the merge, verification and close are not in this version.", "merge the PR through the gate and run /tai-verify.");
        }
        return await say(`The PR is open: ${prUrl}.`, `${deps.rounds} review round${deps.rounds === 1 ? "" : "s"} used.`, "review the newest commit by hand.");
    } catch (err) {
        return await say("The DEV-YOLO run hit an error.", errorText(err), "read the reason, fix what it names, and run the ticket again.");
    }
}
