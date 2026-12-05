// The app's own sign-in to GitHub, which the code feature's pull requests and git's pushes to GitHub run on. The
// token is this pack's own secret (`services.secrets.own`): another pack cannot read it, and it is in no setting,
// no state snapshot, and no log. Which account it signs in as is kept beside it, so showing it asks GitHub nothing.
import { given } from '@apackdev/state';
import type { GitHubAsks } from '../contract.ts';
import { services } from '#generated/services.ts';
import { state } from '#generated/state.ts';
import type { NormalizeAsks } from '@apackdev/sdk/events';
import { createLogger } from '@apackdev/sdk/logger';
import { GitHubSignInError, type GitHubAccount } from '../services/github.ts';
import { createGitHubApi, GitHubApiError, sameRepo, type GitHubApi, type GitHubRepo } from '../services/github-api.ts';
import { gitHubRepoOf } from '../services/ssh-host.ts';
import type { AppGitRepository } from '../services/app-git-repository.ts';
import { agentChildEnvironment } from '../services/shell-environment.ts';
import { resolveGitPath } from '../utils/resolve-cli.ts';
import { execFileWhileWorking } from '@apackdev/sdk/progress';

const logger = createLogger('github');

/** The name the token is kept under, among this pack's own secrets */
const SECRET = 'github';

/** The username git sends the app's GitHub token as. GitHub takes any with a token; this one says whose it is */
export const GITHUB_TOKEN_USERNAME = 'x-access-token';

/** Maximum number of fork-parent resolutions kept per `codeSystem` instance (LRU). */
export const MAX_PARENT_CACHE_ENTRIES = 64;

/**
 * Has git's own credential helpers forget the token, so it signs nothing in once the app has signed out. Git hands
 * a sign-in that worked to every helper the user has to keep, so a keychain may hold the app's token after a push;
 * `git credential reject`, run in `environment`, asks each helper that environment's git names to erase it. A git
 * that cannot be run leaves it there, which is said in the log; the promise settles once git has finished either way
 */
export function forgetInGit(token: string, web: string, environment: NodeJS.ProcessEnv): Promise<void> {
  const { protocol, host } = new URL(web);
  const run = execFileWhileWorking(resolveGitPath(), ['credential', 'reject'], { env: environment });
  run.child.stdin?.end(`protocol=${protocol.replace(':', '')}\nhost=${host}\nusername=${GITHUB_TOKEN_USERNAME}\npassword=${token}\n\n`);
  return run.then(() => undefined, (error: unknown) => logger.warn('Git could not be asked to forget the GitHub sign-in', { error: error instanceof Error ? error.message : String(error) }));
}

/** What is kept: the token, the scopes GitHub granted with it, and whose it is */
export interface StoredSignIn {
  token: string;
  scopes: string[];
  account: GitHubAccount;
}

export type Event =
  | { type: 'github.SIGN_OUT' }
  | { type: 'SECRETS_CHANGED' };

/**
 * Per-instance non-serializable runtime holding the cached GitHub sign-in (so raw OAuth tokens never enter state
 * snapshots) and the bounded LRU fork-parent cache. Created when `codeSystem` starts and destroyed when it exits.
 */
interface GitHubRuntime {
  heldSignIn: { signIn: StoredSignIn | null } | undefined;
  parents: Map<string, Promise<GitHubRepo | null>>;
}

let nextGitHubRuntimeId = 0;
const githubRuntimes = new Map<string, GitHubRuntime>();

/** Creates an isolated GitHub runtime owned by one `codeSystem` instance. */
export function createGitHubRuntime(): string {
  const id = `github-rt-${++nextGitHubRuntimeId}`;
  githubRuntimes.set(id, { heldSignIn: undefined, parents: new Map() });
  return id;
}

/** Releases a `codeSystem` instance's GitHub runtime (sign-in cache and fork-parent cache). */
export function destroyGitHubRuntime(runtimeId: string | null | undefined): void {
  if (!runtimeId) return;
  const rt = githubRuntimes.get(runtimeId);
  if (rt) {
    rt.heldSignIn = undefined;
    rt.parents.clear();
    githubRuntimes.delete(runtimeId);
  }
}

/** Clears cached sign-in and fork-parent entries for one runtime (e.g. on `SECRETS_CHANGED`). */
function clearGitHubRuntime(runtimeId: string | null | undefined): void {
  if (!runtimeId) return;
  const rt = githubRuntimes.get(runtimeId);
  if (rt) {
    rt.heldSignIn = undefined;
    rt.parents.clear();
  }
}

/** Reads the GitHub sign-in directly from `services.secrets.own` without caching. */
function readStoredSignInDirect(): StoredSignIn | null {
  try {
    const stored = services.secrets.own.get(SECRET);
    return stored === undefined ? null : JSON.parse(stored) as StoredSignIn;
  } catch (error) {
    logger.warn('The GitHub sign-in could not be read; sign in again', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * The sign-in this pack holds, or `null`. When given a `runtimeId` owned by a running `codeSystem`, the result is
 * cached per instance so git runs do not re-read/decrypt secrets until `SECRETS_CHANGED`, `SIGN_IN`, or `SIGN_OUT`.
 * Callers outside a `codeSystem` instance (standalone CLI actions, direct tests) read directly with no module cache.
 */
export function storedSignIn(runtimeId?: string | null): StoredSignIn | null {
  if (typeof runtimeId === 'string') {
    const rt = githubRuntimes.get(runtimeId);
    // The owning codeSystem has already stopped; do not read secrets on behalf of a torn-down instance.
    if (!rt) return null;
    if (rt.heldSignIn) return rt.heldSignIn.signIn;
    const signIn = readStoredSignInDirect();
    rt.heldSignIn = { signIn };
    return signIn;
  }
  return readStoredSignInDirect();
}

/**
 * A checkout's pull requests on GitHub: the API for the repository they are on, and the remotes every fetch and
 * delete of the ask uses
 */
export interface GitHubOfCheckout {
  /** On the repository the remote names, or on its parent where that is a fork (`github.head` is the fork) */
  github: GitHubApi;
  /** The remote's name, as git names it: the one the current branch follows, else `origin`, else the only one */
  remote: string;
  /**
   * The remote that names `github.repo`, which a pull request's ref and its base are fetched from: `remote` itself,
   * or for a fork the remote naming its parent (`upstream`, as a rule). Absent for a fork with no such remote
   */
  baseRemote?: string;
}

/**
 * The repository each fork is of, by `owner/name` as GitHub reads it (without regard to case), cached with bounded
 * LRU eviction inside the owning `codeSystem` runtime. `null` for a repository that is no fork; a failed ask is
 * evicted immediately. Callers without a runtime query directly with no module cache.
 */
function parentOf(api: GitHubApi, runtimeId?: string | null): Promise<GitHubRepo | null> {
  const rt = runtimeId ? githubRuntimes.get(runtimeId) : undefined;
  if (!rt) return api.readParent();
  const key = `${api.repo.owner}/${api.repo.name}`.toLowerCase();
  const known = rt.parents.get(key);
  if (known) {
    // Refresh LRU recency
    rt.parents.delete(key);
    rt.parents.set(key, known);
    return known;
  }
  if (rt.parents.size >= MAX_PARENT_CACHE_ENTRIES) {
    const oldest = rt.parents.keys().next().value;
    if (oldest !== undefined) rt.parents.delete(oldest);
  }
  const asked = api.readParent();
  rt.parents.set(key, asked);
  asked.catch(() => {
    if (rt.parents.get(key) === asked) rt.parents.delete(key);
  });
  return asked;
}

/**
 * GitHub's API for the pull requests of the repository the checkout's remote names (`readRemote`), with this
 * pack's sign-in, and the remotes to fetch from. Where that repository is a fork they are its parent's: listed,
 * opened and created there, from the fork's branches. Refuses, saying which, a checkout whose remote is not on
 * GitHub and an app that is not signed in
 */
export async function gitHubOf(repository: AppGitRepository, runtimeId?: string | null): Promise<GitHubOfCheckout> {
  const web = services.github.endpoints.web;
  const remote = await repository.readRemote();
  const head = remote ? await gitHubRepoOf(remote.url, web) : undefined;
  if (!remote || !head) throw new GitHubApiError('not-github', 'This repository has no remote on github.com.');
  const parent = await parentOf(signedIn(head, head, runtimeId), runtimeId);
  if (!parent) return { github: signedIn(head, head, runtimeId), remote: remote.name, baseRemote: remote.name };
  const remotes = await repository.readRemotes();
  const named = await Promise.all(remotes.map(async other => sameRepo(await gitHubRepoOf(other.url, web), parent) ? other.name : undefined));
  const baseRemote = named.find(name => name !== undefined);
  return { github: signedIn(parent, head, runtimeId), remote: remote.name, ...(baseRemote && { baseRemote }) };
}

/** GitHub's API for the pull requests of a checkout (`gitHubOf`), or of `named` where the caller names a repository */
export async function gitHubApiFor(repository: AppGitRepository, named?: GitHubRepo, runtimeId?: string | null): Promise<GitHubApi> {
  return named ? signedIn(named, named, runtimeId) : (await gitHubOf(repository, runtimeId)).github;
}

function signedIn(repo: GitHubRepo, head: GitHubRepo = repo, runtimeId?: string | null): GitHubApi {
  const signIn = storedSignIn(runtimeId);
  if (!signIn) throw new GitHubApiError('signed-out', 'Sign in to GitHub in Settings → Code to work with pull requests.');
  return createGitHubApi({ endpoints: services.github.endpoints, token: signIn.token, repo, head });
}

/** Why a sign-in ended without an account, as GitHub's sign-in service says it */
const signInFailureOf = (error: unknown): GitHubSignInError =>
  error instanceof GitHubSignInError ? error : new GitHubSignInError('failed', error instanceof Error ? error.message : String(error));

export const githubSystem = state<
  { data: { githubRuntime: string | null } },
  Event,
  NormalizeAsks<GitHubAsks>
>()({
  data: {
    githubRuntime: given,
  },
  on: {
    SECRETS_CHANGED: (_event, { data }) => {
      clearGitHubRuntime(data.githubRuntime);
    },
    'github.SIGN_OUT': (_event, { data, broadcast }) => {
      const current = storedSignIn(data.githubRuntime);
      services.secrets.own.delete(SECRET);
      const rt = data.githubRuntime ? githubRuntimes.get(data.githubRuntime) : undefined;
      if (rt) {
        rt.heldSignIn = { signIn: null };
        rt.parents.clear();
      }
      if (current) void forgetInGit(current.token, services.github.endpoints.web, agentChildEnvironment(process.env));
      broadcast('code', { type: 'github.ACCOUNT_CHANGED', account: null });
    },
  },
  answers: {
    'github.GET_ACCOUNT': (_args, { data }) => storedSignIn(data.githubRuntime)?.account ?? null,

    /**
     * Signs in: tells whoever asked the code to type at GitHub, waits for them to approve it there, and answers with
     * the account, which is news for every window too (`github.ACCOUNT_CHANGED`). `signal` aborts when the asker stops
     * waiting — a cancel, or their window going — which ends the sign-in and keeps nothing
     */
    'github.SIGN_IN': async (_args, { data, signal, progress, refuse, broadcast }) => {
      try {
        const code = await services.github.fetchDeviceCode(signal);
        progress({ userCode: code.userCode, verificationUri: code.verificationUri, expiresAt: code.expiresAt });
        const { token, scopes } = await services.github.pollForToken(code, signal);
        const account = await services.github.fetchAccount(token, signal);
        const signIn: StoredSignIn = { token, scopes, account };
        services.secrets.own.set(SECRET, JSON.stringify(signIn));
        const rt = data.githubRuntime ? githubRuntimes.get(data.githubRuntime) : undefined;
        if (rt) {
          rt.heldSignIn = { signIn };
          rt.parents.clear();
        }
        logger.info(`Signed in to GitHub as ${account.login}`);
        broadcast('code', { type: 'github.ACCOUNT_CHANGED', account });
        return account;
      } catch (error) {
        const why = signInFailureOf(error);
        if (why.reason !== 'cancelled') logger.warn(`Signing in to GitHub failed: ${why.message}`);
        throw why.reason === 'failed' ? new Error(why.message) : refuse(why.reason, why.message);
      }
    },
  },
});
