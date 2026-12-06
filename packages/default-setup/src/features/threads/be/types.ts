import type { ClaudeUiVimEdit, ClaudeUiVimInput, ClaudeUiVimState } from '#features/code/common/native-vim.ts'
import type { ClaudeUiMountState, ClaudePromptEdit, ClaudePromptReply, ClaudePromptCompletionRequest, ClaudePromptCompletionReply } from '#features/code/be/services/claude-code/ui-presentation.ts';
export type * from './export-types.ts';
import { type BaseEntity, EARS, type PackShapes, type ShortCodeOf } from '#generated/ears.ts';
type Simplify<T> = { [K in keyof T]: T[K] } & {};
import type { PermissionMode } from "#features/code/be/services/claude-code/types.ts";

import type { ArtifactItem } from '@apackdev/sdk/artifacts';

// Block-based interaction system (composable architecture)
export type BlockType = string;

export interface BlockConfig {
  type: string;
  props: Record<string, any>;
}

/**
 * A block as a read hands it back: what it holds, and **which block it is**.
 *
 * A message may hold two blocks of one type, so a type does not address one. Everything that acts on a
 * block someone else is also writing needs the row — the button-group toggle writes back the block that
 * holds the button, and a window splices a streamed run into the block the feed names — and both got the
 * first block of the type before this field existed.
 *
 * It is not on `BlockConfig`, which is what a caller passes to *create* a block and has no row yet.
 */
export interface StoredBlock extends BlockConfig {
  id: EARS.EntityId;
}

/**
 * One of a message's blocks, as a row of its own.
 *
 * **A block is a record two writers mutate independently, so it is a row and not a field.** It was a field —
 * `Message.blocks`, the whole array — and an attribute is written whole, so a write to any block carried every
 * other block's bytes. With a thinking block growing through a turn and a tool-activity block written every
 * 250ms, what reached storage was the accumulated thinking text once per tool event: measured at 170x what the
 * turn left behind. The two writers also had to carry each other's block to avoid deleting it, which is the
 * coordination that no longer exists.
 *
 * The position is on the edge rather than here (`has_block`'s `info.index`), being a fact about the membership
 * and not about the block.
 *
 * **Five things in this feature are called a block, and only three are this one.** `BlockConfig` is this
 * row's `type` and `props` as a caller passes them to create one, `StoredBlock` is the same with the row's
 * id as every read hands it back, and `Block` and `has_block` are this entity and its edge. The `BLOCKS`
 * relation kind is unrelated — one *thread* blocking
 * another — and `blockResponse` is what the user sent back from an interactive block. Nothing may be
 * find-and-replaced across them.
 */
export interface BlockEntity {
  type: string;
  props: Record<string, any>;
}

/**
 * The next characters of a growing block's text, from the offset they start at.
 *
 * **The store's half of the shape the feed already sends.** A streamed block's text goes to the windows as
 * `(at, text)` and used to be *stored* whole, so every durable write re-wrote all of it and what reached
 * storage grew with the turn — 47.9x what the turn left behind, after a block became a row. A segment is
 * written once and never rewritten, so the text costs what the text is.
 *
 * `at` is absolute, so a segment is read by the same rule the window splices by: the text so far wins up to
 * `at` and the segment continues from there. The block's own `props.content` is the compacted prefix, and a
 * read is that followed by its segments in offset order.
 *
 * Segments are a turn's working state, not the record: `compactBlockText` folds them into `props.content`
 * when there are enough of them to read and again when the block finishes, so a finished block is exactly
 * what it was before this existed and costs nothing extra to read.
 */
export interface BlockTextEntity {
  at: number;
  text: string;
}

/**
 * The next characters of a message's own text, from the offset they start at.
 *
 * **The last growing thing in a turn that was stored whole.** A message's `text` is one attribute, so
 * every durable commit rewrote the whole reply and the cost grew with the turn — the shape `BlockText`
 * removed for a block's text and `ToolEntry` for its tool calls. This is the same move for the message,
 * and it is what lets the row's commit rate join the blocks' instead of being eight times slower to
 * afford the rewrite.
 *
 * `Message.text` stays the authoritative field — it is the one the text index reads — holding the
 * compacted prefix, with these carrying the tail. So `.search` is behind by at most one fold for a message
 * still streaming, where it used to be behind by one commit; a finished message is indexed whole.
 */
export interface MessageTextEntity {
  at: number;
  text: string;
}

/**
 * One tool call as the activity block lists it, as a row of its own.
 *
 * **An entry is patched, not appended to** — `running` to `ok`, `denied` or `error`, with its output
 * filled in when the tool answers — so it is an independently-mutating record, which is a row for the
 * same reason a block is one. It was a member of the block's `props.entries`, and an attribute is written
 * whole, so every later flush rewrote every entry: `details.output` holds the untruncated tool result, so
 * one read of a large file was written again once per subsequent tool event.
 *
 * `entryId` is the CLI's `tool_use_id`, which is what a patch arrives by and what the writer de-dupes on;
 * `id` is the engine's. The position is on the edge (`has_entry`'s `info.index`), as a block's is.
 *
 * The block keeps what is about the block — its label, state and artifact — and a read assembles these
 * into the `entries` its component draws.
 */
export interface ToolEntryEntity {
  entryId: string;
  nativeCall?: ToolActivityEntry['nativeCall'];
  nativeResult?: ToolActivityEntry['nativeResult'];
  tool: string;
  summary: string;
  status: 'running' | 'ok' | 'denied' | 'error' | 'interrupted';
  durationMs?: number;
  outputSummary?: string;
  details?: { input?: unknown; output?: string; error?: string };
}

// Tool-activity block — collapsible group of Claude Code tool calls within one turn.
// Replaces the prior per-tool `> 🔧 name` blockquote spam with a single compact
// group that shows a live status label while streaming and freezes to a summary
// line once the turn ends. See design doc in `.claude/plans/` for full rationale.
export interface ToolActivityEntry {
  /** Stable id. Usually the CLI's `tool_use_id`. */
  id: string;
  /** Tool name as reported by the CLI: Read, Write, Edit, Glob, Grep, Bash, … */
  tool: string;
  /** One-line human summary of the input (e.g. a truncated file path). */
  summary: string;
  /** Row status drives the per-row icon and label. */
  status: 'running' | 'ok' | 'denied' | 'error' | 'interrupted';
  /** Wall-clock duration once the tool has reported progress/completion. */
  durationMs?: number;
  /** One-line output summary if the tool reported one (e.g. "3 matches"). */
  outputSummary?: string;
  /** Native agent matched by structured journal identity, independent of the Agent call's launch result. */
  nativeAgent?: { id: string; ownerId?: string; sessionId?: string; name: string; status: string; statusText?: string; canStop?: boolean };
  /** Exact original print request, including while the tool is running. */
  nativeCall?: { uuid: string; sessionId: string };
  /** Exact original result row; structured output remains owned by the native process. */
  nativeResult?: { uuid: string; sessionId: string; outputFile?: string; assistantUuid?: string };
  /** Optional full details revealed when the row is expanded. */
  handbacks?: import('#features/code/common/native-handback.ts').ClaudeAgentHandback[];
  details?: { input?: unknown; output?: string; error?: string };
}

export interface ToolActivityBlockProps {
  /** Tool entries in arrival order. Append-only during the turn. */
  entries: ToolActivityEntry[];
  /**
   * Live status label shown when collapsed (e.g. "Reading 3 files…").
   *
   * **Derived, so nothing writes it.** It is `computeLabel(entries, state, phase)`, which the block that
   * shows it computes; storing it made every tool event a write of the block's row. Optional because a
   * block written before that was true may still carry one.
   */
  label?: string;
  /** Group state — drives spinner visibility and label tense. */
  state: 'streaming' | 'awaiting-response' | 'done' | 'error';
  /** Initial open/closed state. User toggles win after first interaction. */
  defaultOpen?: boolean;
  /** Optional pointer to a promoted artifact (Phase C). */
  artifactRef?: { artifactId: string; label: string };
}

// Thinking block — collapsible display of extended thinking content from Claude.
export interface ThinkingBlockProps {
  /** Accumulated thinking text. */
  content: string;
  nativeMessages?: readonly import('../../../content/actions/claude-code/_helpers/thinking-types.ts').ClaudeNativeThinkingMessage[];
  /** Collapsed header label (e.g. "Thinking…" or "Thought for 3s"). */
  label: string;
  /** Block state — drives spinner visibility. */
  state: 'streaming' | 'done';
  /** Initial open/closed state. Collapsed by default. */
  defaultOpen?: boolean;
}

// Button-group block types — canonical definitions live in the SDK

export interface FileReference {
  name: string;
  path: string;
  typeLabel: string;
  isImage: boolean;
  previewUrl?: string;
}

export interface ImageReference {
  url: string;
  name: string;
}

export type ContextReferenceType = 'thread' | 'document' | 'note' | 'task' | 'tasklist' | 'folder';

export interface ContextReference {
  refType: ContextReferenceType;
  refId: string;
  shortCode: string;
  label: string;
}

export interface MessageReferences {
  images?: ImageReference[];
  files?: FileReference[];
  context?: ContextReference[];
}

/**
 * Shapes a block can emit back to the backend when the user interacts
 * with it. Non-discriminated on purpose — text and choice blocks emit
 * raw primitives on submit (TextInput.vue:207, ChoiceInput.vue:225),
 * while approval and cancel blocks emit tagged objects
 * (InteractionContainer.vue:156-167). Wrapping the primitives into
 * `{ type: 'text', value: string }` etc. would be a wire-shape break,
 * so we encode the reality instead: a union of every observed shape
 * with no synthetic discriminator.
 *
 * Consumers MUST narrow before using the value, and each narrows where it
 * reads it rather than through a shared parser. Approval is the worked
 * example: `CC: Route Response` (content/actions/claude-code/route-response.ts)
 * counts a response as a deny only when it says so —
 * `approved === false || cancelled === true` — having already established
 * that it answers the pending control request it is routing.
 *
 * When adding a new block type, extend this union first and narrow at the
 * site that reads it.
 *
 * `blockResponse?: unknown` at the storage boundary is more defensive than
 * assuming the union is exhaustive; the event-level and field-level types use
 * the union, because every emit matches one of its arms.
 */
export type BlockResponse =
  | { buttonId: 'accept' | 'decline' | 'cancel'; content?: Record<string, import('#features/code/common/mcp-elicitation-form.ts').ClaudeMcpFormValue> }
  | { validationFailed: true }
  | { nativeQuestionAnswer: import('#features/code/common/native-question.ts').ClaudeQuestionAnswer; nativeQuestionDecision?: 'clarify'; nativeQuestionImages?: readonly import('#features/code/common/native-question.ts').ClaudeQuestionImage[]; nativeQuestionRenderToken?: string; nativeQuestionDraftStarted?: boolean }
  /** Approval buttons: InteractionContainer `handleApprove`/`handleDeny`. */
  | { approved: boolean; reason?: string }
  /** Cancel path: InteractionContainer `handleCancel`. */
  | { cancelled: true }
  /** Text input (single or multiline) and single-select choice emit a raw string. */
  | string
  /** Multi-select choice emits a raw string array (of choice ids). */
  | string[];

export interface MessageEntity extends BaseEntity {
  entityType: EARS.Entity.Message;
  /**
   * What the message says, and **the field both of its indexes read**: the text index `searchMessages`
   * ranks on (`search`), and the trigram index `containing` and `matching` answer from (`substrings`).
   *
   * **The trigram index has no caller in this repo, and is declared on purpose.** It was deleted once for
   * exactly that reason, which cost a measurement to undo, so the reason it is here is here: it is the
   * capability the Database console offers over a message's text, and what a reader would need before it
   * could be written. Keeping it is a decision rather than an oversight
   * (`docs/archive/plans/decisions.md`).
   *
   * It is affordable because a streamed reply is **appended** rather than rewritten: this field is written
   * on folds and when the turn finishes, about eight times a turn instead of thirty, so maintaining both
   * indexes costs ~9ms of a minute-long turn. Under the whole-field writes it replaced, the trigram index
   * alone was ~61% of a turn's write time — so if this field ever goes back to being written whole, that
   * is the figure to re-measure before assuming it is still cheap.
   *
   * A streaming message holds the compacted prefix here and the rest in `MessageText` children, so both
   * indexes are behind by at most one fold until the turn ends.
   */
  text: string;
  sender: 'user' | 'assistant' | 'system' | 'marker';
  timestamp: number;
  // Block-based interaction system
  responseTimestamp?: number; // Timestamp when the message was responded to
  blocks?: StoredBlock[];
  /**
   * Response data for block-based interactions. See the `BlockResponse`
   * union above for the full set of observed shapes. Always narrow
   * before use via a parse helper — the raw field is stored as the
   * exact value the frontend emitted, which may be a primitive
   * (string / string[]) or a tagged object.
   */
  blockResponse?: BlockResponse;
  forkable?: boolean;
  references?: MessageReferences;
  isCommand?: boolean;
  command?: string;
  /** Ephemeral UI state (e.g. 'queued' while waiting behind an active turn). */
  status?: 'queued' | 'cancelled' | null;
  /** Free-form per-message metadata. Feature-namespaced (e.g. `{ cliUuid: '...' }`). */
  context?: Record<string, unknown>;
  /** When true, collapse to a compact aside after the user responds. */
  autoHide?: boolean;
  /** When true, the collapsed aside aligns to the user (right) side. */
  asUser?: boolean;
  /** Backend-computed summary text shown when collapsed (e.g. "✓ Approved"). */
  asideText?: string;
  /** Caller-supplied context label for the collapsed aside (overrides auto-derived context). */
  asideContext?: string;
  /** When true, message is hidden because a marker message compacted it. */
  compacted?: boolean;
}

/**
 * Free-form per-thread scratchpad for features that need to persist small
 * amounts of state alongside a thread. Keys are namespaced by feature name
 * (e.g. `claudeCode`) so multiple features don't collide. Anything goes
 * under a feature key — this is intentionally untyped at the container
 * level so new contributors don't need to edit this file.
 */
export interface ThreadContext {
  claudeCode?: {
    nativeContinuation?: import('#features/code/be/services/claude-code/terminal-session.ts').ClaudeNativeContinuation
    retiredNativeMessages?: import('#features/code/common/native-notice.ts').ClaudeNativeMessageRetirements
    sessionId?: string;
    profile?: import('#features/code/common/native-profile.ts').ClaudeNativeProfile;
    lastTurnAt?: number;
    cwd?: string;
    // Persistent session data (single source of truth — artifact is derived)
    model?: string;
    startedAt?: number;
    turns?: number;
    totalCostUsd?: number;
    chatState?: string;
    toolCallCount?: number;
    permissionMode?: string;
    useWorktree?: boolean;
    sessionError?: string;
    [key: string]: unknown;
  };
  [featureKey: string]: unknown;
}

/**
 * The fields a thread declares, which apack.json names as Thread's shape. Its short code is not one of them: the
 * engine numbers it from the prefix Thread's entry declares, and the generated facade adds it to the row
 */
export interface ThreadShape extends BaseEntity {
  entityType: EARS.Entity.Thread;
  topic: string;
  instructions: string;
  sideTopics?: string[];
  timestamp: number;
  lastMessageTimestamp?: number;
  lastVisitedTimestamp?: number;
  status: string; // Dynamic statuses from settings
  tags?: string[]; // Tag names from settings
  forcedMode?: string; // Forced mode name for this thread
  pinned?: boolean; // Thread tab should stay pinned in the UI
  archived?: boolean; // Thread is archived and hidden from lists
  chatState?: string; // Chat state indicator (idle, working, paused, error, success)
  context?: ThreadContext; // Free-form per-feature state (e.g. claudeCode.sessionId)
}

export interface ArtifactEntity extends BaseEntity {
  /** Optional display colour, set when the artifact is created. */
  color?: string;
  entityType: EARS.Entity.Artifact;
  title?: string;
  // biome-ignore lint/suspicious/noExplicitAny: Content can be various types
  content: string | any;
  artifactType: ArtifactType;
}

/** The kinds a thread links to another thread with */
export const ThreadRelations = [EARS.RelKind.PARENT_OF, EARS.RelKind.BLOCKS, EARS.RelKind.DUPLICATES] as const;
export type ThreadRelation = typeof ThreadRelations[number];
/**
 * A link as the link form names it, from the thread it is on: a kind it links out with, or `blocked by`, the other
 * thread's `blocks` link to it. A block is stored one way only, so a loop of blocks is one walk of one kind
 */
export type ThreadLinkRelation = ThreadRelation | 'blocked by';

export type ThreadLinkItem = Pick<ThreadEntity, 'id' | 'status' | 'timestamp' | 'topic'> & {
  shortCode: ThreadTypeShortCode;
  relation: ThreadLinkRelation
};

export type ThreadEditFields = Simplify<
  Pick<ThreadEntity, 'topic' | 'instructions'>
  & { status?: ThreadEntity['status'] }
  & { tags?: string[] }  // Just tag names
  & { context?: ThreadContext }  // Free-form per-feature state (see ThreadContext)
  & ThreadLinkedFields
>;
export type ThreadLinkedFields = {
  linkedThreads?: ThreadLinkItem[];
}

export type ThreadCreateData = Simplify<
  ThreadEditFields
  & {
    role?: EARS.RoleKind;  // Optional role to grant (e.g., for special threads like birth)
    forcedMode?: string;  // Optional forced mode name for special threads
    pinned?: boolean;  // Pin the thread tab in the UI
  }
>;
export type ThreadViewData = Simplify<
  ThreadCreateData
  & {
    id: ThreadEntity['id'];
    /** `''` while the view holds a thread not yet created */
    shortCode: ThreadTypeShortCode | '';
    status: ThreadEntity['status'];
    timestamp: ThreadEntity['timestamp'];
    archived?: ThreadEntity['archived'];
    lastMessageTimestamp?: ThreadEntity['lastMessageTimestamp'];
    messages?: ThreadExtendedData['messages'];
  }
>;

export type ThreadExtended = Simplify<ThreadEntity & ThreadExtendedData & { parentId?: string }>;
export type ThreadExtendedData = ThreadLinkedFields & {
  messages?: Partial<MessageEntity>[];
  tags?: string[];  // Tag names from thread entity
  // Core fields included so SET_VIEW_DATA can populate the view even when
  // the thread isn't in the frontend's context.threads list.
  topic?: string;
  instructions?: string;
  status?: string;
  pinned?: boolean;
  archived?: boolean;
  shortCode?: ThreadTypeShortCode;
  timestamp?: number;
  lastMessageTimestamp?: number;
}

/** A thread as a read gives it back: its declared fields and its short code */
export type ThreadEntity = PackShapes['Thread'];

/** A thread's short code, `THR-<n>`: the engine numbers it with the prefix Thread's apack.json entry declares */
export type ThreadTypeShortCode = ShortCodeOf<'Thread'>;


// ---- Chat/Agent types (merged from agent system) ----

export type AgentThreadData = {
  id?: ThreadEntity['id'];
  shortCode?: ThreadTypeShortCode;
  topic: ThreadEntity['topic'];
  instructions: ThreadEntity['instructions'];
  status: ThreadEntity['status'];
  timestamp: ThreadEntity['timestamp'];
  messages: ThreadExtendedData['messages'];
  artifacts: ArtifactEntity[];
  forcedMode?: ThreadEntity['forcedMode'];
  pinned?: boolean;
  chatState?: string;
  context?: ThreadContext;
}


/**
 * A thread as the chat shows it, without its messages: the \`chat\` view. The page of messages it lists is ids in
 * display order (queued last); each message's content is its own \`message\` view, so streaming text into one re-runs
 * that view alone and leaves the page, which reads no message's content, where it is.
 */
export type ChatPage = Omit<AgentThreadData, 'id' | 'messages' | 'artifacts'> & {
  id: ThreadEntity['id'];
  messageIds: EARS.EntityId[];
  /** Whether messages older than the page's first exist */
  hasMore: boolean;
};

/** A thread as its detail page shows it: its fields, its links, and its messages' ids (the \`detail\` view) */
export type ThreadDetailView = Omit<ThreadExtendedData, 'messages'> & {
  id: ThreadEntity['id'];
  messageIds: EARS.EntityId[];
};

/** An open tab's thread: its label, whether it is pinned, and its artifacts (the \`tab\` view) */
export type ThreadTabView = {
  topic: string;
  pinned?: boolean;
  artifacts: ArtifactItem[];
};

/** What a window's chat starts from: the thread to open, the tabs every window opens, and the settings */
export type ChatStart = {
  currentThreadId: ThreadEntity['id'] | null;
  tabs: Array<{ id: ThreadEntity['id']; label: string; pinned?: boolean }>;
  /** The threads feature's settings now; each change after reaches the surface as \`FEATURE_SETTINGS_UPDATED\` */
  settings: ThreadsSettings;
};


export interface Tab {
  id: string;
  label: string;
  artifacts: ArtifactItem[];
  selectedArtifactId?: string;
  pinned?: boolean;
  groupId?: string;
}

export type ArtifactType = string;

// ─── Claude Code artifact content shapes ─────────────────────────────────────
// Documentation types — `ArtifactEntity.content` is `any` at the storage
// layer, these shapes just describe the expected payload for each artifact
// so renderers can be written against a known structure.

export interface ClaudeSessionArtifactContent {
  /** Claude CLI session id (empty string until the first system/init event). */
  sessionId: string;
  /** Model name reported by the CLI ("claude-sonnet-4-6" etc.). */
  model: string;
  /** Working directory the CLI is running in. */
  cwd: string;
  /** Epoch ms when the session artifact was created. */
  startedAt: number;
  /** Epoch ms of the most recent turn. */
  lastTurnAt: number;
  /** Number of turns executed in this session. */
  turns: number;
  /** Running cost total in USD across all turns. */
  totalCostUsd: number;
  /** High-level chat state. Drives the status indicator and pause button. */
  chatState: 'idle' | 'working' | 'paused';
  /** Total tool calls across all turns in this session. */
  toolCallCount: number;
  /** Last 3 tools executed (rolling window, most recent last). */
  recentTools?: Array<{ name: string; summary: string; at: number }>;
  /**
   * Permission policy for the next turn. Mutated by the user via the
   * session artifact's segmented control in the right panel and read by
   * `chat.ts` at action entry. The three useful values are:
   *   - `'default'` — CLI emits `can_use_tool` per Edit/Write/Bash (Ask mode)
   *   - `'acceptEdits'` — CLI auto-approves Edit/Write (Auto mode); Bash still prompts
   *   - `'plan'` — read-only; CLI produces a plan, makes no file changes
   * Other `PermissionMode` variants are allowed by the type but not
   * surfaced in the UI. Optional for backwards compat with artifacts
   * persisted before this field existed; readers coalesce to `'default'`.
   */
  permissionMode?: PermissionMode;
  /** Threshold percentages that have already fired an alert (avoids re-alerting). */
  alertedThresholds?: number[];
  /** Full context usage breakdown from CLI `/context` query (populated after each turn). */
  contextUsage?: {
    model: string;
    totalTokens: number;
    maxTokens: number;
    percentage: number;
    categories: Array<{ name: string; tokens: number; percentage: number }>;
    memoryFiles?: Array<{ type: string; path: string; tokens: number }>;
    skills?: Array<{ name: string; source: string; tokens: number }>;
  };
}

export interface DiffArtifactContent {
  files: Array<{
    path: string;
    /** Unified diff text for this file. */
    patch: string;
    added: number;
    removed: number;
    changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  }>;
  /** Aggregate summary e.g. "12 files, +420 -87". */
  summary: string;
  /**
   * For an agent's turn, what it changed against the copy of the working tree taken as it started, which taking
   * it back restores (`Take Back Turn`); `takenBack` once it has been
   */
  turn?: {
    checkpoint: string;
    changes: { path: string; change: 'added' | 'modified' | 'deleted' }[];
    takenBack?: boolean;
  };
}

/** A plan artifact's status: the plan-approval block moves it from draft */
export type PlanStatus = 'draft' | 'approved' | 'in-progress' | 'completed' | 'rejected';

/** A plan artifact's content, as the plan action helper writes it and the plan viewer reads it */
export interface PlanArtifactContent {
  /** Raw markdown notes body. Phase D-min uses this as the only content field. */
  notes: string;
  /** Overall plan status. Approve/Reject buttons mutate this. */
  status: PlanStatus;
  /** Structured steps. Phase D-min leaves this empty; full Phase D will parse from notes. */
  steps: Array<{
    id: string;
    title: string;
    description?: string;
    status: 'pending' | 'in-progress' | 'done' | 'skipped';
  }>;
  /** Git branch the plan was created on. */
  branch?: string;
  /** PR number associated with this plan. */
  prNumber?: string;
}

// ── This feature's settings ───────────────────────────────────────────────
// Its own shape, which the app stores without knowing: the app owns the document, each feature its slice.
export interface AgentPhase {
  id: string;
  name: string;
  description: string;
  color?: string; // optional hex (e.g. '#3B82F6') — tints the chat phase selector
}

export interface AgentMode {
  id: string;
  name: string;
  description: string;
  phases?: AgentPhase[];
  hidden?: boolean;
  disabled?: boolean;
}

export interface QuickPrompt {
  id: string;
  text: string;
}

// ── Settings types ────────────────────────────────────────────────────────

export interface ThreadStatusOption {
  label: string;
  color: string; // Hex color value
}

export interface ThreadTagOption {
  name: string;
  color?: string; // Optional hex color value
}

export interface ChatStateConfig {
  id: string;
  label: string;
  color: string;
  busy: boolean;
}

export type ThreadsSettings = import('#generated/settings.ts').SettingsOf<'threads'>;

export type AgentSettings = ThreadsSettings['chat'];

// System-private entity type

export type ClaudeUiMountRequest = { type: 'CLAUDE_UI_MOUNT'; promptFocused: boolean; threadId: string; mountId: string; resumeKey?: string; nativeView?: import('#features/code/common/native-terminal.ts').ClaudeNativeAgentUiTarget; backgroundView?: import('#features/code/common/native-background.ts').ClaudeBackgroundUiTarget; messageIds?: string[]; userExpansion?: Record<string, boolean>; blockExpansion?: Record<string, number[]> }

export type ClaudeUiViewRequest =
  | ({ type: 'CLAUDE_UI_KEY'; threadId: string; mountId: string; attachmentId: string; sequence: number } & import('#features/code/be/services/claude-code/ui-controls.ts').ClaudeUiActionKeyRequest)
  | { type: 'CLAUDE_UI_AGENTS_GESTURE'; threadId: string; mountId: string; sequence: number; revision: number }
  | { type: 'CLAUDE_UI_BACKGROUND_REVIEW'; threadId: string; mountId: string; revision: number; panelId: string; sourceRevision: string; decision: 'confirm' | 'cancel' }
  | { type: 'CLAUDE_UI_SETTINGS'; threadId: string; mountId: string; revision: number; panelId: string; requestId: string; action: import('#features/code/common/native-settings.ts').ClaudeSettingsOperation }
  | { type: 'CLAUDE_UI_COMMAND_PANEL'; threadId: string; mountId: string; revision: number; panelId: string; rewindDraftAdopted?: true; text?: string; rewind?: import('#features/code/common/native-rewind.ts').ClaudeRewindAction }
  | { type: 'CLAUDE_UI_COMMAND_DECISION'; threadId: string; mountId: string; revision: number; commandId: string; decision: 'confirm' | 'cancel' }
  | { type: 'CLAUDE_UI_AGENT_HISTORY'; threadId: string; mountId: string; before: string }
  | { type: 'CLAUDE_UI_BACKGROUND_REWIND'; threadId: string; mountId: string; attachmentId: string; revision: number }
  | { type: 'CLAUDE_UI_AGENT_INPUT'; threadId: string; mountId: string; attachmentId: string; revision: number; text: string }
  | ({ type: 'CLAUDE_PROMPT_HOST_RESPONSE'; threadId: string; mountId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudePromptHostResponse)
  | ({ type: 'CLAUDE_UI_FOCUS'; threadId: string; mountId: string; attachmentId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiFocusEvent)
  | ({ type: 'CLAUDE_PROMPT_AUTOCOMPLETE'; threadId: string; mountId: string; attachmentId: string } & ClaudePromptCompletionRequest)
  | ({ type: 'CLAUDE_PROMPT_EDIT'; threadId: string; mountId: string; attachmentId: string } & ClaudePromptEdit)
  | ({ type: 'CLAUDE_UI_NOTICE'; threadId: string; mountId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiNoticeEvent)
  | ({ type: 'CLAUDE_UI_TRANSCRIPT_LAYOUT'; threadId: string; mountId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiTranscriptLayout)
  | ({ type: 'CLAUDE_UI_SCROLL'; threadId: string; mountId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiScrollEvent)
  | ({ type: 'CLAUDE_UI_PANE'; threadId: string; mountId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiPaneEvent)
  | ClaudeUiMountRequest
  | { type: 'CLAUDE_UI_UNMOUNT'; threadId: string; mountId: string; resumeKey?: string }
  | ({ type: 'CLAUDE_UI_CLIENT'; threadId: string; mountId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiClientEvent)
  | ({ type: 'CLAUDE_UI_FIELD'; threadId: string; mountId: string } & import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiFieldEvent)
  | { type: 'CLAUDE_UI_APPROVAL_ANSWER'; threadId: string; mountId: string; frameId: string; answer: import('#features/code/common/native-approval.ts').ClaudeUiApprovalAnswer }
  | { type: 'CLAUDE_UI_QUESTION_REJECT'; threadId: string; mountId: string; messageId: string; token: string }
  | { type: 'CLAUDE_UI_QUESTION_PAUSE'; threadId: string; mountId: string; messageId: string; token: string }
  | { type: 'CLAUDE_UI_DECISION_PAUSE'; threadId: string; mountId: string; scope: import('#features/code/common/native-decision-pause.ts').ClaudeDecisionPauseScope }
  | { type: 'CLAUDE_UI_QUESTION_PARTIAL'; threadId: string; mountId: string; messageId: string; token: string; sequence: number; answer: import('#features/code/common/native-question.ts').ClaudeQuestionPartialAnswer; images?: readonly import('#features/code/common/native-question.ts').ClaudeQuestionImage[] }
  | { type: 'CLAUDE_UI_QUESTION_ANSWER'; threadId: string; mountId: string; messageId: string; token: string; decision?: 'clarify'; images?: readonly import('#features/code/common/native-question.ts').ClaudeQuestionImage[]; answer: import('#features/code/common/native-question.ts').ClaudeQuestionAnswer }
  | { type: 'CLAUDE_UI_PRESS'; threadId: string; mountId: string; actionId: string; href?: string };

/**
 * A message a search of the threads matched: where it is, and a window of its text around the first match, with each
 * match's place in the window, start and end in UTF-16 units, as a string's indexes count them
 */
export interface MessageSearchResult {
  messageId: string;
  threadId: string;
  topic: string;
  sender: MessageEntity['sender'];
  timestamp: number;
  snippet: string;
  marks: Array<[start: number, end: number]>;
  /** Whether the window starts after the text does, or ends before it */
  clippedStart: boolean;
  clippedEnd: boolean;
}

export type IncomingThreadsEvents =
  | import('./claude-terminal-views.ts').ClaudeTerminalViewRequest
  | ClaudeUiViewRequest
  | { type: 'VIEW_THREAD'; threadId: string }
  | { type: 'SET_CLAUDE_CHANNELS'; threadId: string; channels: string[] }
  | { type: 'PAUSE_TURN'; threadId: string; nativePause?: import('#features/code/common/native-terminal.ts').ClaudeNativePauseScope }
  | { type: 'INTERACTIVE_MSG_RESPONSE'; messageId: string; threadId: string; response: any }
  | { type: 'REVERT_THREAD'; messageId: string; threadId: string; restoreFiles?: boolean; userCliUuid?: string }
  | { type: 'SUMMARIZE_THREAD'; messageId: string; threadId: string }
  | { type: 'TOGGLE_COMPACTED'; markerId: string; compacted: boolean }
  | { type: 'DELETE_MESSAGE'; messageId: string }
  | { type: 'FORWARD_BRAIN_EVENT'; eventType: string; payload?: any }
  | { type: 'CLIENT_CONNECTED' }
  | { type: 'THREAD_DELETED'; threadId: string }

/** A message a user sends in the chat, to a thread or to start one */
export type UserMessage = { text: string; mode?: string; phase?: string; threadId?: string; references?: { images?: { url: string; name: string }[]; files?: { name: string; path: string; typeLabel: string; isImage: boolean }[]; context?: { refType: 'thread' | 'document' | 'note' | 'task' | 'tasklist' | 'folder'; refId: string; shortCode: string; label: string }[] }; cwdOverride?: string; forceDirectoryPicker?: boolean };

/** A slash command a user runs in the chat, in a thread or to start one */
export type UserCommand = { command: string; text: string; mode?: string; phase?: string; threadId?: string; references?: { images?: { url: string; name: string }[]; files?: { name: string; path: string; typeLabel: string; isImage: boolean }[]; context?: { refType: 'thread' | 'document' | 'note' | 'task' | 'tasklist' | 'folder'; refId: string; shortCode: string; label: string }[] }; cwdOverride?: string };

/** Where a message or a command went: the thread, and whether sending it started that thread */
export type MessageSent = { threadId: EARS.EntityId; started: boolean };

export type ClaudeVimRequest = {
  threadId: string
  mountId: string
  attachmentId: string
  input?: ClaudeUiVimInput
}

export type ClaudeDraftVimRequest = {
  draftId: string
} & (
  { operation: 'release' }
  | { operation: 'edit'; cwd?: string; input?: ClaudeUiVimInput; background?: {
    threadId: string; mountId: string; sessionId: string; continuedInSessionId: string; jobId: string; pid: number
  } }
)

export type ClaudeMemoryRequest = {
  threadId: string;
  mountId: string;
  attachmentId: string;
  ownerId: string;
  sessionId: string;
  action: { kind: 'read' } | { kind: 'setAutoMemory' | 'setAutoDream'; enabled: boolean } | import('#features/code/be/services/claude-code/memory-files.ts').ClaudeMemoryFileAction;
};

/**
 * What the threads system answers. What it stores is its views (\`be/views.ts\`); a window's writes and commands are
 * asks, answered to the window that made them.
 */
export type ThreadsAsks = {
  EDIT_CLAUDE_QUEUED_PROMPT: { args: import('./claude-terminal-views.ts').ClaudeQueuedPromptEdit };
  CLAUDE_PRINT_MCP: {
    args: import('#features/code/common/print-mcp-authentication.ts').ClaudePrintMcpRequest;
    answer: import('#features/code/common/print-mcp-authentication.ts').ClaudePrintMcpReply;
  };
  CLAUDE_VIM: { args: ClaudeVimRequest; answer: { state: ClaudeUiVimState; edit?: ClaudeUiVimEdit } };
  CLAUDE_DRAFT_VIM: { args: ClaudeDraftVimRequest; answer: { state: ClaudeUiVimState; edit?: ClaudeUiVimEdit } };
  CLAUDE_MEMORY: { args: ClaudeMemoryRequest; answer: { dialog?: import('#features/code/be/services/claude-code/host-controls.ts').ClaudeMemoryDialog; saved?: boolean; path?: string } };
  READ_CLAUDE_SESSION_TITLE: { args: { threadId: string; sessionId: string }; answer: { title?: string } };
  SET_CLAUDE_PERMISSION_MODE: { args: { threadId: string; mode: PermissionMode } };
  CREATE_THREAD: { args: { topic: string; tags?: string[]; instructions: string; linkedThreads?: { id: string; relation: ThreadLinkRelation }[]; parentThreadId?: string }; answer: { id: EARS.EntityId } };
  UPDATE_THREAD_STATUS: { args: { threadId: string; status: string } };
  UPDATE_THREAD_FIELD: { args: { threadId: string; key: string; value: any } };
  DELETE_THREAD: { args: { threadId: string } };
  SET_THREAD_PARENT: { args: { childIds: string[]; parentId: string } };
  EXPORT_THREADS: { args: { directory: string }; answer: { filePath: string; threadCount: number } };
  /** Imported with what could not be, unless nothing could, which fails */
  IMPORT_THREADS: { args: { directory: string }; answer: { count: number; errors?: string[] } };
  /** A thread opened in the chat, and marked visited; one that is gone fails, naming it */
  OPEN_THREAD_CHAT: { args: { threadId: string; restore?: boolean }; refuses: { 'not-found': { threadId: string } } };
  USER_MSG: { args: UserMessage; answer: MessageSent };
  USER_COMMAND: { args: UserCommand; answer: MessageSent };
  /** A thread forked from a message, which every window is told to show */
  FORK_THREAD: { args: { messageId: string; threadId?: string; threadTopic?: string }; answer: { threadId: EARS.EntityId } };
  /** Revert after native history validation and acknowledge the requesting composer. */
  APPLY_THREAD_REVERT: { args: { messageId: string; threadId: string; restoreFiles?: boolean; userCliUuid?: string }; refuses: { 'rejected': { threadId: string } } };
  /** What a window's chat starts from */
  GET_CHAT_START: { answer: ChatStart };
};

/**
 * What the threads system sends every window: a thread to show (one a flow opened, a first message started, or a
 * fork), the streamed reply's feed, and the few notifications a flow sends a window, none of which carries a row.
 */
export type OutgoingThreadsEvents =
  | { type: 'CLAUDE_UI_KEY_RESULT'; threadId: string; mountId: string; attachmentId: string; sequence: number; handled: boolean; actionKeys?: ClaudeUiMountState['actionKeys'] }
  | import('./claude-terminal-views.ts').ClaudeTerminalViewReply
  | { type: 'CLAUDE_PROMPT_COMPLETIONS'; threadId: string; mountId: string; attachmentId: string; result: ClaudePromptCompletionReply }
  | { type: 'CLAUDE_PROMPT_STATE'; threadId: string; mountId: string; attachmentId: string; result: ClaudePromptReply }
  | { type: 'CLAUDE_PROMPT_HOST_REQUEST'; threadId: string; mountId: string; request: import('#generated/types.ts').ClaudePromptHostRequest }
  | { type: 'CLAUDE_UI_FOCUS_STATE'; threadId: string; mountId: string; attachmentId: string; result: import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiFocusReply }
  | { type: 'CLAUDE_UI_STATE'; threadId: string; mountId: string; resumeKey: string; attachmentId?: string; state: ClaudeUiMountState }
  | { type: 'CLAUDE_UI_LEASE_EXPIRED'; threadId: string; mountId: string; resumeKey: string }
  /** Open this thread in the chat, in every window: one a flow opened, a first message or command started, or a fork */
  | { type: 'SHOW_THREAD'; threadId: EARS.EntityId; restore?: boolean }
  /**
   * The next characters of a streamed reply, for every window showing that message.
   *
   * **The feed, not the row** (G1). A streamed reply used to reach a window by writing the whole accumulated
   * text to EARS every 80 ms, which is `flushes x final size / 2` bytes — 15 MB for a 40 KB reply over a
   * minute, measured, and quadratic in reply length. The row is still written, on a slower clock and at the
   * end, so a crash loses seconds rather than the reply; what arrives every 80 ms is this, the delta.
   *
   * `at` is the offset the delta starts at, so a window can splice it onto whatever the message's view last
   * gave it and a window that opened mid-stream can tell it has no run to append to — it shows the row until
   * the next durable write catches it up. `done` is the last one: the row is written before it is sent.
   */
  | { type: 'MESSAGE_TEXT_APPENDED'; messageId: EARS.EntityId; at: number; text: string; done?: true }
  /**
   * The next characters of a growing block, the same feed for the field that grows rather than changes.
   *
   * `block` names which of the message's blocks the run belongs to, since a message holds several. A
   * block's label, state and re-projected lists are rewrites and travel on the row; this carries growth.
   */
  | { type: 'MESSAGE_BLOCK_TEXT_APPENDED'; messageId: EARS.EntityId; blockId: EARS.EntityId; at: number; text: string; done?: true }
  // A flow's notifications to every window: what the chat's input offers, and a state flashed beside a thread
  | { type: 'SET_MODE'; mode: string }
  | { type: 'SET_PHASE'; phase: string; threadId?: string; source?: 'native' }
  | { type: 'FLASH_CHAT_STATE'; threadId: string; stateId: string; durationMs?: number }

export interface ThreadsContext {}
