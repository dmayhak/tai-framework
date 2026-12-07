/**
 * TAI-836: the one statement of what may be merged with `force=true` after a fix is pushed on an approved PR, and what goes back to a
 * reviewer. The push makes the approval stale, so the merge is refused until it is forced; the human's ruling (2026-12-06) is that a
 * text or very minor fix is forced through and a logic change is re-reviewed. The prompts and docs that cannot import this module
 * (persona files, the project context, the brief) carry the same three phrases, and `force-after-push.test.ts` fails when one of them does not.
 */

/** What may be fixed, pushed and merged with `force=true` without a new review. */
export const MINOR_FIX = "a text, comment or title wording change, a rename, or a very minor code change that cannot change what the code does for any input";

/** What may not: it is pushed, then reviewed again before the merge. */
export const LOGIC_CHANGE = "a logic change (anything that changes what the code does for some input) is pushed and re-reviewed, not merged on the stale approval";

/** The tie-breaker: the pusher judges what a change can do, so doubt goes to the review. */
export const UNSURE = "if you are unsure which it is, treat it as a logic change";

/** TAI-846: `force=true` skips TAI's own gate only; a host that requires a current approval (GitHub's required-review rule) still refuses. */
export const HOST_RULE = "force=true never overrides the host's own required-review rule: where the host requires a current approval, push the fix and get a re-review like any other change";
