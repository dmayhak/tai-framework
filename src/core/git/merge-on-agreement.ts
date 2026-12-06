/**
 * TAI-840: who runs `git-pr merge` once a PR is ready. The human's ruling (2026-12-06): asking whether to merge is fine, but when they agree the
 * AI runs the merge itself. Nothing in the project's rules denied it; the habit of handing the command over was only a habit. The prompts and docs
 * that cannot import this module (persona files, the project context, the brief) carry the same two phrases, and `merge-on-agreement.test.ts`
 * fails when one of them does not.
 */

/** When the question is asked, and what a yes means. */
export const ASK_THEN_MERGE = "once the approval is current and every comment is decided, ask the human once whether to merge it, and if they agree, run git-pr merge yourself";

/** What a refusal does not become. */
export const REFUSED_MERGE = "if the merge is refused, say why and hand over the command, and never work around the refusal";
