import { featureSettings } from '#generated/settings.ts';
/**
 * Directory State Management:
 *
 * State:
 * - baseDirectory: Root workspace directory (project root)
 * - openedDirectory: Folder the user opened (what the repository picker lists)
 * - Parent broadcasts directory changes to all children
 *
 * Persistence (saved to settings):
 * - baseDirectory: Current base directory (tracked automatically on navigation)
 * - defaultBaseDirectory: User's explicit preferred default (set via settings UI)
 *
 * Priority on startup:
 *   defaultBaseDirectory > baseDirectory > first workspace project > null
 */
import type { Contract } from './contract.ts';
import type { AppSettings } from '@apackdev/sdk/types';
import { services } from '#generated/services.ts';
import { state, type PackNet } from '#generated/state.ts';
import type {
  ContractAsks,
  IncomingOnlyEventsOf,
  NormalizeAsks,
} from '@apackdev/sdk/events';
import type { HostLifecycleEvents, StateMatchesContract } from '@apackdev/sdk/framework';
import { answered, given, state as standaloneState, type Answered, type AskScope, type Outcome, type Read } from '@apackdev/state';
import { clearCliPathCache, isCliName, testCli, type CliName } from './utils/resolve-cli.ts';
import { createLogger, setDebugEnabled } from '@apackdev/sdk/logger';
import {
  AppGitRepository,
  GIT_COMMAND_LOG,
  openGitRepository,
  openGitWatcher,
  registerRepository,
  registerWatcher,
  releaseRepository,
  repositoryOf,
  watcherOf,
} from './services/app-git-repository.ts';
import { gitWatcherState, type GitWatcherReport } from './git-watcher-actor.ts';

// The child systems, whose events and asks the contract declares
import { explorerSystem } from './features/explorer.ts';
import { searchSystem } from './features/search.ts';
import { commitSystem, type CommitReport } from './features/commit.ts';
import { pullRequestSystem, type PullRequestReport } from './features/pull-request.ts';
import { createGitHubRuntime, destroyGitHubRuntime, githubSystem, storedSignIn } from './features/github.ts';
import { terminalSystem } from './features/terminal.ts';
import { actionsSystem } from './features/actions.ts';
import { promptsSystem } from './features/prompts.ts';
import type { CodeSettings, CodeSystemContext, RepositoryHandle } from './types.ts';

const cliLogger = createLogger('code');

/**
 * Resolves the initial base directory on system startup.
 * Priority chain: defaultBaseDirectory > baseDirectory > first workspace project > null
 */
function resolveInitialDirectory(codeSettings: CodeSettings | undefined, projects: any[]): string | null {
  // User's explicit default takes priority
  if (codeSettings?.defaultBaseDirectory) {
    return codeSettings.defaultBaseDirectory;
  }

  // Fall back to last directory they were in
  if (codeSettings?.baseDirectory) {
    return codeSettings.baseDirectory;
  }

  // Fall back to first project directory
  const firstProjectDir = projects[0]?.directories?.[0];
  if (firstProjectDir) {
    return firstProjectDir;
  }

  // No directory available
  return null;
}

/** Owns the active `RepositoryHandle` so repo switches and `codeSystem` exit always close and unregister it. */
const repositoryOwnerState = standaloneState<
  {
    data: { initial: RepositoryHandle | null };
    states: {
      empty: {};
      holding: { data: { active: RepositoryHandle } };
    };
  },
  { type: 'HOLD'; repository: RepositoryHandle | null }
>()({
  data: { initial: given },
  initial: 'empty',
  run: ({ data }) => (data.initial ? { at: 'holding', data: { active: data.initial } } : undefined),
  on: {
    HOLD: ({ repository }, { snapshot }) => {
      if (snapshot.at === 'holding' && repository === snapshot.data.active) return;
      if (snapshot.at === 'empty' && !repository) return;
      return repository
        ? { at: 'holding', data: { active: repository } }
        : { at: 'empty' };
    },
  },
  states: {
    empty: {},
    holding: {
      data: { active: given },
      setup: ({ data }) => {
        const handle = data.active;
        return () => {
          void releaseRepository(handle).catch((error: unknown) =>
            cliLogger.warn('The repository left behind could not be closed', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        };
      },
    },
  },
});

type CodeStarts = {
  repositoryOwner: typeof repositoryOwnerState;
  gitWatcher: typeof gitWatcherState;
  explorer: typeof explorerSystem;
  search: typeof searchSystem;
  commit: typeof commitSystem;
  pr: typeof pullRequestSystem;
  terminal: typeof terminalSystem;
  github: typeof githubSystem;
  codeActions: typeof actionsSystem;
  codePrompts: typeof promptsSystem;
};

type TestCliCallInput = {
  readonly provider: CliName;
  readonly configuredPath?: string;
};

type CodeShape = {
  data: CodeSystemContext;
  states: {
    booting: {};
    ready: {
      starts: CodeStarts;
      calls: { testCli: { readonly each: TestCliCallInput } };
    };
  };
};

type CodeEvent =
  | IncomingOnlyEventsOf<Contract>
  | Extract<HostLifecycleEvents, { type: 'FEATURE_SETTINGS_UPDATED' }>
  | GitWatcherReport
  | CommitReport
  | PullRequestReport;

type CodeNormalizedAsks = NormalizeAsks<ContractAsks<Contract>>;
type DirectCodeAskName = 'GET_CODE_START' | 'commit.LIST_REPOSITORIES' | 'commit.WORKTREE_SWITCH';
type DelegatedCodeAsks = Omit<CodeNormalizedAsks, DirectCodeAskName>;
type DelegatedAskName = keyof DelegatedCodeAsks & string;

const ASK_ENDS = new Set<string>(['failed', 'abandoned', 'unavailable', 'disconnected']);

function unwrapChildOutcome<T>(
  outcome: Outcome<T, { readonly kind: string; readonly message: string; readonly [key: string]: unknown }>,
  refuse: (...args: any[]) => Error,
): T {
  if (outcome.ok) return outcome.value;
  const { kind, message, ...details } = outcome.failure;
  if (ASK_ENDS.has(kind)) throw new Error(message);
  throw Object.keys(details).length > 0 ? refuse(kind, message, details) : refuse(kind, message);
}

type DelegatedAskHandlers = {
  [K in DelegatedAskName]: (
    args: DelegatedCodeAsks[K]['args'],
    scope: AskScope<CodeShape, 'ready', CodeEvent, PackNet, DelegatedCodeAsks[K]>,
  ) => Promise<Answered<Read<DelegatedCodeAsks[K]['answer']>, { data: () => void }>>;
};

/**
 * Statically analyzable routing table for every `code` ask delegated to a started child system,
 * preserving progress streaming, cancellation (`signal`), and typed refusal kinds/payloads.
 */
const DELEGATED_CHILD_ASKS: DelegatedAskHandlers = {
  'explorer.LIST_FILES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.LIST_FILES', args), refuse), { data: () => {} }),
  'explorer.READ_FILE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.READ_FILE', args), refuse), { data: () => {} }),
  'explorer.WRITE_FILE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.WRITE_FILE', args), refuse), { data: () => {} }),
  'explorer.DELETE_FILE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.DELETE_FILE', args), refuse), { data: () => {} }),
  'explorer.RENAME_FILE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.RENAME_FILE', args), refuse), { data: () => {} }),
  'explorer.CREATE_DIRECTORY': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.CREATE_DIRECTORY', args), refuse), { data: () => {} }),
  'explorer.QUICK_OPEN_SEARCH': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.QUICK_OPEN_SEARCH', args), refuse), { data: () => {} }),
  'explorer.MOVE_FILES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.MOVE_FILES', args), refuse), { data: () => {} }),
  'explorer.COPY_FILES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('explorer'), 'explorer.COPY_FILES', args), refuse), { data: () => {} }),
  'search.SEARCH_FILES': async (args, { ask, child, progress, refuse }) => answered(unwrapChildOutcome(await ask(child('search'), 'search.SEARCH_FILES', args, (updates) => { for (const u of updates) progress(u); }), refuse), { data: () => {} }),
  'commit.GET_GIT_STATUS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.GET_GIT_STATUS', args), refuse), { data: () => {} }),
  'commit.GET_GIT_DIFF': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.GET_GIT_DIFF', args), refuse), { data: () => {} }),
  'commit.STAGE_FILES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.STAGE_FILES', args), refuse), { data: () => {} }),
  'commit.UNSTAGE_FILES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.UNSTAGE_FILES', args), refuse), { data: () => {} }),
  'commit.COMMIT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.COMMIT', args), refuse), { data: () => {} }),
  'commit.REVERT_FILE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.REVERT_FILE', args), refuse), { data: () => {} }),
  'commit.REVERT_FILES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.REVERT_FILES', args), refuse), { data: () => {} }),
  'commit.PREVIEW_DISCARD': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.PREVIEW_DISCARD', args), refuse), { data: () => {} }),
  'commit.RESTORE_DISCARDED': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.RESTORE_DISCARDED', args), refuse), { data: () => {} }),
  'commit.TRUST_REPOSITORY': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.TRUST_REPOSITORY', args), refuse), { data: () => {} }),
  'commit.TRUST_OWNERSHIP': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.TRUST_OWNERSHIP', args), refuse), { data: () => {} }),
  'commit.GET_ALL_BRANCHES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.GET_ALL_BRANCHES', args), refuse), { data: () => {} }),
  'commit.CHECKOUT_BRANCH': async (args, { ask, child, progress, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.CHECKOUT_BRANCH', args, (updates) => { for (const u of updates) progress(u); }), refuse), { data: () => {} }),
  'commit.CREATE_BRANCH': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.CREATE_BRANCH', args), refuse), { data: () => {} }),
  'commit.PUBLISH_BRANCH': async (args, { ask, child, progress, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.PUBLISH_BRANCH', args, (updates) => { for (const u of updates) progress(u); }), refuse), { data: () => {} }),
  'commit.PULL_BRANCH': async (args, { ask, child, progress, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.PULL_BRANCH', args, (updates) => { for (const u of updates) progress(u); }), refuse), { data: () => {} }),
  'commit.GENERATE_MESSAGE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.GENERATE_MESSAGE', args), refuse), { data: () => {} }),
  'commit.STASH_PUSH': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.STASH_PUSH', args), refuse), { data: () => {} }),
  'commit.CREATE_TAG': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.CREATE_TAG', args), refuse), { data: () => {} }),
  'commit.DELETE_TAG': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.DELETE_TAG', args), refuse), { data: () => {} }),
  'commit.PUSH_TAG': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.PUSH_TAG', args), refuse), { data: () => {} }),
  'commit.RENAME_BRANCH': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.RENAME_BRANCH', args), refuse), { data: () => {} }),
  'commit.SPEED_UP_STATUS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.SPEED_UP_STATUS', args), refuse), { data: () => {} }),
  'commit.STASH_LIST': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.STASH_LIST', args), refuse), { data: () => {} }),
  'commit.STASH_APPLY': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.STASH_APPLY', args), refuse), { data: () => {} }),
  'commit.STASH_POP': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.STASH_POP', args), refuse), { data: () => {} }),
  'commit.STASH_DROP': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.STASH_DROP', args), refuse), { data: () => {} }),
  'commit.STASH_CLEAR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.STASH_CLEAR', args), refuse), { data: () => {} }),
  'commit.GET_STASH_CHANGES': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.GET_STASH_CHANGES', args), refuse), { data: () => {} }),
  'commit.GET_BLAME': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.GET_BLAME', args), refuse), { data: () => {} }),
  'commit.UPDATE_SUBMODULE': async (args, { ask, child, progress, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.UPDATE_SUBMODULE', args, (updates) => { for (const u of updates) progress(u); }), refuse), { data: () => {} }),
  'commit.UNDO_LAST': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.UNDO_LAST', args), refuse), { data: () => {} }),
  'commit.WORKTREE_LIST': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.WORKTREE_LIST', args), refuse), { data: () => {} }),
  'commit.WORKTREE_ADD': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.WORKTREE_ADD', args), refuse), { data: () => {} }),
  'commit.WORKTREE_REMOVE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.WORKTREE_REMOVE', args), refuse), { data: () => {} }),
  'commit.RESOLVE_CONFLICT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.RESOLVE_CONFLICT', args), refuse), { data: () => {} }),
  'commit.MARK_RESOLVED': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.MARK_RESOLVED', args), refuse), { data: () => {} }),
  'commit.RESOLVE_ALL_CONFLICTS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.RESOLVE_ALL_CONFLICTS', args), refuse), { data: () => {} }),
  'commit.MOVE_OPERATION': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.MOVE_OPERATION', args), refuse), { data: () => {} }),
  'commit.START_OPERATION': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.START_OPERATION', args), refuse), { data: () => {} }),
  'commit.AMEND': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.AMEND', args), refuse), { data: () => {} }),
  'commit.GET_COMMIT_MESSAGE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.GET_COMMIT_MESSAGE', args), refuse), { data: () => {} }),
  'commit.READ_TRAILERS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.READ_TRAILERS', args), refuse), { data: () => {} }),
  'commit.REMOVE_TRAILER': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.REMOVE_TRAILER', args), refuse), { data: () => {} }),
  'commit.REWRITE_COMMIT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.REWRITE_COMMIT', args), refuse), { data: () => {} }),
  'commit.PREVIEW_MERGE': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.PREVIEW_MERGE', args), refuse), { data: () => {} }),
  'commit.LIST_UNTRACKED': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.LIST_UNTRACKED', args), refuse), { data: () => {} }),
  'commit.APPLY_HUNK': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.APPLY_HUNK', args), refuse), { data: () => {} }),
  'commit.SET_UP_SIGN_IN': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.SET_UP_SIGN_IN', args), refuse), { data: () => {} }),
  'commit.LOG_LIST': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.LOG_LIST', args), refuse), { data: () => {} }),
  'commit.REVERT_COMMIT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.REVERT_COMMIT', args), refuse), { data: () => {} }),
  'commit.RESET_TO_COMMIT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('commit'), 'commit.RESET_TO_COMMIT', args), refuse), { data: () => {} }),
  'pr.GET_BRANCH_DIFF': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.GET_BRANCH_DIFF', args), refuse), { data: () => {} }),
  'pr.GET_BRANCH_FILE_DIFF': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.GET_BRANCH_FILE_DIFF', args), refuse), { data: () => {} }),
  'pr.LIST_PRS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.LIST_PRS', args), refuse), { data: () => {} }),
  'pr.CHECKOUT_PR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.CHECKOUT_PR', args), refuse), { data: () => {} }),
  'pr.SELECT_PR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.SELECT_PR', args), refuse), { data: () => {} }),
  'pr.CREATE_PR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.CREATE_PR', args), refuse), { data: () => {} }),
  'pr.MERGE_PR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.MERGE_PR', args), refuse), { data: () => {} }),
  'pr.CLOSE_PR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.CLOSE_PR', args), refuse), { data: () => {} }),
  'pr.TOGGLE_DRAFT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.TOGGLE_DRAFT', args), refuse), { data: () => {} }),
  'pr.CHECK_BRANCH_PR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.CHECK_BRANCH_PR', args), refuse), { data: () => {} }),
  'pr.CHECK_GITHUB_ACCESS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.CHECK_GITHUB_ACCESS', args), refuse), { data: () => {} }),
  'pr.GET_PR_AUTOFILL': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.GET_PR_AUTOFILL', args), refuse), { data: () => {} }),
  'pr.GET_SMART_BASE_BRANCH': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.GET_SMART_BASE_BRANCH', args), refuse), { data: () => {} }),
  'pr.DELETE_BRANCH': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.DELETE_BRANCH', args), refuse), { data: () => {} }),
  'pr.UPDATE_PR': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.UPDATE_PR', args), refuse), { data: () => {} }),
  'pr.CREATE_COMMENT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.CREATE_COMMENT', args), refuse), { data: () => {} }),
  'pr.EDIT_COMMENT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.EDIT_COMMENT', args), refuse), { data: () => {} }),
  'pr.DELETE_COMMENT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.DELETE_COMMENT', args), refuse), { data: () => {} }),
  'pr.GET_COMMENTS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.GET_COMMENTS', args), refuse), { data: () => {} }),
  'pr.GET_REVIEW_THREADS': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.GET_REVIEW_THREADS', args), refuse), { data: () => {} }),
  'pr.REPLY_TO_THREAD': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.REPLY_TO_THREAD', args), refuse), { data: () => {} }),
  'pr.RESOLVE_THREAD': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.RESOLVE_THREAD', args), refuse), { data: () => {} }),
  'pr.UNRESOLVE_THREAD': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.UNRESOLVE_THREAD', args), refuse), { data: () => {} }),
  'pr.EDIT_REVIEW_COMMENT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.EDIT_REVIEW_COMMENT', args), refuse), { data: () => {} }),
  'pr.DELETE_REVIEW_COMMENT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('pr'), 'pr.DELETE_REVIEW_COMMENT', args), refuse), { data: () => {} }),
  'terminal.CREATE_TERMINAL': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.CREATE_TERMINAL', args), refuse), { data: () => {} }),
  'terminal.CLOSE_TERMINAL': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.CLOSE_TERMINAL', args), refuse), { data: () => {} }),
  'terminal.RESTART_TERMINAL': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.RESTART_TERMINAL', args), refuse), { data: () => {} }),
  'terminal.RESIZE_TERMINAL': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.RESIZE_TERMINAL', args), refuse), { data: () => {} }),
  'terminal.RENAME_TERMINAL': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.RENAME_TERMINAL', args), refuse), { data: () => {} }),
  'terminal.REFRESH_LIST': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.REFRESH_LIST', args), refuse), { data: () => {} }),
  'terminal.OPEN_TERMINAL_TAB': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.OPEN_TERMINAL_TAB', args), refuse), { data: () => {} }),
  'terminal.KEEP_TERMINAL': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.KEEP_TERMINAL', args), refuse), { data: () => {} }),
  'terminal.REWIND': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.REWIND', args), refuse), { data: () => {} }),
  'terminal.REWIND_SEEK': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('terminal'), 'terminal.REWIND_SEEK', args), refuse), { data: () => {} }),
  'codeActions.OPEN_ACTION': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('codeActions'), 'codeActions.OPEN_ACTION', args), refuse), { data: () => {} }),
  'codeActions.SAVE_ACTION': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('codeActions'), 'codeActions.SAVE_ACTION', args), refuse), { data: () => {} }),
  'codePrompts.OPEN_PROMPT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('codePrompts'), 'codePrompts.OPEN_PROMPT', args), refuse), { data: () => {} }),
  'codePrompts.SAVE_PROMPT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('codePrompts'), 'codePrompts.SAVE_PROMPT', args), refuse), { data: () => {} }),
  'github.GET_ACCOUNT': async (args, { ask, child, refuse }) => answered(unwrapChildOutcome(await ask(child('github'), 'github.GET_ACCOUNT', args), refuse), { data: () => {} }),
  'github.SIGN_IN': async (args, { ask, child, progress, refuse }) => answered(unwrapChildOutcome(await ask(child('github'), 'github.SIGN_IN', args, (updates) => { for (const u of updates) progress(u); }), refuse), { data: () => {} }),
};

export const codeSystem = state<CodeShape, CodeEvent, CodeNormalizedAsks>()({
  data: {
    baseDirectory: null,
    defaultBaseDirectory: null,
    openedDirectory: null,
    gitRepository: null,
    gitWatcher: null,
    githubRuntime: null,
  },
  initial: 'booting',
  states: {
    booting: {
      run: () => {
        const githubRuntime = createGitHubRuntime();
        try {
          const codeSettings = featureSettings.forFeature('code').get();
          const projects = services.settings.get<AppSettings>({ kind: 'app' }).projects;

          // Resolve initial directory using priority chain
          const baseDir = resolveInitialDirectory(codeSettings, projects);

          // Off unless the setting asks for it, whatever the build: a status runs for most file events
          setDebugEnabled(GIT_COMMAND_LOG, codeSettings?.logGitCommands === true);

          const gitRepo = baseDir
            ? openGitRepository(baseDir, { readGitHubToken: () => storedSignIn(githubRuntime)?.token })
            : null;
          let gitRepository: RepositoryHandle | null = null;
          try {
            if (gitRepo) {
              gitRepo.setFetchConfig(codeSettings?.autoFetchRemote ?? false, codeSettings?.autoFetchIntervalSeconds ?? 180);
              gitRepository = registerRepository(gitRepo);
            }

            return {
              at: 'ready',
              data: {
                baseDirectory: baseDir,
                defaultBaseDirectory: codeSettings?.defaultBaseDirectory ?? null,
                openedDirectory: baseDir,
                gitRepository,
                gitWatcher: baseDir ? registerWatcher(openGitWatcher(baseDir)) : null,
                githubRuntime,
              },
            };
          } catch (error) {
            if (gitRepository) void releaseRepository(gitRepository);
            else if (gitRepo) void gitRepo.close();
            throw error;
          }
        } catch (error) {
          destroyGitHubRuntime(githubRuntime);
          throw error;
        }
      },
    },
    ready: {
      setup: ({ data }) => () => {
        destroyGitHubRuntime(data.githubRuntime);
      },
      starts: (start) => ({
        repositoryOwner: start(repositoryOwnerState, {
          given: (data) => ({ initial: data.gitRepository }),
        }),
        gitWatcher: start(gitWatcherState, {
          given: (data) => ({
            selection: {
              watcher: data.gitWatcher,
              repository: data.gitRepository,
            },
          }),
        }),
        explorer: start(explorerSystem, { given: (data) => ({ baseDirectory: data.baseDirectory }) }),
        search: start(searchSystem, { given: (data) => ({ baseDirectory: data.baseDirectory }) }),
        commit: start(commitSystem, {
          given: (data) => ({
            baseDirectory: data.baseDirectory,
            gitRepository: data.gitRepository,
            githubRuntime: data.githubRuntime,
          }),
        }),
        pr: start(pullRequestSystem, {
          given: (data) => ({
            gitRepository: data.gitRepository,
            githubRuntime: data.githubRuntime,
          }),
        }),
        terminal: start(terminalSystem, { given: (data) => ({ baseDirectory: data.baseDirectory }) }),
        github: start(githubSystem, { given: (data) => ({ githubRuntime: data.githubRuntime }) }),
        codeActions: actionsSystem,
        codePrompts: promptsSystem,
      }),
      calls: ({ each }) => ({
        testCli: each({
          whenPending: 'restart',
          args: (_key, input) => input,
          work: ({ provider, configuredPath }) => testCli(provider, configuredPath),
          done: (outcome, { input, broadcast }) => {
            if (outcome.ok) {
              if (outcome.value.success) {
                featureSettings.forFeature('code').set({ path: ['cliPaths', input.provider], value: outcome.value.resolvedPath });
              } else {
                cliLogger.error(`CLI test failed for "${input.provider}"`, { error: outcome.value.error });
              }
              broadcast('host/settings', { type: 'CLI_TEST_RESULT', provider: input.provider, ...outcome.value });
              return;
            }
            cliLogger.error(`CLI test failed for "${input.provider}"`, { error: outcome.failure.message });
            broadcast('host/settings', {
              type: 'CLI_TEST_RESULT',
              provider: input.provider,
              success: false,
              error: outcome.failure.message,
            });
          },
        }),
      }),
      on: {
        TEST_CLI_PROVIDER: ({ provider }, { call, broadcast }) => {
          if (!isCliName(provider)) {
            broadcast('host/settings', {
              type: 'CLI_TEST_RESULT',
              provider,
              success: false,
              error: `Unknown CLI provider: ${provider}`,
            });
            return;
          }
          const configuredPath = featureSettings.forFeature('code').get().cliPaths[provider];
          call('testCli', provider, { provider, configuredPath });
        },

        /**
         * Something may have changed on disk that no file event reported. The watches are brought in line with the
         * checkout first — it may have become a repository, or a watch may have failed — and then git and the open
         * files say what, if anything, differs.
         */
        CHECK_FOR_EXTERNAL_CHANGES: (event, { data, tell, child }) => {
          const byWindow = 'by' in event && event.by === 'window';
          tell(child('explorer'), { type: 'explorer.CHECK_OPEN_FILES' });
          const checkRepository = () => {
            tell(child('commit'), { type: 'commit.REPOSITORY_MAY_HAVE_CHANGED', reconcile: true, byWindow });
          };
          const watcher = watcherOf(data.gitWatcher);
          if (watcher) void watcher.check().then(checkRepository, checkRepository);
          else checkRepository();
        },

        FEATURE_SETTINGS_UPDATED: (event, { data, raise, tell, child }) => {
          const settings = event.settings as CodeSettings;

          // The resolved paths are cached, so a change to this feature's settings is where the cache is dropped
          clearCliPathCache();

          // A live terminal keeps the cursor it was given until it is told the setting changed
          tell(child('terminal'), { type: 'terminal.APPLY_CURSOR_DEFAULTS', settings });

          // A new default moves the explorer there at once; the same default arriving again leaves the user's browsing alone
          if (
            settings.defaultBaseDirectory &&
            settings.defaultBaseDirectory !== data.defaultBaseDirectory &&
            settings.defaultBaseDirectory !== data.baseDirectory
          ) {
            // Apply the new default base directory; mark as non-navigation so it doesn't overwrite baseDirectory
            raise({
              type: 'SET_BASE_DIRECTORY',
              path: settings.defaultBaseDirectory,
              fromUserNavigation: false,
            });
          }

          setDebugEnabled(GIT_COMMAND_LOG, settings.logGitCommands === true);

          // Update git fetch config if repository exists
          const repository = repositoryOf(data.gitRepository);
          if (repository) {
            const suspended = repository.isAutoFetchSuspended;
            repository.setFetchConfig(settings.autoFetchRemote ?? false, settings.autoFetchIntervalSeconds ?? 180);
            // Fetching had stopped and its settings changed, which starts it over: the repository is checked, which
            // says so to the windows showing it, and fetched if a fetch is due
            if (suspended && !repository.isAutoFetchSuspended) {
              tell(child('commit'), { type: 'commit.REPOSITORY_MAY_HAVE_CHANGED', reconcile: true });
            }
          }

          return { data: { defaultBaseDirectory: settings.defaultBaseDirectory ?? null } };
        },

        SET_BASE_DIRECTORY: (event, { data, tell, child, broadcast }) => {
          if (event.fromUserNavigation !== false) {
            featureSettings.forFeature('code').set({ path: ['baseDirectory'], value: event.path });
          }
          if (event.path === data.baseDirectory) return;

          const repo = openGitRepository(event.path, {
            readGitHubToken: () => storedSignIn(data.githubRuntime)?.token,
          });
          const codeSettings = featureSettings.forFeature('code').get();
          repo.setFetchConfig(codeSettings?.autoFetchRemote ?? false, codeSettings?.autoFetchIntervalSeconds ?? 180);

          const repoHandle = registerRepository(repo);
          const watcherHandle = registerWatcher(openGitWatcher(event.path));

          // Update child systems first so they unbind the previous handle before repositoryOwner closes and unregisters it
          tell(child('explorer'), { type: 'explorer.UPDATE_BASE_DIRECTORY', path: event.path });
          tell(child('search'), { type: 'search.UPDATE_BASE_DIRECTORY', path: event.path });
          tell(child('commit'), { type: 'commit.UPDATE_BASE_DIRECTORY', path: event.path, gitRepository: repoHandle });
          tell(child('pr'), { type: 'pr.UPDATE_BASE_DIRECTORY', path: event.path, gitRepository: repoHandle });
          // Note: Updates terminal's base directory for new terminal creation.
          // Individual terminal processes track their own cwd independently.
          tell(child('terminal'), { type: 'terminal.UPDATE_BASE_DIRECTORY', path: event.path });
          tell(child('gitWatcher'), { type: 'WATCH', selection: { watcher: watcherHandle, repository: repoHandle } });
          // The repository it replaces lets go of what it holds open — its readers, a fetch under way — which on
          // Windows would hold its directory
          tell(child('repositoryOwner'), { type: 'HOLD', repository: repoHandle });

          // News for every window; each asks again for what it shows of the new directory
          broadcast('code', { type: 'BASE_DIRECTORY_CHANGED', baseDirectory: event.path });

          return {
            data: {
              baseDirectory: event.path,
              // A folder the user opened is what the picker lists; one the picker chose is a repository inside it
              openedDirectory: event.fromPicker ? data.openedDirectory : event.path,
              gitRepository: repoHandle,
              gitWatcher: watcherHandle,
            },
          };
        },

        SECRETS_CHANGED: (_event, { tell, child }) => {
          tell(child('github'), { type: 'SECRETS_CHANGED' });
        },

        SELECT_REPOSITORY: ({ path }, { raise }) => {
          raise({ type: 'SET_BASE_DIRECTORY', path, fromUserNavigation: true, fromPicker: true });
        },

        // Routed incoming events to child systems
        'explorer.CLOSE_FILE': (event, { tell, child }) => {
          tell(child('explorer'), event);
        },
        'terminal.TERMINAL_INPUT': (event, { tell, child }) => {
          tell(child('terminal'), event);
        },
        'terminal.STOPPED_FITTING': (event, { tell, child }) => {
          tell(child('terminal'), event);
        },
        'terminal.STATUS_SEEN': (event, { tell, child }) => {
          tell(child('terminal'), event);
        },
        'terminal.REWIND_CLOSE': (event, { tell, child }) => {
          tell(child('terminal'), event);
        },
        'terminal.REWIND_RESIZE': (event, { tell, child }) => {
          tell(child('terminal'), event);
        },
        'github.SIGN_OUT': (event, { tell, child }) => {
          tell(child('github'), event);
        },

        // Child reports routed between sibling children
        GIT_WATCHER_CHANGED: (_event, { tell, child }) => {
          tell(child('commit'), { type: 'commit.REPOSITORY_MAY_HAVE_CHANGED' });
        },
        GIT_STATUS_CHANGED: (_event, { tell, child }) => {
          tell(child('pr'), { type: 'pr.GIT_STATUS_CHANGED' });
        },
        COMMIT_GIT_STATUS_CHANGED: (_event, { tell, child }) => {
          tell(child('commit'), { type: 'commit.GIT_STATUS_CHANGED' });
        },
      },
      answers: {
        GET_CODE_START: (_args, { data }) => ({
          baseDirectory: data.baseDirectory,
          settings: featureSettings.forFeature('code').get(),
        }),
        /** Everything under the folder the user opened, for the picker */
        'commit.LIST_REPOSITORIES': async (_args, { data }) => {
          const folder = data.openedDirectory ?? data.baseDirectory;
          const none = { repositories: [], truncated: false, current: data.baseDirectory };
          if (!folder) return none;
          const { repositories, truncated } = await AppGitRepository.repositoriesUnder(folder).catch(() => none);
          return { repositories, truncated, current: data.baseDirectory };
        },
        'commit.WORKTREE_SWITCH': async ({ path }, { data, raise, refuse }) => {
          const repository = repositoryOf(data.gitRepository);
          if (!repository) throw refuse('git', 'No repository is open to switch worktrees in.');
          const worktrees = await repository.worktreeList();
          if (!worktrees.some((worktree) => worktree.path === path)) {
            throw refuse('git', `Not a worktree of this repository: ${path}`);
          }
          // A worktree is one of the repositories the picker offers, so the picker keeps the folder it lists
          raise({ type: 'SET_BASE_DIRECTORY', path, fromUserNavigation: true, fromPicker: true });
          return { path };
        },
        ...DELEGATED_CHILD_ASKS,
      },
    },
  },
});

const _contractMatches: StateMatchesContract<typeof codeSystem, Contract> = true;
void _contractMatches;

export default codeSystem;
