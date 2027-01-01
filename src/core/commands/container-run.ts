/**
 * TAI Framework — the review step in a podman container (TAI-868, TAI-869; design in the ADR "Run unattended Dev work in podman
 * containers, one step per container").
 *
 * One short-lived container per step. This module covers the review step only: the service builds a throwaway env file from an
 * allow-list of its own settings, makes a fresh clone of the PR's head, starts the container with a name and a label, and removes it
 * when the step ends. The merge and every other step stay as they were.
 *
 * What the container is given, and not given:
 * - Reba's GitHub token and the Jira and Confluence settings the review reads with (it reads the linked ticket and the reviewer
 *   persona), as an env file kept only for the step. Never Bob's GitHub token: it is not on the allow-list.
 * - A fresh clone of the PR's head, which has no `.env`. The person's own clone is never mounted.
 * - Claude's login, read-only, and the TAI install, read-only, at the same paths the prompt names.
 * The image is built only from the definitions on the default branch (`containers/`), tagged with a hash of them.
 */

import { execFile, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { defaultBranch } from "./dev-tasks-git.js";
import type { HeadlessLaunch } from "./headless-claude.js";

const execFileAsync = promisify(execFile);

/** The service setting that turns the review container on: `true` or `1`. Off when absent, so every other run is as it was. */
export const REVIEW_CONTAINER_SETTING = "TAI_REVIEW_IN_CONTAINER";

export function reviewContainerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const v = env[REVIEW_CONTAINER_SETTING]?.trim().toLowerCase();
    return v === "true" || v === "1";
}

/** The folder the definitions live in: a PR that changes anything under it is merged by a person, never by an unattended run (TAI-871). */
export const DEFINITIONS_DIR = "containers/";

/** The definitions in the repo, in build order: the base, then the image the step runs. */
export const DEFINITION_FILES = [`${DEFINITIONS_DIR}base.Containerfile`, `${DEFINITIONS_DIR}review.Containerfile`] as const;

/** The label every container this module makes carries, so a container left behind can be found and removed. */
export const CONTAINER_LABEL = "tai.service=review";

/** A label for one service clone, so a run removes only its own leftovers and not another project's live review. */
export function rootLabelFor(cwd: string): string {
    return `tai.root=${createHash("sha256").update(cwd).digest("hex").slice(0, 12)}`;
}

/**
 * The remote the container's tree is given. The container has no ssh keys, so a GitHub ssh remote (`git@github.com:o/r.git`,
 * `ssh://git@github.com/o/r.git`) becomes its https form, which the step's own `GITHUB_TOKEN` signs in to (`GIT_CONFIG_*` below);
 * any other remote is kept, without a `user:token@` part.
 */
export function containerRemoteUrl(url: string): string {
    const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)(.+?)(?:\.git)?\/?$/i.exec(url.trim());
    if (m) return `https://github.com/${m[1]}.git`;
    return stripUrlCredentials(url.trim());
}

/** Git settings, as environment variables, that sign an https GitHub remote in with the step's `GITHUB_TOKEN` and keep nothing on disk. */
export const GIT_TOKEN_ENV: Readonly<Record<string, string>> = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_0: '!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f',
    GIT_TERMINAL_PROMPT: "0",
};

/** The URL without a `user:token@` part, so a credential in the service clone's remote never reaches the container's tree. */
export function stripUrlCredentials(url: string): string {
    return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, "$1");
}

/** A tag from the definitions' contents: a changed definition is a new image, an unchanged one is reused. */
export function imageTagFor(contents: readonly string[]): string {
    const hash = createHash("sha256");
    for (const c of contents) hash.update(`${c.length}:${c}\n`);
    return hash.digest("hex").slice(0, 12);
}

/**
 * The variables the review step is given from the service's own settings, and no others. The git host token is not here: the
 * reviewer's own comes in through `extra` (`reviewerHostEnv`), and Bob's `GITHUB_TOKEN` and `.env` never do.
 */
export const REVIEW_CONTAINER_ENV_KEYS: readonly string[] = [
    "TAI_BACKEND",
    "TAI_PROJECT_KEY",
    "TAI_SPACE_KEY",
    "TAI_JIRA_SITE_URL",
    "TAI_JIRA_EMAIL",
    "TAI_JIRA_API_TOKEN",
    "TAI_GIT_HOST",
    "TAI_GIT_REPOS",
    "TAI_GIT_WORKSPACE",
    // A login by key or token instead of a login file; the env file is mode 0600 and temp-only.
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
];

/** The step's variables: the allow-listed ones that are set, then `extra`, which wins. */
export function reviewContainerEnv(source: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of REVIEW_CONTAINER_ENV_KEYS) {
        const v = source[key];
        if (v !== undefined && v !== "") out[key] = v;
    }
    return { ...out, ...extra };
}

/** The `--env-file` text. A value with a line break would write a second variable, so it is refused. */
export function formatEnvFile(env: Readonly<Record<string, string>>): string {
    const lines: string[] = [];
    for (const [key, value] of Object.entries(env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`"${key}" is not a variable name`);
        if (/[\r\n]/.test(value)) throw new Error(`the value of ${key} has a line break, so it cannot go in an env file`);
        lines.push(`${key}=${value}`);
    }
    return lines.join("\n") + "\n";
}

export interface ContainerMount {
    readonly host: string;
    readonly container: string;
    readonly readOnly: boolean;
}

export interface PodmanRunSpec {
    readonly image: string;
    readonly name: string;
    /** The label that ties the container to one service clone (`rootLabelFor`). */
    readonly rootLabel: string;
    readonly envFile: string;
    readonly workdir: string;
    readonly home: string;
    /** `uid:gid` the step runs as: the person's own, so the files it makes are theirs. */
    readonly user: string;
    readonly mounts: readonly ContainerMount[];
    /** Variables that are not secret and are set on the command line. */
    readonly env: Readonly<Record<string, string>>;
}

/** The `podman run` arguments up to the image; the command to run follows them. Nothing here grants more than the mounts and env file. */
export function buildPodmanRunArgs(spec: PodmanRunSpec): string[] {
    const args = [
        "run",
        "--rm",
        "--name",
        spec.name,
        "--label",
        CONTAINER_LABEL,
        "--label",
        spec.rootLabel,
        "--userns=keep-id",
        "--user",
        spec.user,
        "--cap-drop=all",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,mode=1777",
        "--tmpfs",
        `${spec.home}:rw,mode=1777`,
        // A file mounted under the home would make its folder root's, and Claude could not save its session there.
        "--tmpfs",
        `${spec.home}/.claude:rw,mode=1777`,
        "--env-file",
        spec.envFile,
        "-w",
        spec.workdir,
    ];
    for (const [k, v] of Object.entries(spec.env)) args.push("-e", `${k}=${v}`);
    for (const m of spec.mounts) args.push("-v", `${m.host}:${m.container}${m.readOnly ? ":ro" : ""}`);
    args.push(spec.image);
    return args;
}

/** What `createReviewContainer` needs from the machine; each piece can be replaced in a test. */
export interface ContainerDeps {
    /** The service's clone: the default branch's definitions are read from it, and the PR's clone is made from it. */
    readonly cwd: string;
    /** The TAI install the prompt's command names, mounted read-only at the same path. */
    readonly taiHome: string;
    /** The service's own environment, read for the allow-listed settings. */
    readonly env: NodeJS.ProcessEnv;
    /** Claude's login file, mounted read-only; the person's own, under their home, unless a test names another. */
    readonly claudeLogin?: string;
    readonly exec?: (file: string, args: readonly string[], options?: { readonly cwd?: string; readonly timeoutMs?: number }) => Promise<{ readonly stdout: string }>;
    /** Removes a container by name, once the step is over; replaced in a test. */
    readonly removeNow?: (name: string) => void;
}

export interface ReviewContainerInput {
    /** The PR's source branch and the commit the review is of. */
    readonly sourceBranch: string;
    readonly sourceCommit: string;
    /** A folder the step writes its findings to; it is mounted at the same path, so the prompt's path is valid inside. */
    readonly findingsDir: string;
    /** The reviewer's own git host variables and anything else this step adds. */
    readonly extraEnv: Readonly<Record<string, string>>;
}

export interface ReviewContainerRun {
    readonly launch: HeadlessLaunch;
    readonly cleanup: () => Promise<void>;
}

export interface ReviewContainer {
    /** Removes the containers this service clone left behind (not another project's); the number removed. Called at the start of a run. */
    readonly removeLeftovers: () => Promise<number>;
    readonly start: (input: ReviewContainerInput) => Promise<ReviewContainerRun>;
}

const CONTAINER_HOME = "/home/runner";
const WORKDIR = "/work";
/** An image build that runs longer than this is a hung one; the step then stops with that reason. */
const BUILD_TIMEOUT_MS = 15 * 60_000;

function removeContainerNow(name: string): void {
    spawnSync("podman", ["rm", "-f", "-t", "2", name], { stdio: "ignore", timeout: 30_000 });
}

export function createReviewContainer(deps: ContainerDeps): ReviewContainer {
    const exec = deps.exec ?? (async (file, args, options) => execFileAsync(file, [...args], { ...(options?.cwd ? { cwd: options.cwd } : {}), ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}), maxBuffer: 64 * 1024 * 1024 }));
    const removeNow = deps.removeNow ?? removeContainerNow;
    const claudeLogin = deps.claudeLogin ?? path.join(homedir(), ".claude", ".credentials.json");
    const rootLabel = rootLabelFor(deps.cwd);
    let image: Promise<string> | undefined;

    // The definitions come from the default branch, never from the working tree or an unmerged PR, and the image is tagged with their hash.
    async function ensureImage(): Promise<string> {
        const branch = await defaultBranch(deps.cwd);
        const contents: string[] = [];
        for (const file of DEFINITION_FILES) {
            try {
                contents.push((await exec("git", ["show", `refs/remotes/origin/${branch}:${file}`], { cwd: deps.cwd })).stdout);
            } catch {
                throw new Error(`${file} is not on origin/${branch}, so no image can be built: the container definitions have to be merged first`);
            }
        }
        const tag = imageTagFor(contents);
        const reviewImage = `tai-review:${tag}`;
        const present = await exec("podman", ["image", "exists", reviewImage]).then(
            () => true,
            () => false,
        );
        if (present) return reviewImage;
        const context = await mkdtemp(path.join(tmpdir(), "tai-image-"));
        try {
            for (const [i, file] of DEFINITION_FILES.entries()) await writeFile(path.join(context, path.basename(file)), contents[i]!);
            await exec("podman", ["build", "-q", "-t", `tai-base:${tag}`, "-f", path.join(context, "base.Containerfile"), context], { timeoutMs: BUILD_TIMEOUT_MS });
            await exec("podman", ["build", "-q", "--build-arg", `BASE=tai-base:${tag}`, "-t", reviewImage, "-f", path.join(context, "review.Containerfile"), context], { timeoutMs: BUILD_TIMEOUT_MS });
        } finally {
            await rm(context, { recursive: true, force: true });
        }
        return reviewImage;
    }

    return {
        removeLeftovers: async () => {
            const listed = (await exec("podman", ["ps", "-a", "-q", "--filter", `label=${CONTAINER_LABEL}`, "--filter", `label=${rootLabel}`]).catch(() => ({ stdout: "" }))).stdout
                .split("\n")
                .map((l) => l.trim())
                .filter((l) => l !== "");
            for (const id of listed) removeNow(id);
            return listed.length;
        },

        start: async (input) => {
            const imageName = await (image ??= ensureImage().catch((err: unknown) => {
                image = undefined;
                throw err;
            }));
            const scratch = await mkdtemp(path.join(tmpdir(), "tai-review-"));
            const cleanup = async (): Promise<void> => {
                await rm(scratch, { recursive: true, force: true });
            };
            try {
                // A fresh clone of the PR's head, so the container's tree is the PR's code and has none of the person's untracked files.
                const tree = path.join(scratch, "tree");
                const origin = (await exec("git", ["remote", "get-url", "origin"], { cwd: deps.cwd })).stdout.trim();
                await exec("git", ["clone", "-q", "--no-hardlinks", deps.cwd, tree]);
                await exec("git", ["remote", "set-url", "origin", origin], { cwd: tree });
                await exec("git", ["fetch", "-q", "origin", `+refs/heads/${input.sourceBranch}:refs/remotes/origin/${input.sourceBranch}`], { cwd: tree });
                // Only after the fetch, which may need the credential: the tree the container sees then keeps none.
                await exec("git", ["remote", "set-url", "origin", containerRemoteUrl(origin)], { cwd: tree });
                await exec("git", ["checkout", "-q", "--detach", input.sourceCommit], { cwd: tree });
                // The Claude permission rules are the person's own and are not in git, so they are copied into the clone.
                const rules = path.join(deps.cwd, ".claude", "settings.local.json");
                await mkdir(path.join(tree, ".claude"), { recursive: true });
                await copyFile(rules, path.join(tree, ".claude", "settings.local.json")).catch(() => undefined);

                const envFile = path.join(scratch, "env");
                await writeFile(envFile, formatEnvFile({ ...reviewContainerEnv(deps.env, input.extraEnv) }), { mode: 0o600 });
                // The login is a file, or a key or token in the env file; with neither, say so here rather than let podman fail on a mount.
                const loginFile = await access(claudeLogin).then(() => true, () => false);
                const hasTokenLogin = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"].some((k) => (deps.env[k] ?? "") !== "");
                if (!loginFile && !hasTokenLogin) {
                    throw new Error(`no Claude login for the container: ${claudeLogin} is missing and neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set`);
                }
                // The TAI install is mounted whole, and in a person's own checkout it holds their `.env`: each such file is covered by an empty one.
                const envMasks = (await readdir(deps.taiHome).catch(() => [] as string[])).filter((n) => n.startsWith(".env") && n !== ".env.example");
                const name = `tai-review-${randomBytes(4).toString("hex")}`;
                const spec: PodmanRunSpec = {
                    image: imageName,
                    name,
                    rootLabel,
                    envFile,
                    workdir: WORKDIR,
                    home: CONTAINER_HOME,
                    user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
                    env: { HOME: CONTAINER_HOME, TAI_ROOT: `${WORKDIR}/.tai`, ...GIT_TOKEN_ENV },
                    mounts: [
                        { host: tree, container: WORKDIR, readOnly: false },
                        { host: input.findingsDir, container: input.findingsDir, readOnly: false },
                        { host: deps.taiHome, container: deps.taiHome, readOnly: true },
                        ...envMasks.map((n) => ({ host: "/dev/null", container: path.join(deps.taiHome, n), readOnly: true })),
                        ...(loginFile ? [{ host: claudeLogin, container: `${CONTAINER_HOME}/.claude/.credentials.json`, readOnly: true }] : []),
                    ],
                };
                const head = buildPodmanRunArgs(spec);
                const hostEnv: Record<string, string> = {};
                for (const key of ["PATH", "HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
                    const v = deps.env[key];
                    if (v !== undefined) hostEnv[key] = v;
                }
                return {
                    // The findings folder is outside the tree, so Claude is told it may write there (its permission mode stops at the working directory).
                    launch: { bin: "podman", args: (claudeArgs) => [...head, "claude", "--add-dir", input.findingsDir, ...claudeArgs], env: hostEnv, stop: () => removeNow(name) },
                    cleanup,
                };
            } catch (err) {
                await cleanup();
                throw err;
            }
        },
    };
}
