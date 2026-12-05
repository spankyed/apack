import { within, type HandleOf, type Read } from '@apackdev/state';
import type { GitHubApiFailure, PRListState } from '#features/code/be/services/github-api.ts';
import type { PRDetails, PRFileDiffWhere } from '#features/code/be/contract.ts';
import type { GitStatusFile, GitDiff } from '../commit/state.ts';
import type { OpenFile, PanelType } from '../../contract.ts';
import type { GhPullRequest, GhPRComment, GhReviewThread, PRBranchCheckout } from '#generated/types.ts';
import { state, type PackNet } from '#generated/state.ts';
import { freshKey, untypedOpenSurface } from '@apackdev/sdk/fe';
import { resolveName } from '@apackdev/sdk/ids';
import { getCommentDatabaseId } from './comment-id.ts';

const HOST_SETTINGS = resolveName('settings', 'host');

export type { GhPullRequest, GhPRComment };

type CodeAsks = PackNet['systems']['code']['asks'];

/**
 * What a diff was asked for, as a key: GitHub's own `base...head` compare spelling, with the head absent
 * for a branch that has no PR.
 */
export const refKey = (base: string, head?: string): string => `${base}...${head ?? ''}`;

/** The same, for one file within that comparison: what a file's diff is asked under */
export const fileKey = (base: string, head: string | undefined, path: string): string =>
  `${refKey(base, head)}#${path}`;

/** A change to the discussion, shown before GitHub has answered it */
type CommentChange =
  | { change: 'create'; placeholder: GhPRComment }
  | { change: 'edit'; commentId: number; body: string }
  | { change: 'delete'; commentId: number };

/** A change to the review threads, shown before GitHub has answered it */
type ThreadChange =
  | { change: 'reply'; commentId: number; placeholder: GhReviewThread['comments'][number] }
  | { change: 'resolve'; threadId: string; resolved: boolean }
  | { change: 'edit'; commentId: number; body: string }
  | { change: 'delete'; commentId: number };

/**
 * An optimistic discussion write sent to GitHub and not yet answered, recorded under the key its ask is made under.
 */
export type DiscussionWrite =
  | { write: 'create-comment'; number: number; comment: CommentChange }
  | { write: 'edit-comment'; number: number; comment: CommentChange }
  | { write: 'delete-comment'; number: number; comment: CommentChange }
  | { write: 'reply'; number: number; thread: ThreadChange }
  | { write: 'resolve-thread'; number: number; thread: ThreadChange }
  | { write: 'edit-review-comment'; number: number; thread: ThreadChange }
  | { write: 'delete-review-comment'; number: number; thread: ThreadChange };

/**
 * How a write that keeps something the user typed was answered — the one a form waits on before it lets
 * go of the text.
 */
export interface WriteAnswer {
  write: 'update-pr' | 'create-comment' | 'edit-comment' | 'reply' | 'edit-review-comment';
  target: number;
  ok: boolean;
}

const writeAnswer = (write: Read<DiscussionWrite>, ok: boolean): WriteAnswer | null => {
  switch (write.write) {
    case 'create-comment':
      return { write: 'create-comment', target: write.number, ok };
    case 'edit-comment':
      return write.comment.change === 'edit' ? { write: 'edit-comment', target: write.comment.commentId, ok } : null;
    case 'reply':
      return write.thread.change === 'reply' ? { write: 'reply', target: write.thread.commentId, ok } : null;
    case 'edit-review-comment':
      return write.thread.change === 'edit' ? { write: 'edit-review-comment', target: write.thread.commentId, ok } : null;
    default:
      return null;
  }
};

const applyComment = (comments: readonly Read<GhPRComment>[], change: Read<CommentChange>): GhPRComment[] => {
  switch (change.change) {
    case 'create':
      return [...(comments as GhPRComment[]), change.placeholder as GhPRComment];
    case 'edit':
      return (comments as GhPRComment[]).map((c) =>
        getCommentDatabaseId(c) === change.commentId ? { ...c, body: change.body, rawBody: change.body } : c,
      );
    case 'delete':
      return (comments as GhPRComment[]).filter((c) => getCommentDatabaseId(c) !== change.commentId);
  }
};

const applyThread = (threads: readonly Read<GhReviewThread>[], change: Read<ThreadChange>): GhReviewThread[] => {
  switch (change.change) {
    case 'reply':
      return (threads as GhReviewThread[]).map((t) =>
        t.comments.some((c) => c.databaseId === change.commentId)
          ? { ...t, comments: [...t.comments, change.placeholder as GhReviewThread['comments'][number]] }
          : t,
      );
    case 'resolve':
      return (threads as GhReviewThread[]).map((t) =>
        t.id === change.threadId ? { ...t, isResolved: change.resolved } : t,
      );
    case 'edit':
      return (threads as GhReviewThread[]).map((t) => ({
        ...t,
        comments: t.comments.map((c) => (c.databaseId === change.commentId ? { ...c, body: change.body } : c)),
      }));
    case 'delete':
      return (threads as GhReviewThread[]).map((t) => ({
        ...t,
        comments: t.comments.filter((c) => c.databaseId !== change.commentId),
      }));
  }
};

const commentChangeOf = (write: Read<DiscussionWrite>): Read<CommentChange> | undefined =>
  'comment' in write ? write.comment : undefined;
const threadChangeOf = (write: Read<DiscussionWrite>): Read<ThreadChange> | undefined =>
  'thread' in write ? write.thread : undefined;

const shown = (
  confirmedComments: readonly Read<GhPRComment>[],
  confirmedThreads: readonly Read<GhReviewThread>[],
  writes: Readonly<Record<string, Read<DiscussionWrite>>>,
) => {
  let prComments = confirmedComments as GhPRComment[];
  let reviewThreads = confirmedThreads as GhReviewThread[];
  for (const write of Object.values(writes)) {
    const comment = commentChangeOf(write);
    if (comment) prComments = applyComment(prComments, comment);
    const thread = threadChangeOf(write);
    if (thread) reviewThreads = applyThread(reviewThreads, thread);
  }
  return { prComments, reviewThreads };
};

const withWrites = (
  data: { confirmedComments: readonly Read<GhPRComment>[]; confirmedThreads: readonly Read<GhReviewThread>[] },
  writes: Record<string, DiscussionWrite>,
  confirmed?: { comments?: readonly Read<GhPRComment>[]; threads?: readonly Read<GhReviewThread>[] },
) => {
  const confirmedComments = (confirmed?.comments ?? data.confirmedComments) as GhPRComment[];
  const confirmedThreads = (confirmed?.threads ?? data.confirmedThreads) as GhReviewThread[];
  return {
    writes,
    confirmedComments,
    confirmedThreads,
    ...shown(confirmedComments, confirmedThreads, writes),
  };
};

/** The pull request list the dropdown shows */
export interface PRList {
  state: PRListState;
  query: string;
  prs: readonly GhPullRequest[];
  next: string | null;
  read: boolean;
}

const listStart = (): PRList => ({ state: 'open', query: '', prs: [], next: null, read: false });

const joined = (prs: readonly Read<GhPullRequest>[], more: readonly Read<GhPullRequest>[]): GhPullRequest[] => {
  const seen = new Set(prs.map((pr) => pr.number));
  return [...(prs as GhPullRequest[]), ...(more as GhPullRequest[]).filter((pr) => !seen.has(pr.number))];
};

const ACCESS_FAILURES: readonly GitHubApiFailure[] = ['signed-out', 'not-github', 'missing-scope', 'sso'];

export interface AskFailure {
  kind: string;
  message: string;
  reason?: GitHubApiFailure;
}

const accessFailureReason = (failure: AskFailure): GitHubApiFailure | undefined => {
  const reason = failure.kind === 'github' ? failure.reason : undefined;
  return reason && ACCESS_FAILURES.includes(reason) ? reason : undefined;
};

export const branchDeletable = (pr: Read<GhPullRequest> | null): boolean =>
  !!pr && pr.state !== 'OPEN' && pr.headInRemote === true && (pr.openFromSameHead ?? []).length === 0;

export interface MissingFileDiff {
  path: string;
  baseBranch: string;
  headBranch?: string;
  prNumber?: number;
}

type KeyedCall<A> = { key: string; args: A };

const settled = <T>(asks: Readonly<Record<string, T>>, key: string): { recorded: T | undefined; pending: Record<string, T> } => {
  const { [key]: recorded, ...pending } = asks;
  return { recorded, pending };
};

// ─── Orthogonal child: GitHub access (auth) ─────────────────────────────────

export type PRAuthReport = { type: 'AUTH_ERROR'; failure: AskFailure };

export type PRAuthEvent =
  | { type: 'CHECK' }
  | { type: 'ACCESS_FAILED'; reason: GitHubApiFailure; message: string };

type PRAuthShape = {
  reports: PRAuthReport;
  states: {
    checking: {
      loads: { access: 'single' };
    };
    ok: {};
    blocked: {
      data: { reason: GitHubApiFailure; message: string | null };
    };
    unknown: {};
  };
};

export const prAuthState = state<PRAuthShape, PRAuthEvent>()({
  initial: 'checking',
  states: {
    checking: {
      loads: (load) => ({
        access: load('code', 'pr.CHECK_GITHUB_ACCESS', {
          done: (outcome, { report }) => {
            if (!outcome.ok) {
              const reason = accessFailureReason(outcome.failure);
              if (reason) return { at: 'blocked', data: { reason, message: outcome.failure.message } };
              report({ type: 'AUTH_ERROR', failure: outcome.failure });
              return { at: 'unknown' };
            }
            if (outcome.value.access === 'ok') return { at: 'ok' };
            return {
              at: 'blocked',
              data: { reason: outcome.value.access, message: outcome.value.message ?? null },
            };
          },
        }),
      }),
    },
    ok: {},
    blocked: {
      data: { reason: 'signed-out', message: null },
    },
    unknown: {},
  },
  on: {
    CHECK: () => ({ at: 'checking' }),
    ACCESS_FAILED: ({ reason, message }) => ({ at: 'blocked', data: { reason, message } }),
  },
});

// ─── Orthogonal child: Pull Request dropdown list ───────────────────────────

export type PRListReport = { type: 'LIST_FAILED'; failure: AskFailure };

export type PRListEvent =
  | { type: 'pr.LIST_SHOWN' }
  | { type: 'pr.SET_LIST_STATE'; state: PRListState }
  | { type: 'pr.SET_LIST_QUERY'; query: string }
  | { type: 'pr.LOAD_MORE_PRS' };

type PRListShape = {
  data: PRList;
  reports: PRListReport;
  states: {
    idle: {};
    loading: {
      loads: { page: 'single' };
    };
    ready: {};
    loadingMore: {
      loads: { more: 'single' };
    };
  };
};

export const prListState = state<PRListShape, PRListEvent>()({
  data: listStart(),
  initial: 'idle',
  states: {
    idle: {},
    loading: {
      loads: (load) => ({
        page: load('code', 'pr.LIST_PRS', {
          from: ['state', 'query'],
          args: (d) => ({
            state: d.state,
            ...(d.query.trim() ? { query: d.query.trim() } : {}),
          }),
          done: (outcome, { report }) => {
            if (!outcome.ok) {
              report({ type: 'LIST_FAILED', failure: outcome.failure });
              return { at: 'ready' };
            }
            return {
              at: 'ready',
              data: { prs: outcome.value.prs, next: outcome.value.next, read: true },
            };
          },
        }),
      }),
    },
    ready: {
      on: {
        'pr.LOAD_MORE_PRS': (_event, { data }) => (data.next !== null ? { at: 'loadingMore' } : undefined),
      },
    },
    loadingMore: {
      loads: (load) => ({
        more: load('code', 'pr.LIST_PRS', {
          from: ['state', 'query', 'next'],
          args: (d) =>
            d.next !== null
              ? {
                  state: d.state,
                  ...(d.query.trim() ? { query: d.query.trim() } : {}),
                  after: d.next,
                }
              : null,
          done: (outcome, { data, report }) => {
            if (!outcome.ok) {
              report({ type: 'LIST_FAILED', failure: outcome.failure });
              return { at: 'ready' };
            }
            return {
              at: 'ready',
              data: {
                prs: joined(data.prs, outcome.value.prs),
                next: outcome.value.next,
                read: true,
              },
            };
          },
        }),
      }),
    },
  },
  on: {
    'pr.LIST_SHOWN': () => ({ at: 'loading' }),
    'pr.SET_LIST_STATE': ({ state: nextState }, { data }) =>
      nextState === data.state
        ? undefined
        : { at: 'loading', data: { state: nextState, prs: [], next: null, read: false } },
    'pr.SET_LIST_QUERY': ({ query }, { data }) =>
      query.trim() === data.query.trim()
        ? undefined
        : { at: 'loading', data: { query, prs: [], next: null, read: false } },
  },
});

// ─── Main Pull Request panel machine ────────────────────────────────────────

export interface CodePullRequestRootData {
  baseDirectory: string;
  isPanelShown: boolean;
  commentTab: 'discussion' | 'reviews';
}

export interface CodePullRequestOpenData {
  diffsByRef: Record<string, GitStatusFile[]>;
  prBaseBranch: string;
  prError: string | null;
  selectedPrFile: GitStatusFile | null;
  branchPR: GhPullRequest | null;
  diffStale: boolean;
  autoCheckBranch: boolean;
  latestPrDetailsFetchedAt: Record<number, number>;
}

export interface CodePullRequestBranchData {
  missingFileDiff: MissingFileDiff | null;
}

export interface CodePullRequestCreateData {
  createTitle: string;
  createBody: string;
  createBaseBranch: string;
  createDraft: boolean;
}

export interface CodePullRequestSelectedData {
  selectedPR: GhPullRequest;
  selectionMode: 'branch' | 'manual';
  missingFileDiff: MissingFileDiff | null;
  prComments: GhPRComment[];
  reviewThreads: GhReviewThread[];
  confirmedComments: GhPRComment[];
  confirmedThreads: GhReviewThread[];
  commentsFor: number | null;
  threadsFor: number | null;
  writes: Record<string, DiscussionWrite>;
  lastWriteAnswer: WriteAnswer | null;
  lastCheckout: { number: number; branch: string; checkout: PRBranchCheckout } | null;
  nextPlaceholderId: number;
}

const openStart = (autoCheckBranch: boolean): CodePullRequestOpenData => ({
  diffsByRef: {},
  prBaseBranch: '',
  prError: null,
  selectedPrFile: null,
  branchPR: null,
  diffStale: false,
  autoCheckBranch,
  latestPrDetailsFetchedAt: {},
});

const createStart = (): CodePullRequestCreateData => ({
  createTitle: '',
  createBody: '',
  createBaseBranch: '',
  createDraft: false,
});

const selectedStart = (
  pr: GhPullRequest,
  selectionMode: 'branch' | 'manual',
  comments: readonly Read<GhPRComment>[] = [],
  commentsFor: number | null = null,
): CodePullRequestSelectedData => ({
  selectedPR: pr,
  selectionMode,
  missingFileDiff: null,
  confirmedComments: comments as GhPRComment[],
  confirmedThreads: [],
  prComments: comments as GhPRComment[],
  reviewThreads: [],
  commentsFor,
  threadsFor: commentsFor,
  writes: {},
  lastWriteAnswer: null,
  lastCheckout: null,
  nextPlaceholderId: -1,
});

export type CodePullRequestReport =
  | { type: 'PR_OPEN_DIFF_TAB'; tab: OpenFile }
  | { type: 'PR_OPEN_FILE'; path: string }
  | { type: 'PR_SELECT_PANEL'; panel: PanelType };

export type CodePullRequestEvent =
  | { type: 'pr.REFRESH_STATUS' }
  | { type: 'pr.SELECT_FILE'; file: GitStatusFile }
  | { type: 'pr.VIEW_DIFF'; path: string }
  | { type: 'pr.FETCH_MISSING_DIFF' }
  | { type: 'pr.OPEN_FILE'; file: GitStatusFile }
  | { type: 'pr.GIT_STATUS_REFRESHED'; data: { timestamp: Date } }
  | { type: 'CODE_STARTED'; baseDirectory?: string }
  | { type: 'SYNC_BASE_DIRECTORY'; baseDirectory: string }
  | { type: 'SYNC_PANEL_SHOWN'; isPanelShown: boolean }
  | { type: 'pr.NAVIGATE_TO_HELP' }
  | { type: 'pr.SELECT_PR_BY_NUMBER'; number: number }
  | { type: 'pr.REFRESH_PR'; number: number }
  | { type: 'pr.SET_VIEW_MODE'; mode: 'files' | 'pr' }
  | { type: 'pr.NEW_PR' }
  | { type: 'pr.UPDATE_CREATE_FIELD'; field: string; value: any }
  | { type: 'pr.SUBMIT_CREATE' }
  | { type: 'pr.SUBMIT_CREATE_DRAFT' }
  | { type: 'pr.MERGE'; method?: 'merge' | 'squash' | 'rebase' }
  | { type: 'pr.CLOSE' }
  | { type: 'pr.TOGGLE_DRAFT' }
  | { type: 'pr.DELETE_BRANCH' }
  | { type: 'pr.CHECKOUT_BASE' }
  | { type: 'pr.CHECKOUT' }
  | { type: 'pr.UPDATE_PR'; number: number; title?: string; body?: string; base?: string }
  | { type: 'pr.CREATE_COMMENT'; number: number; body: string }
  | { type: 'pr.EDIT_COMMENT'; commentId: number; body: string }
  | { type: 'pr.DELETE_COMMENT'; commentId: number }
  | { type: 'pr.REPLY_TO_THREAD'; prNumber: number; commentId: number; body: string }
  | { type: 'pr.RESOLVE_THREAD'; threadId: string }
  | { type: 'pr.UNRESOLVE_THREAD'; threadId: string }
  | { type: 'pr.EDIT_REVIEW_COMMENT'; commentId: number; body: string }
  | { type: 'pr.DELETE_REVIEW_COMMENT'; commentId: number }
  | { type: 'pr.SET_COMMENT_TAB'; tab: 'discussion' | 'reviews' }
  | { type: 'pr.BACK_TO_BRANCH' }
  | { type: 'pr.CLEAR_ERROR' };

type CodePullRequestShape = {
  data: CodePullRequestRootData;
  reports: CodePullRequestReport;
  states: {
    closed: {};
    open: {
      data: CodePullRequestOpenData;
      starts: {
        auth: typeof prAuthState;
        list: typeof prListState;
      };
      calls: {
        branchPR: 'single';
        diff: { readonly each: CodeAsks['pr.GET_BRANCH_DIFF']['args'] };
      };
      states: {
        branchCheck: {
          data: CodePullRequestBranchData;
          calls: {
            details: { readonly single: CodeAsks['pr.SELECT_PR']['args'] };
            fileDiff: { readonly each: CodeAsks['pr.GET_BRANCH_FILE_DIFF']['args'] };
          };
          states: {
            idle: {};
            checking: {
              loads: { initialBranchCheck: 'single' };
            };
            resolvingBase: {
              loads: { smartBase: 'single' };
            };
            empty: {};
            failed: {};
          };
        };
        create: {
          data: CodePullRequestCreateData;
          loads: { autofill: 'single' };
          calls: {
            details: { readonly single: CodeAsks['pr.SELECT_PR']['args'] };
            createPR: { readonly single: CodeAsks['pr.CREATE_PR']['args'] };
          };
        };
        selected: {
          data: CodePullRequestSelectedData;
          loads: { threads: 'single' };
          calls: {
            details: { readonly single: CodeAsks['pr.SELECT_PR']['args'] };
            comments: { readonly single: CodeAsks['pr.GET_COMMENTS']['args'] };
            fileDiff: { readonly each: CodeAsks['pr.GET_BRANCH_FILE_DIFF']['args'] };
            checkoutBase: { readonly single: CodeAsks['commit.CHECKOUT_BRANCH']['args'] };
            checkout: { readonly single: CodeAsks['pr.CHECKOUT_PR']['args'] };
            merge: { readonly single: CodeAsks['pr.MERGE_PR']['args'] };
            close: { readonly single: CodeAsks['pr.CLOSE_PR']['args'] };
            toggleDraft: { readonly single: CodeAsks['pr.TOGGLE_DRAFT']['args'] };
            deleteBranch: { readonly single: CodeAsks['pr.DELETE_BRANCH']['args'] };
            updatePR: { readonly single: CodeAsks['pr.UPDATE_PR']['args'] };
            createComment: { readonly many: KeyedCall<CodeAsks['pr.CREATE_COMMENT']['args']> };
            editComment: { readonly many: KeyedCall<CodeAsks['pr.EDIT_COMMENT']['args']> };
            deleteComment: { readonly many: KeyedCall<CodeAsks['pr.DELETE_COMMENT']['args']> };
            replyToThread: { readonly many: KeyedCall<CodeAsks['pr.REPLY_TO_THREAD']['args']> };
            resolveThread: { readonly many: KeyedCall<CodeAsks['pr.RESOLVE_THREAD']['args']> };
            unresolveThread: { readonly many: KeyedCall<CodeAsks['pr.UNRESOLVE_THREAD']['args']> };
            editReviewComment: { readonly many: KeyedCall<CodeAsks['pr.EDIT_REVIEW_COMMENT']['args']> };
            deleteReviewComment: { readonly many: KeyedCall<CodeAsks['pr.DELETE_REVIEW_COMMENT']['args']> };
          };
          states: {
            files: {};
            detail: {};
          };
        };
      };
    };
  };
};

type AuthHandle = HandleOf<typeof prAuthState>;
type AuthTell = (target: AuthHandle, event: PRAuthEvent) => void;
type AuthChild = (name: 'auth') => AuthHandle;

const routeFailure = (
  failure: AskFailure,
  tell: AuthTell,
  child: AuthChild,
): Partial<CodePullRequestOpenData> => {
  const reason = accessFailureReason(failure);
  if (reason) {
    tell(child('auth'), { type: 'ACCESS_FAILED', reason, message: failure.message });
    return {};
  }
  return { prError: failure.message };
};

const requestPRDiff = (
  pr: Read<GhPullRequest>,
  call: (name: 'diff', key: string, input: CodeAsks['pr.GET_BRANCH_DIFF']['args']) => void,
) => {
  const diffKey = refKey(pr.baseRefName, pr.headRefName);
  call('diff', diffKey, {
    baseBranch: pr.baseRefName,
    ...(pr.headRefName ? { headBranch: pr.headRefName } : {}),
    prNumber: pr.number,
  });
};

const enterSelectedWithDetails = (
  data: Read<CodePullRequestOpenData>,
  details: PRDetails,
  call: (name: 'diff', key: string, input: CodeAsks['pr.GET_BRANCH_DIFF']['args']) => void,
) => {
  const prNumber = details.pr.number;
  if (details.fetchedAt < (data.latestPrDetailsFetchedAt[prNumber] ?? 0)) return undefined;
  requestPRDiff(details.pr, call);
  return {
    at: 'open.selected' as const,
    data: {
      ...selectedStart(details.pr, 'manual', details.comments, prNumber),
      latestPrDetailsFetchedAt: { ...data.latestPrDetailsFetchedAt, [prNumber]: details.fetchedAt },
      prBaseBranch: details.pr.baseRefName,
    },
  };
};

const applySamePrDetails = (
  data: Read<CodePullRequestOpenData & CodePullRequestSelectedData>,
  details: PRDetails,
  call: (name: 'diff', key: string, input: CodeAsks['pr.GET_BRANCH_DIFF']['args']) => void,
  reload: (name: 'threads') => void,
): Partial<CodePullRequestOpenData & CodePullRequestSelectedData> | undefined => {
  const prNumber = details.pr.number;
  if (details.fetchedAt < (data.latestPrDetailsFetchedAt[prNumber] ?? 0)) return undefined;
  requestPRDiff(details.pr, call);
  reload('threads');
  return {
    selectedPR: details.pr,
    ...withWrites(data, data.writes as Record<string, DiscussionWrite>, { comments: details.comments }),
    commentsFor: prNumber,
    threadsFor: prNumber,
    latestPrDetailsFetchedAt: { ...data.latestPrDetailsFetchedAt, [prNumber]: details.fetchedAt },
    prBaseBranch: details.pr.baseRefName,
  };
};

const recordDiscussionWrite = (
  data: Read<CodePullRequestSelectedData>,
  key: string,
  write: DiscussionWrite,
  extra?: Partial<CodePullRequestSelectedData>,
): Partial<CodePullRequestOpenData & CodePullRequestSelectedData> => ({
  prError: null,
  ...withWrites(data, { ...(data.writes as Record<string, DiscussionWrite>), [key]: write }),
  ...extra,
});

function endDiscussionWrite(
  data: Read<CodePullRequestOpenData & CodePullRequestSelectedData>,
  key: string,
  outcome: { ok: true } | { ok: false; failure: AskFailure },
  tell: AuthTell,
  child: AuthChild,
  call: (name: 'comments', input: { number: number }) => void,
  reload: (name: 'threads') => void,
): Partial<CodePullRequestOpenData & CodePullRequestSelectedData> {
  const { recorded, pending: remainingWrites } = settled(data.writes, key);
  if (recorded === undefined) return {};

  const patch: Partial<CodePullRequestOpenData & CodePullRequestSelectedData> = outcome.ok
    ? {}
    : routeFailure(outcome.failure, tell, child);

  const answer = writeAnswer(recorded, outcome.ok);
  const comment = outcome.ok ? commentChangeOf(recorded) : undefined;
  const thread = outcome.ok ? threadChangeOf(recorded) : undefined;
  Object.assign(
    patch,
    withWrites(data, remainingWrites as Record<string, DiscussionWrite>, {
      ...(comment ? { comments: applyComment(data.confirmedComments, comment) } : {}),
      ...(thread ? { threads: applyThread(data.confirmedThreads, thread) } : {}),
    }),
    answer ? { lastWriteAnswer: answer } : {},
  );
  if (comment) call('comments', { number: data.selectedPR.number });
  if (thread) {
    patch.threadsFor = data.selectedPR.number;
    reload('threads');
  }
  return patch;
}

const handleFileDiffDone = (
  outcome:
    | { ok: true; value: GitDiff }
    | { ok: false; failure: AskFailure & { path?: string; baseBranch?: string; headBranch?: string; prNumber?: number } },
  data: Read<CodePullRequestOpenData>,
  tell: AuthTell,
  child: AuthChild,
  report: (event: CodePullRequestReport) => void,
) => {
  if (!outcome.ok) {
    if (outcome.failure.kind !== 'content-missing') {
      return { data: routeFailure(outcome.failure, tell, child) };
    }
    const { kind: _kind, message: _message, ...where } = outcome.failure;
    return { data: { missingFileDiff: where as MissingFileDiff } };
  }
  const diff: GitDiff = outcome.value;
  const selected = data.selectedPrFile;
  if (selected?.path !== diff.path) return;
  const diffTab: OpenFile = {
    path: `pr-diff:${selected.path}`,
    content: '',
    originalContent: '',
    modified: false,
    isDiff: true,
    isPrDiff: true,
    gitDiff: diff,
    gitFile: selected as GitStatusFile,
  };
  report({ type: 'PR_OPEN_DIFF_TAB', tab: diffTab });
  return undefined;
};

const handleBranchPRResult = (
  incoming: GhPullRequest | null,
  data: Read<CodePullRequestOpenData>,
  snapshot: { readonly at: string; readonly data: unknown; readonly pending: { readonly details: boolean } },
  call: (name: 'diff', key: string, input: CodeAsks['pr.GET_BRANCH_DIFF']['args']) => void,
  fromBranchCheck: boolean,
) => {
  if (within(snapshot as { at: string }, 'open.create')) {
    return { data: { branchPR: incoming } };
  }
  if (
    within(snapshot as { at: string; data: { selectionMode?: 'branch' | 'manual' } }, 'open.selected') &&
    (snapshot.data as Read<CodePullRequestSelectedData>).selectionMode === 'manual'
  ) {
    return { data: { branchPR: incoming } };
  }
  if (!incoming) {
    return { at: 'open.branchCheck.resolvingBase' as const, data: { branchPR: null, missingFileDiff: null } };
  }
  // A manual PR pick is already in flight from branchCheck: leave checking so we never deadlock,
  // but do not enter open.selected (which would exit open.branchCheck and cancel the pending pick).
  if (fromBranchCheck && snapshot.pending.details) {
    return { at: 'open.branchCheck.empty' as const, data: { branchPR: incoming, missingFileDiff: null } };
  }
  const key = refKey(incoming.baseRefName, incoming.headRefName);
  const needsDiff = !data.diffsByRef[key] || data.diffStale;
  if (needsDiff) {
    call('diff', key, {
      baseBranch: incoming.baseRefName,
      ...(incoming.headRefName ? { headBranch: incoming.headRefName } : {}),
      prNumber: incoming.number,
    });
  }
  const prBasePatch = needsDiff ? { prBaseBranch: incoming.baseRefName } : {};
  if (
    within(snapshot as { at: string }, 'open.selected') &&
    (snapshot.data as Read<CodePullRequestSelectedData>).selectedPR.number === incoming.number
  ) {
    const unchanged = (snapshot.data as Read<CodePullRequestSelectedData>).selectedPR.updatedAt === incoming.updatedAt;
    return {
      data: {
        branchPR: incoming,
        ...(unchanged ? {} : { selectedPR: incoming }),
        ...prBasePatch,
      },
    };
  }
  return {
    at: 'open.selected' as const,
    data: {
      branchPR: incoming,
      ...prBasePatch,
      ...selectedStart(incoming, 'branch'),
    },
  };
};

export const pullRequestState = state<CodePullRequestShape, CodePullRequestEvent>()({
  data: {
    baseDirectory: '',
    isPanelShown: false,
    commentTab: 'discussion',
  },
  initial: 'closed',
  states: {
    closed: {
      on: {
        SYNC_BASE_DIRECTORY: ({ baseDirectory }) =>
          baseDirectory
            ? { at: 'open', data: { baseDirectory, ...openStart(false) } }
            : { data: { baseDirectory: '' } },
        CODE_STARTED: (event, { data }) => {
          const baseDirectory = event.baseDirectory !== undefined ? event.baseDirectory : data.baseDirectory;
          if (!baseDirectory) return { data: { baseDirectory: '' } };
          return {
            at: 'open',
            data: { baseDirectory, ...openStart(data.isPanelShown) },
          };
        },
      },
    },
    open: {
      data: openStart(false),
      initial: 'branchCheck',
      starts: () => ({
        auth: prAuthState,
        list: prListState,
      }),
      calls: ({ single, each }) => ({
        branchPR: single('code', 'pr.CHECK_BRANCH_PR', {
          whenPending: 'restart',
          done: (outcome, { data, snapshot, call, tell, child }) => {
            if (!outcome.ok) {
              const errPatch = routeFailure(outcome.failure, tell, child);
              return within(snapshot, 'open.branchCheck')
                ? { at: 'open.branchCheck.failed', data: { ...errPatch, missingFileDiff: snapshot.data.missingFileDiff } }
                : { data: errPatch };
            }
            return handleBranchPRResult(outcome.value.pr, data, snapshot, call, within(snapshot, 'open.branchCheck'));
          },
        }),
        diff: each('code', 'pr.GET_BRANCH_DIFF', {
          whenPending: 'restart',
          args: (_key, input) => input,
          done: (outcome, { key, data, tell, child }) => {
            if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
            return {
              data: {
                diffsByRef: { ...data.diffsByRef, [key]: outcome.value.files },
                diffStale: false,
              },
            };
          },
        }),
      }),
      on: {
        CODE_STARTED: (event, { data }) => {
          const baseDirectory = event.baseDirectory !== undefined ? event.baseDirectory : data.baseDirectory;
          if (!baseDirectory) return { at: 'closed', data: { baseDirectory: '' } };
          return {
            at: 'open',
            data: { baseDirectory, ...openStart(data.isPanelShown) },
          };
        },
        SYNC_BASE_DIRECTORY: ({ baseDirectory }) =>
          baseDirectory ? { data: { baseDirectory } } : { at: 'closed', data: { baseDirectory: '' } },
        AUTH_ERROR: ({ failure }) => ({ data: { prError: failure.message } }),
        LIST_FAILED: ({ failure }, { tell, child }) => ({ data: routeFailure(failure, tell, child) }),
        'pr.OPEN_FILE': ({ file }, { data, report }) => {
          const baseDirectory = data.baseDirectory;
          const fullPath = file.path.startsWith('/')
            ? file.path
            : baseDirectory.endsWith('/')
              ? baseDirectory + file.path
              : baseDirectory + '/' + file.path;
          report({ type: 'PR_OPEN_FILE', path: fullPath });
        },
        'pr.NEW_PR': () => ({
          at: 'open.create',
          data: {
            prError: null,
            ...createStart(),
          },
        }),
        'pr.BACK_TO_BRANCH': (_event, { cancel }) => {
          cancel('branchPR');
          return {
            at: 'open.branchCheck',
            data: {
              diffsByRef: {},
              diffStale: true,
              autoCheckBranch: true,
              prError: null,
              missingFileDiff: null,
            },
          };
        },
        'pr.CLEAR_ERROR': () => ({ data: { prError: null } }),
      },
      states: {
        branchCheck: {
          data: { missingFileDiff: null },
          initial: (data) => (data.autoCheckBranch ? 'checking' : 'idle'),
          calls: ({ single, each }) => ({
            details: single('code', 'pr.SELECT_PR', {
              whenPending: 'restart',
              done: (outcome, { data, call, tell, child }) => {
                if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
                return enterSelectedWithDetails(data, outcome.value, call);
              },
            }),
            fileDiff: each('code', 'pr.GET_BRANCH_FILE_DIFF', {
              whenPending: 'restart',
              args: (_key, input) => input,
              done: (outcome, { data, tell, child, report }) =>
                handleFileDiffDone(outcome, data, tell, child, report),
            }),
          }),
          on: {
            'pr.SELECT_PR_BY_NUMBER': ({ number }, { call }) => {
              call('details', { number });
            },
            'pr.SELECT_FILE': ({ file }) => ({ data: { selectedPrFile: file, missingFileDiff: null } }),
            'pr.VIEW_DIFF': ({ path }, { data, call }) => {
              const which: PRFileDiffWhere = { path, baseBranch: data.prBaseBranch };
              call('fileDiff', fileKey(which.baseBranch, undefined, which.path), which);
            },
            'pr.FETCH_MISSING_DIFF': (_event, { data, call }) => {
              const missing = data.missingFileDiff;
              if (!missing) return;
              call('fileDiff', fileKey(missing.baseBranch, missing.headBranch, missing.path), {
                ...missing,
                fetchMissing: true,
              });
              return { data: { missingFileDiff: null } };
            },
            'pr.REFRESH_STATUS': (_event, { data, call, cancel }) => {
              const hasDiff = Boolean(data.diffsByRef[refKey(data.prBaseBranch)]);
              if (hasDiff) {
                call('branchPR');
                return { data: { prError: null } };
              }
              cancel('branchPR');
              return { at: 'open.branchCheck.checking', data: { prError: null } };
            },
            'pr.GIT_STATUS_REFRESHED': (_event, { data, cancel }) => {
              cancel('branchPR');
              if (!data.isPanelShown) {
                return { at: 'open.branchCheck.idle', data: { diffStale: true } };
              }
              return { at: 'open.branchCheck.checking', data: { diffStale: true } };
            },
          },
          states: {
            idle: {
              on: {
                'pr.REFRESH_STATUS': (_event, { cancel }) => {
                  cancel('branchPR');
                  return { at: 'open.branchCheck.checking', data: { prError: null } };
                },
              },
            },
            checking: {
              loads: (load) => ({
                initialBranchCheck: load('code', 'pr.CHECK_BRANCH_PR', {
                  done: (outcome, { data, snapshot, call, tell, child }) => {
                    if (!outcome.ok) {
                      return { at: 'open.branchCheck.failed', data: routeFailure(outcome.failure, tell, child) };
                    }
                    return handleBranchPRResult(outcome.value.pr, data, snapshot, call, true);
                  },
                }),
              }),
              on: {
                'pr.REFRESH_STATUS': () => ({ at: 'open.branchCheck.checking', data: { prError: null } }),
              },
            },
            resolvingBase: {
              loads: (load) => ({
                smartBase: load('code', 'pr.GET_SMART_BASE_BRANCH', {
                  done: (outcome, { data, call, tell, child }) => {
                    if (!outcome.ok) {
                      return { at: 'open.branchCheck.empty', data: routeFailure(outcome.failure, tell, child) };
                    }
                    const newBase = outcome.value.branch;
                    const key = refKey(newBase);
                    if (!data.diffsByRef[key] || data.diffStale) {
                      call('diff', key, { baseBranch: newBase });
                    }
                    return { at: 'open.branchCheck.empty', data: { prBaseBranch: newBase } };
                  },
                }),
              }),
              on: {
                'pr.REFRESH_STATUS': (_event, { cancel }) => {
                  cancel('branchPR');
                  return { at: 'open.branchCheck.checking', data: { prError: null } };
                },
              },
            },
            empty: {},
            failed: {
              on: {
                'pr.REFRESH_STATUS': (_event, { cancel }) => {
                  cancel('branchPR');
                  return { at: 'open.branchCheck.checking', data: { prError: null } };
                },
              },
            },
          },
        },
        create: {
          data: createStart(),
          loads: (load) => ({
            autofill: load('code', 'pr.GET_PR_AUTOFILL', {
              done: (outcome, { data, tell, child }) =>
                outcome.ok
                  ? {
                      data: {
                        createTitle: data.createTitle || outcome.value.title,
                        createBody: data.createBody || outcome.value.body,
                      },
                    }
                  : { data: routeFailure(outcome.failure, tell, child) },
            }),
          }),
          calls: ({ single }) => ({
            details: single('code', 'pr.SELECT_PR', {
              whenPending: 'restart',
              done: (outcome, { data, call, tell, child }) => {
                if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
                return enterSelectedWithDetails(data, outcome.value, call);
              },
            }),
            createPR: single('code', 'pr.CREATE_PR', {
              whenPending: 'ignore',
              done: (outcome, { call, tell, child }) => {
                if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
                call('branchPR');
                return {
                  at: 'open.selected.detail',
                  data: {
                    branchPR: outcome.value.pr,
                    ...selectedStart(outcome.value.pr, 'branch'),
                  },
                };
              },
            }),
          }),
          on: {
            'pr.SELECT_PR_BY_NUMBER': ({ number }, { call }) => {
              call('details', { number });
            },
            'pr.UPDATE_CREATE_FIELD': ({ field, value }, { data }) => ({
              data: {
                createTitle: field === 'title' ? value : data.createTitle,
                createBody: field === 'body' ? value : data.createBody,
                createBaseBranch: field === 'baseBranch' ? value : data.createBaseBranch,
                createDraft: field === 'draft' ? value : data.createDraft,
              },
            }),
            'pr.SUBMIT_CREATE': (_event, { data, snapshot, call }) => {
              if (snapshot.pending.createPR) return;
              call('createPR', {
                title: data.createTitle,
                body: data.createBody,
                base: data.createBaseBranch || data.prBaseBranch || undefined,
                draft: data.createDraft,
              });
              return { data: { prError: null } };
            },
            'pr.SUBMIT_CREATE_DRAFT': (_event, { data, snapshot, call }) => {
              if (snapshot.pending.createPR) return;
              call('createPR', {
                title: data.createTitle,
                body: data.createBody,
                base: data.createBaseBranch || data.prBaseBranch || undefined,
                draft: true,
              });
              return { data: { prError: null } };
            },
            'pr.SET_VIEW_MODE': ({ mode }, { data, snapshot, call, cancel }) => {
              if (mode !== 'files') return;
              if (data.branchPR && !data.diffStale && !snapshot.pending.branchPR) {
                const key = refKey(data.branchPR.baseRefName, data.branchPR.headRefName);
                const needsDiff = !data.diffsByRef[key];
                if (needsDiff) requestPRDiff(data.branchPR, call);
                return {
                  at: 'open.selected',
                  data: {
                    prError: null,
                    ...(needsDiff ? { prBaseBranch: data.branchPR.baseRefName } : {}),
                    ...selectedStart(data.branchPR as GhPullRequest, 'branch'),
                  },
                };
              }
              const needsBranchCheck =
                snapshot.pending.branchPR ||
                data.diffStale ||
                data.branchPR !== null ||
                !data.diffsByRef[refKey(data.prBaseBranch)];
              if (needsBranchCheck) {
                cancel('branchPR');
                return {
                  at: data.isPanelShown ? 'open.branchCheck.checking' : 'open.branchCheck.idle',
                  data: { prError: null, missingFileDiff: null },
                };
              }
              return {
                at: 'open.branchCheck.empty',
                data: { prError: null, missingFileDiff: null },
              };
            },
            'pr.REFRESH_STATUS': (_event, { call }) => {
              call('branchPR');
              return { data: { prError: null } };
            },
            'pr.GIT_STATUS_REFRESHED': (_event, { data, call }) => {
              if (!data.isPanelShown) return { data: { diffStale: true } };
              call('branchPR');
              return { data: { diffStale: true } };
            },
          },
        },
        selected: {
          data: selectedStart(null as unknown as GhPullRequest, 'branch'),
          initial: 'files',
          loads: (load) => ({
            threads: load('code', 'pr.GET_REVIEW_THREADS', {
              from: ['threadsFor'],
              args: ({ threadsFor }) => (threadsFor !== null ? { number: threadsFor } : null),
              done: (outcome, { data, tell, child }) =>
                outcome.ok
                  ? {
                      data: withWrites(data, data.writes as Record<string, DiscussionWrite>, {
                        threads: outcome.value.threads,
                      }),
                    }
                  : { data: routeFailure(outcome.failure, tell, child) },
            }),
          }),
          calls: ({ single, each, many }) => ({
            details: single('code', 'pr.SELECT_PR', {
              whenPending: 'restart',
              done: (outcome, { data, call, reload, tell, child }) => {
                if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
                if (outcome.value.pr.number === data.selectedPR.number) {
                  const patch = applySamePrDetails(data, outcome.value, call, reload);
                  return patch ? { data: patch } : undefined;
                }
                return enterSelectedWithDetails(data, outcome.value, call);
              },
            }),
            comments: single('code', 'pr.GET_COMMENTS', {
              whenPending: 'restart',
              done: (outcome, { data }) =>
                outcome.ok
                  ? {
                      data: {
                        ...withWrites(data, data.writes as Record<string, DiscussionWrite>, {
                          comments: outcome.value.comments,
                        }),
                        commentsFor: outcome.value.number,
                      },
                    }
                  : undefined,
            }),
            fileDiff: each('code', 'pr.GET_BRANCH_FILE_DIFF', {
              whenPending: 'restart',
              args: (_key, input) => input,
              done: (outcome, { data, tell, child, report }) =>
                handleFileDiffDone(outcome, data, tell, child, report),
            }),
            checkoutBase: single('code', 'commit.CHECKOUT_BRANCH', {
              whenPending: 'ignore',
              done: (outcome, { tell, child, report }) => {
                if (outcome.ok) {
                  report({ type: 'PR_SELECT_PANEL', panel: 'commit' });
                  return;
                }
                return { data: routeFailure(outcome.failure, tell, child) };
              },
            }),
            checkout: single('code', 'pr.CHECKOUT_PR', {
              whenPending: 'ignore',
              done: (outcome, { tell, child }) =>
                outcome.ok
                  ? { data: { lastCheckout: outcome.value } }
                  : { data: routeFailure(outcome.failure, tell, child) },
            }),
            merge: single('code', 'pr.MERGE_PR', {
              whenPending: 'ignore',
              done: (outcome, { data, call, reload, tell, child }) => {
                if (!outcome.ok) {
                  const details =
                    outcome.failure.kind === 'github' && 'details' in outcome.failure
                      ? outcome.failure.details
                      : undefined;
                  const detailsPatch =
                    details && details.pr.number === data.selectedPR.number
                      ? applySamePrDetails(data, details, call, reload)
                      : undefined;
                  return {
                    data: {
                      ...detailsPatch,
                      ...routeFailure(outcome.failure, tell, child),
                    },
                  };
                }
                const { number } = outcome.value;
                const donePr = (pr: Read<GhPullRequest> | null) =>
                  pr?.number === number
                    ? { ...(pr as GhPullRequest), state: 'MERGED' as const }
                    : (pr as GhPullRequest | null);
                call('branchPR');
                return {
                  data: {
                    selectedPR: donePr(data.selectedPR)!,
                    branchPR: donePr(data.branchPR),
                  },
                };
              },
            }),
            close: single('code', 'pr.CLOSE_PR', {
              whenPending: 'ignore',
              done: (outcome, { data, call, tell, child }) => {
                if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
                const { number } = outcome.value;
                const donePr = (pr: Read<GhPullRequest> | null) =>
                  pr?.number === number
                    ? { ...(pr as GhPullRequest), state: 'CLOSED' as const }
                    : (pr as GhPullRequest | null);
                call('branchPR');
                return {
                  data: {
                    selectedPR: donePr(data.selectedPR)!,
                    branchPR: donePr(data.branchPR),
                  },
                };
              },
            }),
            toggleDraft: single('code', 'pr.TOGGLE_DRAFT', {
              whenPending: 'ignore',
              done: (outcome, { data, call, reload, tell, child }) => {
                if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
                const { number, isDraft, details } = outcome.value;
                const withDraft: Partial<CodePullRequestOpenData & CodePullRequestSelectedData> = {
                  selectedPR:
                    data.selectedPR.number === number
                      ? { ...(data.selectedPR as GhPullRequest), isDraft }
                      : (data.selectedPR as GhPullRequest),
                };
                if (details && details.pr.number === data.selectedPR.number) {
                  const afterDraft = { ...data, ...withDraft } as Read<
                    CodePullRequestOpenData & CodePullRequestSelectedData
                  >;
                  const detailsPatch = applySamePrDetails(afterDraft, details, call, reload);
                  return { data: { ...withDraft, ...detailsPatch } };
                }
                return { data: withDraft };
              },
            }),
            deleteBranch: single('code', 'pr.DELETE_BRANCH', {
              whenPending: 'ignore',
              done: (outcome, { tell, child }) => {
                if (!outcome.ok) return { data: routeFailure(outcome.failure, tell, child) };
                return {
                  at: 'open.branchCheck.empty',
                  data: {
                    branchPR: null,
                    missingFileDiff: null,
                  },
                };
              },
            }),
            updatePR: single('code', 'pr.UPDATE_PR', {
              whenPending: 'ignore',
              done: (outcome, { input, data, call, reload, tell, child }) => {
                const lastWriteAnswer: WriteAnswer = { write: 'update-pr', target: input.number, ok: outcome.ok };
                if (!outcome.ok) {
                  return { data: { lastWriteAnswer, ...routeFailure(outcome.failure, tell, child) } };
                }
                const { number, title, body, base, details } = outcome.value;
                const withUpdated: Partial<CodePullRequestOpenData & CodePullRequestSelectedData> = {
                  lastWriteAnswer,
                  selectedPR:
                    data.selectedPR.number === number
                      ? {
                          ...(data.selectedPR as GhPullRequest),
                          ...(title ? { title } : {}),
                          ...(body !== undefined ? { body, rawBody: body } : {}),
                          ...(base ? { baseRefName: base } : {}),
                        }
                      : (data.selectedPR as GhPullRequest),
                  diffStale: base ? true : data.diffStale,
                };
                call('branchPR');
                if (details && details.pr.number === data.selectedPR.number) {
                  const afterUpdated = { ...data, ...withUpdated } as Read<
                    CodePullRequestOpenData & CodePullRequestSelectedData
                  >;
                  const detailsPatch = applySamePrDetails(afterUpdated, details, call, reload);
                  return { data: { ...withUpdated, ...detailsPatch } };
                }
                return { data: withUpdated };
              },
            }),
            createComment: many('code', 'pr.CREATE_COMMENT', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
            editComment: many('code', 'pr.EDIT_COMMENT', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
            deleteComment: many('code', 'pr.DELETE_COMMENT', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
            replyToThread: many('code', 'pr.REPLY_TO_THREAD', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
            resolveThread: many('code', 'pr.RESOLVE_THREAD', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
            unresolveThread: many('code', 'pr.UNRESOLVE_THREAD', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
            editReviewComment: many('code', 'pr.EDIT_REVIEW_COMMENT', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
            deleteReviewComment: many('code', 'pr.DELETE_REVIEW_COMMENT', {
              args: (input) => input.args,
              done: (outcome, { input, data, tell, child, call, reload }) => ({
                data: endDiscussionWrite(data, input.key, outcome, tell, child, call, reload),
              }),
            }),
          }),
          on: {
            'pr.SELECT_PR_BY_NUMBER': ({ number }, { call }) => {
              call('details', { number });
              return { at: 'open.selected.files' };
            },
            'pr.REFRESH_PR': ({ number }, { call }) => {
              call('details', { number });
            },
            'pr.SET_VIEW_MODE': ({ mode }, { data, snapshot, call }) => {
              if (mode === 'files') return { at: 'open.selected.files', data: { prError: null } };
              if (data.commentsFor !== data.selectedPR.number && !snapshot.pending.details) {
                call('details', { number: data.selectedPR.number });
              }
              return { at: 'open.selected.detail', data: { prError: null } };
            },
            'pr.SELECT_FILE': ({ file }) => ({ data: { selectedPrFile: file, missingFileDiff: null } }),
            'pr.VIEW_DIFF': ({ path }, { data, call }) => {
              const which: PRFileDiffWhere = {
                path,
                baseBranch: data.prBaseBranch,
                headBranch: data.selectedPR.headRefName,
                prNumber: data.selectedPR.number,
              };
              call('fileDiff', fileKey(which.baseBranch, which.headBranch, which.path), which);
            },
            'pr.FETCH_MISSING_DIFF': (_event, { data, call }) => {
              const missing = data.missingFileDiff;
              if (!missing) return;
              call('fileDiff', fileKey(missing.baseBranch, missing.headBranch, missing.path), {
                ...missing,
                fetchMissing: true,
              });
              return { data: { missingFileDiff: null } };
            },
            'pr.REFRESH_STATUS': (_event, { call }) => {
              call('branchPR');
              return { data: { prError: null } };
            },
            'pr.GIT_STATUS_REFRESHED': (_event, { data, call }) => {
              if (!data.isPanelShown) return { data: { diffStale: true } };
              call('branchPR');
              return { data: { diffStale: true } };
            },
            'pr.MERGE': ({ method }, { data, snapshot, call }) => {
              if (snapshot.pending.merge) return;
              const { number, headRefOid: sha } = data.selectedPR;
              call('merge', { number, method: method || 'merge', ...(sha ? { sha } : {}) });
              return { data: { prError: null } };
            },
            'pr.CLOSE': (_event, { data, snapshot, call }) => {
              if (snapshot.pending.close) return;
              call('close', { number: data.selectedPR.number });
              return { data: { prError: null } };
            },
            'pr.TOGGLE_DRAFT': (_event, { data, snapshot, call }) => {
              if (snapshot.pending.toggleDraft) return;
              const { number, isDraft } = data.selectedPR;
              call('toggleDraft', { number, isDraft });
              return { data: { prError: null } };
            },
            'pr.DELETE_BRANCH': (_event, { data, snapshot, call }) => {
              if (snapshot.pending.deleteBranch || !branchDeletable(data.selectedPR)) return;
              call('deleteBranch', { number: data.selectedPR.number });
              return { data: { prError: null } };
            },
            'pr.CHECKOUT_BASE': (_event, { data, snapshot, call }) => {
              const branchName = data.selectedPR.baseRefName;
              if (!branchName || snapshot.pending.checkoutBase) return;
              call('checkoutBase', { branchName, pull: true });
              return { data: { prError: null } };
            },
            'pr.CHECKOUT': (_event, { data, snapshot, call }) => {
              if (data.selectedPR.state !== 'OPEN' || snapshot.pending.checkout) return;
              call('checkout', { number: data.selectedPR.number });
              return { data: { lastCheckout: null, prError: null } };
            },
            'pr.UPDATE_PR': ({ number, title, body, base }, { snapshot, call }) => {
              if (snapshot.pending.updatePR) return;
              call('updatePR', { number, title, body, base });
              return { data: { prError: null } };
            },
            'pr.CREATE_COMMENT': ({ number, body }, { data, call, now }) => {
              const pid = data.nextPlaceholderId;
              const placeholder: GhPRComment = {
                id: `pending-${pid}`,
                body,
                author: { login: '...' },
                createdAt: new Date(now).toISOString(),
                url: `pending-${pid}`,
                viewerDidAuthor: true,
              };
              const key = freshKey();
              call('createComment', { key, args: { number, body } });
              return {
                data: recordDiscussionWrite(
                  data,
                  key,
                  { write: 'create-comment', number, comment: { change: 'create', placeholder } },
                  { nextPlaceholderId: pid - 1 },
                ),
              };
            },
            'pr.EDIT_COMMENT': ({ commentId, body }, { data, call }) => {
              const key = freshKey();
              call('editComment', { key, args: { commentId, body } });
              return {
                data: recordDiscussionWrite(data, key, {
                  write: 'edit-comment',
                  number: data.selectedPR.number,
                  comment: { change: 'edit', commentId, body },
                }),
              };
            },
            'pr.DELETE_COMMENT': ({ commentId }, { data, call }) => {
              const key = freshKey();
              call('deleteComment', { key, args: { commentId } });
              return {
                data: recordDiscussionWrite(data, key, {
                  write: 'delete-comment',
                  number: data.selectedPR.number,
                  comment: { change: 'delete', commentId },
                }),
              };
            },
            'pr.REPLY_TO_THREAD': ({ prNumber, commentId, body }, { data, call, now }) => {
              const pid = data.nextPlaceholderId;
              const placeholder = {
                id: `pending-${pid}`,
                databaseId: pid,
                body,
                author: { login: '...' },
                createdAt: new Date(now).toISOString(),
                viewerDidAuthor: true,
              };
              const key = freshKey();
              call('replyToThread', { key, args: { prNumber, commentId, body } });
              return {
                data: recordDiscussionWrite(
                  data,
                  key,
                  { write: 'reply', number: prNumber, thread: { change: 'reply', commentId, placeholder } },
                  { nextPlaceholderId: pid - 1 },
                ),
              };
            },
            'pr.RESOLVE_THREAD': ({ threadId }, { data, call }) => {
              const key = freshKey();
              call('resolveThread', { key, args: { threadId } });
              return {
                data: recordDiscussionWrite(data, key, {
                  write: 'resolve-thread',
                  number: data.selectedPR.number,
                  thread: { change: 'resolve', threadId, resolved: true },
                }),
              };
            },
            'pr.UNRESOLVE_THREAD': ({ threadId }, { data, call }) => {
              const key = freshKey();
              call('unresolveThread', { key, args: { threadId } });
              return {
                data: recordDiscussionWrite(data, key, {
                  write: 'resolve-thread',
                  number: data.selectedPR.number,
                  thread: { change: 'resolve', threadId, resolved: false },
                }),
              };
            },
            'pr.EDIT_REVIEW_COMMENT': ({ commentId, body }, { data, call }) => {
              const key = freshKey();
              call('editReviewComment', { key, args: { commentId, body } });
              return {
                data: recordDiscussionWrite(data, key, {
                  write: 'edit-review-comment',
                  number: data.selectedPR.number,
                  thread: { change: 'edit', commentId, body },
                }),
              };
            },
            'pr.DELETE_REVIEW_COMMENT': ({ commentId }, { data, call }) => {
              const key = freshKey();
              call('deleteReviewComment', { key, args: { commentId } });
              return {
                data: recordDiscussionWrite(data, key, {
                  write: 'delete-review-comment',
                  number: data.selectedPR.number,
                  thread: { change: 'delete', commentId },
                }),
              };
            },
          },
          states: {
            files: {},
            detail: {},
          },
        },
      },
    },
  },
  on: {
    SYNC_PANEL_SHOWN: ({ isPanelShown }) => ({ data: { isPanelShown } }),
    'pr.SET_COMMENT_TAB': ({ tab }) => ({ data: { commentTab: tab } }),
    'pr.NAVIGATE_TO_HELP': () => {
      untypedOpenSurface(HOST_SETTINGS, [{ type: 'TAB.SELECT', tab: 'help' }]);
    },
  },
});
