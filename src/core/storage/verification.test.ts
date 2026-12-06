import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { acceptanceCriteria, criterionText, findNotVerified, findReadyToClose, hasVerification, isVerification, latestVerification, unverifiedCloseNote } from "./verification.js";
import { StoryType, SubtaskType } from "../schema/story-schema.js";
import type { Comment, HumanId } from "./interface.js";

const comment = (id: string, body: string): Comment => ({
    id,
    author: { id: "u" as HumanId, displayName: "U", email: "u@example.com" },
    body,
    createdAt: `2026-10-13T00:00:0${id}Z`,
    updatedAt: `2026-10-13T00:00:0${id}Z`,
});

describe("isVerification (TAI-546)", () => {
    it("matches Verified: and Not verified: on the first line, in any case", () => {
        assert.ok(isVerification("Verified: all 3 criteria met"));
        assert.ok(isVerification("Not verified: 1 of 3 criteria not met\n* AC-2 — not met"));
        assert.ok(isVerification("  verified:x"));
        assert.ok(isVerification("NOT   VERIFIED: x"));
    });

    it("does not match the word further into a comment, or without the colon", () => {
        assert.ok(!isVerification("Handoff: Verified: later"));
        assert.ok(!isVerification("First line\nVerified: yes"));
        assert.ok(!isVerification("Verified by Tessa"));
        assert.ok(!isVerification("Unverified: no"));
    });
});

describe("hasVerification / latestVerification", () => {
    it("finds a marker among other comments and returns the latest one", () => {
        const comments = [comment("1", "Verified: all 1 criteria met"), comment("2", "thanks"), comment("3", "Not verified: 1 of 1 criteria not met")];
        assert.ok(hasVerification(comments));
        assert.equal(latestVerification(comments)?.id, "3");
    });

    it("is false/null with no marker", () => {
        assert.ok(!hasVerification([comment("1", "Handoff: next")]));
        assert.equal(latestVerification([]), null);
    });
});

describe("acceptanceCriteria", () => {
    it("returns the AC-n lines, trimmed, in order, as list items or bold", () => {
        const description = "Intro.\n\n* AC-1 the first\n  AC-2 the second\n**AC-4** bold\nplain AC-5 mid-line";
        assert.deepEqual(acceptanceCriteria(description), ["* AC-1 the first", "AC-2 the second", "**AC-4** bold"]);
    });

    it("is empty without a description or without criteria", () => {
        assert.deepEqual(acceptanceCriteria(undefined), []);
        assert.deepEqual(acceptanceCriteria("no criteria here"), []);
    });
});

describe("criterionText (TAI-811)", () => {
    it("drops a leading bullet or quote marker and keeps the rest", () => {
        assert.equal(criterionText("* AC-1: text"), "AC-1: text");
        assert.equal(criterionText("- AC-1: text"), "AC-1: text");
        assert.equal(criterionText("• AC-1: text"), "AC-1: text");
        assert.equal(criterionText("> * AC-1: text"), "AC-1: text");
    });

    it("leaves a line with no marker, and a bold one, as it was", () => {
        assert.equal(criterionText("AC-2: text"), "AC-2: text");
        assert.equal(criterionText("**AC-4** bold"), "**AC-4** bold");
        assert.equal(criterionText("__AC-5__ bold"), "__AC-5__ bold");
    });

    it("does not change which lines are criteria", () => {
        const description = "* AC-1 a\n- AC-2 b\n**AC-3** c\nAC-4 d\nnot one";
        assert.equal(acceptanceCriteria(description).length, 4);
    });
});

describe("unverifiedCloseNote (TAI-546)", () => {
    const base = { key: "TAI-9" as never, comments: [] as Comment[] };

    it("warns for a Story or Bug with no verification comment, naming the command", () => {
        for (const issueType of [StoryType.Story, StoryType.Bug] as const) {
            const note = unverifiedCloseNote({ ...base, issueType });
            assert.match(note ?? "", /TAI-9 has no Verified: or Not verified: comment/);
            assert.match(note ?? "", /`verify TAI-9`/);
        }
    });

    it("is silent once a verification comment exists, either kind", () => {
        assert.equal(unverifiedCloseNote({ ...base, issueType: StoryType.Story, comments: [comment("1", "Not verified: 1 of 2 criteria not met")] }), null);
        assert.equal(unverifiedCloseNote({ ...base, issueType: StoryType.Bug, comments: [comment("1", "Verified: all 2 criteria met")] }), null);
    });

    it("is silent for every other type", () => {
        for (const issueType of [StoryType.Kickoff, StoryType.Spike, "epic", SubtaskType.Dev] as const) {
            assert.equal(unverifiedCloseNote({ ...base, issueType }), null);
        }
    });
});

describe("findNotVerified (TAI-550)", () => {
    const issue = (key: string, issueType: string, comments: Comment[] = []): never =>
        ({ key, issueType, status: "In Progress", summary: "s", labels: [], comments }) as never;
    const dev = (status: string): never => ({ key: "TAI-9", issueType: SubtaskType.Dev, status }) as never;
    const tracker = (devsByParent: Record<string, never[]>) => ({
        search: async (q: { parentKey?: string }) => devsByParent[q.parentKey ?? ""] ?? [],
    });

    it("includes a Story or Bug whose Dev subtasks are all Done (canceled ones ignored) and which has no verification comment", async () => {
        const got = await findNotVerified(
            tracker({ "TAI-1": [dev("Done")], "TAI-2": [dev("Done"), dev("Canceled")] }),
            "TAI",
            [issue("TAI-1", StoryType.Story), issue("TAI-2", StoryType.Bug)]
        );
        assert.deepEqual([...got].sort(), ["TAI-1", "TAI-2"]);
    });

    it("leaves out a verified one, one with an open Dev subtask, one with no Dev subtask, and other ticket types", async () => {
        const got = await findNotVerified(
            tracker({ "TAI-1": [dev("Done")], "TAI-2": [dev("Done"), dev("In Progress")], "TAI-4": [dev("Done")] }),
            "TAI",
            [
                issue("TAI-1", StoryType.Story, [comment("1", "Not verified: 1 of 2 criteria not met")]),
                issue("TAI-2", StoryType.Story),
                issue("TAI-3", StoryType.Story),
                issue("TAI-4", StoryType.Kickoff),
            ]
        );
        assert.deepEqual([...got], []);
    });
});

describe("findReadyToClose (TAI-569)", () => {
    const issue = (key: string, issueType: string, comments: Comment[] = []): never =>
        ({ key, issueType, status: "In Progress", summary: "s", labels: [], comments }) as never;
    const sub = (status: string, type: string = SubtaskType.Dev): never => ({ key: "TAI-9", issueType: type, status }) as never;
    const tracker = (byParent: Record<string, never[]>) => ({
        search: async (q: { parentKey?: string }) => byParent[q.parentKey ?? ""] ?? [],
    });
    const verified = [comment("1", "Verified: all 3 criteria met")];

    it("includes a Story or Bug whose latest verification is Verified: and whose subtasks are all Done or Canceled", async () => {
        const got = await findReadyToClose(
            tracker({ "TAI-1": [sub("Done"), sub("Done", SubtaskType.IntegrationTest)], "TAI-2": [sub("Done"), sub("Canceled")] }),
            "TAI",
            [issue("TAI-1", StoryType.Story, verified), issue("TAI-2", StoryType.Bug, verified)]
        );
        assert.deepEqual([...got].sort(), ["TAI-1", "TAI-2"]);
    });

    it("the LATEST verification decides: a later Not verified: keeps it out, a later Verified: puts it in", async () => {
        const got = await findReadyToClose(tracker({ "TAI-1": [sub("Done")], "TAI-2": [sub("Done")] }), "TAI", [
            issue("TAI-1", StoryType.Story, [comment("1", "Verified: all 1 criteria met"), comment("2", "Not verified: 1 of 1 criteria not met")]),
            issue("TAI-2", StoryType.Story, [comment("1", "Not verified: 1 of 1 criteria not met"), comment("2", "Verified: all 1 criteria met")]),
        ]);
        assert.deepEqual([...got], ["TAI-2"]);
    });

    it("keeps it out with any open subtask (every status but Done and Canceled), or with no verification at all", async () => {
        for (const open of ["Backlog", "To Do", "In Progress", "In Review"]) {
            const got = await findReadyToClose(tracker({ "TAI-1": [sub("Done"), sub(open, SubtaskType.Uat)] }), "TAI", [issue("TAI-1", StoryType.Story, verified)]);
            assert.deepEqual([...got], [], `a ${open} subtask blocks it`);
        }
        assert.deepEqual([...(await findReadyToClose(tracker({ "TAI-1": [sub("Done")] }), "TAI", [issue("TAI-1", StoryType.Story)]))], []);
        assert.deepEqual([...(await findReadyToClose(tracker({ "TAI-1": [sub("Done")] }), "TAI", [issue("TAI-1", StoryType.Story, [comment("1", "Handoff: next")])]))], []);
    });

    it("needs at least one subtask: a Story with none and a stray Verified: is not offered for closing", async () => {
        const got = await findReadyToClose(tracker({ "TAI-2": [sub("Done")] }), "TAI", [
            issue("TAI-1", StoryType.Story, verified),
            issue("TAI-2", StoryType.Story, verified),
        ]);
        assert.deepEqual([...got], ["TAI-2"], "TAI-1 has no subtask");
    });

    it("never lists an epic, a Kickoff or a Spike, however verified", async () => {
        const got = await findReadyToClose(tracker({}), "TAI", [
            issue("TAI-1", "epic", verified),
            issue("TAI-2", StoryType.Kickoff, verified),
            issue("TAI-3", StoryType.Spike, verified),
        ]);
        assert.deepEqual([...got], []);
    });
});
