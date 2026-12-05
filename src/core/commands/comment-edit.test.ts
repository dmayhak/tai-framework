import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Persona, StoryType } from "../schema/story-schema.js";
import { createFilesystemBackend } from "../storage/filesystem-backend.js";
import { toHumanId, type HumanRef } from "../storage/interface.js";
import { editIssueComment } from "./comment-edit.js";

const ME: HumanRef = { id: toHumanId("a@b.co"), displayName: "A", email: "a@b.co" };
const OTHER: HumanRef = { id: toHumanId("c@d.co"), displayName: "Cee", email: "c@d.co" };

async function world(run: (w: { key: never; mine: (body: string) => Promise<string>; theirs: (body: string) => Promise<string>; tracker: ReturnType<typeof createFilesystemBackend>["workTracker"] }) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), "tai-comment-edit-"));
    try {
        const mine = createFilesystemBackend(dir, ME).workTracker;
        const theirs = createFilesystemBackend(dir, OTHER).workTracker;
        const issue = await mine.createIssue({ projectKey: "TAI", persona: Persona.Developer, summary: "s", issueType: StoryType.Story } as never);
        await run({
            key: issue.key as never,
            mine: async (body) => (await mine.addComment(issue.key, body)).id,
            theirs: async (body) => (await theirs.addComment(issue.key, body)).id,
            tracker: mine,
        });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

describe("editIssueComment (issue comment-edit, TAI-827)", () => {
    it("replaces the body of the caller's own comment, stamped, and the issue shows the new body", () =>
        world(async ({ key, mine, tracker }) => {
            const id = await mine("one long paragraph");
            const edited = await editIssueComment(tracker, { key, commentId: id, body: "Short.\n\n* a\n* b", me: ME });
            assert.equal(edited.id, id);
            assert.match(edited.body, /^Short\.\n\n\* a\n\* b\n\nPosted via the TAI CLI\.$/);
            const issue = await tracker.getIssue(key);
            assert.equal(issue!.comments.length, 1, "edited in place, not added");
            assert.equal(issue!.comments[0]!.body, edited.body);
        }));

    it("refuses a comment posted by another account, naming whose it is", () =>
        world(async ({ key, theirs, tracker }) => {
            const id = await theirs("not yours");
            await assert.rejects(editIssueComment(tracker, { key, commentId: id, body: "mine now", me: ME }), /posted by Cee, not by you/);
            assert.equal((await tracker.getIssue(key))!.comments[0]!.body, "not yours");
        }));

    it("compares accounts by id or email, never by display name: a different account with the same name is refused", () =>
        world(async ({ key, theirs, tracker }) => {
            const id = await theirs("not yours");
            const namesake: HumanRef = { id: toHumanId("other-acct"), displayName: "Cee" };
            await assert.rejects(editIssueComment(tracker, { key, commentId: id, body: "mine now", me: namesake }), /posted by Cee, not by you/);
            const sameEmail: HumanRef = { id: toHumanId("acct-9"), displayName: "Someone", email: "C@D.co" };
            assert.match((await editIssueComment(tracker, { key, commentId: id, body: "fixed", me: sameEmail })).body, /^fixed/, "the same email is the same account");
        }));

    it("TAI-833: when the caller's account was not resolved, the refusal says so and does not claim the comment is someone else's", () =>
        world(async ({ key, theirs, tracker }) => {
            const id = await theirs("maybe mine");
            const guess: HumanRef = { id: toHumanId("guess"), displayName: "Guess" };
            await assert.rejects(
                editIssueComment(tracker, { key, commentId: id, body: "x", me: guess, identityUnresolved: true }),
                (err: Error) => /posted by Cee\. Your own account could not be looked up/.test(err.message) && /may be wrong/.test(err.message) && !/not by you/.test(err.message)
            );
            await assert.rejects(editIssueComment(tracker, { key, commentId: id, body: "x", me: guess }), /posted by Cee, not by you/, "a resolved account still gets the plain refusal");
        }));

    it("refuses to add or remove an Approved: or Rejected: marker, whatever its case", () =>
        world(async ({ key, mine, tracker }) => {
            const plain = await mine("looks fine");
            await assert.rejects(editIssueComment(tracker, { key, commentId: plain, body: "Approved: ship it", me: ME }), /would start with Approved:/);
            await assert.rejects(editIssueComment(tracker, { key, commentId: plain, body: "rejected: dev", me: ME }), /would start with Rejected:/);
            const approved = await mine("Approved: ship it");
            await assert.rejects(editIssueComment(tracker, { key, commentId: approved, body: "changed my mind", me: ME }), /starts with Approved:/);
            const rejected = await mine("Rejected: Dev - no");
            await assert.rejects(editIssueComment(tracker, { key, commentId: rejected, body: "Rejected: Dev - still no", me: ME }), /starts with Rejected:/);
            const comments = (await tracker.getIssue(key))!.comments.map((c) => c.body);
            assert.deepEqual(comments, ["looks fine", "Approved: ship it", "Rejected: Dev - no"], "nothing was edited");
        }));

    it("lets other markers through, and says so plainly for an unknown comment id, issue or user", () =>
        world(async ({ key, mine, tracker }) => {
            const q = await mine("Q: which one?");
            assert.match((await editIssueComment(tracker, { key, commentId: q, body: "Q: which of the two?", me: ME })).body, /^Q: which of the two\?/);
            await assert.rejects(editIssueComment(tracker, { key, commentId: "nope", body: "x", me: ME }), /no comment with id nope/);
            await assert.rejects(editIssueComment(tracker, { key: "TAI-999" as never, commentId: q, body: "x", me: ME }), /no such issue/);
            await assert.rejects(editIssueComment(tracker, { key, commentId: q, body: "x", me: null }), /No user is configured/);
        }));
});
