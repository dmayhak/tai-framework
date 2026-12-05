/**
 * TAI-827: `issue comment-edit` — fix one of the caller's own ticket comments without leaving TAI.
 *
 * The review gate trusts first-line `Approved:` and `Rejected:` markers (brief §3.9), so an edit may neither turn a comment
 * into one nor take the marker off one: either would forge or erase a decision. Only the caller's own comments can be edited.
 */

import { parseCommentMarker } from "../storage/comment-markers.js";
import { stampComment, type ActingPersona } from "../storage/stamp.js";
import type { Comment, HumanRef, IssueKey, WorkTracker } from "../storage/interface.js";

/** The same account: by id, or by email when both sides have one. A shared display name is not the same account (Jira allows it). */
function sameAccount(a: HumanRef, b: HumanRef): boolean {
    if (a.id && b.id && a.id === b.id) return true;
    return Boolean(a.email && b.email && a.email.toLowerCase() === b.email.toLowerCase());
}

const GATE_MARKERS: ReadonlySet<string> = new Set(["Approved", "Rejected"]);

/** The gate marker a body opens with (`Approved` or `Rejected`), or null. */
function gateMarker(body: string): string | null {
    const kind = parseCommentMarker({ body } as Comment)?.kind;
    return kind && GATE_MARKERS.has(kind) ? kind : null;
}

export async function editIssueComment(
    workTracker: Pick<WorkTracker, "getIssue" | "editComment">,
    input: { readonly key: IssueKey; readonly commentId: string; readonly body: string; readonly me: HumanRef | null; readonly persona?: ActingPersona;
        /** TAI-833: `me` is only an id built from the session's email, because the tracker could not resolve the account. */
        readonly identityUnresolved?: boolean }
): Promise<Comment> {
    const { key, commentId, body, me, persona, identityUnresolved } = input;
    if (!me) throw new Error("No user is configured for this session, so there is no one whose comments to edit.");
    const issue = await workTracker.getIssue(key);
    if (!issue) throw new Error(`${key}: no such issue.`);
    const existing = issue.comments.find((c) => c.id === commentId);
    if (!existing) throw new Error(`${key} has no comment with id ${commentId} (\`issue get ${key}\` lists the ids).`);
    if (!sameAccount(existing.author, me)) {
        throw new Error(
            identityUnresolved
                ? `Comment ${commentId} on ${key} was posted by ${existing.author.displayName}. Your own account could not be looked up from your email, so the CLI cannot tell whether that is you, and this refusal may be wrong: check that the tracker credentials belong to the account that posted it, or edit it in the tracker.`
                : `Comment ${commentId} on ${key} was posted by ${existing.author.displayName}, not by you; only your own comments can be edited.`
        );
    }
    const stamped = stampComment(body, persona);
    const before = gateMarker(existing.body);
    const after = gateMarker(stamped);
    if (before || after) {
        throw new Error(
            `Comment ${commentId} on ${key} ${before ? `starts with ${before}:` : `would start with ${after}:`}. ` +
                "An edit may not add or remove an Approved: or Rejected: marker, because the review gate trusts them; post a new comment instead."
        );
    }
    return workTracker.editComment(key, commentId, stamped);
}
