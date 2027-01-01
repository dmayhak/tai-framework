import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
    CONTAINER_LABEL,
    rootLabelFor,
    stripUrlCredentials,
    containerRemoteUrl,
    GIT_TOKEN_ENV,
    DEFINITION_FILES,
    REVIEW_CONTAINER_ENV_KEYS,
    buildPodmanRunArgs,
    createReviewContainer,
    formatEnvFile,
    imageTagFor,
    reviewContainerEnabled,
    reviewContainerEnv,
} from "./container-run.js";

describe("review container settings (TAI-869)", () => {
    it("is on only for true or 1", () => {
        assert.equal(reviewContainerEnabled({}), false);
        assert.equal(reviewContainerEnabled({ TAI_REVIEW_IN_CONTAINER: "" }), false);
        assert.equal(reviewContainerEnabled({ TAI_REVIEW_IN_CONTAINER: "no" }), false);
        assert.equal(reviewContainerEnabled({ TAI_REVIEW_IN_CONTAINER: "true" }), true);
        assert.equal(reviewContainerEnabled({ TAI_REVIEW_IN_CONTAINER: " 1 " }), true);
    });

    it("tags an image by its definitions: the same text gives the same tag, a changed or moved one a new tag", () => {
        assert.equal(imageTagFor(["a", "b"]), imageTagFor(["a", "b"]));
        assert.notEqual(imageTagFor(["a", "b"]), imageTagFor(["a", "c"]));
        assert.notEqual(imageTagFor(["ab", ""]), imageTagFor(["a", "b"]));
        assert.match(imageTagFor(["a"]), /^[0-9a-f]{12}$/);
    });
});

describe("what the review container is given (TAI-869)", () => {
    const service = {
        TAI_BACKEND: "jira",
        TAI_PROJECT_KEY: "TAI",
        TAI_JIRA_EMAIL: "bob@x.co",
        TAI_JIRA_API_TOKEN: "jira-secret",
        GITHUB_TOKEN: "bob-github-token",
        TAI_REVIEWER_GITHUB_TOKEN: "reba-token",
        ANTHROPIC_API_KEY: "sk-ant-x",
        TAI_CHECK_COMMAND: "npm test",
        PATH: "/usr/bin",
    };

    it("takes only the allow-listed settings from the service, so Bob's GitHub token and the rest never reach it", () => {
        const env = reviewContainerEnv(service, { GITHUB_TOKEN: "reba-token", TAI_UNATTENDED_CHECK: "1" });
        assert.deepEqual(env, {
            TAI_BACKEND: "jira",
            TAI_PROJECT_KEY: "TAI",
            ANTHROPIC_API_KEY: "sk-ant-x",
            TAI_JIRA_EMAIL: "bob@x.co",
            TAI_JIRA_API_TOKEN: "jira-secret",
            GITHUB_TOKEN: "reba-token",
            TAI_UNATTENDED_CHECK: "1",
        });
        assert.ok(!REVIEW_CONTAINER_ENV_KEYS.includes("GITHUB_TOKEN"));
    });

    it("has no GITHUB_TOKEN at all when the reviewer's is not given, and not Bob's", () => {
        assert.equal(reviewContainerEnv(service, {})["GITHUB_TOKEN"], undefined);
    });

    it("writes an env file and refuses a value with a line break", () => {
        assert.equal(formatEnvFile({ A: "1", B: "x=y" }), "A=1\nB=x=y\n");
        assert.throws(() => formatEnvFile({ A: "1\nGITHUB_TOKEN=bob" }), /line break/);
        assert.throws(() => formatEnvFile({ "A B": "1" }), /not a variable name/);
    });

    const spec = {
        image: "tai-review:abc",
        name: "tai-review-1",
        rootLabel: "tai.root=abc",
        envFile: "/t/env",
        workdir: "/work",
        home: "/home/runner",
        user: "1000:1000",
        env: { HOME: "/home/runner", TAI_ROOT: "/work/.tai" },
        mounts: [
            { host: "/t/tree", container: "/work", readOnly: false },
            { host: "/home/del/.claude/.credentials.json", container: "/home/runner/.claude/.credentials.json", readOnly: true },
        ],
    };

    it("builds a run that is named, labelled, removed on exit, without capabilities, with a read-only root and only the given mounts", () => {
        const args = buildPodmanRunArgs(spec);
        assert.equal(args[0], "run");
        assert.ok(args.includes("--rm"));
        assert.deepEqual(args.slice(args.indexOf("--name"), args.indexOf("--name") + 2), ["--name", "tai-review-1"]);
        assert.deepEqual(args.slice(args.indexOf("--label"), args.indexOf("--label") + 2), ["--label", CONTAINER_LABEL]);
        assert.ok(args.includes("tai.root=abc"), "and tied to its service clone");
        for (const a of ["--cap-drop=all", "--security-opt=no-new-privileges", "--read-only", "--userns=keep-id"]) assert.ok(args.includes(a), a);
        assert.deepEqual(args.slice(args.indexOf("--env-file"), args.indexOf("--env-file") + 2), ["--env-file", "/t/env"]);
        const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
        assert.deepEqual(mounts, ["/t/tree:/work", "/home/del/.claude/.credentials.json:/home/runner/.claude/.credentials.json:ro"]);
        assert.equal(args[args.length - 1], "tai-review:abc", "the image is last, so the command follows it");
    });

    it("keeps secrets off the command line: only the non-secret variables are passed with -e", () => {
        const args = buildPodmanRunArgs(spec);
        const passed = args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));
        assert.deepEqual(passed, ["HOME=/home/runner", "TAI_ROOT=/work/.tai"]);
    });
});

describe("createReviewContainer (TAI-869)", () => {
    type Call = { file: string; args: string[]; cwd?: string };

    /** A service clone with a main branch holding the definitions, and an origin it can fetch the PR's branch from. */
    async function fixture(definitions: boolean): Promise<{ root: string; clone: string; cleanup: () => Promise<void> }> {
        const root = await mkdtemp(path.join(tmpdir(), "tai-container-"));
        const origin = path.join(root, "origin.git");
        const clone = path.join(root, "clone");
        const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
        execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
        execFileSync("git", ["clone", "-q", origin, clone]);
        await mkdir(path.join(clone, "containers"), { recursive: true });
        await mkdir(path.join(clone, ".claude"), { recursive: true });
        await writeFile(path.join(clone, "README.md"), "x\n");
        if (definitions) for (const f of DEFINITION_FILES) await writeFile(path.join(clone, f), `# ${f}\nFROM scratch\n`);
        await writeFile(path.join(clone, ".claude", "settings.local.json"), `{"permissions":{}}\n`);
        await writeFile(path.join(clone, ".env"), "TAI_JIRA_API_TOKEN=bob-secret\nGITHUB_TOKEN=bob\n");
        git(clone, "add", "README.md", ...(definitions ? ["containers"] : []));
        git(clone, "commit", "-q", "-m", "init");
        git(clone, "push", "-q", "origin", "main");
        git(clone, "checkout", "-q", "-b", "TAI-1-x");
        await writeFile(path.join(clone, "README.md"), "changed\n");
        git(clone, "commit", "-q", "-am", "pr");
        git(clone, "push", "-q", "origin", "TAI-1-x");
        const head = git(clone, "rev-parse", "HEAD").trim();
        git(clone, "checkout", "-q", "main");
        await writeFile(path.join(root, "head"), head);
        return { root, clone, cleanup: () => rm(root, { recursive: true, force: true }) };
    }

    function fakeExec(calls: Call[], opts: { imageExists?: boolean } = {}) {
        return async (file: string, args: readonly string[], options?: { cwd?: string }) => {
            calls.push({ file, args: [...args], ...(options?.cwd ? { cwd: options.cwd } : {}) });
            if (file === "podman" && args[0] === "image") {
                if (opts.imageExists) return { stdout: "" };
                throw new Error("no such image");
            }
            if (file === "podman" && args[0] === "ps") return { stdout: "aaa111\nbbb222\n" };
            if (file === "podman") return { stdout: "" };
            return (await import("node:util")).promisify((await import("node:child_process")).execFile)(file, [...args], { ...(options?.cwd ? { cwd: options.cwd } : {}) });
        };
    }

    it("builds the images from the default branch's definitions, once, and starts a labelled container on a fresh clone of the PR's head with no .env", async () => {
        const f = await fixture(true);
        const calls: Call[] = [];
        const removed: string[] = [];
        const findings = path.join(f.root, "findings");
        await mkdir(findings);
        const taiHome = path.join(f.root, "tai-home");
        await mkdir(taiHome);
        for (const n of [".env", ".env.local", ".env.example"]) await writeFile(path.join(taiHome, n), "X=1\n");
        const login = path.join(f.root, "login.json");
        await writeFile(login, "{}");
        try {
            const head = (await readFile(path.join(f.root, "head"), "utf8")).trim();
            const container = createReviewContainer({
                cwd: f.clone,
                taiHome,
                env: { TAI_BACKEND: "jira", TAI_JIRA_API_TOKEN: "jira-secret", GITHUB_TOKEN: "bob-github", PATH: "/usr/bin" },
                claudeLogin: login,
                exec: fakeExec(calls),
                removeNow: (n) => removed.push(n),
            });
            const run = await container.start({ sourceBranch: "TAI-1-x", sourceCommit: head, findingsDir: findings, extraEnv: { GITHUB_TOKEN: "reba-token" } });
            const builds = calls.filter((c) => c.file === "podman" && c.args[0] === "build");
            assert.equal(builds.length, 2, "the base, then the review image");
            assert.match(builds[1]!.args.join(" "), /--build-arg BASE=tai-base:[0-9a-f]{12}/);

            const mounts = run.launch.args([]).flatMap((x, i, all) => (all[i - 1] === "-v" ? [x] : []));
            assert.ok(mounts.includes(`/dev/null:${path.join(taiHome, ".env")}:ro`), "the install's .env is covered by an empty file");
            assert.ok(mounts.includes(`/dev/null:${path.join(taiHome, ".env.local")}:ro`));
            assert.ok(!mounts.some((m) => m.includes(".env.example")), "the example file is not hidden");
            const argv = run.launch.args(["-p", "hello", "--permission-mode", "acceptEdits"]);
            assert.equal(run.launch.bin, "podman");
            assert.deepEqual(argv.slice(-4), ["-p", "hello", "--permission-mode", "acceptEdits"]);
            assert.deepEqual(argv.slice(-7, -4), ["claude", "--add-dir", findings], "the findings folder, outside the tree, may be written");
            assert.ok(argv.includes(`/home/runner/.claude:rw,mode=1777`), "Claude's own folder is writable even with the login file mounted in it");
            assert.ok(argv.includes("--label"));
            // The tree mounted at /work is the PR's head, without the service clone's .env.
            const tree = argv[argv.indexOf("-v") + 1]!.split(":")[0]!;
            assert.equal((await readFile(path.join(tree, "README.md"), "utf8")).trim(), "changed");
            assert.ok(!(await readdir(tree)).includes(".env"), "no .env in the container's tree");
            assert.ok(argv.some((x) => x.startsWith("GIT_CONFIG_KEY_0=")), "git is told how to sign in");
            assert.equal(await readFile(path.join(tree, ".claude", "settings.local.json"), "utf8"), `{"permissions":{}}\n`, "the permission rules are copied in");
            // The env file has the reviewer's token and the allow-listed settings, and not Bob's GitHub token.
            const envFile = argv[argv.indexOf("--env-file") + 1]!;
            const text = await readFile(envFile, "utf8");
            assert.match(text, /^GITHUB_TOKEN=reba-token$/m);
            assert.match(text, /^TAI_JIRA_API_TOKEN=jira-secret$/m);
            assert.ok(!text.includes("bob-github"));
            assert.equal(((await stat(envFile)).mode & 0o777).toString(8), "600");
            assert.ok(!argv.join(" ").includes("reba-token") && !argv.join(" ").includes("jira-secret"), "no secret on the command line");

            const name = argv[argv.indexOf("--name") + 1]!;
            run.launch.stop();
            assert.deepEqual(removed, [name]);

            await run.cleanup();
            await assert.rejects(stat(envFile), "the env file is gone with the step");
            await assert.rejects(stat(tree), "and so is the tree");

            // A second step reuses the image: the existence check passes the first time only because the fake says so.
            const again = createReviewContainer({ cwd: f.clone, taiHome: "/t", env: {}, claudeLogin: login, exec: fakeExec(calls, { imageExists: true }), removeNow: () => undefined });
            const second = await again.start({ sourceBranch: "TAI-1-x", sourceCommit: head, findingsDir: findings, extraEnv: {} });
            await second.cleanup();
            assert.equal(calls.filter((c) => c.args[0] === "build").length, 2, "no further build when the tagged image exists");
        } finally {
            await f.cleanup();
        }
    });

    it("builds only from the default branch: with no definitions there, it refuses and starts nothing", async () => {
        const f = await fixture(false);
        const calls: Call[] = [];
        try {
            // The working tree has the definitions, but the default branch does not.
            await mkdir(path.join(f.clone, "containers"), { recursive: true });
            for (const file of DEFINITION_FILES) await writeFile(path.join(f.clone, file), "FROM scratch\n");
            const head = (await readFile(path.join(f.root, "head"), "utf8")).trim();
            const container = createReviewContainer({ cwd: f.clone, taiHome: "/t", env: {}, exec: fakeExec(calls), removeNow: () => undefined });
            await assert.rejects(container.start({ sourceBranch: "TAI-1-x", sourceCommit: head, findingsDir: f.root, extraEnv: {} }), /is not on origin\/main.*merged first/);
            assert.equal(calls.filter((c) => c.file === "podman" && c.args[0] === "build").length, 0);
        } finally {
            await f.cleanup();
        }
    });

    it("is not fooled by a local branch named origin/main: the definitions are the host's (TAI-879)", async () => {
        const f = await fixture(true);
        const calls: Call[] = [];
        try {
            const git = (...args: string[]): string => execFileSync("git", args, { cwd: f.clone, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
            git("remote", "set-head", "origin", "main");
            git("checkout", "-q", "-b", "origin/main");
            for (const file of DEFINITION_FILES) await writeFile(path.join(f.clone, file), "FROM unmerged\n");
            git("commit", "-q", "-am", "unmerged definitions");
            git("checkout", "-q", "main");
            const head = (await readFile(path.join(f.root, "head"), "utf8")).trim();
            const built: string[] = [];
            const inner = fakeExec(calls);
            const container = createReviewContainer({
                cwd: f.clone,
                taiHome: "/t",
                env: { ANTHROPIC_API_KEY: "k" },
                exec: async (file, args, options) => {
                    if (file === "podman" && args[0] === "build") built.push(await readFile(args[args.indexOf("-f") + 1]!, "utf8"));
                    return inner(file, args, options);
                },
                removeNow: () => undefined,
            });
            const run = await container.start({ sourceBranch: "TAI-1-x", sourceCommit: head, findingsDir: f.root, extraEnv: {} });
            await run.cleanup();
            assert.equal(built.length, 2);
            assert.ok(built.every((text) => !text.includes("unmerged")), built.join(""));
        } finally {
            await f.cleanup();
        }
    });

    it("removes the containers left behind, by label, and says how many", async () => {
        const calls: Call[] = [];
        const removed: string[] = [];
        const container = createReviewContainer({ cwd: tmpdir(), taiHome: "/t", env: {}, exec: fakeExec(calls), removeNow: (n) => removed.push(n) });
        assert.equal(await container.removeLeftovers(), 2);
        assert.deepEqual(removed, ["aaa111", "bbb222"]);
        assert.deepEqual(calls[0]!.args, ["ps", "-a", "-q", "--filter", `label=${CONTAINER_LABEL}`, "--filter", `label=${rootLabelFor(tmpdir())}`]);
        assert.notEqual(rootLabelFor("/a"), rootLabelFor("/b"), "another project's clone has another label");
    });

    it("strips a user:token@ part from a remote URL and leaves other URLs alone", () => {
        assert.equal(stripUrlCredentials("https://user:tok@github.com/o/r.git"), "https://github.com/o/r.git");
        assert.equal(stripUrlCredentials("https://github.com/o/r.git"), "https://github.com/o/r.git");
        assert.equal(stripUrlCredentials("git@github.com:o/r.git"), "git@github.com:o/r.git");
    });

    it("gives the container's tree an https remote for a GitHub ssh one, since there are no ssh keys, and signs in with the step's token", () => {
        assert.equal(containerRemoteUrl("git@github.com:dmayhak/tai-framework.git"), "https://github.com/dmayhak/tai-framework.git");
        assert.equal(containerRemoteUrl("ssh://git@github.com/o/r.git"), "https://github.com/o/r.git");
        assert.equal(containerRemoteUrl("https://user:tok@github.com/o/r.git"), "https://github.com/o/r.git");
        assert.equal(containerRemoteUrl("https://github.com/o/r"), "https://github.com/o/r");
        assert.ok(GIT_TOKEN_ENV["GIT_CONFIG_VALUE_0"]!.includes("$GITHUB_TOKEN"), "the helper reads the variable; no token is written into it");
    });

    it("stops with a named reason when there is no Claude login of either kind, and starts nothing", async () => {
        const f = await fixture(true);
        const calls: Call[] = [];
        try {
            const head = (await readFile(path.join(f.root, "head"), "utf8")).trim();
            const none = createReviewContainer({ cwd: f.clone, taiHome: "/t", env: {}, claudeLogin: path.join(f.root, "absent.json"), exec: fakeExec(calls), removeNow: () => undefined });
            await assert.rejects(none.start({ sourceBranch: "TAI-1-x", sourceCommit: head, findingsDir: f.root, extraEnv: {} }), /no Claude login for the container/);
            // A token in the service's environment is enough, and goes in the env file, not on a mount.
            const token = createReviewContainer({ cwd: f.clone, taiHome: "/t", env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret" }, claudeLogin: path.join(f.root, "absent.json"), exec: fakeExec(calls, { imageExists: true }), removeNow: () => undefined });
            const run = await token.start({ sourceBranch: "TAI-1-x", sourceCommit: head, findingsDir: f.root, extraEnv: {} });
            const argv = run.launch.args([]);
            assert.match(await readFile(argv[argv.indexOf("--env-file") + 1]!, "utf8"), /^CLAUDE_CODE_OAUTH_TOKEN=oauth-secret$/m);
            assert.ok(!argv.join(" ").includes("absent.json"), "no mount for a file that is not there");
            await run.cleanup();
        } finally {
            await f.cleanup();
        }
    });
});
