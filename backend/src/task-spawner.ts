import { spawn, IPty } from 'node-pty';
import { resolveClaudeSpawn } from './claude-cli-resolver.js';
import { EventEmitter } from 'events';
import { Task, TaskState, TaskGitState, WaitingInputType, BackendType, PORTS, TaskTokenUsage, stripTerminalQueries, incompleteEscapeSuffixStart } from '@claudia/shared';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, renameSync, appendFileSync, statSync, openSync, readSync, closeSync } from 'fs';
import { writeFile as writeFileAsync, rename as renameAsync, unlink as unlinkAsync, appendFile as appendFileAsync, stat as statAsync, open as openAsync, readFile as readFileAsync, mkdir as mkdirAsync } from 'fs/promises';
import { tmpdir, homedir, cpus, CpuInfo } from 'os';
import { readHandoffMark } from './export-import/handoff.js';
import { execFile, execFileSync, execSync } from 'child_process';
import { atomicWriteFileSync, atomicWriteFileAsync } from './utils/atomic-write.js';
import { loadVersioned, type VersionedFile } from './utils/schema-version.js';
import { buildSettingsLocalContent } from './settings-local.js';
import { buildClaudePrivacyArgs, ensurePrivacySettingsFile } from './claude-privacy.js';
import { ConfigStore, ClaudeCodeSwitches } from './config-store.js';
import { captureGitStateBefore, captureGitStateAfter, revertTaskChanges } from './git-utils.js';
import { sanitizePrompt, decodeHtmlEntities } from './validation.js';
import { createLogger } from './logger.js';
import { getSharedMcpToken } from './mcp-auth.js';
import { CodeBackend, BackendTask, createBackend } from './backends/index.js';
import { resolveAgentCapabilities } from './agents/index.js';
import { claudeSessionDir, claudeProjectsRoot } from './backends/claude-code-backend.js';
import { LearningsStore, LearningSearchResult } from './learnings-store.js';
import { getConversationHistory } from './conversation-parser.js';
import { getTaskTokenUsage } from './token-parser.js';
import { classifyEnterOutcome, hasActiveTurnIndicator, hasChoiceDialog, isReadyForInitialInput as detectReadyForInitialInput } from './task-state-detection.js';
import { randomBytes, randomUUID } from 'crypto';
import { SharedMcpManager } from './shared-mcp-manager.js';
import {
    selectTasksToDisconnect,
    measureRssByPid,
    budgetBytesFromPct,
    formatMB,
    computeCpuBusyPct,
    DEFAULT_BUDGET_PCT,
    DEFAULT_MIN_LIVE,
    GuardCandidate,
    SHEDDABLE_STATES,
} from './memory-guard.js';

/**
 * Identify a Playwright MCP entry so it can be routed to the shared HTTP
 * server. Matches on the package in argv rather than the server name alone,
 * since users can rename servers in their config.
 */
function isPlaywrightMcpServer(server: { name: string; args?: string[] }): boolean {
    if (server.args?.some(a => a.includes('@playwright/mcp'))) return true;
    return server.name === 'playwright';
}

const logger = createLogger('[TaskSpawner]');

// On Windows, node-pty defaults to ConPTY. Some enterprise EDR software (e.g.
// CrowdStrike Falcon) hooks ConPTY's console I/O and can stall stdin delivery to
// the child process while it is mid-turn — the symptom is that input typed/pasted
// into a busy Claude session is never consumed until the turn ends. Setting
// CLAUDIA_USE_WINPTY=1 forces node-pty to use the winpty backend instead, whose
// stdin path EDR may not intercept the same way. No effect off Windows.
const USE_WINPTY = process.platform === 'win32' && process.env.CLAUDIA_USE_WINPTY === '1';
if (USE_WINPTY) {
    logger.info('CLAUDIA_USE_WINPTY=1 set — spawning PTYs with winpty (useConpty:false) instead of ConPTY');
}

/**
 * How long the fallback session-file watcher keeps polling before giving up.
 * Only a fallback path now that tasks pre-assign their session id via --session-id.
 */
export const SESSION_CAPTURE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Map legacy permission mode values to actual Claude Code CLI values.
 * Claude CLI --permission-mode accepts: acceptEdits, bypassPermissions, default, dontAsk, plan
 * Old Claudia UI used: plan, safe, dangerous, auto
 */
const PERMISSION_MODE_MAP: Record<string, string> = {
    // Legacy values → actual CLI values
    'safe': 'acceptEdits',
    'dangerous': 'bypassPermissions',
    'auto': 'dontAsk',
    // These are already valid CLI values (pass through)
    'plan': 'plan',
    'default': 'default',
    'acceptEdits': 'acceptEdits',
    'bypassPermissions': 'bypassPermissions',
    'dontAsk': 'dontAsk',
};

/**
 * Build CLI args from ClaudeCodeSwitches config.
 * Returns args to push into the claudeArgs array.
 */
export function buildClaudeCodeSwitchArgs(switches: ClaudeCodeSwitches): string[] {
    const args: string[] = [];

    if (switches.verbose) {
        args.push('--verbose');
    }

    if (switches.maxTurns != null && switches.maxTurns > 0) {
        args.push('--max-turns', String(switches.maxTurns));
    }

    if (switches.maxBudgetUsd != null && switches.maxBudgetUsd > 0) {
        args.push('--max-budget-usd', String(switches.maxBudgetUsd));
    }

    if (switches.permissionMode) {
        const cliMode = PERMISSION_MODE_MAP[switches.permissionMode] || switches.permissionMode;
        args.push('--permission-mode', cliMode);
        logger.info(`Permission mode: "${switches.permissionMode}" → CLI: "${cliMode}"`);
    }

    if (switches.allowedTools && switches.allowedTools.trim()) {
        args.push('--allowedTools', switches.allowedTools.trim());
    }

    if (switches.disallowedTools && switches.disallowedTools.trim()) {
        args.push('--disallowedTools', switches.disallowedTools.trim());
    }

    if (switches.appendSystemPrompt && switches.appendSystemPrompt.trim()) {
        args.push('--append-system-prompt', switches.appendSystemPrompt.trim());
    }

    if (switches.defaultModel && switches.defaultModel.trim()) {
        args.push('--model', switches.defaultModel.trim());
    }

    return args;
}

/** On Windows, node-pty requires the .exe extension to find executables */
const isWindows = process.platform === 'win32';
function exe(name: string): string {
    return isWindows ? `${name}.exe` : name;
}

/** Window and cap for the context-destroying-input (/clear, /compact, /reset) throttle. */
export const DESTRUCTIVE_INPUT_WINDOW_MS = 30_000;
export const DESTRUCTIVE_INPUT_MAX_PER_WINDOW = 1;

/** True if `data` is a context-destroying slash command (/clear, /compact, /reset). */
export function isContextDestroyingInput(data: string): boolean {
    const cmd = data.replace(/[\r\n]+$/, '').trim();
    return /^\/(clear|compact|reset)\b/i.test(cmd);
}

/**
 * Decide whether a context-destroying command should be blocked as runaway input.
 * Pure: the caller supplies the recent-timestamp list and the current time; this
 * prunes entries outside the window, records `now`, and reports whether the count
 * now exceeds the per-window cap. The updated list is returned for the caller to
 * store. Internal re-deliveries must NOT be passed through here — the external
 * entry point already counted the command, so re-counting it would spuriously
 * trip the guard and drop a legitimate command.
 */
export function evaluateDestructiveInputThrottle(
    recentTimestamps: number[],
    now: number,
    windowMs: number = DESTRUCTIVE_INPUT_WINDOW_MS,
    maxPerWindow: number = DESTRUCTIVE_INPUT_MAX_PER_WINDOW,
): { blocked: boolean; timestamps: number[] } {
    const recent = recentTimestamps.filter(t => now - t < windowMs);
    const blocked = recent.length >= maxPerWindow;
    // Only DELIVERED commands count toward the window. Recording blocked
    // attempts re-armed the window on every retry, so a user re-typing a
    // swallowed /clear stayed blocked indefinitely until they paused >30s.
    if (!blocked) recent.push(now);
    return { blocked, timestamps: recent };
}

export interface ReconnectDeliveryPlan {
    /** What to deliver once Claude signals ready: 'continue', the user's message, or null. */
    deliverOnReady: string | null;
    /** Inputs to deliver, in order, after the initial delivery completes and the task is idle. */
    followupInputs: string[];
    /** True if there is anything to deliver (initial prompt/continuation). */
    needsDelivery: boolean;
}

/**
 * Decide what a reconnecting task should deliver.
 *
 * - Interrupted mid-turn (`shouldContinue`): resume by delivering a `'continue'`
 *   first, then re-deliver the user's typed message (if any) once the continuation
 *   settles back to idle — never silently drop the user's message.
 * - Otherwise: deliver the user's typed message (if any) on ready.
 *
 * The trailing newline is stripped from `pendingInput` — the delivery path appends
 * Enter itself (via sendPromptWithRetry / writeToTask).
 */
export function planReconnectDelivery(opts: {
    shouldContinue: boolean;
    pendingInput?: string;
}): ReconnectDeliveryPlan {
    const queuedInput = opts.pendingInput ? opts.pendingInput.replace(/[\r\n]+$/, '') : '';
    if (opts.shouldContinue) {
        return {
            deliverOnReady: 'continue',
            followupInputs: queuedInput ? [queuedInput] : [],
            needsDelivery: true,
        };
    }
    const deliverOnReady = queuedInput || null;
    return { deliverOnReady, followupInputs: [], needsDelivery: deliverOnReady != null };
}

/**
 * Check if Claude Code CLI is installed and available
 */
export function checkClaudeCodeInstalled(): { installed: boolean; version?: string; error?: string } {
    try {
        const { command, prefixArgs } = resolveClaudeSpawn();
        const versionCmd = command === process.execPath
            ? `"${command}" "${prefixArgs[0]}" --version`
            : `${command} ${prefixArgs.join(' ')} --version`.trim();
        const version = execSync(versionCmd, { encoding: 'utf8', timeout: 5000 }).trim();
        return { installed: true, version };
    } catch (error) {
        return {
            installed: false,
            error: 'Claude Code CLI is not installed. Please install it from: https://claude.ai/code'
        };
    }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Default persistence file path
/**
 * Age past which an ARCHIVED task's history file may be swept.
 *
 * Default 0 = disabled. History is user-visible scrollback, so reclaiming it
 * is opt-in rather than something a version bump does silently. Set
 * HISTORY_RETENTION_DAYS to enable; only archived tasks are ever considered.
 */
const DEFAULT_HISTORY_RETENTION_DAYS = 0;

/** Grace period after startup before the idle reaper acts. */
const REAP_STARTUP_GRACE_MS = 10 * 60 * 1000;

/**
 * States the idle reaper may disconnect. Everything here holds a live PTY —
 * a Claude CLI plus its MCP children — so leaving them parked indefinitely is
 * what let agents accumulate for days.
 *
 * `waiting_input` is included deliberately: it means the task is blocked on a
 * human who, past the threshold, has not returned. Reaping only disconnects —
 * metadata and sessionId survive and the task resumes on demand — so the cost
 * of reaping a task the user did want is one reconnect.
 *
 * `busy` is excluded (real work in flight) and `exited` is excluded (no process
 * left to reclaim; those are freed in the exit handler instead).
 *
 * Same set the resource guard uses (memory-guard.ts's SHEDDABLE_STATES) — one
 * definition of "safe to disconnect" shared by both triggers.
 */
const REAPABLE_STATES: TaskState[] = SHEDDABLE_STATES as TaskState[];

const DEFAULT_PERSISTENCE_PATH = join(__dirname, '..', 'tasks.json');

// Persisted task data (no process, just metadata)
interface PersistedTask {
    id: string;
    prompt: string;
    workspaceId: string;
    createdAt: string;
    lastActivity: string;
    /**
     * Last user action. Optional so older tasks.json files still load — absent
     * means "fall back to lastActivity". Persisted so a server restart cannot
     * reset the reap clock and hand every stale task another full threshold.
     */
    lastUserActivity?: string;
    lastState: TaskState;
    sessionId: string | null;
    outputHistory?: string;
    gitState?: TaskGitState;
    wasInterrupted?: boolean;  // True if task was busy when backend shut down
    systemPrompt?: string;     // Custom system prompt for this task
    shouldContinue?: boolean;  // True if task should auto-continue on reconnect
    backendType?: BackendType; // Which backend created this task (for reconnection)
    displayName?: string;      // User-editable display name
    displayNameEditedByUser?: boolean; // True if the user manually edited the display name
    processStartedAt?: string; // When the current processing run started (preserved across reconnect)
    order?: number;            // Display order within workspace (lower = higher in list)
    tokenUsage?: TaskTokenUsage; // Aggregated token usage for this task
    parentTaskId?: string;     // Task that spawned this one via MCP claudia_create_task
    workStatus?: import('@claudia/shared').TaskWorkStatus | null; // Landed vs outstanding code changes
    taskNumber?: number;       // Short sequential id, rendered "#48" (see shared Task)
}

// Lightweight metadata for archived tasks (no outputHistory - loaded lazily from disk)
interface ArchivedTaskMetadata {
    id: string;
    prompt: string;
    workspaceId: string;
    createdAt: string;
    lastActivity: string;
    sessionId: string | null;
    gitState?: TaskGitState;
    systemPrompt?: string;
    // Size of output history in bytes (for display purposes)
    historySize?: number;
    displayName?: string;      // User-editable display name
    displayNameEditedByUser?: boolean; // True if the user manually edited the display name
    // LEGACY: archived tasks are no longer numbered (they are never referenced);
    // the field remains only so the load-time repair can strip old values.
    taskNumber?: number;
    parentTaskId?: string;     // Spawning task, kept so restore rebuilds the hierarchy
}

/**
 * Openers that say nothing about what a task is actually doing. A task whose only
 * text is one of these shows up in the sidebar as e.g. "checkout head of main." —
 * indistinguishable from every other task, and effectively lost.
 */
const GENERIC_TITLE_PATTERNS: RegExp[] = [
    /^(hi|hey|hello|yo|sup|ok|okay|k|thanks|ty|nice|cool)\b/i,
    /^(continue|go|go ahead|proceed|next|resume|retry|again|more|keep going)\b/i,
    /^(yes|yep|yeah|no|nope|sure|done|stop|wait)\b/i,
    /^(fix|fix it|review|test|check|run|run it|build|lint|commit|push|explain)\s*$/i,
    /^(checkout|git|cd|ls|cat|clear|npm|npx|pwd|pytest|make)\b/i,
    /^\//,          // slash commands: /clear, /compact
    /^[^a-z]*$/i,   // no letters at all
];

/**
 * True if `text` is too generic to identify a task by. Callers should wait for a
 * better candidate rather than burning it as the title.
 */
export function isGenericTitleCandidate(text: string): boolean {
    const t = text.trim();
    if (t.length < 12) return true;
    return GENERIC_TITLE_PATTERNS.some(re => re.test(t));
}

/**
 * Condense a raw user message into a short sidebar title. Strips the noise that
 * makes titles useless — injected context blocks, absolute paths, URLs, ANSI — then
 * takes the first clause and truncates on a word boundary.
 * Returns '' if nothing meaningful survives.
 */
export function deriveTaskTitle(raw: string): string {
    const cleaned = raw
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, ' ')             // ANSI escapes
        .replace(/\[CONTEXT UPDATE:[^\]]*\]/gi, ' ')        // our own injected context
        .replace(/[A-Za-z]:\\[^\s]+/g, ' ')                 // windows paths
        .replace(/(?:^|\s)~?\/(?:[\w.-]+\/)+[\w.-]*/g, ' ') // unix paths
        .replace(/https?:\/\/\S+/g, ' ')                    // urls
        .replace(/[`*_#>]+/g, '')                           // markdown noise
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f]+/g, ' ')                      // control chars incl. CR/LF/TAB
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return '';

    // Prefer the first sentence or clause — the rest is usually detail.
    const clause = cleaned.split(/[.?!]\s+|:\s+| - /)[0]?.trim() || cleaned;
    const base = clause.length >= 12 ? clause : cleaned;

    const MAX = 52;
    let title = base.length <= MAX ? base : base.slice(0, MAX).replace(/\s+\S*$/, '');
    title = title.replace(/[\s,;:.\-]+$/, '').trim();
    return title.length >= 3 ? title : '';
}

/**
 * Find `needle` in one archived history blob, returning a snippet around the first
 * hit. Archived history is written base64-encoded, so a plain substring scan finds
 * nothing — this tries the decoded form too, and tolerates non-base64 input.
 */
export function searchHistoryBlob(raw: string, needle: string): string | undefined {
    const candidates: string[] = [raw];
    try {
        candidates.push(Buffer.from(raw, 'base64').toString('utf-8'));
    } catch {
        // not base64 — the raw form above is all we have
    }

    for (const text of candidates) {
        // eslint-disable-next-line no-control-regex
        const plain = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
        const idx = plain.toLowerCase().indexOf(needle);
        if (idx === -1) continue;
        const from = Math.max(0, idx - 60);
        return plain.slice(from, idx + needle.length + 90).replace(/\s+/g, ' ').trim();
    }
    return undefined;
}

/** One hit from searchArchivedTasks, with the fields that identify it in the UI. */
export interface ArchivedTaskSearchMatch {
    id: string;
    prompt: string;
    displayName?: string;
    workspaceId: string;
    createdAt: string;
    lastActivity: string;
    sessionId: string | null;
    /** Which fields matched: displayName | prompt | workspace | history */
    matchedIn: string[];
    /** Context around the hit, when the match came from archived history */
    snippet?: string;
}

/**
 * Schema version for tasks.json and archived-tasks.json. v1 is exactly the
 * pre-envelope shape, so an unversioned file loads unchanged as v1 data.
 * Bump when either file's shape changes, and add a migration to the
 * `loadVersioned` call sites in `loadPersistedTasks`.
 */
const TASKS_SCHEMA_VERSION = 1;

/** Shape of the archived-tasks.json payload (inside the envelope). */
interface ArchivedTasksPersistence {
    archivedTasks: ArchivedTaskMetadata[];
}

/**
 * Peek at a raw parsed tasks/archived file, versioned or legacy, without
 * migrating it. Used by the guards that only need to count entries (the
 * `.bak` recovery check and the never-overwrite-with-empty checks) so they
 * keep working on both shapes.
 */
function unwrapTaskFile(raw: unknown): { tasks?: unknown[]; archivedTasks?: unknown[] } {
    if (!raw || typeof raw !== 'object') return {};
    if ('schemaVersion' in raw) {
        const data = (raw as VersionedFile<unknown>).data;
        return data && typeof data === 'object' ? (data as { tasks?: unknown[]; archivedTasks?: unknown[] }) : {};
    }
    return raw as { tasks?: unknown[]; archivedTasks?: unknown[] };
}

interface TaskPersistence {
    tasks: PersistedTask[];
    // Archived tasks now only contain metadata (history stored separately)
    archivedTasks?: ArchivedTaskMetadata[];
    // Next taskNumber to hand out. Persisted so numbers are never reused after
    // a restart, even when the highest-numbered task has been deleted.
    nextTaskNumber?: number;
    // Undelivered child→parent completion notices, keyed by parent task id.
    // Persisted because tsx-watch restarts are routine — an orchestrator told
    // "you do not need to poll" must not lose a child's completion to a reload
    // that happened before the notice was delivered.
    pendingParentNotifications?: Record<string, { childId: string; text: string }[]>;
}

interface InternalTask extends Task {
    process: IPty;
    /**
     * Last time the USER acted on this task (created it, or sent it input).
     *
     * Distinct from `lastActivity`, which the PTY handler refreshes on every
     * byte the child emits — including spinner frames and terminal repaints.
     * A live Claude TUI therefore never looks idle by `lastActivity`, which
     * made the reap threshold unreachable. Reaping keys off this instead.
     */
    lastUserActivity: Date;
    outputHistory: Buffer[];
    previousHistory?: Buffer; // Historical output from before reconnection (kept separate)
    resumeSeparator?: string; // "─── Resuming session ───" shown live but NOT saved to history file
    lazyHistoryBase64?: string; // Base64-encoded history for lazy loading (memory efficient)
    isActive: boolean;
    initialPromptSent: boolean;
    pendingPrompt: string | null;
    // Input queued to deliver, in order, AFTER the initial prompt/continuation is
    // delivered and the task returns to idle. Used to (a) re-deliver a user's typed
    // message on a mid-turn reconnect that also auto-continues, and (b) preserve
    // ordering when a second message arrives while a reconnect is still in flight.
    pendingFollowupInputs?: string[];
    sessionId: string | null;
    promptSubmitAttempts?: number;
    gitStateBefore?: Partial<TaskGitState>;
    systemPrompt?: string;
    lastOutputLength: number; // Track output size for state polling
    totalOutputSize: number; // Retained bytes, decreases when history is trimmed.
    outputSequence?: number; // Monotonic PTY activity, independent of retained history.
    completionCheckPending?: boolean;
    historyFileSeeded?: boolean; // Avoid checking an already-seeded idle history on every save.
    savedBufferCount: number; // How many outputHistory buffers have been written to disk (for incremental saves)
    hasStartedProcessing: boolean; // True once Claude actually starts processing (output changes after prompt)
    stateTransitionLock?: boolean; // Prevents concurrent state transitions during polling
    shouldContinue?: boolean; // True if this is a reconnected task that should auto-continue
    continuationSent?: boolean; // True if continuation prompt has been sent
    consecutiveOutputChanges?: number; // Count of consecutive polls with output changes (for idle→busy debouncing)
    inactiveOutputLogged?: boolean; // True if we've already logged the "dropping output" message for this inactive state
    lastRefKey?: string; // Tracks which workspace references were last injected (sorted ref IDs)
    pendingRefNotification?: boolean; // True if workspace references changed while task was busy
    pendingMcpNotification?: boolean; // True if MCP server config changed while task was busy
    processStartedAt?: Date; // When the current busy/starting state began (for elapsed timer)
    readyFallbackTimer?: ReturnType<typeof setTimeout>; // Fallback timer to send prompt if ready signal is never detected
    titleInstructionInjected?: boolean; // True if auto-title instruction has been injected into this session
    titleInstructionCount?: number; // Number of follow-up messages sent (for periodic title-update reminders)
    parentNotifiedThisRun?: boolean; // True once the parent has been notified for the current run (cleared on busy)
}

/**
 * TaskSpawner - Manages Claude Code CLI instances
 *
 * State management (polling-based detection):
 * - Polls every 3 seconds to check if output has changed
 * - Output changed since last check → busy
 * - Output stable → idle OR waiting_input (via output parsing)
 * - Process exit → exited
 */
/**
 * TaskSpawner - Manages Claude Code CLI instances
 *
 * Responsible for:
 * - Spawning and managing PTY processes for Claude Code CLI
 * - Tracking task state through polling-based detection
 * - Persisting task data across server restarts
 * - Managing session capture and reconnection
 *
 * Events emitted:
 * - 'taskCreated': When a new task is created
 * - 'taskStateChanged': When a task's state changes
 * - 'taskOutput': When a task produces output
 * - 'taskDestroyed': When a task is destroyed
 * - 'taskWaitingInput': When a task is waiting for user input
 * - 'reconnectStart': When auto-reconnection begins
 * - 'reconnectComplete': When auto-reconnection finishes
 */
/**
 * Decide what a requested parent ref should actually link to.
 *
 * A ref that resolves to nothing used to be stored verbatim, which reads as
 * "linked" everywhere (the MCP create response said so) while the sidebar
 * renders the child flat, because no such parent exists — the very failure the
 * explicit parentTaskId was added to prevent, now silent.
 *
 * A canonical-looking id we do not know YET is still worth keeping: the parent
 * may be archived, or not reconnected from persistence yet, and the hierarchy
 * should reappear when it comes back. A stale short ref ("#9999") or a typo can
 * never become valid, so it is dropped and logged instead.
 */
export function chooseParentLink(
    ref: string,
    resolve: (ref: string) => string | null,
): { parentTaskId: string | null; resolved: boolean } {
    const trimmed = ref.trim();
    if (!trimmed) return { parentTaskId: null, resolved: false };

    const resolved = resolve(trimmed);
    if (resolved) return { parentTaskId: resolved, resolved: true };

    const canonicalLooking = /^task-[a-z0-9-]+$/i.test(trimmed);
    return canonicalLooking
        ? { parentTaskId: trimmed, resolved: false }
        : { parentTaskId: null, resolved: false };
}

/**
 * How many tasks a SINGLE client may keep visible. Each visible task retains
 * decoded scrollback in memory, so this is a memory bound as much as a UI one.
 *
 * Applied per client, not to the union, for two reasons. It sits above the
 * frontend's pane cap (MAX_PANES = 6) so a full desktop layout always fits with
 * headroom; and capping the union instead would thrash — eviction would drop an
 * id from the effective set while the client's own declaration still listed it,
 * so the very next recompute would put it straight back.
 *
 * The union stays bounded because every client is capped and each one's share
 * is released the moment it disconnects.
 */
export const MAX_VISIBLE_TASKS = 8;

export class TaskSpawner extends EventEmitter {
    private tasks: Map<string, InternalTask> = new Map();
    private disconnectedTasks: Map<string, PersistedTask> = new Map();
    /**
     * Tasks currently rendered by a client — one per split-screen pane.
     * PTY output is streamed to EVERY id in this set. This replaced the old
     * single-active-task assumption, under which showing 4 terminals at once
     * left 3 of them silent because their output was dropped.
     *
     * `InternalTask.isActive` is a mirror of membership here, kept in sync by
     * syncIsActiveFlag() so the field stays meaningful for callers/serialization.
     */
    private visibleTaskIds = new Set<string>();
    /**
     * The effective visible ids, in a deterministic order derived from each
     * client's declaration. Read by getVisibleTaskIds() and the logs; eviction
     * itself is per-client (see addForClient / setVisibleTasks), not driven from
     * here.
     */
    private visibleOrder: string[] = [];
    /**
     * What each connected client says it is showing, keyed by connection id.
     * The effective visible set is the UNION of these.
     *
     * Per-client rather than global because clients disagree: a desktop with 6
     * split panes and a phone showing 1 task are both correct about themselves.
     * With a single shared set, whichever client spoke last would win and
     * silence the other's terminals — the phone's authoritative
     * `setVisible([oneTask])` would blank all 6 desktop panes.
     */
    private clientVisible = new Map<string, Set<string>>();
    // Next short task number to assign (see Task.taskNumber). Loaded from
    // persistence and monotonically increasing — numbers are never reused, so
    // "#48" stays unambiguous in conversation even after the task is deleted.
    private nextTaskNumber = 1;
    // Completion notices queued for parent (spawning) tasks, keyed by parent
    // task id. When a child settles, its parent gets a short injected update —
    // immediately if the parent is idle, or on the parent's next idle
    // transition otherwise. This is what lets an orchestrator stop burning
    // turns polling claudia_get_task_status: children report back on their own.
    // Entries carry the child id so notices for a child that comes back to
    // life (sleep/wake resurrection, reconnect) can be retracted before the
    // parent ever sees a stale "has exited".
    private pendingParentNotifications: Map<string, { childId: string; text: string }[]> = new Map();
    /**
     * Tasks already nudged about a red CI run, keyed taskId → alert key.
     * Cleared when the same PR goes green or starts a new run, so the next
     * failure after a push is treated as new news rather than a repeat.
     */
    private ciAlertsSent: Map<string, string> = new Map();
    private archivedTasks: Map<string, ArchivedTaskMetadata> = new Map();
    private persistencePath: string;
    private saveDebounceTimer: NodeJS.Timeout | null = null;
    /** True while a debounced async save (`saveTasksAsync`) is in flight. */
    private saveInFlight: boolean = false;
    /** Set when `scheduleSave` fires again while `saveInFlight` — coalesces into
     *  one more run after the current save finishes, instead of overlapping. */
    private saveAgainRequested: boolean = false;
    /** Periodic heartbeat save — always fires every HEARTBEAT_SAVE_MS regardless of activity.
     * Safety net against lost tasks when the process dies without a clean shutdown
     * (SIGKILL, OOM, tsx watch abrupt restart, etc.). */
    private heartbeatSaveInterval: NodeJS.Timeout | null = null;
    /** Counter of persisted saves, for diagnostics. */
    private saveCounter: number = 0;
    private configStore: ConfigStore | null = null;
    /**
     * Set when the shared Playwright MCP server is up. While running, tasks get
     * an HTTP URL instead of their own stdio subprocess; when absent or
     * unhealthy, buildMcpConfig falls back to per-task stdio so browser tooling
     * keeps working.
     */
    private sharedMcpManager: SharedMcpManager | null = null;
    private pendingSessionCapture: Map<string, { taskId: string; workspaceId: string; startTime: number }> = new Map();
    /** Map of task IDs to their session capture interval timers */
    private sessionCaptureIntervals: Map<string, NodeJS.Timeout> = new Map();
    private autoReconnectPromise: Promise<void> | null = null;
    private isReconnecting: boolean = false;
    private sessionToTaskId: Map<string, string> = new Map(); // Map session IDs to task IDs
    /** Stores terminal size for disconnected tasks so it can be applied after reconnection */
    private pendingResizes: Map<string, { cols: number; rows: number }> = new Map();
    /**
     * The size each live PTY is actually running at.
     *
     * Under the multi-client viewer model only the task's OWNER may resize it,
     * and every other viewer renders at the owner's dimensions rather than its
     * own. That means the true PTY size is no longer a private detail of the
     * process — the server broadcasts it in `task:viewers` so non-owners know
     * what to render at. Written on spawn and on every applied resize.
     */
    private taskDimensions: Map<string, { cols: number; rows: number }> = new Map();

    // State polling (replaces hooks and output-based streaming detection)
    private statePollingInterval: NodeJS.Timeout | null = null;
    /** Polling interval in ms - configurable via STATE_POLLING_MS env var */
    private readonly statePollingMs: number;

    // Idle task reaper — periodically disconnects tasks that have been idle for
    // too long, reclaiming their PTY + Claude CLI + MCP server processes.
    // Without this, long-lived backends accumulate hundreds of idle Claude
    // processes (one per task) consuming GB of RAM and eventually thrashing
    // the system (load avg climbs, typing into the xterm goes slow because
    // the OS can't schedule keystrokes promptly).
    private idleReaperInterval: NodeJS.Timeout | null = null;
    /** Idle timeout in ms — a task idle longer than this is reaped. Configurable
     * via IDLE_TASK_REAP_HOURS env var. 0 disables the reaper entirely. */
    private readonly idleReapMs: number;
    /** How often the reaper runs. Configurable via IDLE_TASK_REAP_INTERVAL_MS. */
    private readonly idleReapIntervalMs: number;
    /** Percent of system RAM live agents may use before shedding. 0 disables. */
    private readonly memoryBudgetPct: number;
    /** Floor on live agents; the guard never sheds below this. */
    private readonly memoryMinLiveTasks: number;
    private readonly memoryGuardIntervalMs: number;
    private memoryGuardInterval: NodeJS.Timeout | null = null;
    private memoryGuardInFlight = false;
    private pendingTreeKills = new Set<number>();
    /** CPU busy% (system-wide) that, combined with too many live sessions, triggers shedding. 0 disables. */
    private readonly cpuBusyThresholdPct: number;
    /** Live-session cap = logical cores * this multiplier. Only enforced once CPU is also busy. */
    private readonly cpuSessionMultiplier: number;
    /** Previous os.cpus() sample, diffed against the current one each guard tick. */
    private lastCpuSample: CpuInfo[] = cpus();
    /** Consecutive overloaded ticks; the cap only applies once this crosses the hysteresis threshold. */
    private cpuOverloadTicks = 0;
    /**
     * Archived tasks are immutable once written, but they made up 71% of
     * tasks.json (6.8MB of 9.5MB) and were re-serialized on EVERY debounced
     * save. They now live in their own file, rewritten only when the archive
     * actually changes.
     */
    private archivedDirty = false;
    /** Days before an archived task's history is swept. 0 disables. */
    private readonly historyRetentionDays: number;

    // On-disk history file cap.
    // The in-memory outputHistory is trimmed to 2MB (see MAX_HISTORY_SIZE in
    // setupProcessHandlers), but the disk file is only appended to and was
    // previously unbounded — files grew to 50+ MB each, 3.6 GB total for 354
    // files. When this backend has been up for days, that I/O pressure alone
    // slows the system and wastes disk.
    /** Max size of an on-disk history file before it's rotated. 0 disables. */
    private readonly historyFileMaxBytes: number;
    /** After rotation, how many bytes of the tail we keep. */
    private readonly historyFileKeepBytes: number;

    // Auto-reconnect pacing. reconnectTask() is synchronous, so these do NOT
    // control the reconnect itself — they stagger CLI + MCP process startup so
    // a boot with dozens of interrupted tasks doesn't spawn every claude
    // process at once. Tunable via RECONNECT_CONCURRENCY / RECONNECT_SETTLE_MS.
    /** How many tasks reconnect per wave. */
    private readonly reconnectConcurrency: number;
    /** Quiet period between waves, letting each wave's MCP servers come up. */
    private readonly reconnectSettleMs: number;

    /** Wall-clock time when this TaskSpawner instance was created. Used by the
     *  idle reaper to avoid disconnecting tasks that were already idle before
     *  this server session started — their lastActivity timestamp predates the
     *  server, so the 24h window would fire immediately on every restart. */
    private readonly startedAt: Date = new Date();

    /** Timestamp of the last polling tick. Used to detect system sleep/wake —
     *  if more than SLEEP_DETECTION_GAP_MS has elapsed between ticks, the OS
     *  was likely suspended and PTY child processes may have died. */
    private lastPollTime: number = Date.now();
    private static readonly SLEEP_DETECTION_GAP_MS = 30_000; // 30 seconds

    // Backend abstraction for multi-backend support (Claude Code, OpenCode, etc.)
    private backend: CodeBackend | null = null;
    private backendType: BackendType = 'claude-code';
    /** Track which tasks use which backend (for mixed-backend scenarios during transition) */
    private taskBackends: Map<string, BackendType> = new Map();
    /** Per-task timestamps of recent context-destroying inputs (/clear, /compact, /reset), used to rate-limit a runaway client */
    private recentDestructiveInputs: Map<string, number[]> = new Map();

    // Learnings store for RAG-based context injection
    private learningsStore: LearningsStore | null = null;
    /** Track which learnings were injected into which tasks (for utility updates) */
    private taskLearnings: Map<string, string[]> = new Map();

    /** Whether auto-reconnect is permitted; the kickoff is deferred to startAutoReconnect(). */
    private autoReconnectEnabled: boolean = false;

    /**
     * Creates a new TaskSpawner instance
     * @param persistencePath - Optional path for task persistence file (default: tasks.json in backend dir)
     * @param autoReconnect - Whether disconnected tasks may be auto-reconnected on startup.
     *   This only ARMS auto-reconnect — call startAutoReconnect() to actually begin it.
     * @param configStore - Optional config store for reading settings
     */
    constructor(persistencePath?: string, autoReconnect: boolean = true, configStore?: ConfigStore) {
        super();
        this.persistencePath = persistencePath || DEFAULT_PERSISTENCE_PATH;
        this.configStore = configStore || null;

        // Configurable polling interval via environment variable (default: 3000ms)
        const envPollingMs = parseInt(process.env.STATE_POLLING_MS || '', 10);
        this.statePollingMs = !isNaN(envPollingMs) && envPollingMs >= 500 ? envPollingMs : 3000;

        // Idle task reaper config (disabled with 0). Default: reap tasks idle
        // >24h, check every 10 min. Floor of 1 min on the interval to keep tests
        // fast but not spammy.
        const envReapHours = parseFloat(process.env.IDLE_TASK_REAP_HOURS || '');
        this.idleReapMs = !isNaN(envReapHours) && envReapHours >= 0
            ? envReapHours * 60 * 60 * 1000
            : 24 * 60 * 60 * 1000;
        const envReapInterval = parseInt(process.env.IDLE_TASK_REAP_INTERVAL_MS || '', 10);
        this.idleReapIntervalMs = !isNaN(envReapInterval) && envReapInterval >= 60_000
            ? envReapInterval
            : 10 * 60 * 1000;

        // Memory guard config. Sheds the coldest idle agents once live tasks
        // exceed a share of system RAM, so a busy workspace degrades into
        // fewer live agents rather than into swap. 0 disables.
        const envBudgetPct = parseFloat(process.env.CLAUDIA_MEMORY_BUDGET_PCT || '');
        this.memoryBudgetPct = !isNaN(envBudgetPct) && envBudgetPct >= 0
            ? envBudgetPct
            : DEFAULT_BUDGET_PCT;
        const envMinLive = parseInt(process.env.CLAUDIA_MIN_LIVE_TASKS || '', 10);
        this.memoryMinLiveTasks = !isNaN(envMinLive) && envMinLive >= 0
            ? envMinLive
            : DEFAULT_MIN_LIVE;
        const envGuardInterval = parseInt(process.env.CLAUDIA_MEMORY_GUARD_INTERVAL_MS || '', 10);
        this.memoryGuardIntervalMs = !isNaN(envGuardInterval) && envGuardInterval >= 10_000
            ? envGuardInterval
            : 60_000;

        // CPU/session-count guard config. RAM alone missed the case where 35
        // idle-ish sessions saturate CPU well under the memory budget — this
        // sheds the coldest sessions once BOTH the machine is genuinely busy
        // AND there are more live sessions than cores can reasonably serve.
        // 0 disables.
        //
        // Defaults measured against a real incident, not guessed: on a 32-core
        // box, ~28 concurrent Claude CLI + MCP process trees made the backend's
        // own single-threaded event loop stall for 5+ seconds at a time (a
        // plain GET timing out), while SYSTEM-WIDE average CPU sat at just
        // ~50%. Contention concentrated on the handful of cores the backend
        // and its neighbors actually schedule onto gets diluted into
        // invisibility once averaged across all 32 — an 85%-wide threshold
        // and a 1:1 core cap would never have fired during that incident.
        const envCpuThreshold = parseFloat(process.env.CLAUDIA_CPU_BUSY_THRESHOLD_PCT || '');
        this.cpuBusyThresholdPct = !isNaN(envCpuThreshold) && envCpuThreshold >= 0
            ? envCpuThreshold
            : 60;
        const envCpuMultiplier = parseFloat(process.env.CLAUDIA_CPU_SESSION_MULTIPLIER || '');
        this.cpuSessionMultiplier = !isNaN(envCpuMultiplier) && envCpuMultiplier > 0
            ? envCpuMultiplier
            : 0.4;

        const envRetention = parseFloat(process.env.HISTORY_RETENTION_DAYS || '');
        this.historyRetentionDays = !isNaN(envRetention) && envRetention >= 0
            ? envRetention
            : DEFAULT_HISTORY_RETENTION_DAYS;

        // History file cap config. Default: rotate at 10MB, keep last 5MB tail.
        // Files on disk are kept large to preserve full scrollback history.
        // Memory loading on reconnect is capped separately (MAX_RECONNECT_HISTORY
        // = 512KB) so large files don't cause OOM.
        const envMaxBytes = parseInt(process.env.HISTORY_FILE_MAX_BYTES || '', 10);
        this.historyFileMaxBytes = !isNaN(envMaxBytes) && envMaxBytes >= 0
            ? envMaxBytes
            : 10 * 1024 * 1024;
        const envKeepBytes = parseInt(process.env.HISTORY_FILE_KEEP_BYTES || '', 10);
        this.historyFileKeepBytes = !isNaN(envKeepBytes) && envKeepBytes > 0
            ? envKeepBytes
            : 5 * 1024 * 1024;

        // Auto-reconnect pacing. Default: 4 concurrent reconnects per wave,
        // 750ms of quiet between waves. Previously this was a strictly serial
        // loop with a 5s sleep per task (8s every 2), which cost ~182s of
        // startup for a working set of 29 interrupted tasks.
        const envReconnectConc = parseInt(process.env.RECONNECT_CONCURRENCY || '', 10);
        this.reconnectConcurrency = !isNaN(envReconnectConc) && envReconnectConc >= 1
            ? envReconnectConc
            : 4;
        const envReconnectSettle = parseInt(process.env.RECONNECT_SETTLE_MS || '', 10);
        this.reconnectSettleMs = !isNaN(envReconnectSettle) && envReconnectSettle >= 0
            ? envReconnectSettle
            : 750;

        // Initialize backend based on config
        this.backendType = configStore?.getBackend() || 'claude-code';
        this.initializeBackend();

        // Initialize learnings store for RAG
        this.learningsStore = new LearningsStore(undefined, configStore || undefined);

        this.loadPersistedTasks();

        // Sweep orphan history files left behind by destroyed/archived tasks
        // in older versions. Runs once at startup; new destroys/archives clean
        // up inline.
        this.sweepOrphanHistoryFiles();
        this.sweepAgedArchivedHistories();

        // Which subsystems run is a per-agent CAPABILITY, not a string check.
        // These used to be `=== 'claude-code'`, which silently switched three
        // subsystems off for every other agent (issue #62).
        const caps = resolveAgentCapabilities(this.backendType);
        if (caps.ptyStatePolling) {
            this.startStatePolling();
        }
        if (caps.idleReaper) {
            this.startIdleTaskReaper();
        }
        if (caps.memoryGuard) {
            this.startMemoryGuard();
        }

        // Auto-reconnect is ARMED here but NOT started. Reconnecting spawns
        // claude processes whose --mcp-config points at this backend's own
        // http://127.0.0.1:<port>/mcp endpoint, and the constructor runs inside
        // createApp() — before index.ts calls server.listen(). Starting here
        // raced the listener: every reconnected session hit ECONNREFUSED on the
        // claudia MCP server, and Claude Code does not retry a server that
        // failed at startup, so those sessions ran with NO claudia_* tools for
        // their entire lifetime while the endpoint itself looked perfectly
        // healthy afterwards. index.ts now calls startAutoReconnect() from the
        // listen callback.
        this.autoReconnectEnabled = autoReconnect;
    }

    /**
     * Begin auto-reconnecting interrupted tasks.
     *
     * Call this only once the HTTP listener is accepting connections: the
     * reconnected sessions immediately dial the backend's shared MCP endpoint,
     * and a connection refused there is permanent for that session.
     *
     * Idempotent — a second call while a reconnect is in flight is a no-op.
     */
    startAutoReconnect(): void {
        if (!this.autoReconnectEnabled) return;
        if (this.autoReconnectPromise) return;
        if (this.disconnectedTasks.size === 0) return;
        this.autoReconnectPromise = this.autoReconnectTasks();
    }

    /**
     * Initialize or reinitialize the backend
     */
    private initializeBackend(): void {
        // Shutdown existing backend if any
        if (this.backend) {
            // Remove all event listeners before shutting down to prevent
            // stale handlers from firing on the old backend instance
            this.backend.removeAllListeners();
            this.backend.shutdown().catch(err => {
                logger.error('Failed to shutdown previous backend', { error: err });
            });
        }

        // Create new backend based on config
        this.backendType = this.configStore?.getBackend() || 'claude-code';
        this.backend = createBackend(this.backendType, this.configStore || undefined, this.getHistoryDir());

        // Wire up backend events
        this.backend.on('task:output', (taskId: string, data: string) => {
            const task = this.tasks.get(taskId);
            const taskBackendType = this.taskBackends.get(taskId);

            logger.debug('Backend task:output event received', {
                taskId,
                taskExists: !!task,
                isActive: task?.isActive,
                taskBackendType,
                dataLength: data.length
            });

            // For OpenCode tasks, always emit output (they don't use PTY streaming like Claude Code)
            // For Claude Code tasks, only emit if task is active (to avoid duplicate output)
            if (task && (taskBackendType === 'opencode' || task.isActive)) {
                logger.debug('Emitting taskOutput', { taskId, dataLength: data.length });
                this.emit('taskOutput', taskId, data);
            }
        });

        this.backend.on('task:stateChanged', (backendTask: BackendTask) => {
            const task = this.tasks.get(backendTask.id);
            if (task) {
                const oldState = task.state;
                task.state = backendTask.state;
                task.waitingInputType = backendTask.waitingInputType;
                task.lastActivity = backendTask.lastActivity;

                // Reset processStartedAt when transitioning into busy/starting from a non-active state
                if (oldState !== task.state && (task.state === 'busy' || task.state === 'starting')) {
                    if (oldState !== 'busy' && oldState !== 'starting') {
                        task.processStartedAt = new Date();
                    }
                }

                if (oldState !== task.state) {
                    logger.debug('Task state changed via backend', { taskId: task.id, oldState, newState: task.state });
                    this.emit('taskStateChanged', this.toPublicTask(task));
                    this.scheduleSave();
                }
            }
        });

        this.backend.on('task:waitingInput', (taskId: string, inputType: WaitingInputType, context: string) => {
            this.emit('taskWaitingInput', taskId, inputType, context);
        });

        this.backend.on('task:sessionCaptured', (taskId: string, sessionId: string) => {
            const task = this.tasks.get(taskId);
            if (task && !task.sessionId) {
                task.sessionId = sessionId;
                this.sessionToTaskId.set(sessionId, taskId);
                // Save immediately - session IDs are critical state that must survive
                // tsx watch restarts on Windows (TerminateProcess skips all handlers)
                this.saveTasks();
            }
        });

        // Allow session ID update when a task reconnects with a fresh session
        // (e.g. after tsx watch reload where the old session file was missing)
        this.backend.on('task:sessionUpdated', (taskId: string, sessionId: string) => {
            const task = this.tasks.get(taskId);
            if (task && task.sessionId !== sessionId) {
                task.sessionId = sessionId;
                this.sessionToTaskId.set(sessionId, taskId);
                this.saveTasks();
            }
        });

        this.backend.on('task:exit', (taskId: string, exitCode: number) => {
            const task = this.tasks.get(taskId);
            if (task) {
                task.state = 'exited';
                this.emit('taskStateChanged', this.toPublicTask(task));
                // Exit bypasses transitionTaskState — notify the parent here.
                // Deliberately NOT gated on hasStartedProcessing: a child that
                // dies during startup (bad auth, missing CLI, broken worktree)
                // is exactly the one the parent must hear about, or a fan-out
                // stalls forever on "you do not need to poll".
                if (task.parentTaskId) {
                    this.queueParentNotification(task, 'exited');
                }
                this.scheduleSave();
            }
        });

        // Initialize the backend
        this.backend.initialize().then(() => {
            logger.info('Backend initialized', { type: this.backendType });
        }).catch(err => {
            logger.error('Failed to initialize backend', { type: this.backendType, error: err });
        });
    }

    /**
     * Build the MCP config object from the current config store settings.
     * Returns null if no enabled MCP servers are found.
     */
    /**
     * Attach the shared MCP manager. Pass null to disable sharing, which makes
     * buildMcpConfig fall back to per-task stdio servers.
     */
    setSharedMcpManager(manager: SharedMcpManager | null): void {
        this.sharedMcpManager = manager;
    }

    private buildMcpConfig(workspaceId?: string, taskId?: string): { mcpConfig: Record<string, Record<string, unknown>>; enabledMcpServers: { name: string }[] } | null {
        const mcpServers = this.configStore?.getMCPServers() || [];
        const enabledMcpServers = mcpServers.filter(s => s.enabled);

        // Check if Claudia MCP server should be injected
        const claudiaMcpEnabled = this.configStore?.getClaudioMcpServerEnabled() ?? false;

        if (enabledMcpServers.length === 0 && !claudiaMcpEnabled) return null;

        const mcpConfig: Record<string, Record<string, unknown>> = {};
        for (const server of enabledMcpServers) {
            const serverType = server.type || 'stdio';

            if (serverType === 'streamableHttp' || serverType === 'http') {
                const config: Record<string, unknown> = {
                    type: 'http',
                    url: server.url
                };
                if (server.timeout !== undefined) config.timeout = server.timeout;
                if (server.autoApprove && server.autoApprove.length > 0) config.autoApprove = server.autoApprove;
                if (server.description) config.description = server.description;
                if (server.headers) config.headers = server.headers;
                mcpConfig[server.name] = config;
            } else if (this.sharedMcpManager?.getStatus().running && isPlaywrightMcpServer(server)) {
                // Route Playwright through the single shared HTTP server instead of
                // giving this task its own subprocess. Stdio is 1:1, so N tasks used
                // to mean N Playwright servers — the dominant memory cost on a busy
                // machine. One shared server multiplexes sessions (each client gets
                // its own mcp-session-id and browser context).
                const config: Record<string, unknown> = {
                    type: 'http',
                    url: this.sharedMcpManager.getStatus().url
                };
                if (server.timeout !== undefined) config.timeout = server.timeout;
                if (server.autoApprove && server.autoApprove.length > 0) config.autoApprove = server.autoApprove;
                if (server.description) config.description = server.description;
                mcpConfig[server.name] = config;
            } else {
                // Optimize npx commands: resolve to direct node invocation when possible.
                // npx adds 20-30 seconds of package resolution overhead on Windows.
                let resolvedCommand = server.command;
                let resolvedArgs = server.args ? [...server.args] : [];
                if (resolvedCommand === 'npx' && resolvedArgs.length > 0) {
                    const resolved = this.resolveNpxToNode(resolvedArgs[0], resolvedArgs.slice(1));
                    if (resolved) {
                        resolvedCommand = resolved.command;
                        resolvedArgs = resolved.args;
                        logger.debug(`Optimized MCP server "${server.name}": npx → direct node`, { command: resolvedCommand, args: resolvedArgs });
                    }
                }
                const config: Record<string, unknown> = {
                    command: resolvedCommand,
                    args: resolvedArgs
                };
                if (server.env && Object.keys(server.env).length > 0) config.env = server.env;
                if (server.description) config.description = server.description;
                mcpConfig[server.name] = config;
            }
        }

        // Inject the Claudia MCP server if enabled.
        // For per-task configs (workspaceId + taskId), include both env vars.
        // For workspace .mcp.json sync (workspaceId only, no taskId), include
        // CLAUDIA_WORKSPACE_ID so tools work on resumed sessions where --mcp-config
        // doesn't load. CLAUDIA_TASK_ID is omitted but the core tools (list, create,
        // status, output) work without it — only self-rename needs the task ID.
        if (claudiaMcpEnabled) {
            // Point at the SHARED in-process MCP endpoint on the backend rather
            // than spawning a per-session child. The stdio form cost two
            // processes per session (the tsx launcher forks) — 3.9GB measured
            // across a live fleet — to do nothing but relay HTTP calls to this
            // very backend. #180 shared the Playwright server the same way and
            // left this as the remaining sidecar cost.
            //
            // Scope travels in headers because an HTTP server has no per-session
            // env to read, and a bearer token guards an endpoint that can spawn
            // and stop tasks.
            const backendPort = process.env.CLAUDIA_BACKEND_PORT || PORTS.BACKEND;
            const headers: Record<string, string> = {
                Authorization: `Bearer ${getSharedMcpToken()}`,
            };
            if (workspaceId) headers['X-Claudia-Workspace-Id'] = workspaceId;
            if (taskId) headers['X-Claudia-Task-Id'] = taskId;
            if (this.configStore?.getModelTiering().enabled) {
                headers['X-Claudia-Model-Tiering'] = '1';
            }
            if (this.configStore?.getTodoEnabled()) {
                headers['X-Claudia-Todo-Enabled'] = '1';
            }

            const claudiaConfig: Record<string, unknown> = {
                type: 'http',
                url: `http://127.0.0.1:${backendPort}/mcp`,
                headers,
            };

            mcpConfig['claudia'] = claudiaConfig;
            enabledMcpServers.push({ name: 'claudia', enabled: true });
            logger.info('Injected shared Claudia MCP endpoint into MCP config', {
                url: claudiaConfig.url,
                workspaceId: workspaceId || '(global)',
            });
        }

        return { mcpConfig, enabledMcpServers };
    }

    /**
     * Resolve an npx command to a direct node invocation by finding the package locally.
     * npx adds 20-30 seconds of overhead on Windows due to package resolution.
     * Returns null if the package can't be resolved locally.
     */
    private resolveNpxToNode(packageName: string, remainingArgs: string[]): { command: string; args: string[] } | null {
        try {
            // Try to find the package in the project's node_modules
            const projectRoot = join(__dirname, '..', '..');
            const pkgJsonPath = join(projectRoot, 'node_modules', ...packageName.split('/'), 'package.json');
            if (!existsSync(pkgJsonPath)) return null;

            const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
            const pkgDir = join(projectRoot, 'node_modules', ...packageName.split('/'));

            // Find the bin entry point
            let binPath: string | null = null;
            if (typeof pkgJson.bin === 'string') {
                binPath = join(pkgDir, pkgJson.bin);
            } else if (typeof pkgJson.bin === 'object') {
                // Use the first bin entry
                const firstBin = Object.values(pkgJson.bin)[0] as string;
                if (firstBin) binPath = join(pkgDir, firstBin);
            }

            if (binPath && existsSync(binPath)) {
                return { command: process.execPath, args: [binPath, ...remainingArgs] };
            }

            // Fallback: try main entry
            if (pkgJson.main && existsSync(join(pkgDir, pkgJson.main))) {
                return { command: process.execPath, args: [join(pkgDir, pkgJson.main), ...remainingArgs] };
            }
        } catch (e) {
            // Resolution failed — fall back to npx
        }
        return null;
    }

    /**
     * Sync MCP config files (.mcp.json and .claude/settings.local.json) to workspace directories.
     * Call this on server startup and when MCP config is updated to prevent stale files.
     * @param workspaceIds - List of workspace directory paths to sync. All must exist on disk.
     */
    syncWorkspaceMcpConfigs(workspaceIds: string[]): void {
        // NOTE: Claudia's own project root used to be excluded here, to keep the
        // .mcp.json write from triggering a tsx watch restart loop. That guard
        // is obsolete and was actively harmful: the dev script watches
        // `--watch-path=src`, so a file at the repo ROOT is outside the watch
        // set entirely, and writeMcpConfigIfChanged below no-ops once the
        // content settles. Meanwhile the exclusion left Claudia's own workspace
        // pinned to whatever stale .mcp.json happened to be on disk — in
        // practice the old stdio form, which starts the MCP server with no
        // workspace scope at all ("Workspace: (not scoped)"). Sessions running
        // in the Claudia repo were the only ones getting a different, worse
        // config than every other workspace.

        // When skip-permissions is enabled (either via the dedicated toggle or via
        // permissionMode=bypassPermissions), allow ALL tools in project settings
        // so resumed sessions don't get permission prompts from the narrow
        // MCP-only allowlist. This is the primary mechanism for making skip-
        // permissions work on --resume'd sessions, since CLI flags from the
        // original spawn are baked into the session state.
        const switches = this.configStore?.getClaudeCodeSwitches();
        const permModeIsBypass = switches?.permissionMode === 'bypassPermissions' || switches?.permissionMode === 'dangerous';
        const skipPermsSync = this.configStore?.getSkipPermissions() || permModeIsBypass;

        let syncCount = 0;
        for (const workspaceId of workspaceIds) {
            if (!existsSync(workspaceId)) {
                logger.warn('Workspace does not exist, skipping MCP sync', { workspaceId });
                continue;
            }
            // Build per-workspace config with CLAUDIA_WORKSPACE_ID so the claudia
            // MCP server works on resumed sessions (where --mcp-config doesn't load).
            // No taskId — per-task --mcp-config supplies that for new sessions.
            const result = this.buildMcpConfig(workspaceId);
            if (!result) {
                // Even without MCP servers, still write settings.local.json for permissions
                if (skipPermsSync) {
                    this.writeSettingsLocalJson(workspaceId, skipPermsSync, []);
                }
                continue;
            }

            const { mcpConfig, enabledMcpServers } = result;
            const mcpConfigJson = JSON.stringify({ mcpServers: mcpConfig }, null, 2);
            const serverNames = enabledMcpServers.map(s => s.name);

            this.writeMcpConfigIfChanged(`${workspaceId}/.mcp.json`, mcpConfigJson, workspaceId);

            // Write .claude/settings.local.json (safe for all workspaces including self)
            this.writeSettingsLocalJson(workspaceId, skipPermsSync, serverNames);
            syncCount++;
        }

        logger.info(`Synced MCP config to ${syncCount} workspace(s)`, { servers: ['playwright', ...(this.configStore?.getClaudioMcpServerEnabled() ? ['claudia'] : [])] });
    }

    /**
     * Write a workspace's .mcp.json only when the content actually changed.
     *
     * Every sync used to rewrite all 30-odd workspace configs unconditionally,
     * touching mtime each time. That churn is what made writing into Claudia's
     * own repo look dangerous in watch mode. It is only avoidable now that the
     * bearer token survives restarts (see mcp-auth.ts) — while the token was
     * per-boot, the content differed on every single boot by construction.
     */
    private writeMcpConfigIfChanged(file: string, content: string, workspaceId: string): void {
        try {
            if (existsSync(file) && readFileSync(file, 'utf-8') === content) return;
        } catch {
            // Unreadable — fall through and replace it.
        }
        try {
            atomicWriteFileSync(file, content);
        } catch (err) {
            logger.error('Failed to write .mcp.json', { workspaceId, error: err });
        }
    }

    /**
     * Write .claude/settings.local.json to a workspace directory.
     * This controls project-level tool permissions that Claude Code reads on
     * every tool call — including resumed sessions.
     */
    private writeSettingsLocalJson(workspaceId: string, skipPermissions: boolean | undefined, serverNames: string[]): void {
        const claudeSettingsDir = `${workspaceId}/.claude`;
        const claudeSettingsFile = `${claudeSettingsDir}/settings.local.json`;

        // Read the existing file (if any) so buildSettingsLocalContent can
        // parse-modify-serialize: preserve unrelated keys and HEAL a corrupted
        // file rather than blindly overwriting or compounding bad JSON.
        let existingRaw: string | null = null;
        try {
            if (existsSync(claudeSettingsFile)) {
                existingRaw = readFileSync(claudeSettingsFile, 'utf-8');
            }
        } catch (err) {
            logger.warn('Could not read existing settings.local.json', { workspaceId, error: err });
        }

        const settingsContent = buildSettingsLocalContent({ skipPermissions, serverNames, existingRaw });

        try {
            if (!existsSync(claudeSettingsDir)) {
                mkdirSync(claudeSettingsDir, { recursive: true });
            }
            atomicWriteFileSync(claudeSettingsFile, JSON.stringify(settingsContent, null, 2) + '\n');
        } catch (err) {
            logger.error('Failed to write settings.local.json', { workspaceId, error: err });
        }
    }

    /**
     * Get the current backend type
     */
    getBackendType(): BackendType {
        return this.backendType;
    }

    /**
     * Switch to a different backend
     * Called when the backend config is changed via API
     */
    async switchBackend(newBackendType: BackendType): Promise<void> {
        if (newBackendType === this.backendType) {
            logger.debug('Backend unchanged, skipping switch', { type: newBackendType });
            return;
        }

        logger.info('Switching backend', { from: this.backendType, to: newBackendType });

        // Tear down whatever the OUTGOING agent had running.
        const outgoing = resolveAgentCapabilities(this.backendType);
        if (outgoing.ptyStatePolling && this.statePollingInterval) {
            clearInterval(this.statePollingInterval);
            this.statePollingInterval = null;
        }
        if (outgoing.idleReaper && this.idleReaperInterval) {
            clearInterval(this.idleReaperInterval);
            this.idleReaperInterval = null;
        }
        if (outgoing.memoryGuard && this.memoryGuardInterval) {
            clearInterval(this.memoryGuardInterval);
            this.memoryGuardInterval = null;
        }

        // Update the config store if we have one
        if (this.configStore) {
            this.configStore.setBackend(newBackendType);
        }

        // Reinitialize the backend
        this.initializeBackend();

        // Start whatever the INCOMING agent supports.
        const incoming = resolveAgentCapabilities(this.backendType);
        if (incoming.ptyStatePolling) {
            this.startStatePolling();
        }
        if (incoming.idleReaper) {
            this.startIdleTaskReaper();
        }
        if (incoming.memoryGuard) {
            this.startMemoryGuard();
        }
    }

    /**
     * Check if a specific backend is available
     */
    async checkBackendStatus(backendType?: BackendType): Promise<{ installed: boolean; version?: string; error?: string }> {
        const type = backendType || this.backendType;
        const tempBackend = createBackend(type, this.configStore || undefined);
        const status = await tempBackend.checkInstalled();
        return status;
    }

    /**
     * Get the directory for archived task histories
     */
    /** Path to the separate archived-tasks file, beside tasks.json. */
    private getArchivedPersistencePath(): string {
        return join(dirname(this.persistencePath), 'archived-tasks.json');
    }

    // -----------------------------------------------------------------------
    // Handoff guard (P0 task 11, spec §11.3)
    //
    // Once this host has handed its work off, it must stop being a writer. The
    // failure this prevents is not a lost file: it is TWO hosts resuming the
    // same agent session, both appending to one transcript and both pushing to
    // one branch. Nothing downstream can repair that, so the guard sits at the
    // two doors through which a runtime process can be created — createTask and
    // reconnectTask — rather than at the API layer, where a WebSocket message,
    // an MCP call, a cron fire or the boot-time auto-reconnect could each walk
    // straight past it.
    // -----------------------------------------------------------------------

    /** Cached handoff mark, invalidated by instance.json's mtime. */
    private handoffMarkCache: { mtimeMs: number; mark: ReturnType<typeof readHandoffMark> } | null = null;

    /**
     * The handoff mark for this data directory, or `null` if the host is free.
     *
     * Cached on mtime because boot-time auto-reconnect calls this once per
     * task; the file is tiny, but re-reading it a hundred times in a loop is
     * pointless I/O.
     */
    private getHandoffMark(): ReturnType<typeof readHandoffMark> {
        const dataDir = dirname(this.persistencePath);
        const lockPath = join(dataDir, 'instance.json');
        let mtimeMs = 0;
        try {
            mtimeMs = existsSync(lockPath) ? statSync(lockPath).mtimeMs : 0;
        } catch {
            mtimeMs = 0;
        }
        if (mtimeMs === 0) {
            this.handoffMarkCache = null;
            return null;
        }
        if (this.handoffMarkCache?.mtimeMs === mtimeMs) return this.handoffMarkCache.mark;
        const mark = readHandoffMark(dataDir);
        this.handoffMarkCache = { mtimeMs, mark };
        return mark;
    }

    /**
     * Throw if this host has been handed off. Called before anything spawns.
     *
     * The error text names `--reclaim` explicitly: an operator who hits this is
     * usually one who expected the handoff to have been undone already, and the
     * remedy needs to be in the message rather than in the docs.
     */
    private assertNotHandedOff(action: string): void {
        const mark = this.getHandoffMark();
        if (!mark) return;
        throw new Error(
            `This Claudia instance was handed off at ${mark.handedOffAt} and will not ${action}. ` +
                `Its tasks are running on another host; starting them here too would have two ` +
                `machines appending to the same agent sessions. ` +
                `If the handoff was a mistake or the other host never came up, reclaim this one ` +
                `(test-cli --reclaim, or POST /api/handoff/reclaim) and try again.`
        );
    }

    private getTaskHistoryPath(taskId: string): string {
        return join(this.getHistoryDir(), `${taskId}.txt`);
    }

    /**
     * Read a byte range of a task's persisted history. Returns the slice
     * `[max(0, endBefore - maxBytes), endBefore)` plus metadata so the frontend
     * can lazy-load earlier content as the user scrolls up.
     *
     * Legacy histories were written as base64. For those, byte-range reads
     * don't map cleanly to decoded characters, so we report
     * `isBase64Legacy: true` and the caller should fall back to the full-load
     * path (via `task:reconnect`/`task:restore`).
     *
     * Call with `maxBytes: 0` to fetch just the metadata (file size / format).
     */
    readTaskHistoryRange(
        taskId: string,
        endBefore: number,
        maxBytes: number
    ): { data: string; startOffset: number; totalSize: number; isBase64Legacy: boolean } {
        const historyPath = this.getTaskHistoryPath(taskId);
        if (!existsSync(historyPath)) {
            return { data: '', startOffset: 0, totalSize: 0, isBase64Legacy: false };
        }
        const totalSize = statSync(historyPath).size;
        const fd = openSync(historyPath, 'r');
        try {
            // Detect on-disk format from the first 100 bytes — same heuristic used
            // in `reconnectDisconnectedTask`. base64 files contain neither ANSI
            // escapes nor whitespace nor brackets.
            const sampleLen = Math.min(100, totalSize);
            const sampleBuf = Buffer.alloc(sampleLen);
            readSync(fd, sampleBuf, 0, sampleLen, 0);
            const sample = sampleBuf.toString('utf8');
            const isRawText = sample.includes('\x1b') || sample.includes(' ') || sample.includes('[') || sample.includes(']');
            if (!isRawText) {
                return { data: '', startOffset: 0, totalSize, isBase64Legacy: true };
            }

            const safeMax = Math.max(0, Math.min(maxBytes, totalSize));
            const safeEnd = Math.max(0, Math.min(endBefore, totalSize));
            const startOffset = Math.max(0, safeEnd - safeMax);
            const length = safeEnd - startOffset;
            if (length <= 0) {
                return { data: '', startOffset, totalSize, isBase64Legacy: false };
            }
            const buf = Buffer.alloc(length);
            readSync(fd, buf, 0, length, startOffset);
            // Skip leading bytes that are UTF-8 continuation bytes (10xxxxxx) to
            // avoid producing replacement characters from a multi-byte char that
            // was split at the read boundary. E.g., the '─' char is 3 bytes
            // (E2 94 80); if startOffset lands on byte 2 (0x94), skip it.
            let skipBytes = 0;
            while (skipBytes < buf.length && (buf[skipBytes] & 0xC0) === 0x80) {
                skipBytes++;
            }
            const cleanBuf = skipBytes > 0 ? buf.subarray(skipBytes) : buf;
            return { data: cleanBuf.toString('utf8'), startOffset: startOffset + skipBytes, totalSize, isBase64Legacy: false };
        } finally {
            try { closeSync(fd); } catch { /* best effort */ }
        }
    }

    /**
     * Async twin of the tail-read half of {@link readTaskHistoryRange}, used
     * when a user clicks a disconnected task in setTaskActive(). A click used
     * to trigger a fully synchronous, UNBOUNDED readFileSync of the entire
     * history file (archived/disconnected histories run up to the 10MB
     * on-disk cap) plus a full base64 decode of that — both blocking the
     * single event loop, and with it every other task's WebSocket traffic
     * (including keystrokes to a completely unrelated, already-open task),
     * for however long that took.
     *
     * Two fixes, not one: bound the read to the same 2MB tail every other
     * history-display path already uses (getCombinedHistory, reconnect), AND
     * do the read itself off the blocking path via fs/promises, so even that
     * bounded read can't stall other tasks while it's in flight. The frontend
     * already re-fetches earlier content on scroll-up via
     * `/api/task/:id/history` (readTaskHistoryRange) regardless of how the
     * initial tail arrived, so nothing here is permanently out of reach —
     * only the very first render is capped, to make "the recent page" (the
     * common case) fast without walling off full history.
     */
    private async loadDisconnectedTaskHistoryAsync(taskId: string): Promise<void> {
        const MAX_CLICK_HISTORY = 2 * 1024 * 1024; // 2MB — matches getCombinedHistory's send cap
        const historyPath = this.getTaskHistoryPath(taskId);
        try {
            if (existsSync(historyPath)) {
                const stat = await statAsync(historyPath);
                const handle = await openAsync(historyPath, 'r');
                try {
                    const sampleLen = Math.min(100, stat.size);
                    const sampleBuf = Buffer.alloc(sampleLen);
                    await handle.read(sampleBuf, 0, sampleLen, 0);
                    const sample = sampleBuf.toString('utf8');
                    const isRawText = sample.includes('\x1b') || sample.includes(' ') || sample.includes('[') || sample.includes(']');

                    const readLen = Math.min(stat.size, MAX_CLICK_HISTORY);
                    const offset = stat.size - readLen;
                    const buf = Buffer.alloc(readLen);
                    await handle.read(buf, 0, readLen, offset);
                    const history = isRawText ? buf.toString('utf8') : Buffer.from(buf.toString('utf-8'), 'base64').toString('utf8');
                    if (readLen < stat.size) {
                        console.log(`[TaskSpawner] Large history file (${stat.size} bytes), loaded tail ${MAX_CLICK_HISTORY} bytes for ${taskId} on select (async)`);
                    }
                    this.emit('taskRestore', taskId, history);
                } finally {
                    await handle.close();
                }
                return;
            }

            // Fallback: check in-memory outputHistory (older tasks or migration edge cases)
            const persisted = this.disconnectedTasks.get(taskId);
            if (persisted?.outputHistory) {
                const history = Buffer.from(persisted.outputHistory, 'base64').toString('utf8');
                this.emit('taskRestore', taskId, history);
                return;
            }

            // Always emit taskRestore so the frontend clears loading state (prevents blank screen)
            console.warn(`[TaskSpawner] No history found for disconnected task ${taskId}, sending empty restore`);
            this.emit('taskRestore', taskId, '');
        } catch (e) {
            console.error(`[TaskSpawner] Failed to read history file for ${taskId}:`, e);
            this.emit('taskRestore', taskId, '');
        }
    }

    /**
     * Per-task carry-over of an incomplete trailing escape sequence between
     * incremental history appends. Without this, a query split across two save
     * batches (batch 1 ends "\x1b[", batch 2 starts "?6n") matches neither
     * batch's strip regex yet reassembles INTACT in the file — defeating the
     * query stripping and re-enabling replay injection. The partial is held
     * back and prepended to the next append. (Canonical stripping lives in
     * @claudia/shared stripTerminalQueries so backend and frontend can't drift.)
     */
    private historyAppendCarry: Map<string, string> = new Map();

    /**
     * Coalescing buffer for the taskOutput event — see setupProcessHandlers.
     *
     * Measured on a live session: a busy Claude Code task emits raw PTY chunks
     * fast enough to produce bursts around 200 task:output WS messages/second.
     * Each one is cheap on its own, but every message is a separate browser
     * event-loop task (console.log, viewport math, xterm write, RAF scheduling
     * on the frontend) — at that rate they queue up faster than the browser can
     * drain them, and anything else waiting for a turn on the main thread (a
     * keystroke's own handler included) queues up behind all of them. Measured
     * impact: a single keypress took 6.6s to even reach `ws.send()` while a task
     * was streaming, despite no individual browser task exceeding 50ms — pure
     * queue starvation from message count, not from any one slow operation.
     *
     * Buffering raw chunks for OUTPUT_COALESCE_MS and emitting the concatenated
     * result once per window cuts the message count (and therefore the queueing)
     * without perceptibly delaying output — the window is well under a frame.
     */
    private pendingOutputBuffer: Map<string, string> = new Map();
    private pendingOutputTimer: Map<string, NodeJS.Timeout> = new Map();
    private static readonly OUTPUT_COALESCE_MS = 16;

    /**
     * Discard any buffered output for a task — call on disconnect/destroy so a
     * stale timer can't fire after cleanup. Not a flush: the buffered bytes are
     * already in task.outputHistory (pushed synchronously, before buffering —
     * see setupProcessHandlers), so nothing is lost for persistence/reconnect
     * purposes. Only the live WS stream to currently-connected clients for
     * those last few ms is skipped, which is moot once the task is gone.
     */
    private clearPendingOutput(taskId: string): void {
        const timer = this.pendingOutputTimer.get(taskId);
        if (timer) clearTimeout(timer);
        this.pendingOutputTimer.delete(taskId);
        this.pendingOutputBuffer.delete(taskId);
    }

    /**
     * Atomically write history to disk via a per-process temp file + rename.
     * Mirrors the pattern used for tasks.json so a crash mid-write can't leave
     * a truncated history file. Per-process tmp name avoids races between
     * concurrent backend instances.
     */
    private atomicWriteHistorySync(historyPath: string, data: string): void {
        const tmpPath = `${historyPath}.${process.pid}.tmp`;
        writeFileSync(tmpPath, stripTerminalQueries(data));
        try {
            renameSync(tmpPath, historyPath);
        } catch (e) {
            try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch (_e) { /* ignore */ }
            throw e;
        }
    }

    /**
     * Async twin of {@link atomicWriteHistorySync}, used only by the debounced
     * background save path (`saveTasksAsync`) so a slow history write can't block
     * the event loop. The synchronous version stays as-is for `saveNow`/shutdown.
     */
    private async atomicWriteHistoryAsync(historyPath: string, data: string): Promise<void> {
        const tmpPath = `${historyPath}.${process.pid}.tmp`;
        await writeFileAsync(tmpPath, stripTerminalQueries(data));
        try {
            await renameAsync(tmpPath, historyPath);
        } catch (e) {
            try { if (existsSync(tmpPath)) await unlinkAsync(tmpPath); } catch (_e) { /* ignore */ }
            throw e;
        }
    }

    /**
     * Get the directory for task histories
     */
    private getHistoryDir(): string {
        return join(dirname(this.persistencePath), 'task-histories');
    }

    /**
     * `--settings` args pinning Claude Code's cloud features off for a spawned
     * session, so Claudia task transcripts never mirror to claude.ai and no
     * mobile push fires for a background task. See claude-privacy.ts.
     *
     * Returns [] when the user opted into cloud sync, when a --settings arg is
     * already present, or when the file could not be written — each logged by
     * buildClaudePrivacyArgs. Spawning must never fail because of this.
     */
    private buildPrivacyArgs(existingArgs: string[]): string[] {
        const settingsFilePath = ensurePrivacySettingsFile(dirname(this.persistencePath));
        return buildClaudePrivacyArgs({
            cloudSyncEnabled: this.configStore?.isClaudeCloudSyncEnabled() ?? false,
            existingArgs,
            settingsFilePath,
        });
    }

    /**
     * Get the directory for archived task histories
     */
    private getArchivedHistoryDir(): string {
        return join(dirname(this.persistencePath), 'archived-histories');
    }

    /**
     * Get the file path for an archived task's history
     */
    private getArchivedHistoryPath(taskId: string): string {
        return join(this.getArchivedHistoryDir(), `${taskId}.txt`);
    }

    /**
     * Delete task-histories/*.txt files whose taskId is not referenced by any
     * live, disconnected, or archived task. Prior versions of destroyTask did
     * not remove the history file, so these orphans accumulated (118 totalling
     * ~3 GB on the reporter's machine).
     *
     * Runs once at startup. After this, destroyTask removes the history file
     * inline, so orphans shouldn't recur.
     */
    private sweepOrphanHistoryFiles(): void {
        const historyDir = this.getHistoryDir();
        if (!existsSync(historyDir)) return;

        const knownIds = new Set<string>();
        for (const id of this.tasks.keys()) knownIds.add(id);
        for (const id of this.disconnectedTasks.keys()) knownIds.add(id);
        for (const id of this.archivedTasks.keys()) knownIds.add(id);

        let deletedCount = 0;
        let reclaimedBytes = 0;
        try {
            for (const entry of readdirSync(historyDir)) {
                if (!entry.endsWith('.txt')) continue;
                const taskId = entry.slice(0, -'.txt'.length);
                if (knownIds.has(taskId)) continue;
                // Skip per-process tmp files from atomicWriteHistorySync — they
                // may be mid-rename by another instance.
                if (entry.includes('.tmp')) continue;

                const full = join(historyDir, entry);
                try {
                    const size = statSync(full).size;
                    unlinkSync(full);
                    deletedCount++;
                    reclaimedBytes += size;
                } catch (e) {
                    logger.warn('Failed to delete orphan history file', { file: entry, error: (e as Error).message });
                }
            }
        } catch (e) {
            logger.error('Orphan history sweep failed', { error: (e as Error).message });
            return;
        }

        if (deletedCount > 0) {
            logger.info('Swept orphan history files', {
                files: deletedCount,
                reclaimedMB: Math.round(reclaimedBytes / 1024 / 1024)
            });
        }

        // Second pass: rotate any already-oversized files. Per-append rotation
        // only fires on active tasks; idle tasks' old bloated files need this.
        if (this.historyFileMaxBytes > 0) {
            let rotated = 0;
            try {
                for (const entry of readdirSync(historyDir)) {
                    if (!entry.endsWith('.txt')) continue;
                    if (entry.includes('.tmp')) continue;
                    const full = join(historyDir, entry);
                    try {
                        if (statSync(full).size > this.historyFileMaxBytes) {
                            this.rotateHistoryFileIfNeeded(full);
                            rotated++;
                        }
                    } catch (_e) { /* ignore individual failures */ }
                }
            } catch (_e) { /* ignore dir-wide failure */ }
            if (rotated > 0) {
                logger.info('Rotated oversized history files on startup', { rotated });
            }
        }
    }

    /**
     * If the history file on disk exceeds historyFileMaxBytes, rewrite it so
     * only the last historyFileKeepBytes are preserved. Tries to align the cut
     * at a newline so the first rendered line isn't a partial-UTF-8 mess.
     *
     * We rotate instead of truncating the in-memory buffer because the on-disk
     * path was previously unbounded — files accumulated to 50+ MB each.
     */
    private rotateHistoryFileIfNeeded(historyPath: string): void {
        if (this.historyFileMaxBytes <= 0) return;
        if (!existsSync(historyPath)) return;

        let stat;
        try {
            stat = statSync(historyPath);
        } catch (_e) {
            return;
        }
        if (stat.size <= this.historyFileMaxBytes) return;

        const keep = this.historyFileKeepBytes;
        try {
            // Read into memory then close the fd before renaming — on Windows
            // a file cannot be renamed while it has an open file descriptor.
            let payload: Buffer;
            const fd = openSync(historyPath, 'r');
            try {
                const start = Math.max(0, stat.size - keep);
                const buf = Buffer.alloc(stat.size - start);
                readSync(fd, buf, 0, buf.length, start);

                // Align to first newline within the first 1KB if possible, to
                // drop a likely-partial opening line. Fall back to raw cut.
                let offset = 0;
                const nl = buf.indexOf(0x0a, 0);
                if (nl >= 0 && nl < Math.min(1024, buf.length)) offset = nl + 1;

                const marker = Buffer.from(`\x1b[90m── history trimmed (${Math.round((stat.size - start) / 1024)} KB shown of ${Math.round(stat.size / 1024)} KB) ──\x1b[0m\r\n`);
                payload = Buffer.concat([marker, buf.subarray(offset)]);
            } finally {
                closeSync(fd);  // Close before rename — critical on Windows
            }

            this.atomicWriteHistorySync(historyPath, payload.toString('utf8'));
            logger.info('Rotated history file', {
                file: historyPath,
                originalBytes: stat.size,
                newBytes: payload.length,
            });
        } catch (e) {
            logger.warn('Failed to rotate history file', { file: historyPath, error: (e as Error).message });
        }
    }

    /**
     * Async twin of {@link rotateHistoryFileIfNeeded}, used only by the debounced
     * background save path. Same trim-to-tail logic, via `fs/promises`.
     */
    private async rotateHistoryFileIfNeededAsync(historyPath: string): Promise<void> {
        if (this.historyFileMaxBytes <= 0) return;
        if (!existsSync(historyPath)) return;

        let stat;
        try {
            stat = await statAsync(historyPath);
        } catch (_e) {
            return;
        }
        if (stat.size <= this.historyFileMaxBytes) return;

        const keep = this.historyFileKeepBytes;
        try {
            let payload: Buffer;
            const handle = await openAsync(historyPath, 'r');
            try {
                const start = Math.max(0, stat.size - keep);
                const buf = Buffer.alloc(stat.size - start);
                await handle.read(buf, 0, buf.length, start);

                let offset = 0;
                const nl = buf.indexOf(0x0a, 0);
                if (nl >= 0 && nl < Math.min(1024, buf.length)) offset = nl + 1;

                const marker = Buffer.from(`\x1b[90m── history trimmed (${Math.round((stat.size - start) / 1024)} KB shown of ${Math.round(stat.size / 1024)} KB) ──\x1b[0m\r\n`);
                payload = Buffer.concat([marker, buf.subarray(offset)]);
            } finally {
                await handle.close();  // Close before rename — critical on Windows
            }

            await this.atomicWriteHistoryAsync(historyPath, payload.toString('utf8'));
            logger.info('Rotated history file', {
                file: historyPath,
                originalBytes: stat.size,
                newBytes: payload.length,
            });
        } catch (e) {
            logger.warn('Failed to rotate history file', { file: historyPath, error: (e as Error).message });
        }
    }

    /**
     * Start the idle-task reaper. Runs `reapIdleTasks` on an interval.
     */
    private startIdleTaskReaper(): void {
        if (this.idleReaperInterval) return;
        if (this.idleReapMs <= 0) {
            logger.info('Idle task reaper disabled (IDLE_TASK_REAP_HOURS=0)');
            return;
        }
        this.idleReaperInterval = setInterval(() => {
            try {
                this.reapIdleTasks();
            } catch (e) {
                logger.error('Idle task reaper threw', { error: (e as Error).message });
            }
        }, this.idleReapIntervalMs);
        logger.info('Idle task reaper started', {
            intervalMs: this.idleReapIntervalMs,
            idleThresholdMs: this.idleReapMs,
        });
    }

    /**
     * Start the resource guard. Runs `enforceResourceBudget` on an interval.
     *
     * This complements the idle reaper rather than duplicating it: the reaper
     * sheds on AGE (idle >24h) regardless of pressure, while the guard sheds on
     * PRESSURE regardless of age. Twenty agents idle for an hour never trip the
     * reaper but will happily exhaust RAM or CPU.
     */
    private startMemoryGuard(): void {
        if (this.memoryGuardInterval) return;
        if (this.memoryBudgetPct <= 0 && this.cpuBusyThresholdPct <= 0) {
            logger.info('Resource guard disabled (CLAUDIA_MEMORY_BUDGET_PCT=0 and CLAUDIA_CPU_BUSY_THRESHOLD_PCT=0)');
            return;
        }
        this.memoryGuardInterval = setInterval(() => {
            if (this.memoryGuardInFlight) return;
            this.memoryGuardInFlight = true;
            void this.enforceResourceBudget().catch(e => {
                logger.error('Resource guard threw', { error: (e as Error).message });
            }).finally(() => { this.memoryGuardInFlight = false; });
        }, this.memoryGuardIntervalMs);
        this.memoryGuardInterval.unref?.();
        logger.info('Resource guard started', {
            budgetPct: this.memoryBudgetPct,
            budgetMB: this.memoryBudgetPct > 0 ? formatMB(budgetBytesFromPct(this.memoryBudgetPct)) : undefined,
            cpuBusyThresholdPct: this.cpuBusyThresholdPct,
            sessionCap: this.cpuBusyThresholdPct > 0 ? this.computeSessionCap() : undefined,
            minLiveTasks: this.memoryMinLiveTasks,
            intervalMs: this.memoryGuardIntervalMs,
        });
    }

    /** Live-session cap for the CPU trigger: logical cores * multiplier, floored at 1. */
    private computeSessionCap(): number {
        return Math.max(1, Math.round(cpus().length * this.cpuSessionMultiplier));
    }

    /**
     * Disconnect the coldest idle-or-forgotten agents when EITHER live tasks
     * exceed the memory budget OR the machine is under sustained CPU pressure
     * with more live sessions than cores can reasonably serve. Disconnected
     * tasks keep their sessionId and resume on click, so this sheds resources
     * without losing work.
     *
     * "Coldest" is measured by `lastUserActivity`, not `lastActivity` — a task
     * whose Claude CLI is repainting a spinner looks busy by output alone even
     * when the human walked away hours ago.
     */
    private async enforceResourceBudget(): Promise<void> {
        const candidates: GuardCandidate[] = [];
        for (const task of this.tasks.values()) {
            const pid = task.process?.pid;
            if (pid === undefined) continue;
            candidates.push({
                id: task.id,
                state: task.state,
                lastActivity: task.lastUserActivity ?? task.lastActivity,
                pid,
            });
        }

        // Sample every tick, independent of candidate count, so the delta
        // against next tick's sample stays accurate.
        const currentCpuSample = cpus();
        const cpuBusyPct = computeCpuBusyPct(this.lastCpuSample, currentCpuSample);
        this.lastCpuSample = currentCpuSample;

        let maxLive: number | undefined;
        let sessionCap: number | undefined;
        if (this.cpuBusyThresholdPct > 0) {
            sessionCap = this.computeSessionCap();
            const overloaded = cpuBusyPct >= this.cpuBusyThresholdPct && candidates.length > sessionCap;
            // Require two consecutive overloaded ticks (~2 guard intervals)
            // before capping, so a transient spike (a build compiling) doesn't
            // cost anyone a live session.
            this.cpuOverloadTicks = overloaded ? this.cpuOverloadTicks + 1 : 0;
            if (this.cpuOverloadTicks >= 2) maxLive = sessionCap;
        }

        if (candidates.length === 0) return;

        const rssByPid = this.memoryBudgetPct > 0
            ? await measureRssByPid(candidates.map(c => c.pid!))
            : new Map<number, number>();
        // A user may have resumed a task while the process query was running.
        const currentCandidates = candidates.flatMap(candidate => {
            const task = this.tasks.get(candidate.id);
            return task && task.process?.pid === candidate.pid ? [{
                ...candidate, state: task.state, lastActivity: task.lastUserActivity ?? task.lastActivity,
            }] : [];
        });
        const budgetBytes = this.memoryBudgetPct > 0 ? budgetBytesFromPct(this.memoryBudgetPct) : Infinity;
        const { toDisconnect, usedBytes, projectedBytes } = selectTasksToDisconnect({
            tasks: currentCandidates,
            rssByPid,
            budgetBytes,
            minLive: this.memoryMinLiveTasks,
            maxLive,
        });

        if (toDisconnect.length === 0) return;

        const reasons: string[] = [];
        if (this.memoryBudgetPct > 0 && usedBytes > budgetBytes) reasons.push('memory');
        if (maxLive !== undefined && candidates.length > maxLive) reasons.push('cpu+session-count');

        logger.info('Resource budget exceeded; disconnecting coldest idle agents', {
            reasons,
            liveTasks: candidates.length,
            usedMB: formatMB(usedBytes),
            budgetMB: this.memoryBudgetPct > 0 ? formatMB(budgetBytes) : undefined,
            projectedMB: formatMB(projectedBytes),
            cpuBusyPct: Math.round(cpuBusyPct),
            sessionCap,
            disconnecting: toDisconnect.length,
        });

        for (const id of toDisconnect) {
            try {
                this.disconnectTask(id);
                // Same as the idle reaper: clear the continuation flags so the
                // task isn't auto-reconnected on next startup. Without this the
                // backend treats the dead PTY as a sleep-death and resurrects
                // it, which turns shedding into a respawn storm.
                const persisted = this.disconnectedTasks.get(id);
                if (persisted) {
                    persisted.shouldContinue = false;
                    persisted.wasInterrupted = false;
                }
            } catch (e) {
                logger.warn('Failed to disconnect task for memory budget', {
                    taskId: id,
                    error: (e as Error).message,
                });
            }
        }
    }

    /**
     * Disconnect live tasks that have been idle longer than idleReapMs. The
     * disconnected PTY is killed (freeing its Claude CLI + MCP processes) but
     * the task metadata is preserved with its sessionId — the user can still
     * resume it, and the backend will --resume cleanly.
     *
     * Reaps the states in REAPABLE_STATES — including `waiting_input`, which is
     * a task blocked on a human who never came back. Skips `busy` (real work in
     * flight) and `exited` (no process left to reclaim).
     *
     * Age is measured from `lastUserActivity`, not `lastActivity`.
     */
    /**
     * Force-kill whole process trees on Windows.
     *
     * node-pty tears down the ConPTY and signals the direct child, but that does
     * not reach grandchildren — an agent's MCP servers, or a shell command it
     * spawned, survive as orphans and accumulate. `taskkill /T` walks the tree.
     *
     * PIDs are batched into one invocation: process creation is expensive on
     * endpoint-protected machines, so shutdown pays one spawn, not one per task.
     * Best-effort — a non-zero exit usually just means the tree was already gone.
     */
    private taskkillTrees(pids: number[], synchronous = false): void {
        if (process.platform !== 'win32') return;
        if (synchronous) {
            pids = [...new Set([...pids, ...this.pendingTreeKills])];
            this.pendingTreeKills.clear();
        }
        if (pids.length === 0) return;
        if (!synchronous) {
            const alreadyQueued = this.pendingTreeKills.size > 0;
            for (const pid of pids) this.pendingTreeKills.add(pid);
            if (!alreadyQueued) queueMicrotask(() => {
                const pending = [...this.pendingTreeKills];
                this.pendingTreeKills.clear();
                if (!pending.length) return;
                const args = pending.flatMap(pid => ['/PID', String(pid)]);
                try {
                    execFile('taskkill', [...args, '/T', '/F'], { timeout: 15_000, windowsHide: true }, () => {
                        // Best effort: already-exited descendants are normal.
                    });
                } catch { /* The process tree may already be gone. */ }
            });
            return;
        }
        const args: string[] = [];
        for (const pid of pids) args.push('/PID', String(pid));
        args.push('/T', '/F');
        try {
            execFileSync('taskkill', args, { stdio: 'ignore', timeout: 15000 });
        } catch (_e) {
            // Already reaped, or partially reaped — nothing actionable.
        }
    }

    /**
     * Kill a single task's PTY and any descendants it left behind.
     *
     * `process` is optional in practice — placeholder tasks and already-reaped
     * ones carry no PTY — so every access is guarded. The code this replaced
     * hid that behind a try/catch.
     */
    private killTaskTree(task: InternalTask): void {
        const pid = task.process?.pid;
        try {
            task.process?.kill();
        } catch (_e) {
            // Process might already be dead
        }
        if (pid) this.taskkillTrees([pid]);
        this.clearPendingOutput(task.id);
    }

    private reapIdleTasks(): void {
        const now = Date.now();

        // Hold off briefly after startup rather than skipping tasks whose
        // lastActivity predates startedAt.
        //
        // That older guard made the reaper nearly inert: tsx watch resets
        // startedAt on every source edit, so any task idle across a reload
        // became permanently immune and agents accumulated indefinitely. A
        // grace period preserves the intent — don't mass-disconnect the instant
        // the server comes up — while still reaping genuinely stale tasks,
        // whose lastActivity is persisted across restarts anyway.
        if (now - this.startedAt.getTime() < REAP_STARTUP_GRACE_MS) return;
        const toReap: string[] = [];
        for (const task of this.tasks.values()) {
            if (!REAPABLE_STATES.includes(task.state)) continue;
            // lastUserActivity, not lastActivity: the latter is refreshed by any
            // PTY byte (spinner frames, repaints), so it never crosses the threshold.
            const age = now - (task.lastUserActivity ?? task.lastActivity).getTime();
            if (age >= this.idleReapMs) toReap.push(task.id);
        }
        if (toReap.length === 0) return;

        logger.info('Reaping idle tasks', {
            count: toReap.length,
            idleThresholdHours: Math.round(this.idleReapMs / 3600_000),
        });
        for (const id of toReap) {
            try {
                this.disconnectTask(id);
                // Clear continuation flags so the reaped task doesn't auto-reconnect
                // on next startup — the user must click into it to wake it up.
                const persisted = this.disconnectedTasks.get(id);
                if (persisted) {
                    persisted.shouldContinue = false;
                    persisted.wasInterrupted = false;
                }
            } catch (e) {
                logger.warn('Failed to reap idle task', { taskId: id, error: (e as Error).message });
            }
        }
    }

    /**
     * After detecting a system wake from sleep, reconnect tasks whose PTY
     * processes died during the suspension. Only reconnects tasks that are
     * now 'exited' but were alive (idle/busy/waiting_input) before sleep.
     */
    private async reconnectAfterSleep(): Promise<void> {
        // Collect exited tasks that should be reconnected
        const exitedTasks: string[] = [];
        for (const task of this.tasks.values()) {
            if (task.state === 'exited' && task.sessionId) {
                exitedTasks.push(task.id);
            }
        }
        // Also check disconnected tasks that were recently active
        const disconnectedTasks: string[] = [];
        for (const [id, task] of this.disconnectedTasks) {
            if (task.sessionId && task.wasInterrupted) {
                const lastActive = task.lastActivity ? new Date(task.lastActivity).getTime() : 0;
                // Only reconnect tasks that were active in the last 2 hours
                if (Date.now() - lastActive < 2 * 60 * 60 * 1000) {
                    disconnectedTasks.push(id);
                }
            }
        }

        const total = exitedTasks.length + disconnectedTasks.length;
        if (total === 0) return;

        logger.info('Reconnecting tasks after system wake', {
            exited: exitedTasks.length,
            disconnected: disconnectedTasks.length,
        });

        // Disconnect exited tasks first (moves them to disconnectedTasks with session info)
        for (const id of exitedTasks) {
            try {
                this.disconnectTask(id);
            } catch (e) {
                logger.warn('Failed to disconnect exited task for sleep reconnect', { taskId: id });
            }
        }

        // Reconnect all in batches of 2
        const allIds = [...exitedTasks, ...disconnectedTasks];
        for (let i = 0; i < allIds.length; i++) {
            try {
                await this.reconnectTask(allIds[i]);
                logger.info('Reconnected task after sleep', { taskId: allIds[i], index: i + 1, total: allIds.length });
            } catch (e) {
                logger.warn('Failed to reconnect task after sleep', { taskId: allIds[i], error: (e as Error).message });
            }
            if (i < allIds.length - 1) {
                await new Promise(resolve => setTimeout(resolve, 3000));
            }
        }
    }

    /**
     * Start polling to check task states at the configured interval
     */
    private startStatePolling(): void {
        if (this.statePollingInterval) return;

        this.statePollingInterval = setInterval(() => {
            this.checkTaskStates();
        }, this.statePollingMs);

        logger.info(`State polling started`, { intervalMs: this.statePollingMs });
    }

    /**
     * Check all tasks for state changes based on output changes.
     * Uses a per-task lock to prevent race conditions from concurrent state transitions.
     */
    private checkTaskStates(): void {
        // Detect system sleep/wake: if the gap since last poll is much larger than
        // the polling interval, the OS was suspended. PTY child processes often die
        // during sleep, so we schedule auto-reconnect for any exited tasks.
        const now = Date.now();
        const gap = now - this.lastPollTime;
        this.lastPollTime = now;
        if (gap > TaskSpawner.SLEEP_DETECTION_GAP_MS) {
            logger.info('System wake detected', { gapMs: gap, gapMinutes: Math.round(gap / 60_000) });
            // Give PTY processes a moment to report their exit, then reconnect
            setTimeout(() => this.reconnectAfterSleep(), 3000);
        }

        // Number of consecutive polls with output changes required to transition idle → busy
        // This prevents spurious transitions from one-time terminal redraws (resize, focus, etc.)
        const CONSECUTIVE_CHANGES_FOR_BUSY = 2;

        if (process.env.DEBUG_POLLING) {
            console.log(`[TaskSpawner] checking state for ${this.tasks.size} tasks`);
        }

        for (const task of this.tasks.values()) {
            if (task.state === 'exited') continue;

            // Skip if this task is already being transitioned (prevents race conditions)
            if (task.stateTransitionLock) {
                continue;
            }

            const currentLength = task.outputSequence ?? task.totalOutputSize;
            const outputChanged = currentLength !== task.lastOutputLength;
            task.lastOutputLength = currentLength;

            if (outputChanged) {
                // Track consecutive output changes for idle → busy debouncing
                task.consecutiveOutputChanges = (task.consecutiveOutputChanges || 0) + 1;

                // Output is changing → busy (or starting → busy if task actually started)
                if (task.state === 'starting') {
                    // Task is starting and we got output - check if it's real processing or just TUI setup
                    if (task.hasStartedProcessing) {
                        this.transitionTaskState(task, 'busy', undefined, 'polling: starting with output');
                    }
                    // If not hasStartedProcessing, leave in 'starting' state - it's just TUI setup
                } else if (task.state === 'busy') {
                    // Already busy, no transition needed
                } else if (task.state === 'idle' || task.state === 'waiting_input') {
                    // Only transition idle/waiting_input → busy if we've seen consecutive output changes
                    // This prevents one-time TUI redraws (from resize, focus, etc.) from causing spurious busy state
                    if (task.consecutiveOutputChanges >= CONSECUTIVE_CHANGES_FOR_BUSY) {
                        this.transitionTaskState(task, 'busy', undefined, `polling: sustained output (${task.consecutiveOutputChanges} consecutive)`);
                    }
                    // Single output change is likely just terminal housekeeping - wait for sustained activity
                } else {
                    // Other states (e.g., disconnected) - transition to busy on any output
                    this.transitionTaskState(task, 'busy', undefined, 'polling: output changed');
                }
            } else {
                // Reset consecutive output counter when output is stable
                task.consecutiveOutputChanges = 0;

                // Output stable → check if idle or waiting_input (but only for tasks that have started)
                if (task.state === 'busy') {
                    const recentOutput = this.getRecentOutput(task, 2048);
                    const inputType = this.detectWaitingForInput(recentOutput);

                    if (inputType) {
                        // When skip-permissions is enabled, auto-accept permission
                        // prompts by sending Enter (selects "Yes" / "Allow") instead
                        // of pausing and waiting for user input. This handles the
                        // Claude Code bug where --dangerously-skip-permissions doesn't
                        // suppress all prompts (e.g. static analysis warnings).
                        const skipPermsEnabled = this.configStore?.getSkipPermissions();
                        const isPermission = skipPermsEnabled ? this.isPermissionPrompt(recentOutput) : false;
                        if (skipPermsEnabled) {
                            logger.info('Skip-permissions check', {
                                taskId: task.id,
                                inputType,
                                isPermission,
                                outputTail: recentOutput.slice(-300)
                            });
                        }
                        if (skipPermsEnabled && isPermission) {
                            logger.info('Auto-accepting permission prompt', { taskId: task.id, inputType });
                            task.process.write('\r');
                            continue;
                        }

                        this.transitionTaskState(task, 'waiting_input', inputType, `polling: detected ${inputType}`);
                        this.emit('taskWaitingInput', task.id, inputType, recentOutput);
                    } else {
                        // Capture token usage before transitioning to idle so the save
                        // triggered by transitionTaskState includes the latest costs.
                        // Guard: only transition to idle if the task is still in 'busy' state when
                        // captureTokenUsage resolves — a new user turn may have started in the meantime.
                        if (task.completionCheckPending) continue;
                        task.completionCheckPending = true;
                        const activity = task.lastActivity;
                        this.captureTokenUsage(task.id)
                            .catch(err => {
                                logger.error('Unhandled error in captureTokenUsage', { taskId: task.id, error: err instanceof Error ? err.message : String(err) });
                            })
                            .finally(() => {
                                task.completionCheckPending = false;
                                if (this.tasks.get(task.id) === task && task.state === 'busy'
                                    && (task.outputSequence ?? task.totalOutputSize) === currentLength
                                    && task.lastActivity === activity) {
                                    this.transitionTaskState(task, 'idle', undefined, 'polling: output stable');
                                }
                            });
                        this.captureGitStateAfterTask(task.id).catch(err => {
                            logger.error('Unhandled error in captureGitStateAfterTask', { taskId: task.id, error: err instanceof Error ? err.message : String(err) });
                        });
                    }
                }
                // Don't transition 'starting' → 'idle' - leave it in starting until Enter is accepted
            }
        }
    }

    /**
     * Safely transition a task's state with locking to prevent race conditions.
     * @param task - The task to transition
     * @param newState - The new state
     * @param waitingInputType - Optional waiting input type (only for 'waiting_input' state)
     * @param reason - Reason for the transition (for logging)
     */
    private transitionTaskState(
        task: InternalTask,
        newState: TaskState,
        waitingInputType: WaitingInputType | undefined,
        reason: string
    ): void {
        // Acquire lock
        if (task.stateTransitionLock) {
            logger.warn('Skipping state transition - lock held', { taskId: task.id, newState, reason });
            return;
        }
        task.stateTransitionLock = true;

        try {
            const oldState = task.state;
            if (oldState === newState && task.waitingInputType === waitingInputType) {
                // No actual change, skip
                return;
            }

            console.log(`[TaskSpawner] Polling: task ${task.id} → ${newState} (${reason})`);

            // Reset processStartedAt when transitioning into busy/starting from a non-active state
            if ((newState === 'busy' || newState === 'starting') && oldState !== 'busy' && oldState !== 'starting') {
                task.processStartedAt = new Date();
                // New run — the parent should hear about how THIS run settles.
                task.parentNotifiedThisRun = false;
                console.log(`[TaskSpawner] Reset processStartedAt for task ${task.id} to ${task.processStartedAt.toISOString()} (transition: ${oldState} → ${newState})`);
            }

            task.state = newState;
            task.waitingInputType = waitingInputType;
            this.emit('taskStateChanged', this.toPublicTask(task));

            // The task just settled to idle and has queued follow-up input (a message
            // re-delivered after a mid-turn 'continue' resolved, or a second message
            // that arrived while a reconnect was still in flight). Deliver the next one
            // in order — but only once the initial prompt/continuation itself has landed
            // (initialPromptSent && no pendingPrompt), so we never jump the queue.
            // Flush on waiting_input too: a continuation that ends at a
            // permission/question prompt previously trapped the queue forever
            // (flush required exactly 'idle'), and — since followupOutstanding
            // queues every NEW typed message behind the stuck one — wedged all
            // input-bar traffic for the task. The queued message IS the user's
            // intended input; deliver it to the waiting prompt.
            if ((newState === 'idle' || newState === 'waiting_input')
                && task.initialPromptSent
                && task.pendingPrompt == null
                && task.pendingFollowupInputs
                && task.pendingFollowupInputs.length > 0) {
                const next = task.pendingFollowupInputs.shift()!;
                if (task.pendingFollowupInputs.length === 0) {
                    task.pendingFollowupInputs = undefined;
                }
                // Ensure a trailing Enter (the queued 'continue' follow-up is stored
                // without one; a queued raw message already ends in \r).
                const toSend = /[\r\n]$/.test(next) ? next : `${next}\r`;
                console.log(`[TaskSpawner] Task ${task.id} idle — delivering queued follow-up input (${toSend.length} chars)`);
                // Deliver outside the state-transition lock, and give the TUI a moment to
                // settle after idle. Mark as an internal re-delivery so the destructive-
                // input guard doesn't double-count input already accepted upstream.
                setTimeout(() => this.writeToTask(task.id, toSend, 'internal-followup', true), 300);
            } else if (newState === 'idle' && task.initialPromptSent && task.pendingPrompt == null) {
                // Parent settled with nothing queued ahead — deliver any child
                // completion notices now. Skipped when a follow-up input was just
                // dispatched above (the input makes the task busy again; notices
                // go out on the next idle instead of colliding with it).
                this.flushParentNotifications(task.id);
            }

            // The task that settled may itself be someone's child — tell the
            // parent. Only real completions count: a transition out of an
            // actively-working state, after the initial prompt actually ran.
            if ((oldState === 'busy' || oldState === 'starting')
                && (newState === 'idle' || newState === 'waiting_input' || newState === 'exited')
                && task.parentTaskId
                && task.hasStartedProcessing) {
                this.queueParentNotification(task, newState);
            }
        } finally {
            // Release lock
            task.stateTransitionLock = false;
        }
    }

    /**
     * Queue a completion notice for a settled child's parent and try to
     * deliver it. The notice names the child by short ref so the parent can
     * feed it straight back into the claudia_* tools.
     */
    private queueParentNotification(child: InternalTask, newState: TaskState): void {
        const parentId = child.parentTaskId;
        if (!parentId || parentId === child.id) return;

        // One notice per run: a task that settled to idle and whose process
        // later dies must not notify twice ("is idle" then "has exited").
        // The flag clears when the child goes busy again (a new run).
        if (child.parentNotifiedThisRun) return;
        child.parentNotifiedThisRun = true;

        const ref = typeof child.taskNumber === 'number' ? `#${child.taskNumber}` : child.id;
        const label = child.displayName ? ` ("${child.displayName}")` : '';
        const detail = newState === 'waiting_input'
            ? 'is WAITING FOR INPUT — answer it with claudia_send_input'
            : newState === 'exited'
                ? 'has exited'
                : 'has finished and is idle';
        const msg = `[CLAUDIA TASK UPDATE: spawned task ${ref}${label} ${detail}. Review it with claudia_get_task_output("${ref}") and continue orchestrating.]`;

        const queue = this.pendingParentNotifications.get(parentId) ?? [];
        // Replace any earlier undelivered notice about the same child — the
        // parent only cares about its latest state.
        const withoutChild = queue.filter(n => n.childId !== child.id);
        withoutChild.push({ childId: child.id, text: msg });
        // Cap the queue: a parent that stays busy while a large fan-out settles
        // should get a bounded digest, not an unbounded backlog of injections.
        if (withoutChild.length > 10) withoutChild.splice(0, withoutChild.length - 10);
        this.pendingParentNotifications.set(parentId, withoutChild);
        console.log(`[TaskSpawner] Queued parent notification: ${parentId} ← ${child.id} (${newState})`);
        this.flushParentNotifications(parentId);
    }

    /**
     * Retract undelivered notices about a child that came back to life
     * (reconnect, sleep/wake resurrection). Without this, a laptop waking from
     * sleep queued a "has exited" per dead-PTY child, then resurrected them
     * all — and the parent's next idle delivered a digest of exit notices for
     * tasks that were alive and busy again.
     */
    private retractParentNotificationsFor(childId: string): void {
        for (const [parentId, queue] of this.pendingParentNotifications) {
            const remaining = queue.filter(n => n.childId !== childId);
            if (remaining.length === queue.length) continue;
            if (remaining.length === 0) this.pendingParentNotifications.delete(parentId);
            else this.pendingParentNotifications.set(parentId, remaining);
            console.log(`[TaskSpawner] Retracted stale parent notification: ${parentId} ← ${childId} (child resurrected)`);
        }
    }

    /**
     * Deliver queued child notices to a parent, if the parent is live and
     * idle. Otherwise they stay queued and the parent's own next idle
     * transition (or reconnect-then-idle) flushes them.
     */
    private flushParentNotifications(parentId: string, attempt: number = 0): void {
        const queue = this.pendingParentNotifications.get(parentId);
        if (!queue || queue.length === 0) return;
        const parent = this.tasks.get(parentId);
        if (!parent || parent.state !== 'idle' || !parent.initialPromptSent || parent.pendingPrompt != null) return;

        // Same delivery discipline as queued follow-ups: outside the lock,
        // after the TUI settles, marked internal. The queue is NOT consumed
        // here: the parent's state is re-checked at fire time, because within
        // the delay window the user can submit a prompt (busy — the write
        // would type into a running session), the task can hit a permission
        // prompt (waiting_input — the trailing \r would answer the dialog),
        // or the reaper can disconnect it (the write path would spawn a full
        // reconnect just to inject a notice). If the parent is no longer
        // deliverable, the notices stay queued for its next idle transition.
        setTimeout(() => {
            const p = this.tasks.get(parentId);
            const q = this.pendingParentNotifications.get(parentId);
            if (!q || q.length === 0) return;
            if (!p || p.state !== 'idle' || !p.initialPromptSent || p.pendingPrompt != null) return;
            // Quiet check: several injectors fire on the same idle transition
            // (cron prompts, reference/MCP context updates) and polling takes
            // seconds to flip the state to busy — 'idle' alone cannot prove
            // nothing was just typed. Fresh output means another injector got
            // here first; retry shortly (bounded), else wait for next idle.
            const lastMs = p.lastActivity instanceof Date
                ? p.lastActivity.getTime()
                : new Date(p.lastActivity as unknown as string).getTime();
            if (Number.isFinite(lastMs) && Date.now() - lastMs < 800) {
                if (attempt < 5) this.flushParentNotifications(parentId, attempt + 1);
                return;
            }
            this.pendingParentNotifications.delete(parentId);
            const combined = q.map(n => n.text).join('\n') + '\r';
            console.log(`[TaskSpawner] Delivering ${q.length} child notification(s) to parent ${parentId}`);
            this.writeToTask(parentId, combined, 'internal-followup', true);
        }, attempt === 0 ? 300 : 1000);
    }

    /**
     * Wait for auto-reconnect to complete (if in progress)
     * Returns immediately if no reconnection is happening
     */
    async waitForReconnect(): Promise<void> {
        if (this.autoReconnectPromise) {
            await this.autoReconnectPromise;
        }
    }

    /**
     * Check if reconnection is currently in progress
     */
    isReconnectInProgress(): boolean {
        return this.isReconnecting;
    }

    private async autoReconnectTasks(): Promise<void> {
        const disconnectedIds = Array.from(this.disconnectedTasks.keys());
        if (disconnectedIds.length === 0) {
            this.autoReconnectPromise = null;
            return;
        }

        // Auto-reconnect ALL tasks that were recently active (within the last 2 hours).
        // tsx watch restarts happen frequently during development, and leaving all tasks
        // disconnected is extremely disruptive. Reconnection is batched (2 at a time with
        // delays) to prevent resource exhaustion from spawning too many PTY + MCP processes.
        // Mid-turn tasks (shouldContinue=true) get priority in the sort order.
        const MAX_STALE_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
        const now = Date.now();
        const tasksToReconnect = disconnectedIds.filter(id => {
            const task = this.disconnectedTasks.get(id);
            if (!task || !task.wasInterrupted) return false;
            if (!task.sessionId) return false; // can't reconnect without a session
            const lastActive = task.lastActivity ? new Date(task.lastActivity).getTime() : 0;
            if (now - lastActive > MAX_STALE_AGE_MS) {
                return false;
            }
            return true;
        });

        if (tasksToReconnect.length === 0) {
            console.log(`[TaskSpawner] No eligible tasks to auto-reconnect. ${disconnectedIds.length} tasks in lazy load.`);
            this.autoReconnectPromise = null;
            this.scheduleSave(); // Persist cleared shouldContinue flags
            return;
        }

        // Sort: mid-turn tasks first (shouldContinue=true), then by most recent activity
        tasksToReconnect.sort((a, b) => {
            const taskA = this.disconnectedTasks.get(a);
            const taskB = this.disconnectedTasks.get(b);
            // shouldContinue tasks get highest priority
            const prioA = taskA?.shouldContinue ? 1 : 0;
            const prioB = taskB?.shouldContinue ? 1 : 0;
            if (prioA !== prioB) return prioB - prioA;
            const timeA = taskA?.lastActivity ? new Date(taskA.lastActivity).getTime() : 0;
            const timeB = taskB?.lastActivity ? new Date(taskB.lastActivity).getTime() : 0;
            return timeB - timeA; // most recent first
        });

        // Reconnect in bounded parallel WAVES rather than one task at a time.
        //
        // reconnectTask() is synchronous — it spawns the PTY and returns. The
        // old serial loop's 5s/8s sleeps were never waiting on the reconnect
        // itself, only staggering CLI + MCP process startup so we don't spawn
        // every claude process at once. A wave of `concurrency` reconnects
        // followed by a short settle delay buys the same thundering-herd
        // protection at a fraction of the wall-clock: for a measured working set
        // of 29 eligible tasks, ~182s serial becomes ~5s. This matters because
        // the WebSocket init path used to block on waitForReconnect(), so every
        // second here was a second the UI showed nothing.
        // A handed-off host reconnects nothing. Checked once here as well as
        // inside reconnectTask: both loop call sites catch per-task errors, so
        // without this the boot log would carry one stack trace per task and
        // bury the single fact the operator needs — that this instance is
        // frozen and needs --reclaim.
        const bootMark = this.getHandoffMark();
        if (bootMark) {
            console.warn(
                `[TaskSpawner] Skipping auto-reconnect of ${tasksToReconnect.length} task(s): ` +
                `this instance was handed off at ${bootMark.handedOffAt}. ` +
                `They are running on another host. Run --reclaim (or POST /api/handoff/reclaim) to take them back.`
            );
            return;
        }

        const concurrency = this.reconnectConcurrency;
        const settleMs = this.reconnectSettleMs;
        const totalWaves = Math.ceil(tasksToReconnect.length / concurrency);

        this.isReconnecting = true;
        this.emit('reconnectStart', tasksToReconnect.length);
        console.log(
            `[TaskSpawner] Auto-reconnecting ${tasksToReconnect.length} tasks in ${totalWaves} wave(s) ` +
            `of up to ${concurrency} (settle ${settleMs}ms between waves)...`
        );

        const failedTasks: string[] = [];
        let completed = 0;

        for (let i = 0; i < tasksToReconnect.length; i += concurrency) {
            const wave = tasksToReconnect.slice(i, i + concurrency);
            const waveNum = Math.floor(i / concurrency) + 1;
            console.log(`[TaskSpawner] Reconnect wave ${waveNum}/${totalWaves} (${wave.length} task(s))`);

            await Promise.all(wave.map(async (taskId) => {
                const persisted = this.disconnectedTasks.get(taskId);
                if (!persisted) return;

                let success = false;
                try {
                    const task = this.reconnectTask(taskId);
                    if (task) {
                        console.log(`[TaskSpawner] Successfully reconnected task ${taskId}`);
                        success = true;
                    }
                } catch (error) {
                    console.error(`[TaskSpawner] Error reconnecting task ${taskId}:`, error);
                }

                if (!success) {
                    failedTasks.push(taskId);
                    // Clear shouldContinue on failed tasks to prevent infinite retry loops
                    persisted.shouldContinue = false;
                    persisted.wasInterrupted = false;
                }
                completed++;
                // Stream per-task progress so the UI can light tasks up as they
                // come online instead of waiting for the whole run to finish.
                this.emit('reconnectProgress', {
                    taskId,
                    success,
                    completed,
                    total: tasksToReconnect.length,
                });
            }));

            if (i + concurrency < tasksToReconnect.length && settleMs > 0) {
                await new Promise(resolve => setTimeout(resolve, settleMs));
            }
        }

        this.isReconnecting = false;
        this.autoReconnectPromise = null;
        this.emit('reconnectComplete', {
            total: tasksToReconnect.length,
            failed: failedTasks.length,
            failedIds: failedTasks
        });

        if (failedTasks.length > 0) {
            console.log(`[TaskSpawner] Auto-reconnect complete. ${failedTasks.length}/${tasksToReconnect.length} task(s) failed to reconnect.`);
        } else {
            console.log(`[TaskSpawner] Auto-reconnect complete. All ${tasksToReconnect.length} tasks reconnected successfully.`);
        }
    }

    private loadPersistedTasks(): void {
        try {
            // SAFETY: If the main file is empty/corrupt/missing but a backup exists with
            // data, restore from the backup. This recovers from a save that wiped state.
            const bakPath = this.persistencePath + '.bak';
            if (existsSync(bakPath)) {
                let mainTotal = 0;
                let mainState: 'missing' | 'empty' | 'corrupt' | 'ok' = 'missing';
                // Both files may be versioned or legacy (the .bak is whatever the
                // previous save wrote), so peek through the envelope to count.
                if (existsSync(this.persistencePath)) {
                    try {
                        const mainRaw = readFileSync(this.persistencePath, 'utf-8');
                        const main = unwrapTaskFile(JSON.parse(mainRaw));
                        mainTotal = (main.tasks?.length || 0) + (main.archivedTasks?.length || 0);
                        mainState = mainTotal === 0 ? 'empty' : 'ok';
                    } catch (_e) {
                        mainState = 'corrupt';
                    }
                }
                if (mainTotal === 0) {
                    try {
                        const bakRaw = readFileSync(bakPath, 'utf-8');
                        const bak = unwrapTaskFile(JSON.parse(bakRaw));
                        const bakTotal = (bak.tasks?.length || 0) + (bak.archivedTasks?.length || 0);
                        if (bakTotal > 0) {
                            console.warn(
                                `[TaskSpawner] Main file is ${mainState} but backup has ${bakTotal} tasks — ` +
                                `restoring from ${bakPath}`
                            );
                            // Verbatim copy: loadVersioned below handles either shape.
                            atomicWriteFileSync(this.persistencePath, bakRaw);
                        }
                    } catch (_e) {
                        // Backup also corrupt; fall through to normal load.
                    }
                }
            }

            if (existsSync(this.persistencePath)) {
                // Versioned envelope with legacy pass-through: the unversioned
                // shape is exactly the v1 data, so old files load unchanged
                // (and get rewritten in the envelope by loadVersioned).
                // archivedTasks is `any[]` here (not ArchivedTaskMetadata[]): the
                // legacy inline-history migration below inspects fields that
                // no longer exist on the metadata type.
                type RawTaskPersistence = Omit<TaskPersistence, 'archivedTasks'> & { archivedTasks?: any[] };
                const persistence = loadVersioned<RawTaskPersistence>(this.persistencePath, {
                    currentVersion: TASKS_SCHEMA_VERSION,
                    defaultData: { tasks: [], archivedTasks: [] },
                    legacyLoader: (raw) => (raw as RawTaskPersistence) ?? { tasks: [], archivedTasks: [] },
                });
                if (!Array.isArray(persistence.tasks)) persistence.tasks = [];


                if (typeof persistence.nextTaskNumber === 'number' && persistence.nextTaskNumber > 0) {
                    this.nextTaskNumber = persistence.nextTaskNumber;
                }
                // Restore undelivered child→parent notices — a tsx-watch reload
                // must not eat a completion the orchestrator was promised.
                // Delivery re-arms via the parent's next idle transition or its
                // reconnect (both call flushParentNotifications).
                if (persistence.pendingParentNotifications) {
                    for (const [parentId, queue] of Object.entries(persistence.pendingParentNotifications)) {
                        if (!Array.isArray(queue) || queue.length === 0) continue;
                        // Child-completion notices are facts and survive a restart.
                        // CI alerts are a live state ("your PR is red RIGHT NOW"),
                        // and the once-per-run dedupe that guards them is in-memory
                        // — so a persisted one could be injected days later, long
                        // after the run was fixed. Drop them: the PR poller re-alerts
                        // within a tick if the run is genuinely still red.
                        const fresh = queue.filter(n => !n.childId?.startsWith('ci-pr-'));
                        if (fresh.length > 0) this.pendingParentNotifications.set(parentId, fresh);
                    }
                }
                console.log(`[TaskSpawner] ========== LOADING PERSISTED TASKS ==========`);
                console.log(`[TaskSpawner] Loading ${persistence.tasks.length} active tasks, ${persistence.archivedTasks?.length || 0} archived tasks`);

                // Ensure history directory exists
                const historyDir = this.getHistoryDir();
                if (!existsSync(historyDir)) {
                    mkdirSync(historyDir, { recursive: true });
                }

                for (const persisted of persistence.tasks) {
                    // MIGRATION: If task has outputHistory string, move it to file
                    if (persisted.outputHistory && typeof persisted.outputHistory === 'string') {
                        try {
                            // outputHistory is likely raw text from older versions. Convert to Base64 to match new file format.
                            // If it's already Base64, this might double-encode, but we can't easily tell without heuristics.
                            // Given this is a migration from older version, assuming raw text is safer.
                            let contentToWrite = persisted.outputHistory;
                            // Heuristic: If it contains ESC char, it's definitely raw text.
                            // Most tasks have ESC chars for colors/TUI.
                            if (contentToWrite.includes('\x1b') || contentToWrite.includes(' ')) {
                                contentToWrite = Buffer.from(contentToWrite, 'utf8').toString('base64');
                            }
                            atomicWriteFileSync(this.getTaskHistoryPath(persisted.id), contentToWrite);
                            if (process.env.DEBUG_TASKS) {
                                console.log(`[TaskSpawner] Migrated history for task ${persisted.id} to file`);
                            }
                            // Remove from object to free memory
                            delete persisted.outputHistory;
                        } catch (e) {
                            console.error(`[TaskSpawner] Failed to migrate history for task ${persisted.id}:`, e);
                        }
                    }

                    // Debug: log each task being loaded
                    if (process.env.DEBUG_TASKS) {
                        console.log(`[TaskSpawner] Loading task ${persisted.id}`);
                    }
                    // Claim the persisted session id up-front so a later recovery
                    // (findSessionForTask at disconnect, or the stale-capture path)
                    // cannot hand another task a session that is already owned.
                    if (persisted.sessionId) {
                        this.sessionToTaskId.set(persisted.sessionId, persisted.id);
                    }

                    this.disconnectedTasks.set(persisted.id, persisted);

                    // Restore the taskBackends map from persisted backendType
                    if (persisted.backendType) {
                        this.taskBackends.set(persisted.id, persisted.backendType);
                    }
                }

                // Archived tasks now live in their own file. Prefer it; fall
                // back to the inline copy so an existing tasks.json migrates on
                // first load (and gets rewritten split).
                const archivedPath = this.getArchivedPersistencePath();
                if (existsSync(archivedPath)) {
                    // loadVersioned hands back `defaultData` only when the file
                    // exists but won't parse (we checked existence above), so a
                    // sentinel default lets us keep the "unreadable → keep the
                    // inline copy" behavior.
                    const UNREADABLE: { archivedTasks: any[] } = { archivedTasks: [] };
                    const parsed = loadVersioned<{ archivedTasks: any[] }>(archivedPath, {
                        currentVersion: TASKS_SCHEMA_VERSION,
                        defaultData: UNREADABLE,
                        legacyLoader: (raw) => (raw as { archivedTasks: any[] }) ?? { archivedTasks: [] },
                    });
                    if (parsed === UNREADABLE) {
                        console.error('[TaskSpawner] Archived-tasks file unreadable; keeping inline copy');
                    } else {
                        persistence.archivedTasks = Array.isArray(parsed.archivedTasks) ? parsed.archivedTasks : [];
                        console.log(`[TaskSpawner] Loaded ${persistence.archivedTasks.length} archived tasks from ${archivedPath}`);
                    }
                } else if (persistence.archivedTasks?.length) {
                    // First run after the split — persist them to the new file.
                    console.log(`[TaskSpawner] Migrating ${persistence.archivedTasks.length} archived tasks out of tasks.json`);
                    this.archivedDirty = true;
                }

                // Load archived tasks - migrate old format if needed
                if (persistence.archivedTasks) {
                    console.log(`[TaskSpawner] Loading ${persistence.archivedTasks.length} archived tasks (metadata only)`);
                    let migratedCount = 0;
                    const historyDir = this.getArchivedHistoryDir();

                    for (const archived of persistence.archivedTasks) {
                        // Migration: if archived task has embedded outputHistory, save to disk
                        if (archived.outputHistory && typeof archived.outputHistory === 'string') {
                            // Save history to disk
                            if (!existsSync(historyDir)) {
                                mkdirSync(historyDir, { recursive: true });
                            }
                            try {
                                let contentToWrite = archived.outputHistory;
                                if (contentToWrite.includes('\x1b') || contentToWrite.includes(' ')) {
                                    contentToWrite = Buffer.from(contentToWrite, 'utf8').toString('base64');
                                }
                                atomicWriteFileSync(this.getArchivedHistoryPath(archived.id), contentToWrite);
                                migratedCount++;
                            } catch (e) {
                                console.error(`[TaskSpawner] Failed to migrate history for ${archived.id}:`, e);
                            }
                        }

                        // Store only metadata (no outputHistory in memory)
                        const metadata: ArchivedTaskMetadata = {
                            id: archived.id,
                            prompt: archived.prompt,
                            workspaceId: archived.workspaceId,
                            createdAt: archived.createdAt,
                            lastActivity: archived.lastActivity,
                            sessionId: archived.sessionId,
                            gitState: archived.gitState,
                            systemPrompt: archived.systemPrompt,
                            historySize: archived.outputHistory
                                ? Math.floor(archived.outputHistory.length * 0.75)
                                : archived.historySize || 0,
                            displayName: archived.displayName,
                            displayNameEditedByUser: archived.displayNameEditedByUser,
                            taskNumber: archived.taskNumber, // legacy value; stripped by the numbering repair
                            parentTaskId: archived.parentTaskId,
                        };
                        this.archivedTasks.set(archived.id, metadata);
                    }

                    if (migratedCount > 0) {
                        console.log(`[TaskSpawner] Migrated ${migratedCount} archived tasks to lazy loading format`);
                        // Save immediately to persist the migration (removes outputHistory from JSON)
                        this.saveTasks();
                    }
                }
            }

            // MIGRATION: number any pre-existing tasks that predate short ids.
            // Oldest first, so numbers read chronologically like they would have
            // if the feature had existed from the start. Runs once — numbered
            // tasks keep their number forever.
            this.assignMissingTaskNumbers();

            // Repair any tasks whose sessionId was orphaned by a bad reconnect.
            this.applySessionRecoveryMap();
        } catch (error) {
            console.error('[TaskSpawner] Failed to load persisted tasks:', error);
        }
    }

    /**
     * One-time migration: give every known task a short number, oldest first,
     * and advance the counter past both the migrated numbers and any numbers
     * already present (so a partially-migrated file can't cause reuse).
     */
    private assignMissingTaskNumbers(): void {
        // ACTIVE tasks only. Archived tasks are never referenced — numbering
        // them meant an install with a long archive history started its live
        // tasks in the hundreds. An archived task that gets restored is
        // assigned a fresh number at restore time instead.
        //
        // One-time repair for installs the archive-inclusive first cut ran on:
        // archived entries carrying a number identify them; strip those and
        // renumber the active set compactly from 1. This is the single
        // deliberate exception to "numbers never change".
        let polluted = false;
        for (const archived of this.archivedTasks.values()) {
            if (typeof archived.taskNumber === 'number') {
                delete archived.taskNumber;
                polluted = true;
            }
        }

        const active = [...this.disconnectedTasks.values()] as { taskNumber?: number; createdAt: string }[];
        if (polluted) {
            for (const t of active) delete t.taskNumber;
            this.nextTaskNumber = 1;
        }

        let highest = 0;
        for (const t of active) {
            if (typeof t.taskNumber === 'number' && t.taskNumber > highest) highest = t.taskNumber;
        }
        if (highest >= this.nextTaskNumber) this.nextTaskNumber = highest + 1;

        const missing = active
            .filter(t => typeof t.taskNumber !== 'number')
            .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

        if (missing.length === 0 && !polluted) return;
        for (const t of missing) {
            t.taskNumber = this.nextTaskNumber++;
        }
        console.log(`[TaskSpawner] ${polluted ? 'Repaired archive-polluted numbering; renumbered' : 'Assigned short numbers to'} ${missing.length} task(s); next is #${this.nextTaskNumber}`);
        if (polluted) this.archivedDirty = true;
        this.scheduleSave();
    }

    /**
     * Resolve a task reference to a live-or-disconnected task id.
     *
     * Accepts the full id ("task-1787…-a3f2"), the short number with or
     * without the hash ("#48" / "48"), and is what lets both agents and
     * developers say "48" instead of pasting a 30-character id. Returns null
     * when nothing matches — never guesses.
     */
    resolveTaskRef(ref: string): string | null {
        const trimmed = ref.trim();
        if (!trimmed) return null;

        // Full id — exact match only.
        if (this.tasks.has(trimmed) || this.disconnectedTasks.has(trimmed)) return trimmed;

        // Short number, with or without '#'.
        const numMatch = /^#?(\d{1,9})$/.exec(trimmed);
        if (!numMatch) return null;
        const num = parseInt(numMatch[1], 10);

        for (const task of this.tasks.values()) {
            if (task.taskNumber === num) return task.id;
        }
        for (const task of this.disconnectedTasks.values()) {
            if (task.taskNumber === num) return task.id;
        }
        return null;
    }

    private scheduleSave(): void {
        if (this.saveDebounceTimer) {
            clearTimeout(this.saveDebounceTimer);
        }
        this.saveDebounceTimer = setTimeout(() => {
            this.saveDebounceTimer = null;
            void this.runDebouncedSave();
        }, 500);
    }

    /**
     * Entry point for the debounce timer. Runs the async, parallelized
     * `saveTasksAsync` instead of the synchronous `saveTasks` — this is the save
     * that fires often (nearly every task state change), so it must not block
     * every other task's PTY I/O while it writes. `saveNow`/shutdown are
     * unaffected: they still call synchronous `saveTasks` directly.
     *
     * Coalesces overlapping triggers: if `scheduleSave`'s timer fires again while
     * a save from a previous tick is still running (I/O took >500ms), this does
     * not start a second concurrent save — it flags one more run to happen right
     * after the current one finishes, so at most one save is ever in flight.
     */
    private async runDebouncedSave(): Promise<void> {
        if (this.saveInFlight) {
            this.saveAgainRequested = true;
            return;
        }
        this.saveInFlight = true;
        try {
            await this.saveTasksAsync();
        } catch (e) {
            console.error('[TaskSpawner] Debounced async save threw:', e);
        } finally {
            this.saveInFlight = false;
            if (this.saveAgainRequested) {
                this.saveAgainRequested = false;
                this.scheduleSave();
            }
        }
    }

    /**
     * Write the archived-task file. Called only when the archive changed, so
     * the cost is paid on archive/restore/delete rather than on every save.
     */
    /**
     * Delete history files for archived tasks older than the retention window.
     *
     * Measured on a real install: 781 history files totalling 1.1GB, with no
     * policy bounding them — and with RAM exhausted the page cache is gone, so
     * every scroll-up becomes a cold read of a multi-megabyte file.
     *
     * Only ARCHIVED tasks are eligible: the user already put them away. Live
     * and disconnected tasks keep their scrollback regardless of age.
     */
    private sweepAgedArchivedHistories(): void {
        if (this.historyRetentionDays <= 0) return;
        const cutoff = Date.now() - this.historyRetentionDays * 86400_000;
        let removed = 0;
        let bytes = 0;
        for (const [id, meta] of this.archivedTasks) {
            const last = new Date(meta.lastActivity).getTime();
            if (!Number.isFinite(last) || last >= cutoff) continue;
            for (const path of [this.getTaskHistoryPath(id), this.getArchivedHistoryPath(id)]) {
                try {
                    if (!existsSync(path)) continue;
                    bytes += statSync(path).size;
                    unlinkSync(path);
                    removed++;
                } catch (e) {
                    logger.warn('Failed to sweep archived history', { taskId: id, error: (e as Error).message });
                }
            }
        }
        if (removed > 0) {
            logger.info('Swept aged archived history files', {
                files: removed,
                freedMB: Math.round(bytes / 1048576),
                retentionDays: this.historyRetentionDays,
            });
        }
    }

    private saveArchivedTasks(archived: ArchivedTaskMetadata[]): void {
        try {
            const path = this.getArchivedPersistencePath();
            // Same guard as tasks.json: never replace a populated archive with
            // an empty one, which would silently destroy history.
            if (archived.length === 0 && existsSync(path)) {
                try {
                    const existing = unwrapTaskFile(JSON.parse(readFileSync(path, 'utf-8')));
                    if ((existing.archivedTasks?.length || 0) > 0) {
                        console.error(
                            `[TaskSpawner] REFUSING to save archived tasks: would overwrite ` +
                            `${existing.archivedTasks!.length} archived with empty state.`
                        );
                        return;
                    }
                } catch (_e) {
                    // Unparseable — fall through and overwrite.
                }
            }
            const envelope: VersionedFile<ArchivedTasksPersistence> = {
                schemaVersion: TASKS_SCHEMA_VERSION,
                data: { archivedTasks: archived },
            };
            atomicWriteFileSync(path, JSON.stringify(envelope), { backup: true });
            this.archivedDirty = false;
            console.log(`[TaskSpawner] Saved ${archived.length} archived tasks`);
        } catch (error) {
            // Leave archivedDirty set so the next save retries.
            console.error('[TaskSpawner] Failed to save archived tasks:', error);
        }
    }

    private saveTasks(flushHistory = true): void {
        try {
            // NOTE: this used to compare tasks.json's mtime against the value
            // recorded at load and refuse to save when it had moved, as a proxy
            // for "another instance is running". That guard is gone: mutual
            // exclusion now happens at startup in instance-lock.ts, which
            // refuses to BOOT a second backend against the same data directory
            // instead of letting both run and silently stop persisting. The
            // mtime check also fired on legitimate external edits and, once
            // tripped, quietly dropped every subsequent save for the life of
            // the process.

            const tasksToSave: PersistedTask[] = [];

            // Ensure history directory exists
            const historyDir = this.getHistoryDir();
            if (flushHistory && !existsSync(historyDir)) {
                mkdirSync(historyDir, { recursive: true });
            }

            for (const task of this.tasks.values()) {
                // Save history to separate file using incremental writes.
                // IMPORTANT: Previous approach read entire history files (up to 11MB each),
                // decoded base64, concatenated, re-encoded, and wrote back — for EVERY task
                // on EVERY save. With 15+ tasks and 112MB of history, this caused OOM crashes.
                const historyPath = this.getTaskHistoryPath(task.id);
                if (flushHistory) try {
                    if (task.previousHistory && !existsSync(historyPath)) {
                        // Legacy/first-seed: previousHistory came from in-memory/tasks.json
                        // and no on-disk file exists yet. Seed the file once; subsequent saves
                        // fall through to the incremental-append branch below. Keep previousHistory
                        // in memory (UI fallback, archive) — it will be dropped by setTaskActive.
                        const buffers: Buffer[] = [task.previousHistory];
                        if (task.outputHistory.length > 0) {
                            buffers.push(...task.outputHistory);
                        }
                        const fullHistory = Buffer.concat(buffers);
                        this.atomicWriteHistorySync(historyPath, fullHistory.toString('utf8'));
                        task.savedBufferCount = task.outputHistory.length;
                    } else if (!existsSync(historyPath)) {
                        // New file — write current output as raw text
                        if (task.outputHistory.length > 0) {
                            const fullHistory = Buffer.concat(task.outputHistory);
                            this.atomicWriteHistorySync(historyPath, fullHistory.toString('utf8'));
                            task.savedBufferCount = task.outputHistory.length;
                        }
                    } else if (task.savedBufferCount < task.outputHistory.length) {
                        // File exists — incrementally append only NEW buffers (O(new) not O(total))
                        // appendFileSync is kept (not replaced with atomicWriteFileSync) because
                        // an append is not a full-file replacement; the tmp+rename atomic write
                        // semantics don't apply to incremental appends.
                        const newBuffers = task.outputHistory.slice(task.savedBufferCount);
                        if (newBuffers.length > 0) {
                            // Prepend any incomplete escape prefix held back from the
                            // previous append so split queries can't reassemble on disk.
                            let raw = (this.historyAppendCarry.get(task.id) || '') + Buffer.concat(newBuffers).toString('utf8');
                            const cut = incompleteEscapeSuffixStart(raw);
                            if (cut >= 0 && raw.length - cut <= 16) {
                                this.historyAppendCarry.set(task.id, raw.slice(cut));
                                raw = raw.slice(0, cut);
                            } else {
                                this.historyAppendCarry.delete(task.id);
                            }
                            const newData = stripTerminalQueries(raw);
                            appendFileSync(historyPath, newData);
                            task.savedBufferCount = task.outputHistory.length;
                            // Cap on-disk growth. Without this the file grew unbounded
                            // (files reached 50+ MB each, 3.6 GB total in prod).
                            this.rotateHistoryFileIfNeeded(historyPath);
                        }
                    }
                } catch (e) {
                    console.error(`[TaskSpawner] Failed to save history for task ${task.id}:`, e);
                }

                // All live tasks are interrupted by a server restart (their PTY is killed).
                // idle/waiting_input tasks also get their PTY destroyed, so they should reconnect too.
                const wasInterrupted = true;
                // Only auto-continue tasks that were actively mid-turn (busy/starting)
                const wasMidTurn = task.state === 'busy' || task.state === 'starting';
                const shouldContinue = wasMidTurn && task.sessionId != null;

                // Get the backend type for this task (needed for correct reconnection)
                const taskBackendType = this.taskBackends.get(task.id);

                tasksToSave.push({
                    id: task.id,
                    prompt: task.prompt,
                    workspaceId: task.workspaceId,
                    createdAt: task.createdAt.toISOString(),
                    lastActivity: task.lastActivity.toISOString(),
                    lastUserActivity: (task.lastUserActivity ?? task.lastActivity).toISOString(),
                    lastState: task.state,
                    sessionId: task.sessionId,
                    // outputHistory removed from JSON
                    wasInterrupted,
                    shouldContinue,
                    systemPrompt: task.systemPrompt,
                    backendType: taskBackendType,
                    displayName: task.displayName,
                    displayNameEditedByUser: task.displayNameEditedByUser,
                    processStartedAt: task.processStartedAt?.toISOString(),
                    order: task.order,
                    tokenUsage: task.tokenUsage,
                    parentTaskId: task.parentTaskId,
                    taskNumber: task.taskNumber,
                });
            }

            for (const task of this.disconnectedTasks.values()) {
                tasksToSave.push(task);
            }

            // Archived tasks are written to their own file, and only when they
            // changed — see saveArchivedTasks(). Keeping them here meant every
            // save re-serialized megabytes of data that never changes.
            const archivedTasksToSave: ArchivedTaskMetadata[] = Array.from(this.archivedTasks.values());

            const persistence: TaskPersistence = {
                tasks: tasksToSave,
                archivedTasks: [],
                nextTaskNumber: this.nextTaskNumber,
                ...(this.pendingParentNotifications.size > 0
                    ? { pendingParentNotifications: Object.fromEntries(this.pendingParentNotifications) }
                    : {}),
            };
            const dir = dirname(this.persistencePath);
            if (!existsSync(dir)) {
                mkdirSync(dir, { recursive: true });
            }

            // SAFETY: Refuse to overwrite a non-empty tasks.json with a near-empty save.
            // This catches a class of bugs (race conditions, in-memory state cleared during
            // shutdown, etc.) where we'd otherwise wipe out the user's task data.
            const newTotal = tasksToSave.length + archivedTasksToSave.length;
            if (newTotal === 0 && existsSync(this.persistencePath)) {
                try {
                    const existingRaw = readFileSync(this.persistencePath, 'utf-8');
                    const existing = unwrapTaskFile(JSON.parse(existingRaw));
                    const existingTotal = (existing.tasks?.length || 0) + (existing.archivedTasks?.length || 0);
                    if (existingTotal > 0) {
                        console.error(
                            `[TaskSpawner] REFUSING to save: would overwrite ${existingTotal} tasks ` +
                            `with empty state. This is almost certainly a bug. ` +
                            `In-memory: ${this.tasks.size} live, ${this.disconnectedTasks.size} disconnected, ` +
                            `${this.archivedTasks.size} archived.`
                        );
                        return;
                    }
                } catch (_e) {
                    // Existing file unparseable — fall through and overwrite
                }
            }

            // Atomic write with .bak rollover: write to a per-pid temp file, rename the
            // current file to tasks.json.bak, then rename the temp file into place.
            // The previous good save is recoverable from .bak if a future load hits
            // an empty/corrupt main file.
            // Not pretty-printed: only machines read this, and the indentation
            // cost ~6% of every write for no benefit. (Hand-rolled envelope
            // rather than saveVersioned() for that reason and for `backup`.)
            const envelope: VersionedFile<TaskPersistence> = {
                schemaVersion: TASKS_SCHEMA_VERSION,
                data: persistence,
            };
            atomicWriteFileSync(
                this.persistencePath,
                JSON.stringify(envelope),
                { backup: true }
            );

            if (this.archivedDirty) {
                this.saveArchivedTasks(archivedTasksToSave);
            }

            console.log(`[TaskSpawner] Saved ${tasksToSave.length} tasks, ${archivedTasksToSave.length} archived (metadata only)`);
        } catch (error) {
            console.error('[TaskSpawner] Failed to save tasks:', error);
        }
    }

    /**
     * Async twin of {@link saveArchivedTasks}, used only by the debounced
     * background save path.
     */
    private async saveArchivedTasksAsync(archived: ArchivedTaskMetadata[]): Promise<void> {
        try {
            const path = this.getArchivedPersistencePath();
            if (archived.length === 0 && existsSync(path)) {
                try {
                    const existing = unwrapTaskFile(JSON.parse(readFileSync(path, 'utf-8')));
                    if ((existing.archivedTasks?.length || 0) > 0) {
                        console.error(
                            `[TaskSpawner] REFUSING to save archived tasks: would overwrite ` +
                            `${existing.archivedTasks!.length} archived with empty state.`
                        );
                        return;
                    }
                } catch (_e) {
                    // Unparseable — fall through and overwrite.
                }
            }
            const envelope: VersionedFile<ArchivedTasksPersistence> = {
                schemaVersion: TASKS_SCHEMA_VERSION,
                data: { archivedTasks: archived },
            };
            await atomicWriteFileAsync(path, JSON.stringify(envelope), { backup: true });
            this.archivedDirty = false;
            console.log(`[TaskSpawner] Saved ${archived.length} archived tasks`);
        } catch (error) {
            // Leave archivedDirty set so the next save retries.
            console.error('[TaskSpawner] Failed to save archived tasks:', error);
        }
    }

    /**
     * Flush dirty histories with at most four filesystem jobs at once, then
     * snapshot current task metadata. Buffer identities survive PTY eviction,
     * unlike array-length watermarks captured after an asynchronous write.
     * Shutdown still uses the synchronous save path for durability.
     */
    private async saveTasksAsync(): Promise<void> {
        try {
            // No mtime-based "another process wrote tasks.json" guard here — see
            // the note in saveTasks(): single-instance exclusion is enforced at
            // boot by instance-lock.ts.
            const tasksToSave: PersistedTask[] = [];
            const historyJobs: Array<() => Promise<void>> = [];

            const historyDir = this.getHistoryDir();
            await mkdirAsync(historyDir, { recursive: true });

            for (const task of this.tasks.values()) {
                const historyPath = this.getTaskHistoryPath(task.id);
                // A clean task needs no history stat/open at all. A missing file
                // is seeded when output first arrives (or previousHistory exists).
                if (task.savedBufferCount < task.outputHistory.length || (task.previousHistory && !task.historyFileSeeded)) {
                    historyJobs.push(async () => {
                        try {
                            if (this.tasks.get(task.id) !== task) return;
                            const exists = await statAsync(historyPath).then(() => true, error => {
                                if (error.code === 'ENOENT') return false;
                                throw error;
                            });
                            if (this.tasks.get(task.id) !== task) return;
                            // Snapshot AFTER the async stat. Remember buffer identity,
                            // not array length: the PTY may append AND evict while I/O
                            // is pending. Only buffers in this write may be marked saved.
                            const buffers = task.outputHistory.slice(exists ? task.savedBufferCount : 0);
                            const anchor = buffers[buffers.length - 1];
                            if (!exists) {
                                const seed = task.previousHistory ? [task.previousHistory, ...buffers] : buffers;
                                if (seed.length) await this.atomicWriteHistoryAsync(historyPath, Buffer.concat(seed).toString('utf8'));
                            } else if (buffers.length) {
                                let raw = (this.historyAppendCarry.get(task.id) || '') + Buffer.concat(buffers).toString('utf8');
                                const cut = incompleteEscapeSuffixStart(raw);
                                const carry = cut >= 0 && raw.length - cut <= 16 ? raw.slice(cut) : '';
                                if (carry) raw = raw.slice(0, cut);
                                await appendFileAsync(historyPath, stripTerminalQueries(raw));
                                if (carry) this.historyAppendCarry.set(task.id, carry);
                                else this.historyAppendCarry.delete(task.id);
                            }
                            task.historyFileSeeded = true;
                            if (anchor) {
                                const index = task.outputHistory.indexOf(anchor);
                                task.savedBufferCount = Math.max(task.savedBufferCount, index < 0 ? 0 : index + 1);
                            }
                            if (buffers.length) await this.rotateHistoryFileIfNeededAsync(historyPath);
                        } catch (e) {
                            console.error(`[TaskSpawner] Failed to save history for task ${task.id}:`, e);
                        }
                    });
                }

            }

            // Bound I/O concurrency on endpoint-protected or redirected storage.
            // A failed history job must not prevent saving the remaining tasks.
            let nextHistory = 0;
            await Promise.allSettled(Array.from({ length: Math.min(4, historyJobs.length) }, async () => {
                while (nextHistory < historyJobs.length) await historyJobs[nextHistory++]();
            }));

            for (const task of this.tasks.values()) {
                const wasInterrupted = true;
                const wasMidTurn = task.state === 'busy' || task.state === 'starting';
                const shouldContinue = wasMidTurn && task.sessionId != null;
                const taskBackendType = this.taskBackends.get(task.id);

                tasksToSave.push({
                    id: task.id,
                    prompt: task.prompt,
                    workspaceId: task.workspaceId,
                    createdAt: task.createdAt.toISOString(),
                    lastActivity: task.lastActivity.toISOString(),
                    lastState: task.state,
                    sessionId: task.sessionId,
                    wasInterrupted,
                    shouldContinue,
                    systemPrompt: task.systemPrompt,
                    backendType: taskBackendType,
                    displayName: task.displayName,
                    displayNameEditedByUser: task.displayNameEditedByUser,
                    processStartedAt: task.processStartedAt?.toISOString(),
                    order: task.order,
                    tokenUsage: task.tokenUsage,
                    parentTaskId: task.parentTaskId,
                    taskNumber: task.taskNumber,
                });
            }

            for (const task of this.disconnectedTasks.values()) {
                tasksToSave.push(task);
            }

            const archivedTasksToSave: ArchivedTaskMetadata[] = Array.from(this.archivedTasks.values());

            const persistence: TaskPersistence = {
                tasks: tasksToSave,
                archivedTasks: [],
                nextTaskNumber: this.nextTaskNumber,
                ...(this.pendingParentNotifications.size > 0
                    ? { pendingParentNotifications: Object.fromEntries(this.pendingParentNotifications) }
                    : {}),
            };
            const dir = dirname(this.persistencePath);
            if (!existsSync(dir)) {
                mkdirSync(dir, { recursive: true });
            }

            const newTotal = tasksToSave.length + archivedTasksToSave.length;
            if (newTotal === 0 && existsSync(this.persistencePath)) {
                try {
                    const existingRaw = readFileSync(this.persistencePath, 'utf-8');
                    const existing = unwrapTaskFile(JSON.parse(existingRaw));
                    const existingTotal = (existing.tasks?.length || 0) + (existing.archivedTasks?.length || 0);
                    if (existingTotal > 0) {
                        console.error(
                            `[TaskSpawner] REFUSING to save: would overwrite ${existingTotal} tasks ` +
                            `with empty state. This is almost certainly a bug. ` +
                            `In-memory: ${this.tasks.size} live, ${this.disconnectedTasks.size} disconnected, ` +
                            `${this.archivedTasks.size} archived.`
                        );
                        return;
                    }
                } catch (_e) {
                    // Existing file unparseable — fall through and overwrite
                }
            }

            // Same envelope as the sync path. Writing bare JSON here made the
            // file's shape depend on which path saved last.
            const envelope: VersionedFile<TaskPersistence> = {
                schemaVersion: TASKS_SCHEMA_VERSION,
                data: persistence,
            };
            await atomicWriteFileAsync(
                this.persistencePath,
                JSON.stringify(envelope),
                { backup: true }
            );

            if (this.archivedDirty) {
                await this.saveArchivedTasksAsync(archivedTasksToSave);
            }

            console.log(`[TaskSpawner] Saved ${tasksToSave.length} tasks, ${archivedTasksToSave.length} archived (metadata only) [async]`);
        } catch (error) {
            console.error('[TaskSpawner] Failed to save tasks (async):', error);
        }
    }

    private extractSessionId(str: string): string | null {
        const patterns = [
            /session[:\s]+([a-f0-9-]{36})/i,
            /([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i,
        ];
        for (const pattern of patterns) {
            const match = str.match(pattern);
            if (match) return match[1];
        }
        return null;
    }

    /**
     * Directory holding the active runtime's session transcripts for a workspace.
     *
     * Routed through the CodeBackend seam so other runtimes can define their own
     * layout. Backends with no on-disk sessions (OpenCode) return null; we then
     * fall back to the Claude Code layout, which is what these session-recovery
     * paths have always scanned regardless of the configured backend.
     */
    private getSessionDir(workspacePath: string): string {
        return this.backend?.sessionDir(workspacePath) ?? claudeSessionDir(workspacePath);
    }

    /**
     * Locate the on-disk Claude Code session file for a given session id.
     *
     * Claude names session files <sessionId>.jsonl inside a per-workspace project
     * folder. Normally that folder is deterministic from the workspace path, but a
     * session can end up under a *different* folder — e.g. the workspace was moved,
     * a worktree was recreated at a new path, or Claude wrote it under a sibling
     * project dir. So we check the expected folder first, then fall back to a scan
     * of ~/.claude/projects for the same <sessionId>.jsonl before concluding it is
     * truly gone. Returns the full path, or null if not found anywhere.
     */
    private findSessionFile(workspacePath: string, sessionId: string): string | null {
        const expected = (this.backend?.sessionFiles(workspacePath, sessionId) ?? [])[0]
            ?? join(this.getSessionDir(workspacePath), `${sessionId}.jsonl`);
        if (existsSync(expected)) return expected;

        // Fallback: scan every project folder for <sessionId>.jsonl. This is a cheap
        // existsSync per folder (no file reads), unlike findSessionForTask which has
        // to grep contents.
        try {
            const projectsRoot = claudeProjectsRoot();
            if (!existsSync(projectsRoot)) return null;
            for (const folder of readdirSync(projectsRoot)) {
                const candidate = join(projectsRoot, folder, `${sessionId}.jsonl`);
                if (existsSync(candidate)) {
                    logger.info('Resolved session file via projects-dir fallback scan', { sessionId, folder });
                    return candidate;
                }
            }
        } catch (err) {
            logger.warn('Session file fallback scan failed', { error: err instanceof Error ? err.message : String(err) });
        }
        return null;
    }

    /**
     * Find the Claude session that belongs to a task by scanning a workspace's
     * project dir for the most recently-modified .jsonl that references the
     * task's ID. Claude embeds the owning task ID (via the claudia MCP "context
     * update"), so this reliably re-links a task to its real conversation when
     * the persisted session pointer was lost. Returns null if none found.
     */
    private findSessionForTask(taskId: string, claudeDir: string): string | null {
        try {
            if (!existsSync(claudeDir)) return null;
            // Newest-first so the common case reads 1-2 files, not the whole
            // dir (measured dirs reach 95 files / 59MB — readFileSync of all
            // of them on the reconnect path stalls the event loop).
            const files = readdirSync(claudeDir)
                .filter(f => f.endsWith('.jsonl'))
                .map(f => {
                    const fp = join(claudeDir, f);
                    let mtime = 0;
                    try { mtime = statSync(fp).mtimeMs; } catch { /* ignore */ }
                    return { f, fp, mtime };
                })
                .sort((a, b) => b.mtime - a.mtime);

            // A bare substring match is NOT ownership: coordinator/audit
            // sessions embed other tasks' IDs via claudia_list_tasks tool
            // results. Adopting the newest match once relinked a task into its
            // coordinator's conversation. Only adopt when the match is
            // UNAMBIGUOUS (exactly one session mentions the ID); otherwise
            // decline and let the caller start fresh — wrong-session adoption
            // is strictly worse than a fresh session, because it gets
            // persisted and resumed forever.
            const matches: string[] = [];
            for (const { f, fp } of files) {
                let content: string;
                try { content = readFileSync(fp, 'utf-8'); } catch { continue; }
                if (!content.includes(taskId)) continue;
                matches.push(f.replace(/\.jsonl$/, ''));
                if (matches.length > 1) break; // ambiguous — no need to scan further
            }
            if (matches.length === 1) return matches[0];
            if (matches.length > 1) {
                console.warn(`[TaskSpawner] findSessionForTask: ${taskId} matched multiple sessions (${matches.join(', ')}…) — declining ambiguous recovery`);
            }
            return null;
        } catch (e) {
            console.error('[TaskSpawner] findSessionForTask failed:', (e as Error).message);
            return null;
        }
    }

    /**
     * One-time repair hook: if a `session-recovery.json` map ({ taskId: sessionId })
     * sits next to tasks.json, correct any disconnected task whose sessionId drifted
     * (e.g. orphaned by a reconnect that started a fresh session). Idempotent and a
     * safe no-op when the file is absent. Runs once during loadPersistedTasks.
     */
    private applySessionRecoveryMap(): void {
        try {
            const mapPath = join(dirname(this.persistencePath), 'session-recovery.json');
            if (!existsSync(mapPath)) return;
            const map = JSON.parse(readFileSync(mapPath, 'utf-8')) as Record<string, string>;
            let fixed = 0;
            for (const [taskId, sessionId] of Object.entries(map)) {
                const t = this.disconnectedTasks.get(taskId);
                if (t && typeof sessionId === 'string' && t.sessionId !== sessionId) {
                    console.log(`[TaskSpawner] session-recovery: ${taskId} ${t.sessionId} -> ${sessionId}`);
                    t.sessionId = sessionId;
                    fixed++;
                }
            }
            if (fixed > 0) {
                this.saveTasks();
                console.log(`[TaskSpawner] session-recovery applied ${fixed} correction(s)`);
            }
            // Retire the map after one application. Leaving it in place made it a
            // permanent override: every restart would re-pin the mapped sessionIds,
            // clobbering any legitimately newer session a task captured since.
            try {
                renameSync(mapPath, `${mapPath}.applied`);
                console.log('[TaskSpawner] session-recovery map retired to .applied');
            } catch (e) {
                console.warn('[TaskSpawner] failed to retire session-recovery map:', (e as Error).message);
            }
        } catch (e) {
            console.error('[TaskSpawner] session-recovery failed:', (e as Error).message);
        }
    }

    /**
     * Starts monitoring for session file creation
     * Watches the Claude projects directory for new .jsonl files
     * @param taskId - The task ID to capture session for
     * @param workspaceId - The workspace path
     */
    private startSessionCapture(taskId: string, workspaceId: string): void {
        // Clear any existing capture for this task to prevent race conditions
        this.clearSessionCapture(taskId);

        const claudeDir = this.getSessionDir(workspaceId);

        let existingFiles = new Set<string>();
        try {
            if (existsSync(claudeDir)) {
                existingFiles = new Set(readdirSync(claudeDir).filter(f => f.endsWith('.jsonl')));
            }
        } catch (_e) {
            // Directory might not exist yet
        }

        this.pendingSessionCapture.set(taskId, {
            taskId,
            workspaceId,
            startTime: Date.now()
        });

        // Store the interval IMMEDIATELY to prevent leaks if code between
        // setInterval and set() were to throw (defensive programming)
        const checkInterval = setInterval(() => {
            try {
                if (!existsSync(claudeDir)) return;

                const currentFiles = readdirSync(claudeDir).filter(f => f.endsWith('.jsonl'));

                for (const file of currentFiles) {
                    if (!existingFiles.has(file)) {
                        const sessionId = file.replace('.jsonl', '');
                        const task = this.tasks.get(taskId);

                        // Capture the new session id when the task has none, OR when
                        // its current id is STALE — it points at a .jsonl that no longer
                        // exists anywhere (e.g. we skipped --resume because the file was
                        // gone, so Claude started a brand-new session). Without the stale
                        // case a task that lost its file stays pinned to the dead id and
                        // never adopts the session it is actually running in.
                        const currentStale = !!task?.sessionId &&
                            !this.findSessionFile(workspaceId, task.sessionId);
                        if (task && (!task.sessionId || currentStale)) {
                            logger.info(`Captured session for task`, { taskId, sessionId, replacedStale: currentStale });
                            if (task.sessionId) this.sessionToTaskId.delete(task.sessionId);
                            task.sessionId = sessionId;
                            this.sessionToTaskId.set(sessionId, taskId);
                            // Save immediately (not debounced) - session IDs are critical state
                            // that must survive tsx watch restarts on Windows where TerminateProcess
                            // skips all signal/exit handlers
                            this.saveTasks();
                        }

                        this.clearSessionCapture(taskId);
                        return;
                    }
                }

                existingFiles = new Set(currentFiles);

                // Capture window: Claude Code can take well over 30s to first flush
                // its session .jsonl on a slow/long turn. A premature timeout meant the
                // sessionId was never captured and the task's history became
                // unrecoverable on the next resume. 10 minutes covers realistic
                // first-write latency; the interval is cheap (a single readdir/500ms).
                // With --session-id pre-assignment this is only a fallback path.
                const pending = this.pendingSessionCapture.get(taskId);
                if (pending && Date.now() - pending.startTime > SESSION_CAPTURE_TIMEOUT_MS) {
                    logger.warn(`Session capture timeout`, { taskId, afterMs: SESSION_CAPTURE_TIMEOUT_MS });
                    this.clearSessionCapture(taskId);
                }
            } catch (_e) {
                // Ignore errors during session capture
            }
        }, 500);
        this.sessionCaptureIntervals.set(taskId, checkInterval);
    }

    /**
     * Clears any pending session capture for a task
     * @param taskId - The task ID to clear capture for
     */
    private clearSessionCapture(taskId: string): void {
        const interval = this.sessionCaptureIntervals.get(taskId);
        if (interval) {
            clearInterval(interval);
            this.sessionCaptureIntervals.delete(taskId);
        }
        this.pendingSessionCapture.delete(taskId);
    }

    /**
     * Clean up MCP temporary config files for a task.
     * These are written to tmpdir() on task creation and reconnection.
     */
    private cleanupMcpTempFiles(taskId: string): void {
        const filesToClean = [
            join(tmpdir(), `claudia-mcp-${taskId}.json`),
            join(tmpdir(), `claudia-mcp-${taskId}-reconnect.json`),
        ];
        for (const filePath of filesToClean) {
            try {
                if (existsSync(filePath)) {
                    unlinkSync(filePath);
                    logger.debug('Cleaned up MCP temp file', { filePath });
                }
            } catch (e) {
                logger.warn('Failed to clean up MCP temp file', { filePath, error: e instanceof Error ? e.message : String(e) });
            }
        }
    }

    /**
     * Filter out the Claude Code auth conflict warning from PTY output.
     * This warning appears when ANTHROPIC_API_KEY is set alongside a claude.ai login token,
     * which is expected in custom API key modes (we set the API key explicitly).
     */
    private filterAuthConflictWarning(data: string): string {
        const cleanData = this.stripAnsi(data);

        const warningPhrases = [
            'Auth conflict',
            'Both a token (claude.ai) and an API key (ANTHROPIC_API_KEY) are set',
            'Both a token',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'ANTHROPIC_AUTH_TOKEN',
            'This may lead to unexpected behavior',
            'Trying to use claude.ai? Unset the ANTHROPIC_API_KEY',
            'Trying to use ANTHROPIC_API_KEY?',
            'Trying to use ANTHROPIC_AUTH_TOKEN?',
            'sign out of claude.ai',
        ];

        for (const phrase of warningPhrases) {
            if (cleanData.includes(phrase)) {
                const lines = data.split(/(\r?\n)/);
                const filteredLines = lines.filter(line => {
                    const cleanLine = this.stripAnsi(line);
                    return !warningPhrases.some(p => cleanLine.includes(p));
                });
                return filteredLines.join('');
            }
        }

        return data;
    }

    private stripAnsi(str: string): string {
        return str
            .replace(/\x1b\[[0-9;]*m/g, '')
            .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
            .replace(/\x1b\][^\x07]*\x07/g, '')
            .replace(/\x1b[PX^_].*?\x1b\\/g, '')
            .replace(/\x1b\[\?[0-9;]*[hl]/g, '')
            .replace(/\x1b[>=]/g, '')
            .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '')
            .replace(/\r/g, '');
    }

    private isReadyForInitialInput(str: string): boolean {
        // Single source of truth: classifyEnterOutcome (task-state-detection) uses
        // the same markers to decide "still parked at the input", so the two must
        // never drift apart again.
        return detectReadyForInitialInput(str);
    }

    /**
     * Start a fallback timer that sends the prompt if the ready signal is never detected.
     * This prevents tasks from hanging forever when:
     * - Claude Code changes its startup text and our patterns don't match
     * - PTY data chunks split the ready signal in a way accumulated output check can't reassemble
     * - Any other unexpected startup behavior
     */
    private startReadyFallbackTimer(task: InternalTask): void {
        const READY_FALLBACK_MS = 15000;
        task.readyFallbackTimer = setTimeout(() => {
            if (!task.initialPromptSent && task.pendingPrompt) {
                console.log(`[TaskSpawner] FALLBACK: Ready signal not detected after ${READY_FALLBACK_MS}ms for task ${task.id}, sending prompt anyway`);
                console.log(`[TaskSpawner] FALLBACK: Recent output: ${JSON.stringify(this.getRecentOutput(task, 512))}`);
                task.initialPromptSent = true;
                const prompt = task.pendingPrompt;
                task.pendingPrompt = null;
                task.promptSubmitAttempts = 0;
                setTimeout(() => this.sendPromptWithRetry(task, prompt), 500);
            }
            task.readyFallbackTimer = undefined;
        }, READY_FALLBACK_MS);
    }

    /**
     * Get environment variables for spawning tasks based on API mode
     * - default: Use Claude's default settings from ~/.claude.json
     * - custom-anthropic: Use custom API key with Anthropic's API directly
     */
    private getTaskEnvironment(): { [key: string]: string } {
        const taskEnv = { ...process.env } as { [key: string]: string };
        console.log(`[TaskSpawner] Task environment PATH: ${taskEnv['PATH']?.substring(0, 200)}`);

        // Remove CLAUDECODE env var to prevent "nested session" detection in Claude Code CLI
        delete taskEnv['CLAUDECODE'];

        if (!this.configStore) return taskEnv;

        const apiMode = this.configStore.getApiMode();
        console.log(`[TaskSpawner] API mode: ${apiMode}, backend: ${this.backendType}`);

        if (apiMode === 'custom-anthropic') {
            const apiKey = this.configStore.getCustomAnthropicApiKey();
            if (apiKey) {
                taskEnv['ANTHROPIC_API_KEY'] = apiKey;
                console.log(`[TaskSpawner] Using custom Anthropic API key`);
            }
        } else if (apiMode === 'sap-ai-core') {
            // For SAP AI Core, route requests through the local proxy
            const proxyUrl = 'http://localhost:4001/anthropic';
            taskEnv['ANTHROPIC_BASE_URL'] = proxyUrl;
            // Set a placeholder API key (required by SDK but not used by proxy)
            taskEnv['ANTHROPIC_API_KEY'] = 'sap-ai-core-proxy';
            console.log(`[TaskSpawner] Using SAP AI Core proxy at ${proxyUrl}`);
        } else if (apiMode === 'hyperspace-proxy') {
            // For Hyperspace proxy, route through local proxy
            const proxyUrl = 'http://localhost:4001/anthropic';
            taskEnv['ANTHROPIC_BASE_URL'] = proxyUrl;
            // Set a placeholder API key (required by SDK but not used by proxy)
            taskEnv['ANTHROPIC_API_KEY'] = 'hyperspace-proxy';
            console.log(`[TaskSpawner] Using Hyperspace proxy at ${proxyUrl}`);
        }
        // 'default' mode: don't set any env vars, let the backend use its own settings

        return taskEnv;
    }

    /**
     * Get the recent output from a task (for pattern detection)
     */
    private getRecentOutput(task: InternalTask, maxBytes: number): string {
        const buffers: Buffer[] = [];
        let totalSize = 0;

        // Read from end backwards
        for (let i = task.outputHistory.length - 1; i >= 0 && totalSize < maxBytes; i--) {
            const buf = task.outputHistory[i];
            buffers.unshift(buf);
            totalSize += buf.length;
        }

        const combined = Buffer.concat(buffers);
        const str = combined.toString('utf8');
        return this.stripAnsi(str.slice(-maxBytes));
    }

    /**
     * The output that arrived after a given point in the stream, identified by
     * the LAST buffer present at that point (the "anchor").
     *
     * Why an anchor and not a byte delta: `task.totalOutputSize` is the size of
     * the in-memory ring buffer, not a monotonic byte counter — the PTY handler
     * DECREMENTS it while trimming `outputHistory` down to the 2MB cap. On a
     * long-running task at that cap, every new chunk evicts an equal-sized old
     * one, so a delta computed from it reads ~0 (or negative) even while a turn
     * is streaming, and the Enter classifier reads an accepted submission as
     * dropped. Buffer identity is stable across the trim: if the anchor itself
     * has been evicted, everything still held is by definition post-anchor.
     *
     * The text is capped at `cap` bytes (byte-exact, not character-sliced —
     * a character slice over multi-byte box-drawing/spinner glyphs silently
     * widens the window and can pull the pre-Enter prompt echo back into view).
     */
    private getOutputSinceAnchor(
        task: InternalTask,
        anchor: Buffer | undefined,
        cap = 65536
    ): { text: string; bytes: number; truncated: boolean } {
        const idx = anchor ? task.outputHistory.lastIndexOf(anchor) : -1;
        const since = task.outputHistory.slice(idx >= 0 ? idx + 1 : 0);
        const combined = Buffer.concat(since);
        const truncated = combined.length > cap;
        const window = truncated ? combined.subarray(combined.length - cap) : combined;
        return {
            text: this.stripAnsi(window.toString('utf8')),
            bytes: combined.length,
            truncated,
        };
    }

    /**
     * Classify, against the CURRENT screen, whether the Enter anchored at
     * `anchor` was accepted. Shared by the post-Enter check and by the
     * re-check performed immediately before a retry Enter is written.
     */
    private classifyEnterNow(
        task: InternalTask,
        anchor: Buffer | undefined,
        isInitialPrompt: boolean
    ): { outcome: 'accepted' | 'retry'; activeTurn: boolean; choiceDialog: boolean; outputDelta: number; recentOutput: string } {
        const sinceEnter = this.getOutputSinceAnchor(task, anchor);
        // Sample 4096 bytes (matching the ready-detection window) so the idle
        // input footer isn't pushed out of view by a partial repaint above it,
        // which could otherwise let growth be accepted while Enter was dropped.
        const recentOutput = this.getRecentOutput(task, 4096);
        // Active-turn AND dialog evidence are taken from output printed strictly
        // AFTER our Enter. Scanning the trailing window instead is wrong in both
        // directions: the pre-Enter prompt echo can contain the marker or dialog
        // chrome verbatim (prompts that quote them — this repo writes them), and
        // a marker painted right after Enter scrolls out of a fixed 4096-byte
        // tail once a few KB of turn output stream past.
        const outputSinceEnter = sinceEnter.text;
        return {
            outcome: classifyEnterOutcome({
                outputDeltaBytes: sinceEnter.bytes,
                recentOutput,
                outputSinceEnter,
                outputSinceEnterTruncated: sinceEnter.truncated,
                // Guard growth-based acceptance against startup/resume churn only for
                // the initial-prompt/reconnect delivery; a plain follow-up is already
                // interactive, so growth there reliably means the message was accepted.
                guardAgainstIdleChurn: isInitialPrompt,
            }),
            activeTurn: hasActiveTurnIndicator(outputSinceEnter),
            choiceDialog: hasChoiceDialog(outputSinceEnter),
            outputDelta: sinceEnter.bytes,
            recentOutput,
        };
    }

    /**
     * Mark an initial prompt as having positively started a turn. Idempotent.
     */
    private markInitialPromptAccepted(task: InternalTask, isInitialPrompt: boolean): void {
        if (isInitialPrompt && task.state === 'starting' && !task.hasStartedProcessing) {
            task.hasStartedProcessing = true;
            task.state = 'busy';
            console.log(`[TaskSpawner] Task ${task.id} transitioned: starting → busy`);
            this.emit('taskStateChanged', this.toPublicTask(task));
        }
    }

    /**
     * Public method for debugging output detection
     */
    getRecentOutputForDebug(taskId: string, maxBytes: number): string {
        const task = this.tasks.get(taskId);
        if (!task) return '';
        return this.getRecentOutput(task, maxBytes);
    }

    /**
     * Detect if Claude Code is actively asking the user a question
     * Only returns a type if Claude is genuinely asking something
     * Returns null for normal idle state (waiting for next command)
     */
    private detectWaitingForInput(str: string): WaitingInputType | null {
        // Multiple choice question (like AskUserQuestion tool)
        // Look for: "Enter to select · ↑/↓ to navigate · Esc to cancel"
        if (str.includes('Enter to select') && str.includes('↑/↓ to navigate')) {
            return 'question';
        }

        // Numbered selection menu (like "Exit plan mode?" dialog)
        // Looks for pattern like: "❯ 1. Yes" or "  2. No" indicating a numbered choice menu
        if (str.match(/❯\s*\d+\.\s+\w/) && str.match(/\s+\d+\.\s+\w/)) {
            console.log(`[TaskSpawner] Numbered selection menu detected`);
            return 'question';
        }

        // Permission dialog - "Allow" / "Deny" patterns (tool permissions)
        if (str.includes('Allow') && str.includes('Deny')) {
            return 'permission';
        }

        // Yes/No confirmation prompts
        if (str.match(/\(y\/n\)/i) || str.match(/\[y\/N\]/i) || str.match(/\[Y\/n\]/i)) {
            return 'confirmation';
        }

        // Get the last meaningful section of output (separated by ⏺ dots or horizontal lines)
        // Claude separates messages with ⏺ or ─── lines
        // Important: After a response, there's often an empty input prompt section (just "❯")
        // We need to find the last section that actually contains Claude's response
        const sections = str.split(/(?:⏺|─{3,})/);

        // Filter out empty sections and sections that are just the input prompt or TUI chrome
        const meaningfulSections = sections.filter(s => {
            const trimmed = s.trim();
            // Skip empty sections or sections that are just the input prompt marker
            if (!trimmed || trimmed === '❯' || /^❯\s*$/.test(trimmed)) {
                return false;
            }
            // Skip sections that are only TUI chrome (shortcuts, model info, etc.)
            // These can have prefixes like ⏵⏵ or other symbols
            if (/(?:\? for shortcuts|Try "|\/model to try|bypass permissions|shift\+tab to cycle)/i.test(trimmed) && trimmed.length < 100) {
                return false;
            }
            return true;
        });

        const lastSection = meaningfulSections.length > 0
            ? meaningfulSections[meaningfulSections.length - 1]
            : str;

        // Clean up the section for analysis
        const cleanSection = lastSection
            .replace(/\? for shortcuts/g, '')  // Help text
            .replace(/Try "[^"]*"/g, '')       // Suggestion text
            .replace(/\/model to try/g, '')    // Model switcher text
            .replace(/bypass permissions/gi, '') // Permission mode text
            .replace(/shift\+tab to cycle/gi, ''); // Keyboard hint

        // Look for question marks that indicate real questions
        const hasQuestionMark = cleanSection.includes('?');

        if (hasQuestionMark) {
            // Verify it's a real question by checking for question patterns
            const questionPatterns = [
                /\bwhat\b/i,
                /\bwhich\b/i,
                /\bhow\b/i,
                /\bwhere\b/i,
                /\bwhen\b/i,
                /\bwhy\b/i,
                /\bwho\b/i,
                /\bwould you\b/i,
                /\bcould you\b/i,
                /\bdo you\b/i,
                /\bshould\b/i,
                /\bcan you\b/i,
                /\blet me know\b/i,
                /\bgive me\b/i,
                /\btell me\b/i,
                /\bprefer\b/i,
                /\blike to\b/i,
                /\bwant to\b/i,
                /\bchoose\b/i,
                /\bselect\b/i,
                /\bpick\b/i,
                /\bdecide\b/i,
                /\bconfirm\b/i,
                /\bproceed\b/i,
                /\bcontinue\b/i,
                /\bapproach\b/i,
                /\boption/i,
                /\balternative/i,
            ];

            for (const pattern of questionPatterns) {
                if (pattern.test(cleanSection)) {
                    console.log(`[TaskSpawner] Question detected in last section: "${cleanSection.slice(0, 100)}..."`);
                    return 'question';
                }
            }

            // Also check if the last section ends with a question (even without explicit patterns)
            // This catches cases like "Is this what you wanted?"
            const trimmedSection = cleanSection.trim();
            if (trimmedSection.endsWith('?') && trimmedSection.length > 10) {
                console.log(`[TaskSpawner] Question detected (ends with ?): "${trimmedSection.slice(-80)}"`);
                return 'question';
            }

            // Debug: log when we have a question mark but didn't detect a question
            console.log(`[TaskSpawner] Has '?' but no question pattern matched. Section: "${trimmedSection.slice(0, 150)}"`);
        }

        return null;
    }

    /**
     * Detect if the output contains a Claude Code system prompt (permission,
     * confirmation, plan-mode exit, etc.) that should be auto-accepted when
     * skip-permissions is enabled.
     *
     * Returns true for any Claude Code TUI confirmation dialog:
     * - Permission dialogs ("Allow" / "Deny")
     * - Numbered Yes/No menus ("❯ 1. Yes" / "2. No")
     * - Static analysis warnings
     * - Edit/Bash confirmation prompts
     *
     * Returns false for genuine model-generated questions (AskUserQuestion
     * tool uses "Enter to select · ↑/↓ to navigate" which is handled
     * separately and NOT auto-accepted).
     */
    private isPermissionPrompt(str: string): boolean {
        // AskUserQuestion tool uses "Enter to select · ↑/↓ to navigate" —
        // never auto-accept these, they are genuine model-generated questions.
        if (str.includes('Enter to select') && str.includes('to navigate')) {
            return false;
        }

        // "Allow" / "Deny" permission dialog
        if (str.includes('Allow') && str.includes('Deny')) {
            return true;
        }

        // Numbered Yes/No menu — Claude Code's TUI for system confirmations:
        // permissions, plan mode exit, edit approval, etc.
        if (str.match(/\d+\.\s*Yes/) && str.match(/\d+\.\s*No/)) {
            return true;
        }

        // Static analysis warning patterns
        if (str.includes('cannot be statically analyzed') || str.includes('shell syntax')) {
            return true;
        }

        // "Esc to cancel · Tab to amend" — Claude Code tool-use permission chrome
        if (str.includes('Esc to cancel') && str.includes('Tab to amend')) {
            return true;
        }

        return false;
    }

    /**
     * Get the current state of a task.
     * Simply returns the stored state - polling manages state transitions.
     */
    getTaskState(taskId: string): TaskState | null {
        const task = this.tasks.get(taskId);
        if (!task) {
            const disconnected = this.disconnectedTasks.get(taskId);
            return disconnected ? 'disconnected' : null;
        }
        return task.state;
    }

    // Initial-prompt Enter is retried more times than a normal follow-up: on a
    // fresh create the TUI can take several seconds to become truly interactive,
    // and each attempt only re-sends Enter (never re-types the prompt), so extra
    // attempts are safe — an Enter on an already-submitted/empty box is a no-op.
    private sendPromptWithRetry(task: InternalTask, prompt: string, maxRetries = 8): void {
        // Guard: abort if PTY has exited — writing to a dead native handle causes segfaults
        if (task.state === 'exited' || !this.tasks.has(task.id)) {
            console.log(`[TaskSpawner] Aborting prompt write: task ${task.id} is no longer alive`);
            return;
        }
        console.log(`[TaskSpawner] Writing prompt to PTY: "${prompt.substring(0, 100)}${prompt.length > 100 ? '...' : ''}" (${prompt.length} chars, retries left: ${maxRetries})`);

        // For small messages (≤200 chars), type character by character
        // This gives the TUI time to process and makes Enter more reliable
        // For longer prompts, paste directly to avoid excessive delay
        if (prompt.length <= 200) {
            let charIndex = 0;
            const charDelay = prompt.length <= 20 ? 10 : 5; // Slower for very short messages
            const writeNextChar = () => {
                if (task.state === 'exited') return; // PTY died mid-typing
                if (charIndex < prompt.length) {
                    task.process.write(prompt[charIndex]);
                    charIndex++;
                    setTimeout(writeNextChar, charDelay);
                } else {
                    // Give TUI time to settle before Enter
                    setTimeout(() => this.sendEnterWithRetry(task, maxRetries, { isInitialPrompt: true }), 500);
                }
            };
            writeNextChar();
        } else {
            // Paste the entire prompt at once, then send Enter.
            // IMPORTANT: Never re-paste the prompt on retry. Ctrl+U only clears the
            // current line, but Claude Code's input wraps long prompts across multiple
            // lines. Re-pasting appends a second (third, ...) copy of the prompt on
            // top of the partially-cleared first copy, causing the duplicate-paste bug.
            // Once written to the PTY, the text is there — only Enter delivery needs retrying.
            //
            // Wrap in bracketed paste (ESC[200~ ... ESC[201~) so the TUI treats the
            // whole block as a single atomic paste. Without this, the input box can
            // repaint mid-write and drop the leading characters of long prompts
            // (symptom: prompt arrives "beginning mid-sentence"). Claude Code enables
            // bracketed-paste mode (ESC[?2004h), so the markers are consumed, not shown.
            // Strip any stray end-marker in the prompt so it can't close the paste early.
            const safePrompt = prompt.replace(/\x1b\[201~/g, '');
            task.process.write(`\x1b[200~${safePrompt}\x1b[201~`);
            task.promptSubmitAttempts = 0;
            // Give more time for longer prompts to be written before sending Enter.
            // Scale: base 500ms + 50ms per 100 chars, capped at 2500ms (aligned with writeToTask).
            const delayMs = Math.min(500 + Math.floor(prompt.length / 100) * 50, 2500);
            console.log(`[TaskSpawner] Waiting ${delayMs}ms before sending Enter for ${prompt.length} char prompt`);

            setTimeout(() => {
                if (task.state === 'exited' || !this.tasks.has(task.id)) return;
                this.sendEnterWithRetry(task, maxRetries, { isInitialPrompt: true });
            }, delayMs);
        }
    }

    /**
     * Send Enter key with retry logic to ensure Claude accepts the input.
     * Consolidates logic for both initial prompt submission and follow-up input.
     * @param task - The task to send Enter to
     * @param retriesLeft - Number of retries remaining
     * @param options - Options for retry behavior
     */
    private sendEnterWithRetry(
        task: InternalTask,
        retriesLeft: number,
        options: { isInitialPrompt?: boolean; enterKey?: string; outputAnchorAtSend?: Buffer } = {}
    ): void {
        const { isInitialPrompt = false, enterKey = '\r' } = options;
        const context = isInitialPrompt ? 'initial prompt' : 'input';

        // Guard: abort if PTY has exited — writing to a dead native handle causes segfaults
        if (task.state === 'exited' || !this.tasks.has(task.id)) {
            console.log(`[TaskSpawner] Aborting Enter: task ${task.id} is no longer alive`);
            return;
        }

        if (retriesLeft <= 0) {
            // Diagnostic: dump the recent tail so a future non-delivery is debuggable.
            // If the prompt is still visibly sitting in the input box here, the TUI
            // never accepted any of our Enters within the retry budget.
            const tail = this.getRecentOutput(task, 4096);
            // `in` rather than `!== undefined`: the anchor is legitimately undefined
            // when nothing had been printed yet at the first Enter, and that retry
            // still threads the key — the whole history is then post-Enter output.
            const deltaSinceFirstEnter = 'outputAnchorAtSend' in options
                ? this.getOutputSinceAnchor(task, options.outputAnchorAtSend).bytes
                : 0;
            console.log(`[TaskSpawner] Max retries reached for ${context} on task ${task.id}, giving up (outputDeltaSinceFirstEnter=${deltaSinceFirstEnter}). Recent output: ${JSON.stringify(tail.slice(-512))}`);
            // Safety net for the initial prompt: hasStartedProcessing is set ONLY on
            // a positive acceptance below, and the poller never moves starting → idle.
            // If a turn started and finished without "esc to interrupt" ever landing
            // in our sample window, refusing to advance would wedge the task in
            // 'starting' forever. Fall back to the pre-fix growth heuristic here (no
            // worse than before); the poller then settles busy → idle.
            if (isInitialPrompt && task.state === 'starting' && !task.hasStartedProcessing
                && (hasActiveTurnIndicator(tail) || deltaSinceFirstEnter > 10)) {
                logger.warn('Initial prompt never positively confirmed; advancing on output growth so the task does not wedge in starting', {
                    taskId: task.id,
                    attempts: task.promptSubmitAttempts,
                    outputDeltaSinceFirstEnter: deltaSinceFirstEnter,
                    // Without these the warn alone cannot distinguish "marker never
                    // sampled" from "prompt genuinely never submitted".
                    activeTurnInTail: hasActiveTurnIndicator(tail),
                    stillIdleAtInput: this.isReadyForInitialInput(tail),
                    choiceDialog: hasChoiceDialog(tail),  // trailing tail: diagnostic only, never a decision
                    tail: tail.slice(-512),
                });
                task.hasStartedProcessing = true;
                task.state = 'busy';
                this.emit('taskStateChanged', this.toPublicTask(task));
            }
            // Just return, do not send burst to avoid PTY crashes
            return;
        }

        // This call is a RETRY when an anchor was threaded from an earlier attempt.
        // The classification that scheduled it is 500ms stale, and the TUI moves in
        // that gap: a turn that only just started painting the active-turn marker —
        // or worse, one that parked on a choice/permission dialog — would EAT this
        // Enter. On a dialog that means selecting the highlighted option (auto-
        // answering an AskUserQuestion, auto-approving a tool). Re-check against the
        // current screen and stand down if the submission has since been confirmed.
        // Same decision function as the post-Enter check, just a later sample, so
        // this can only stop the loop where the loop would have stopped anyway.
        if ('outputAnchorAtSend' in options) {
            const late = this.classifyEnterNow(task, options.outputAnchorAtSend, isInitialPrompt);
            if (late.outcome === 'accepted') {
                console.log(`[TaskSpawner] Submission confirmed for ${context} on task ${task.id} before retry Enter was written — standing down (activeTurn=${late.activeTurn}, choiceDialog=${late.choiceDialog}, outputDelta=${late.outputDelta})`);
                logger.debug('Retry Enter cancelled by pre-write re-check', {
                    taskId: task.id,
                    context,
                    attempt: task.promptSubmitAttempts,
                    retriesLeft,
                    activeTurn: late.activeTurn,
                    choiceDialog: late.choiceDialog,
                    outputDelta: late.outputDelta,
                });
                this.markInitialPromptAccepted(task, isInitialPrompt);
                return;
            }
        }

        task.promptSubmitAttempts = (task.promptSubmitAttempts || 0) + 1;
        console.log(`[TaskSpawner] Sending Enter for ${context} (attempt ${task.promptSubmitAttempts}) to task ${task.id}`);

        // For follow-up input, transition to busy state before sending Enter
        if (!isInitialPrompt && (task.state === 'idle' || task.state === 'waiting_input')) {
            task.processStartedAt = new Date();
            task.state = 'busy';
            task.waitingInputType = undefined;
            this.emit('taskStateChanged', this.toPublicTask(task));
        }

        // Anchor the stream just before sending Enter so every later sample can tell
        // post-Enter output from the prompt echo that preceded it. Sticky across
        // retries: the anchor stays at the FIRST Enter so the evidence window only
        // ever grows, and it survives the 2MB history trim (see getOutputSinceAnchor).
        // `in` rather than `??`, for the same reason the give-up path uses it: the
        // anchor is legitimately `undefined` when nothing had been printed at the
        // first Enter (the whole history is then post-Enter output). With `??` that
        // case silently RE-anchors on every retry, shrinking the evidence window
        // back to "since the latest Enter" — the opposite of sticky.
        const outputAnchorBeforeEnter = 'outputAnchorAtSend' in options
            ? options.outputAnchorAtSend
            : task.outputHistory[task.outputHistory.length - 1];

        // Send Enter
        task.process.write(enterKey);

        setTimeout(() => {
            // Decide whether the Enter was actually accepted (prompt submitted, turn
            // started) or dropped and needs a retry. We deliberately do NOT treat raw
            // output growth alone as success: on a fresh create the TUI is still
            // streaming startup output (MCP load, rotating tips, footer repaints),
            // which would cross a byte threshold and make a DROPPED Enter look
            // accepted — leaving the typed prompt sitting unsubmitted in the input
            // box (the intermittent bug). classifyEnterOutcome only accepts growth
            // when we are no longer parked at the idle input prompt, and always
            // accepts on a genuine active-turn marker ("esc to interrupt").
            // Note the mode footer ("bypass permissions … shift+tab") stays on screen
            // during a turn too, so on the guarded path "esc to interrupt" (or a
            // choice dialog) is in practice the only thing that confirms acceptance.
            const { outcome, activeTurn, choiceDialog, outputDelta, recentOutput } =
                this.classifyEnterNow(task, outputAnchorBeforeEnter, isInitialPrompt);
            const stillIdleAtInput = !activeTurn && this.isReadyForInitialInput(recentOutput);
            logger.debug('Classified Enter outcome', {
                taskId: task.id,
                context,
                attempt: task.promptSubmitAttempts,
                retriesLeft,
                outputDelta,
                activeTurn,
                choiceDialog,
                stillIdleAtInput,
                guardAgainstIdleChurn: isInitialPrompt,
                outcome,
            });

            if (outcome === 'accepted') {
                console.log(`[TaskSpawner] Submission accepted for ${context} after attempt ${task.promptSubmitAttempts} (activeTurn=${activeTurn}, choiceDialog=${choiceDialog}, outputDelta=${outputDelta})`);
                this.markInitialPromptAccepted(task, isInitialPrompt);
                return;
            }

            // Not accepted — the Enter was dropped or the TUI is still at the idle
            // input prompt. Retry (re-send Enter only; the prompt text is already in
            // the box and must never be re-typed) until a real turn starts.
            console.log(`[TaskSpawner] ${context} not yet accepted for task ${task.id} (activeTurn=${activeTurn}, choiceDialog=${choiceDialog}, outputDelta=${outputDelta}, stillIdleAtInput=${stillIdleAtInput}), retrying Enter in 500ms (${retriesLeft - 1} retries left)`);
            setTimeout(() => this.sendEnterWithRetry(task, retriesLeft - 1, { ...options, outputAnchorAtSend: outputAnchorBeforeEnter }), 500);
        }, 800);
    }

    /**
     * Creates a new AI coding task
     * @param prompt - The user's prompt for the task
     * @param workspaceId - The workspace directory path
     * @param systemPrompt - Optional system prompt override
     * @returns The created task object
     */
    async createTask(prompt: string, workspaceId: string, systemPrompt?: string, initialCols?: number, initialRows?: number, modelOverride?: string, parentTaskId?: string): Promise<Task> {
        // Single-writer guard: a handed-off host creates nothing. See
        // assertNotHandedOff above for why this lives here and not at the API.
        this.assertNotHandedOff('start new tasks');

        // Sanitize prompt to prevent command injection and other issues
        const sanitizedPrompt = sanitizePrompt(prompt);
        let sanitizedSystemPrompt = systemPrompt ? sanitizePrompt(systemPrompt) : undefined;

        // Start git capture and learnings search in parallel — do NOT await before spawning.
        // Git operations (especially on repos with GitHub remotes) can involve auth and network
        // I/O that takes seconds. We fire these off now and attach results to the task later.
        const gitStatePromise = captureGitStateBefore(workspaceId).catch(err => {
            logger.warn('Git state capture failed (non-blocking)', { error: err instanceof Error ? err.message : String(err) });
            return null;
        });

        let learningsPromise: Promise<LearningSearchResult[]> = Promise.resolve([]);
        if (this.configStore?.getUseLearnings() && this.learningsStore) {
            learningsPromise = this.learningsStore.searchLearnings({
                query: sanitizedPrompt,
                workspaceId,
                topK: 5,
                minScore: 0.3
            }).catch(err => {
                logger.error('Failed to search learnings', { error: err instanceof Error ? err.message : String(err) });
                return [];
            });
            // Hard cap: learnings must resolve within 2s or we skip them
            learningsPromise = Promise.race([
                learningsPromise,
                new Promise<LearningSearchResult[]>(resolve => setTimeout(() => resolve([]), 2000))
            ]);
        }

        // Log which backend we're using for debugging
        logger.info('createTask called', {
            backendType: this.backendType,
            hasBackend: !!this.backend,
            configBackend: this.configStore?.getBackend(),
            initialDims: initialCols && initialRows ? `${initialCols}x${initialRows}` : 'default'
        });

        // Use OpenCode backend if configured
        let task: Task;
        if (this.backendType === 'opencode' && this.backend) {
            logger.info('Using OpenCode backend for task creation');
            if (modelOverride) {
                logger.debug('modelOverride ignored on opencode backend', { modelOverride });
            }
            // OpenCode needs git state synchronously — await here since it uses HTTP not PTY
            const gitStateBefore = await gitStatePromise;
            task = await this.createTaskWithOpenCode(sanitizedPrompt, workspaceId, sanitizedSystemPrompt, gitStateBefore);
        } else {
            // Default: Use Claude Code with PTY.
            // Pass the git state promise — the PTY spawns immediately, git result is stored
            // on the task once resolved (non-blocking).
            logger.info('Using Claude Code backend for task creation');
            task = await this.createTaskWithClaudeCode(sanitizedPrompt, workspaceId, sanitizedSystemPrompt, gitStatePromise, initialCols, initialRows, modelOverride);
        }

        // Attach parentTaskId if this task was spawned by another via MCP.
        // The parent may be given as a short ref ("#48") — resolve it so the
        // stored link is always the canonical id.
        if (parentTaskId) {
            const link = chooseParentLink(parentTaskId, ref => this.resolveTaskRef(ref));
            if (link.parentTaskId) {
                task.parentTaskId = link.parentTaskId;
                const internalForParent = this.tasks.get(task.id);
                if (internalForParent) internalForParent.parentTaskId = link.parentTaskId;
                if (!link.resolved) {
                    logger.warn('Parent task id is not a known task (archived, or not reconnected yet)', { taskId: task.id, parentTaskId: link.parentTaskId });
                }
                logger.info('Task spawned by parent', { taskId: task.id, parentTaskId: link.parentTaskId });
            } else {
                logger.warn('Ignoring unresolvable parentTaskId - task created at the top level', { taskId: task.id, parentTaskId });
            }
        }

        // Assign the short sequential id (#48). Done here rather than in the
        // backend-specific creators so both PTY and OpenCode tasks get one.
        {
            const internalTask = this.tasks.get(task.id);
            const num = this.nextTaskNumber++;
            task.taskNumber = num;
            if (internalTask) internalTask.taskNumber = num;
            this.scheduleSave();
        }

        // Resolve learnings and inject into system prompt / track after task is created
        // This runs in the background and only affects future tasks, not this one's initial prompt.
        // (Learnings are informational context; the main prompt is already sent.)
        learningsPromise.then(injectedLearnings => {
            if (injectedLearnings.length > 0) {
                logger.info('Learnings resolved (post-spawn)', {
                    count: injectedLearnings.length,
                    scores: injectedLearnings.map(l => l.score.toFixed(3))
                });
                this.taskLearnings.set(task.id, injectedLearnings.map(l => l.learning.id));
            }
        }).catch(err => {
            logger.warn('Learnings promise rejected (post-spawn)', { taskId: task.id, error: err instanceof Error ? err.message : String(err) });
        });

        return task;
    }

    /**
     * Create task using OpenCode backend (HTTP API based)
     */
    private async createTaskWithOpenCode(
        prompt: string,
        workspaceId: string,
        systemPrompt: string | undefined,
        gitStateBefore: Partial<TaskGitState> | null
    ): Promise<Task> {
        if (!this.backend) {
            throw new Error('OpenCode backend not initialized');
        }

        logger.info('Creating task with OpenCode backend', { workspaceId });

        const taskEnv = this.getTaskEnvironment();

        const backendTask = await this.backend.createTask({
            prompt,
            workspaceId,
            systemPrompt,
            skipPermissions: this.configStore?.getSkipPermissions(),
        }, taskEnv);

        // Create a placeholder PTY process (not used for OpenCode, but needed for type compatibility)
        // In a full refactor, InternalTask would be made backend-agnostic
        const dummyProcess = {
            onData: () => { },
            onExit: () => { },
            write: (data: string) => {
                // Forward writes to the backend
                this.backend?.sendInput(backendTask.id, data);
            },
            resize: () => { },
            kill: () => {
                this.backend?.destroyTask(backendTask.id);
            },
            pid: 0,
            cols: 120,
            rows: 40,
            process: 'opencode'
        } as unknown as IPty;

        this.taskDimensions.set(backendTask.id, { cols: 120, rows: 40 });

        const now = new Date();
        const task: InternalTask = {
            id: backendTask.id,
            prompt,
            workspaceId,
            process: dummyProcess,
            state: backendTask.state,
            outputHistory: [],
            lastActivity: now,
            lastUserActivity: now,
            createdAt: now,
            isActive: false,
            initialPromptSent: true,  // OpenCode handles prompt submission
            pendingPrompt: null,
            sessionId: backendTask.sessionId,
            gitStateBefore: gitStateBefore || undefined,
            systemPrompt: systemPrompt?.trim() || undefined,
            lastOutputLength: 0,
            totalOutputSize: 0,
            savedBufferCount: 0,
            hasStartedProcessing: true,
        };

        this.tasks.set(task.id, task);
        this.taskBackends.set(task.id, 'opencode');
        this.ensureFallbackTitle(task.id);
        this.scheduleSave();
        this.emit('taskCreated', this.toPublicTask(task));

        if (gitStateBefore) {
            logger.info('Captured git state before task', { taskId: task.id, commit: gitStateBefore.commitBefore?.substring(0, 7) });
        }

        return this.toPublicTask(task);
    }

    /**
     * Create task using Claude Code with PTY (existing behavior)
     */
    private async createTaskWithClaudeCode(
        prompt: string,
        workspaceId: string,
        systemPrompt: string | undefined,
        gitStatePromise: Promise<Partial<TaskGitState> | null>,
        initialCols?: number,
        initialRows?: number,
        modelOverride?: string
    ): Promise<Task> {
        console.log(`[TaskSpawner] createTaskWithClaudeCode called with workspaceId: "${workspaceId}"`);
        const id = `task-${Date.now()}-${randomBytes(5).toString('hex')}`;

        // Pre-assign the Claude Code session id instead of watching the filesystem to
        // discover it. Claude Code accepts `--session-id <uuid>` (verified on 2.1.263)
        // and uses exactly that id for the conversation's .jsonl. This removes the
        // capture race that lost history: previously Claudia spawned Claude with no id
        // and polled ~/.claude/projects for a newly-created file, but Claude flushes
        // that file lazily (sometimes only at clean exit). A backend restart or a
        // disconnect before the flush left sessionId null and the conversation
        // unrecoverable on resume. Now the id is known deterministically at spawn.
        const preassignedSessionId = randomUUID();

        const customArgs = process.env['CC_CLAUDE_ARGS']
            ? process.env['CC_CLAUDE_ARGS'].split(' ')
            : [];

        const claudeArgs = [...customArgs];
        claudeArgs.push('--session-id', preassignedSessionId);

        const skipPerms = this.configStore?.getSkipPermissions();
        const switchesForPerms = this.configStore?.getClaudeCodeSwitches();
        const bypassViaMode = switchesForPerms?.permissionMode === 'bypassPermissions' || switchesForPerms?.permissionMode === 'dangerous';
        if (skipPerms || bypassViaMode) {
            claudeArgs.push('--dangerously-skip-permissions');
            logger.info(`Skip permissions enabled (skipPermissions=${skipPerms}, permissionMode=${switchesForPerms?.permissionMode})`);
        }

        // Inject Claudia MCP orchestration guidance into system prompt when enabled
        const claudiaMcpEnabled = this.configStore?.getClaudioMcpServerEnabled() ?? false;
        if (claudiaMcpEnabled) {
            const orchestrationGuidance = `
## Claudia Multi-Agent Orchestration

You are running as an agent inside Claudia, a multi-agent orchestrator. You have access to Claudia MCP tools (claudia_*) that let you collaborate with other agents.

**IMPORTANT — Avoid duplicate work:**
- Before starting any implementation, ALWAYS call \`claudia_list_tasks\` to see what other agents are already working on in this workspace
- If another task is already handling a piece of work, do NOT implement it yourself — wait for that task to finish and read its output instead
- After spawning tasks, your role shifts to **coordinator**: monitor, unblock, and integrate — do NOT start implementing the same work in parallel

**Prefer Claudia tasks over your own subagents:**
- When you need to delegate work, **strongly prefer spawning a Claudia task** (\`claudia_create_task\`) over launching your own internal subagent (the built-in Agent/Task tool).
- Claudia tasks are visible to the user in the sidebar, can be monitored, titled, and resumed, run with worktree isolation, and coordinate with other agents — internal subagents are invisible and disposable.
- **Default to \`claudia_create_task\` for any delegatable unit of work.** Only fall back to your own subagent when: (a) the work is a quick, throwaway lookup whose result you need inline within seconds, or (b) spawning a Claudia task would clearly produce a worse outcome (e.g. the subtask needs your exact in-memory context that can't be passed in a prompt).
- When in doubt, spawn a Claudia task.

**When to spawn parallel tasks:**
- When your work can be naturally decomposed into independent pieces (e.g., backend + frontend + tests)
- When you need to research multiple topics simultaneously
- When building a feature that has separable components

**Git worktree isolation:**
- When spawning tasks that will **modify files or commit changes**, pass \`isolate: true\` to \`claudia_create_task\`. This creates an isolated git worktree branch so the task's changes don't conflict with other tasks or the main workspace.
- Use \`isolate: true\` especially when:
  - Multiple parallel tasks will edit code in the same repository
  - A task will commit, create branches, or run destructive git operations
  - Tasks work on independent features that should stay separated until reviewed
- Do NOT use \`isolate: true\` for read-only tasks (research, analysis, status checks) — they don't need isolation.
- Isolated tasks appear under the parent workspace grouped by their worktree branch.

**How to orchestrate:**
1. Check existing tasks first — call \`claudia_list_tasks\` to see what's already running
2. Plan — break remaining work into independent, parallelizable pieces
3. Spawn — use \`claudia_create_task\` for each piece with a clear, self-contained prompt that includes all necessary context. Use \`isolate: true\` for tasks that modify files.
4. Wait and monitor — poll \`claudia_get_task_status\` periodically (every 30-60s) until tasks complete. Handle any that need input via \`claudia_send_input\`
5. Review — use \`claudia_get_task_output\` to read results from completed tasks
6. Integrate — review the combined changes for conflicts or integration issues, then fix any problems yourself

**Keeping the hierarchy intact:**
- Every task you spawn should record YOU as its parent so the sidebar nests it under you. Pass \`parentTaskId: "${id}"\` on every \`claudia_create_task\` / \`claudia_create_tasks\` call — do not rely on the tool inferring it.
- If a create response comes back with \`parentTaskId: null\` or a \`warning\` about top-level creation, your session had no identity: re-send the id explicitly on the next call so the rest of the fleet still groups correctly.

**Task naming:**
- When creating tasks, always provide a short \`displayName\` (e.g., "Build API endpoint", "Write unit tests") so tasks are easy to identify in the sidebar
- If your work evolves, call \`claudia_rename_task\` with \`taskId="${id}"\` and a new \`displayName\` (the parameter is named \`displayName\`, NOT \`title\`)

**Auto-title your task (YOUR TASK ID IS: ${id}):**
- After you have produced your first meaningful response, call \`claudia_rename_task\` with \`taskId="${id}"\` and a \`displayName\` that is a short descriptive phrase (3-6 words) reflecting what you're working on
- The parameter is literally named \`displayName\` (string). Do NOT pass it as \`title\` — that will fail validation.
- **Do NOT call \`claudia_rename_task\` before producing output** — write your first response first, then title yourself
- If the rename is rejected (user manually edited the title), do NOT retry
- **Keep the title current**: whenever the focus of your work shifts (new topic, different file, switched from investigation to implementation, moved to testing, etc.), call \`claudia_rename_task\` again with an updated \`displayName\` that reflects what you are doing NOW — not what you started with. The user relies on the title to understand what each task is working on at a glance. Stale titles are confusing.

**Handling file edit conflicts:**
- If you get an "Error editing file" (e.g., content mismatch, file changed on disk), another Claudia task may be editing the same file concurrently
- When this happens: call \`claudia_list_tasks\` to check if another task is currently running that might be modifying the same file
- If another task IS running and likely touching the same file, wait for it to complete by polling \`claudia_get_task_status\` every 15-30 seconds before retrying your edit
- Once the other task finishes, re-read the file to get the latest content, then retry your edit
- Do NOT blindly retry the edit in a loop — always re-read the file first to pick up changes from the other task
- If no other task is running, re-read the file and retry — the mismatch may be from your own prior edit

**Guidelines:**
- Prefer 2-4 parallel tasks — don't over-decompose simple work
- Only spawn tasks when parallelization provides real value; do simple work yourself
- Each spawned task prompt should be fully self-contained — include file paths, context, and constraints so it can work independently
- While waiting for spawned tasks, do NOT start implementing features that overlap with what they're doing
- **Deleting tasks**: You can request task deletion via \`claudia_delete_tasks\`, but it requires **explicit user approval** — a confirmation popup appears in the UI and the user must click "Delete" before the tasks are removed. Pass EVERY task you want deleted in a single call (\`taskIds: [...]\`): the user then gets one prompt listing them all with a checkbox each, instead of a burst of competing prompts. NEVER call this automatically after tasks complete. Only call it when the user explicitly asks to delete/remove/clean up tasks.

${this.configStore?.getTodoEnabled() ? `**TODO work-plan (keep it live in the toolbar):**
- The Claudia toolbar shows a live TODO work-plan for this task. Treat it as YOUR working plan and keep it current so the user can watch progress at a glance.
- **The moment a new user request arrives, reflect it in the work-plan BEFORE doing the work.** Call 'claudia_todo_create' to capture the task. If it is multi-step, decompose it into an ordered set of items in the sequence you will execute them — use 'parentId' to nest one level of subtasks under a parent item for the overall request.
- As you work: set the item you are starting to status "active" (only one active at a time), and status "completed" as you finish each — the progress bar advances automatically. Re-read the plan any time with 'claudia_todo_list', and use 'claudia_todo_reorder' when priorities shift.
- Track every kind of item here, tagged by 'source': your own steps ('source: "claude"'), GitHub issues/PRs you are acting on ('source: "github"', 'kind: "github-pr"' or '"github-issue"', with 'url' + 'externalRef' like "amd/gaia#1859"), and actions the USER must take themselves ('source: "user"' — run a VPN, approve a deploy, test in a browser). You are notified with a '[TODO COMPLETED]' message when the user checks off one of their items.
- Do NOT put work you can do yourself into user-action items — use 'source: "claude"' for your own steps. Keep titles short and actionable.
` : ''}**Scheduling prompts (self-scheduling):**
- You can schedule prompts to be sent to any task (including your own) on a cron schedule using \`claudia_cron_create\`.
- Use this to set up recurring checks, periodic polling, or delayed follow-ups — e.g. "check CI status every 10 minutes" or "remind me to review in 2 hours".
- Your own task ID is \`${id}\` — pass it as \`taskId\` to schedule prompts on yourself.
- Use standard 5-field cron expressions: \`*/5 * * * *\` (every 5 min), \`0 9 * * 1-5\` (weekdays 9am), \`30 14 * * *\` (daily 2:30pm).
- Set \`isRecurring: false\` for one-shot schedules that fire once and auto-delete.
- Use \`claudia_cron_list\` to see active schedules, \`claudia_cron_delete\` to remove them when the work is done, and \`claudia_cron_pause\` to temporarily suspend/resume.
- Recurring schedules auto-expire after 3 days. Max 50 per task.
`;

            systemPrompt = systemPrompt
                ? `${systemPrompt}\n\n${orchestrationGuidance}`
                : orchestrationGuidance;
            logger.info('Injected Claudia MCP orchestration guidance into system prompt');
        }

        // Add custom system prompt if provided
        if (systemPrompt && systemPrompt.trim()) {
            claudeArgs.push('--system-prompt', systemPrompt.trim());
            logger.info(`Using custom system prompt`);
        }

        // Add MCP server configurations
        // IMPORTANT: Claude doesn't automatically load MCP servers from ~/.claude.json in non-interactive mode
        // We must explicitly pass --mcp-config to load MCP servers
        const mcpResult = this.buildMcpConfig(workspaceId, id);
        if (mcpResult) {
            const { mcpConfig, enabledMcpServers } = mcpResult;
            const mcpConfigJson = JSON.stringify({ mcpServers: mcpConfig }, null, 2);

            // Write to temp file for --mcp-config
            const mcpConfigFile = join(tmpdir(), `claudia-mcp-${id}.json`);
            atomicWriteFileSync(mcpConfigFile, mcpConfigJson);
            logger.info(`MCP config written to: ${mcpConfigFile}`);
            logger.debug(`MCP config contents: ${mcpConfigJson}`);
            claudeArgs.push('--mcp-config', mcpConfigFile);

            // Also write .mcp.json and .claude/settings.local.json to workspace for interactive mode
            // This is a workaround for Claude Code bug where --mcp-config doesn't work in interactive mode
            // See: https://github.com/anthropics/claude-code/issues/22404
            this.syncWorkspaceMcpConfigs([workspaceId]);

            logger.info(`Added ${enabledMcpServers.length} MCP server(s)`, { servers: enabledMcpServers.map(s => s.name) });
        } else {
            logger.warn('No enabled MCP servers found!');
        }

        // When skip-permissions is enabled, allow ALL tools so the narrow
        // allowlist doesn't reintroduce permission prompts. Otherwise, only
        // auto-approve MCP tools (non-MCP tools go through normal permission flow).
        if (skipPerms || bypassViaMode) {
            claudeArgs.push('--allowedTools', '*');
        } else {
            claudeArgs.push('--allowedTools', 'mcp__*');
        }

        // Add Claude Code CLI switches from settings
        if (this.configStore) {
            let switches = this.configStore.getClaudeCodeSwitches();
            if (modelOverride && modelOverride.trim()) {
                switches = { ...switches, defaultModel: modelOverride.trim() };
                logger.info('Per-task model override applied', { taskId: id, model: modelOverride.trim() });
            }
            const switchArgs = buildClaudeCodeSwitchArgs(switches);
            if (switchArgs.length > 0) {
                claudeArgs.push(...switchArgs);
                logger.info('Applied CLI switches', { switchArgs });
            }
        }

        // Keep this session off claude.ai (no transcript mirroring, no Remote
        // Control, no mobile push). Must land before the `--` terminator below,
        // or the CLI stops parsing flags and treats it as a positional.
        claudeArgs.push(...this.buildPrivacyArgs(claudeArgs));

        // Add -- to terminate argument parsing (workaround for Claude CLI bug with --mcp-config)
        // See: https://github.com/anthropics/claude-code/issues/22404
        claudeArgs.push('--');


        logger.info(`Creating task with Claude Code`, { taskId: id, workspaceId, cols: initialCols, rows: initialRows });
        logger.debug(`Command args`, { args: claudeArgs });

        // Get environment with API mode settings
        const taskEnv = this.getTaskEnvironment();
        logger.info('Task environment', {
            ANTHROPIC_BASE_URL: taskEnv['ANTHROPIC_BASE_URL'],
            HOME: taskEnv['HOME'],
            apiMode: this.configStore?.getApiMode()
        });

        const { command: claudeCmd1, prefixArgs: claudePrefix1 } = resolveClaudeSpawn();
        const ptyProcess = spawn(claudeCmd1, [...claudePrefix1, ...claudeArgs], {
            name: 'xterm-256color',
            cols: initialCols || 120, // Use provided cols or default 120 (increased from 80)
            rows: initialRows || 40,  // Use provided rows or default 40 (increased from 24)
            cwd: workspaceId,
            env: taskEnv,
            ...(USE_WINPTY ? { useConpty: false } : {}),
        });

        // Seed the live-dimension map so `task:viewers` can report the real PTY
        // size before anyone has resized it.
        this.taskDimensions.set(id, { cols: initialCols || 120, rows: initialRows || 40 });

        const now = new Date();
        const task: InternalTask = {
            id,
            prompt,
            workspaceId,
            process: ptyProcess,
            state: 'starting',  // Start in 'starting' state until Claude actually begins processing
            processStartedAt: now,
            outputHistory: [],
            lastActivity: now,
            lastUserActivity: now,
            createdAt: now,
            isActive: false,
            initialPromptSent: false,
            pendingPrompt: prompt,
            // Known up-front because we passed it via --session-id (no capture race).
            sessionId: preassignedSessionId,
            gitStateBefore: undefined, // Will be set asynchronously below
            systemPrompt: systemPrompt?.trim() || undefined,
            lastOutputLength: 0,  // Initialize for state polling
            totalOutputSize: 0,  // Incremental output size tracking
            savedBufferCount: 0,  // Incremental history saves
            hasStartedProcessing: false,  // Will be true once output changes after prompt sent
        };

        // Attach git state once resolved — this is non-blocking and happens after PTY is already running
        gitStatePromise.then(gitStateBefore => {
            if (gitStateBefore) {
                task.gitStateBefore = gitStateBefore;
                logger.info(`Git state attached to task`, { taskId: id, commit: gitStateBefore.commitBefore?.substring(0, 7) });
            }
        }).catch(err => {
            logger.warn('Git state promise rejected (post-spawn)', { taskId: id, error: err instanceof Error ? err.message : String(err) });
        });





        this.setupProcessHandlers(task);
        this.tasks.set(id, task);
        this.taskBackends.set(id, 'claude-code');
        // Seed a title from the prompt before announcing the task, so it never
        // reaches the sidebar nameless. Skipped for generic prompts ("checkout
        // head of main."), which get a second chance on the first real message.
        this.ensureFallbackTitle(id);
        // Register + persist the pre-assigned session id immediately (NOT debounced).
        // This is the critical state that must survive a Windows restart, where
        // TerminateProcess skips every exit handler and a debounced save is lost.
        this.sessionToTaskId.set(preassignedSessionId, id);
        this.saveTasks(false);
        this.scheduleSave();
        this.emit('taskCreated', this.toPublicTask(task));
        // Fallback only: with --session-id the id is already known, so the capture
        // handler (guarded on !task.sessionId) is a no-op unless the id goes stale.
        // Kept for resilience if a Claude build ever ignores --session-id.
        this.startSessionCapture(id, workspaceId);

        // Fallback: if the ready signal is never detected (e.g., Claude Code changed its
        // startup text, or PTY chunks split the signal in a way we can't reassemble),
        // send the prompt anyway after 15 seconds to prevent the task from hanging forever.
        this.startReadyFallbackTimer(task);

        return this.toPublicTask(task);
    }

    private setupProcessHandlers(task: InternalTask): void {
        console.log(`[TaskSpawner] setupProcessHandlers: Setting up onData for task ${task.id}, pid=${task.process.pid}`);

        task.process.onData((rawData: string) => {
            // Filter out auth conflict warning (appears when ANTHROPIC_API_KEY + claude.ai token coexist)
            const data = this.filterAuthConflictWarning(rawData);
            if (!data) return;

            if (process.env.DEBUG_PTY === 'true') { // Force verbose for debug
                console.log(`[TaskSpawner] PTY Output from ${task.id} (PID ${task.process.pid}): ${JSON.stringify(data.substring(0, 50))}`);
            }

            const buffer = Buffer.from(data, 'utf8');
            task.outputSequence = (task.outputSequence ?? task.totalOutputSize) + buffer.length;
            task.outputHistory.push(buffer);
            task.totalOutputSize += buffer.length;

            // Limit history to 2MB per task
            const MAX_HISTORY_SIZE = 2 * 1024 * 1024;
            while (task.totalOutputSize > MAX_HISTORY_SIZE && task.outputHistory.length > 0) {
                const removed = task.outputHistory.shift();
                if (removed) {
                    task.totalOutputSize -= removed.length;
                    if (task.savedBufferCount > 0) task.savedBufferCount--;
                }
            }

            task.lastActivity = new Date();
            const cleanData = this.stripAnsi(data);

            // Try to extract session ID
            if (!task.sessionId) {
                const sessionId = this.extractSessionId(cleanData);
                if (sessionId) {
                    console.log(`[TaskSpawner] Found session ID: ${sessionId}`);
                    task.sessionId = sessionId;
                }
            }

            // Send initial prompt when Claude is ready
            // Check BOTH the current chunk AND the accumulated output to handle
            // the race condition where the ready signal is split across PTY data chunks
            if (!task.initialPromptSent && task.pendingPrompt &&
                (this.isReadyForInitialInput(cleanData) || this.isReadyForInitialInput(this.getRecentOutput(task, 4096)))) {
                console.log(`[TaskSpawner] Claude ready, sending prompt (detected in ${this.isReadyForInitialInput(cleanData) ? 'current chunk' : 'accumulated output'})`);
                task.initialPromptSent = true;
                const prompt = task.pendingPrompt;
                task.pendingPrompt = null;
                task.promptSubmitAttempts = 0;

                // Clear fallback timer since we detected the ready signal normally
                if (task.readyFallbackTimer) {
                    clearTimeout(task.readyFallbackTimer);
                    task.readyFallbackTimer = undefined;
                }

                setTimeout(() => this.sendPromptWithRetry(task, prompt), 1200);
            }

            // Note: State detection is now handled by polling in checkTaskStates()

            // Stream output to active task — coalesced (see pendingOutputBuffer)
            // rather than emitted per raw PTY chunk, so a fast-streaming task
            // doesn't flood clients with dozens of tiny WS messages per second.
            if (task.isActive) {
                const existing = this.pendingOutputBuffer.get(task.id) || '';
                this.pendingOutputBuffer.set(task.id, existing + data);
                if (!this.pendingOutputTimer.has(task.id)) {
                    const timer = setTimeout(() => {
                        this.pendingOutputTimer.delete(task.id);
                        const buffered = this.pendingOutputBuffer.get(task.id);
                        this.pendingOutputBuffer.delete(task.id);
                        if (buffered) this.emit('taskOutput', task.id, buffered);
                    }, TaskSpawner.OUTPUT_COALESCE_MS);
                    this.pendingOutputTimer.set(task.id, timer);
                }
                // Reset the flag when task becomes active again
                task.inactiveOutputLogged = false;
            } else {
                // Only log once per inactive period to avoid log spam
                if (!task.inactiveOutputLogged) {
                    console.log(`[TaskSpawner] Output received for ${task.id} but isActive=false, dropping output (subsequent drops will be silent)`);
                    task.inactiveOutputLogged = true;
                }
            }
        });

        task.process.onExit(({ exitCode }) => {
            console.log(`[TaskSpawner] Task ${task.id} exited with code ${exitCode}`);

            // Clean up ready fallback timer to prevent writing to dead PTY
            if (task.readyFallbackTimer) {
                clearTimeout(task.readyFallbackTimer);
                task.readyFallbackTimer = undefined;
            }

            // Clean up session capture interval to prevent memory leak
            this.clearSessionCapture(task.id);

            // Clean up MCP temp config files to prevent disk space leak
            this.cleanupMcpTempFiles(task.id);

            // Only emit events if task still exists in map (not being destroyed)
            if (!this.tasks.has(task.id)) {
                console.log(`[TaskSpawner] Task ${task.id} already removed, skipping state change`);
                return;
            }
            task.state = 'exited';

            // Exit bypasses transitionTaskState — notify the parent here. Not
            // gated on hasStartedProcessing: startup deaths must notify too.
            if (task.parentTaskId) {
                this.queueParentNotification(task, 'exited');
            }

            // Capture token usage before saving so the persisted record has costs.
            // Run async but schedule save only after it resolves.
            this.captureTokenUsage(task.id)
                .catch(err => {
                    logger.error('Unhandled error in captureTokenUsage (onExit)', { taskId: task.id, error: err instanceof Error ? err.message : String(err) });
                })
                .finally(() => {
                    this.scheduleSave();
                });
            this.emit('taskStateChanged', this.toPublicTask(task));
            this.emit('taskExit', task.id, exitCode);
        });
    }

    private toPublicTask(task: InternalTask): Task {
        // Get the backend type for this task (defaults to current backend if not tracked)
        const backendType = this.taskBackends.get(task.id) || this.backendType;

        return {
            id: task.id,
            prompt: task.prompt,
            state: task.state,
            workspaceId: task.workspaceId,
            lastActivity: task.lastActivity,
            createdAt: task.createdAt,
            processStartedAt: task.processStartedAt,
            gitState: task.gitState,
            waitingInputType: task.waitingInputType,
            systemPrompt: task.systemPrompt,
            sessionId: task.sessionId || undefined,
            backendType,
            displayName: task.displayName,
            displayNameEditedByUser: task.displayNameEditedByUser,
            order: task.order,
            tokenUsage: task.tokenUsage,
            sessionWorktreeBranch: task.sessionWorktreeBranch,
            sessionWorktreePrInfo: task.sessionWorktreePrInfo,
            parentTaskId: task.parentTaskId,
            taskNumber: task.taskNumber,
            workStatus: task.workStatus,
        };
    }

    /**
     * Record whether this task's code changes are landed or still outstanding.
     * Recomputed by the PR refresh pass, so it is deliberately NOT persisted —
     * a stale "safe to clean up" badge is worse than no badge after a restart.
     */
    setWorkStatus(taskId: string, workStatus: import('@claudia/shared').TaskWorkStatus | null): boolean {
        const task = this.tasks.get(taskId);
        if (!task) return false;
        // Compare the VERDICT, not the whole record: checkedAt is stamped fresh
        // on every poll, so a straight deep-equal never matched and every task
        // with a worktree emitted a state change (and a client broadcast, and a
        // PR refresh) every 45s whether or not anything had moved.
        const verdict = (s?: import('@claudia/shared').TaskWorkStatus | null) => s
            ? `${s.branch}|${s.dirtyFiles}|${s.outstandingCommits}|${s.landedCommits}|${s.baseRef}`
            : '';
        if (verdict(task.workStatus) === verdict(workStatus)) {
            // Keep the freshest timestamp even when the verdict is unchanged, so
            // "when was this last checked" stays honest without a broadcast.
            if (task.workStatus && workStatus) task.workStatus.checkedAt = workStatus.checkedAt;
            return false;
        }
        task.workStatus = workStatus;
        this.emit('taskStateChanged', this.toPublicTask(task));
        return true;
    }

    /** Annotate a task with the worktree branch its session moved onto. */
    setSessionWorktree(taskId: string, branch: string | undefined, prInfo?: import('@claudia/shared').WorkspacePrInfo | null): boolean {
        const task = this.tasks.get(taskId);
        if (!task) return false;
        // Evaluated on every poll, not only on change: re-arming after a green
        // run has to happen even when nothing else about the PR moved.
        this.notePrCiState(taskId, branch, prInfo);
        if (task.sessionWorktreeBranch === branch &&
            JSON.stringify(task.sessionWorktreePrInfo) === JSON.stringify(prInfo)) {
            return false;
        }
        task.sessionWorktreeBranch = branch;
        task.sessionWorktreePrInfo = prInfo;
        this.emit('taskStateChanged', this.toPublicTask(task));
        return true;
    }

    /**
     * Watch a task's PR and, the moment its CI goes red, tell the task to fix
     * it — without waiting for the user to notice and ask.
     *
     * The agent that opened the PR is the one holding all the context about
     * why the branch looks the way it does, so a failing run is work it should
     * pick up on its own. The notice rides the same queue as child-completion
     * notices, which only delivers to a live, idle task and re-tries on its
     * next idle otherwise — so this never types into a running session.
     *
     * One notice per failing run — and the alert only re-arms once the PR
     * actually goes green. It deliberately does NOT re-arm on 'running': that
     * used to also count as "resolved," so a PR stuck in failed -> running ->
     * failed -> running (retries or fresh pushes that never actually fix it)
     * fired a brand new alert on every single cycle. Nothing was ever fixed
     * in that loop, so nothing about it should look new to the task.
     *
     * @returns false when the task is not live (disconnected tasks never reach
     * this map, so nothing could be delivered to it). Callers picking one owner
     * out of a workspace use that to move on to the next candidate instead of
     * dropping the alert on a task that will never receive it.
     */
    notePrCiState(taskId: string, branch: string | undefined, prInfo?: import('@claudia/shared').WorkspacePrInfo | null): boolean {
        const task = this.tasks.get(taskId);
        if (!task) return false;

        // A null lookup is "unknown", not "no PR": `gh` rate limits, drops
        // offline and times out, and clearing the armed state on those blips
        // would re-alert the same red run on the next successful poll.
        if (!prInfo) return true;
        // A PR nobody can act on any more: forget the armed state.
        if (prInfo.state === 'merged' || prInfo.state === 'closed') {
            this.ciAlertsSent.delete(taskId);
            return true;
        }
        if (prInfo.ci !== 'failed') {
            // Only a real green run means the problem is actually resolved.
            // 'running' is deliberately NOT treated as resolved here — a PR
            // stuck cycling failed -> running -> failed without ever going
            // green must not get a fresh alert every cycle (see doc comment).
            if (prInfo.ci === 'passed') this.ciAlertsSent.delete(taskId);
            return true;
        }

        const alertKey = `ci-pr-${prInfo.number}`;
        if (this.ciAlertsSent.get(taskId) === alertKey) return true;
        this.ciAlertsSent.set(taskId, alertKey);

        const branchNote = branch ? ` on branch \`${branch}\`` : '';
        const text = `[CLAUDIA CI ALERT: CI is FAILING on your PR #${prInfo.number}${branchNote} (${prInfo.url}). Fix it now — do not wait to be asked. Run \`gh pr checks ${prInfo.number}\` to see which checks are red and \`gh run view --log-failed\` for the failing job's log, fix the cause on this branch, then commit and push. If the failure is genuinely unrelated to your changes (a flake or a broken main), say so explicitly and stop rather than pushing a workaround.]`;

        const queue = this.pendingParentNotifications.get(taskId) ?? [];
        // Same slot every time, so a task that stays busy through several polls
        // gets one alert on its next idle rather than a stack of them.
        const withoutCi = queue.filter(n => n.childId !== alertKey);
        withoutCi.push({ childId: alertKey, text });
        if (withoutCi.length > 10) withoutCi.splice(0, withoutCi.length - 10);
        this.pendingParentNotifications.set(taskId, withoutCi);
        console.log(`[TaskSpawner] Queued CI failure alert for ${taskId} (PR #${prInfo.number})`);
        this.flushParentNotifications(taskId);
        return true;
    }

    async captureGitStateAfterTask(taskId: string): Promise<void> {
        const task = this.tasks.get(taskId);
        if (!task || !task.gitStateBefore) return;

        try {
            const gitState = await captureGitStateAfter(task.workspaceId, task.gitStateBefore);
            task.gitState = gitState;
            this.scheduleSave();
            console.log(`[TaskSpawner] Git state after task: ${gitState.filesModified.length} files modified`);
            this.emit('taskStateChanged', this.toPublicTask(task));
        } catch (error) {
            console.error(`[TaskSpawner] Failed to capture git state:`, error);
        }
    }

    private async captureTokenUsage(taskId: string): Promise<void> {
        if (!this.configStore?.getTokenTrackingEnabled()) return;
        const task = this.tasks.get(taskId);
        if (!task?.sessionId) return;

        try {
            const pricingMap = this.configStore?.getTokenPricing();
            const usage = await getTaskTokenUsage(task.workspaceId, task.sessionId, pricingMap);
            if (!usage || this.tasks.get(taskId) !== task) return;

            task.tokenUsage = usage;
            this.emit('taskTokenUsage', taskId, usage);
            this.scheduleSave();
        } catch (err) {
            logger.error('Failed to capture token usage', {
                taskId,
                error: err instanceof Error ? err.message : String(err)
            });
        }
    }

    async revertTask(taskId: string, cleanUntracked: boolean = false): Promise<{ success: boolean; error?: string; filesReverted: string[] }> {
        const task = this.tasks.get(taskId);
        const persisted = this.disconnectedTasks.get(taskId);

        const gitState = task?.gitState || persisted?.gitState;
        const workspaceId = task?.workspaceId || persisted?.workspaceId;

        if (!gitState) {
            return { success: false, error: 'No git state available', filesReverted: [] };
        }
        if (!workspaceId) {
            return { success: false, error: 'Cannot find workspace', filesReverted: [] };
        }
        if (!gitState.canRevert) {
            return { success: false, error: 'Cannot revert: uncommitted changes existed before task', filesReverted: [] };
        }

        console.log(`[TaskSpawner] Reverting task ${taskId}`);
        const result = await revertTaskChanges(workspaceId, gitState, cleanUntracked);

        if (result.success) {
            gitState.revertedAt = new Date().toISOString();
            gitState.canRevert = false;

            if (task) task.gitState = gitState;
            if (persisted) persisted.gitState = gitState;

            this.scheduleSave();
            if (task) this.emit('taskStateChanged', this.toPublicTask(task));
        }

        return result;
    }

    getTask(taskId: string): InternalTask | undefined {
        return this.tasks.get(taskId);
    }

    /**
     * Get all active (live) internal tasks across all workspaces.
     */
    getAllActiveTasks(): InternalTask[] {
        return Array.from(this.tasks.values());
    }

    /**
     * Get all active (live) internal tasks for a given workspace.
     */
    getActiveTasksForWorkspace(workspaceId: string): InternalTask[] {
        const results: InternalTask[] = [];
        for (const task of this.tasks.values()) {
            if (task.workspaceId === workspaceId) {
                results.push(task);
            }
        }
        return results;
    }

    /**
     * Rename a task by setting its displayName
     * Works for both active and disconnected tasks
     * @param source - 'user' if renamed by user in UI (locks title from agent edits), 'agent' if
     *                 renamed by MCP agent, 'auto' if derived server-side by ensureFallbackTitle
     */
    renameTask(taskId: string, displayName: string, source: 'user' | 'agent' | 'auto' = 'user'): boolean {
        const trimmed = decodeHtmlEntities(displayName.trim());

        // Try active tasks first
        const task = this.tasks.get(taskId);
        if (task) {
            // If user edited, block agent/auto renames
            if (source !== 'user' && task.displayNameEditedByUser) {
                console.log(`[TaskSpawner] ${source} rename blocked for task ${taskId} — title was edited by user`);
                return false;
            }
            task.displayName = trimmed || undefined; // Clear if empty
            // Track whether user explicitly edited the name
            if (source === 'user') {
                task.displayNameEditedByUser = trimmed ? true : false; // Clearing resets the flag
            }
            this.scheduleSave();
            console.log(`[TaskSpawner] Renamed task ${taskId} to "${trimmed}" (source: ${source})`);
            this.emit('taskStateChanged', this.toPublicTask(task));
            return true;
        }

        // Try disconnected tasks
        const persisted = this.disconnectedTasks.get(taskId);
        if (persisted) {
            if (source !== 'user' && persisted.displayNameEditedByUser) {
                console.log(`[TaskSpawner] ${source} rename blocked for disconnected task ${taskId} — title was edited by user`);
                return false;
            }
            persisted.displayName = trimmed || undefined;
            if (source === 'user') {
                persisted.displayNameEditedByUser = trimmed ? true : false;
            }
            this.scheduleSave();
            console.log(`[TaskSpawner] Renamed disconnected task ${taskId} to "${trimmed}" (source: ${source})`);
            return true;
        }

        // Try archived tasks
        const archived = this.archivedTasks.get(taskId);
        if (archived) {
            if (source !== 'user' && archived.displayNameEditedByUser) {
                console.log(`[TaskSpawner] ${source} rename blocked for archived task ${taskId} — title was edited by user`);
                return false;
            }
            archived.displayName = trimmed || undefined;
            if (source === 'user') {
                archived.displayNameEditedByUser = trimmed ? true : false;
            }
            this.scheduleSave();
            console.log(`[TaskSpawner] Renamed archived task ${taskId} to "${trimmed}" (source: ${source})`);
            return true;
        }

        console.log(`[TaskSpawner] Cannot rename: task ${taskId} not found`);
        return false;
    }

    /**
     * Safety net for task titles. Titling is otherwise entirely dependent on the
     * agent calling `claudia_rename_task` on itself, which silently does nothing if
     * the Claudia MCP server isn't wired into that session — leaving the task
     * showing its raw first prompt forever.
     *
     * Never overwrites an existing title, so an agent rename always wins.
     *
     * @param candidate - a later user message; falls back to the task's initial prompt
     */
    ensureFallbackTitle(taskId: string, candidate?: string): void {
        const task = this.tasks.get(taskId);
        const persisted = task ? undefined : this.disconnectedTasks.get(taskId);
        const current = task ?? persisted;
        if (!current) return;
        if (current.displayName || current.displayNameEditedByUser) return;

        const source = (candidate ?? current.prompt ?? '').trim();
        if (!source) return;
        if (isGenericTitleCandidate(source)) {
            logger.debug('Skipping generic fallback-title candidate', { taskId, sample: source.slice(0, 40) });
            return;
        }

        const title = deriveTaskTitle(source);
        if (!title) return;

        if (this.renameTask(taskId, title, 'auto')) {
            logger.info('Applied fallback task title', { taskId, title, fromPrompt: candidate === undefined });
        }
    }

    /**
     * Search archived tasks. Metadata (title, prompt, workspace) is always searched;
     * `deep` additionally scans each task's archived terminal history, which is stored
     * base64-encoded on disk and therefore invisible to a plain grep.
     *
     * Deep search is the only way to find a task that was never titled and whose
     * opening prompt was generic — exactly the case that makes a task unrecoverable.
     */
    searchArchivedTasks(
        query: string,
        opts?: { deep?: boolean; limit?: number }
    ): ArchivedTaskSearchMatch[] {
        const needle = query.trim().toLowerCase();
        if (!needle) return [];
        const deep = opts?.deep ?? false;
        const limit = opts?.limit ?? 50;

        // Cap per-file work so a deep search over hundreds of MB stays interactive.
        const MAX_B64_BYTES = 4_000_000;
        const results: ArchivedTaskSearchMatch[] = [];
        let deepScanned = 0;
        const startedAt = Date.now();

        for (const archived of this.archivedTasks.values()) {
            if (results.length >= limit) break;

            const matchedIn: string[] = [];
            if (archived.displayName?.toLowerCase().includes(needle)) matchedIn.push('displayName');
            if (archived.prompt?.toLowerCase().includes(needle)) matchedIn.push('prompt');
            if (archived.workspaceId?.toLowerCase().includes(needle)) matchedIn.push('workspace');

            let snippet: string | undefined;
            if (deep && matchedIn.length === 0) {
                const hit = this.searchArchivedHistory(archived.id, needle, MAX_B64_BYTES);
                deepScanned++;
                if (hit) {
                    matchedIn.push('history');
                    snippet = hit;
                }
            }

            if (matchedIn.length > 0) {
                results.push({
                    id: archived.id,
                    prompt: archived.prompt,
                    displayName: archived.displayName,
                    workspaceId: archived.workspaceId,
                    createdAt: archived.createdAt,
                    lastActivity: archived.lastActivity,
                    sessionId: archived.sessionId,
                    matchedIn,
                    snippet,
                });
            }
        }

        results.sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity)));
        logger.info('Archived task search complete', {
            query: needle, deep, deepScanned, matches: results.length, ms: Date.now() - startedAt,
        });
        return results;
    }

    /**
     * Look for `needle` inside one archived history file, returning a short snippet
     * around the first hit. Handles both the base64 form written by archiveTask and
     * any plain-text file, and tolerates a missing or unreadable file.
     */
    private searchArchivedHistory(taskId: string, needle: string, maxB64Bytes: number): string | undefined {
        const path = this.getArchivedHistoryPath(taskId);
        if (!existsSync(path)) return undefined;
        try {
            let raw = readFileSync(path, 'utf-8');
            if (raw.length > maxB64Bytes) {
                // Keep the tail (most recent output); align to 4 so base64 still decodes.
                raw = raw.slice(raw.length - maxB64Bytes - (raw.length - maxB64Bytes) % 4);
            }

            return searchHistoryBlob(raw, needle);
        } catch (e) {
            logger.debug('Deep search could not read archived history', {
                taskId, error: e instanceof Error ? e.message : String(e),
            });
        }
        return undefined;
    }

    /**
     * Reorder tasks within a workspace by updating their order values.
     * Takes a map of taskId -> order value.
     */
    reorderTasks(taskOrders: { taskId: string; order: number }[]): boolean {
        let changed = false;
        for (const { taskId, order } of taskOrders) {
            // Try active tasks
            const task = this.tasks.get(taskId);
            if (task) {
                task.order = order;
                changed = true;
                continue;
            }
            // Try disconnected tasks
            const persisted = this.disconnectedTasks.get(taskId);
            if (persisted) {
                persisted.order = order;
                changed = true;
            }
        }
        if (changed) {
            this.scheduleSave();
            console.log(`[TaskSpawner] Reordered ${taskOrders.length} tasks`);
        }
        return changed;
    }

    getDisconnectedTask(taskId: string): { id: string; workspaceId: string; sessionId: string | null; prompt: string; backendType?: BackendType } | undefined {
        const persisted = this.disconnectedTasks.get(taskId);
        if (persisted) {
            return {
                id: persisted.id,
                workspaceId: persisted.workspaceId,
                sessionId: persisted.sessionId,
                prompt: persisted.prompt,
                backendType: persisted.backendType
            };
        }
        return undefined;
    }

    /**
     * Get the learning IDs that were injected into a task
     */
    getTaskLearnings(taskId: string): string[] {
        return this.taskLearnings.get(taskId) || [];
    }

    /**
     * Update utility scores for learnings used in a task based on outcome
     */
    updateTaskLearningsUtility(taskId: string, success: boolean): void {
        const learningIds = this.taskLearnings.get(taskId);
        if (!learningIds || !this.learningsStore) return;

        for (const id of learningIds) {
            this.learningsStore.updateUtility(id, success);
        }

        logger.info('Updated learning utilities', { taskId, success, count: learningIds.length });
    }

    /**
     * Mirror `visibleTaskIds` membership onto every task's `isActive` flag.
     *
     * `isActive` is read on the PTY output hot path and is serialized to
     * clients, so rather than rewrite every consumer it is kept as a cached
     * view of the set. The set is the single source of truth; this is its only
     * writer.
     */
    private syncIsActiveFlag(): void {
        for (const task of this.tasks.values()) {
            const visible = this.visibleTaskIds.has(task.id);
            if (task.isActive !== visible) {
                task.isActive = visible;
                // Allow the "dropping output" notice to fire once more after a flip.
                if (!visible) task.inactiveOutputLogged = false;
                // An OpenCode task keeps its own isActive inside the backend
                // adapter, which gates its output. Tell it when the task leaves
                // the visible set (a pane closed, a setVisible prune, a client
                // disconnect); becoming visible is handled by setTaskActive(),
                // which is also where history is replayed.
                if (!visible && this.taskBackends.get(task.id) === 'opencode' && this.backend) {
                    this.backend.setTaskActive(task.id, false);
                }
            }
        }
    }

    /**
     * Rebuild the effective visible set as the union of every client's
     * declaration. Each client's Set preserves insertion order, so the result
     * is deterministic and reflects per-client recency.
     */
    private recomputeVisible(): void {
        const order: string[] = [];
        for (const set of this.clientVisible.values()) {
            for (const id of set) if (!order.includes(id)) order.push(id);
        }
        this.visibleOrder = order;
        this.visibleTaskIds = new Set(order);
        this.syncIsActiveFlag();
    }

    private clientSet(clientId: string): Set<string> {
        let set = this.clientVisible.get(clientId);
        if (!set) { set = new Set(); this.clientVisible.set(clientId, set); }
        return set;
    }

    /**
     * Add one task to a client's visible set, evicting that client's
     * least-recently-shown task if it is already at the cap. Delete-then-add
     * refreshes position, since a Set keeps insertion order.
     */
    private addForClient(clientId: string, taskId: string): void {
        const set = this.clientSet(clientId);
        set.delete(taskId);
        set.add(taskId);
        while (set.size > MAX_VISIBLE_TASKS) {
            const oldest = set.values().next().value as string;
            set.delete(oldest);
            console.log(`[TaskSpawner] Client ${clientId} over cap ${MAX_VISIBLE_TASKS} - evicting ${oldest}`);
        }
    }

    /** Drop a disconnected client's declaration so its panes stop streaming. */
    releaseClient(clientId: string): void {
        if (this.clientVisible.delete(clientId)) {
            this.recomputeVisible();
            console.log(`[TaskSpawner] Released visible set for client ${clientId}`);
        }
    }

    private removeVisibleTask(taskId: string): void {
        for (const set of this.clientVisible.values()) set.delete(taskId);
        this.recomputeVisible();
    }

    /** Ids currently streaming output, oldest-shown first. Exposed for tests/introspection. */
    getVisibleTaskIds(): string[] {
        return [...this.visibleOrder];
    }

    /**
     * Authoritative replacement of the visible set - one entry per split-screen
     * pane. The client sends this on every layout change and after a reconnect,
     * so anything absent from `taskIds` is pruned: a pane closed while the
     * socket was down would otherwise stream and retain scrollback forever.
     *
     * Purely a streaming/retention concern - history replay stays with
     * `setTaskActive`, which each TerminalView triggers via `task:select` when
     * it mounts. Keeping the two apart means a divider drag or a re-render that
     * resends the same set never re-replays scrollback into a live terminal.
     *
     * Returns the ids actually visible after the cap is applied.
     */
    setVisibleTasks(clientId: string, taskIds: string[]): string[] {
        const deduped = Array.from(new Set(
            (Array.isArray(taskIds) ? taskIds : []).filter(id => typeof id === 'string' && id.length > 0)
        ));
        // Keep the positions of ids this client already showed and append only the
        // genuinely new ones. A client that re-sends the same set in a different
        // order (a re-render, a divider drag) then changes nothing about which
        // task would be evicted first.
        const prev = this.clientVisible.get(clientId);
        const ordered = prev
            ? [...[...prev].filter(id => deduped.includes(id)), ...deduped.filter(id => !prev.has(id))]
            : deduped;
        // Cap the declaration itself, so the stored set can never disagree with
        // what is actually being streamed.
        this.clientVisible.set(clientId, new Set(ordered.slice(0, MAX_VISIBLE_TASKS)));
        this.recomputeVisible();

        console.log(`[TaskSpawner] setVisibleTasks(${clientId}): requested=[${deduped.join(', ')}] accepted=[${[...this.clientVisible.get(clientId)!].join(', ')}] union=[${this.visibleOrder.join(', ')}]`);
        // Return THIS client's accepted set, not the union. The union includes other
        // clients' tasks, which would be nonsense to echo back as "what you are
        // showing" — and a client needs to be able to spot that the cap dropped one
        // of its own panes by diffing what it asked for against what came back.
        return [...this.clientVisible.get(clientId)!];
    }

    setTaskActive(taskId: string, active: boolean, clientId = '__server__'): void {
        // Membership in the visible set - NOT an exclusive switch. Split screen
        // shows several tasks at once, so selecting one must not silence the rest.
        // Scoped to the calling client so one client's selection cannot evict
        // another's panes; the effective set is the union.
        if (active) {
            this.addForClient(clientId, taskId);
            this.recomputeVisible();
        } else {
            // Scoped to the caller: one client closing a pane must not silence
            // another client's pane showing the same task.
            this.clientSet(clientId).delete(taskId);
            this.recomputeVisible();
        }

        if (active) {
            // Free decoded scrollback for tasks that are no longer on screen.
            // Delayed 30s so rapid switching doesn't discard history the user is
            // about to switch back to.
            setTimeout(() => {
                for (const task of this.tasks.values()) {
                    const timeSinceLastActivity = Date.now() - task.lastActivity.getTime();
                    const isRecentlyActive = timeSinceLastActivity < 60000; // 60 seconds

                    // The guard is visible-set membership, not `task.id !== taskId`:
                    // with split screen every pane's task is on screen and each one
                    // still needs its history retained.
                    if (!this.visibleTaskIds.has(task.id) && !isRecentlyActive && task.previousHistory) {
                        task.previousHistory = undefined;
                        // Also clear lazyHistoryBase64 if it exists (legacy)
                        task.lazyHistoryBase64 = undefined;
                        console.log(`[TaskSpawner] Freed memory for hidden task ${task.id} (last active ${Math.round(timeSinceLastActivity / 1000)}s ago)`);
                    }
                }
            }, 30000); // 30 second delay - long enough for active task switching
        }

        logger.debug(`setTaskActive called: taskId=${taskId}, active=${active}, inTasks=${this.tasks.has(taskId)}, inDisconnected=${this.disconnectedTasks.has(taskId)}`);
        if (active && this.disconnectedTasks.has(taskId)) {
            // Don't auto-reconnect on click - just show the stored history.
            // The task will be reconnected when the user actually sends input (via writeToTask).
            console.log(`[TaskSpawner] Showing history for disconnected task ${taskId} (no auto-reconnect)`);
            void this.loadDisconnectedTaskHistoryAsync(taskId);
            return;
        }

        const task = this.tasks.get(taskId);
        logger.debug(`setTaskActive: taskId=${taskId}, active=${active}, taskFound=${!!task}, currentIsActive=${task?.isActive}, ptyPid=${task?.process?.pid}`);
        if (task) {
            // Derive from the set rather than trusting `active`: the LRU cap may
            // have evicted this very task, in which case it is NOT visible and
            // must not be flagged as such.
            task.isActive = this.visibleTaskIds.has(taskId);
            logger.debug(`Set task.isActive to ${task.isActive} for ${taskId} (requested=${active})`);

            if (active) {
                // Notify backend if using OpenCode
                const taskBackend = this.taskBackends.get(taskId);
                if (taskBackend === 'opencode' && this.backend) {
                    this.backend.setTaskActive(taskId, true);
                }

                // Send combined history (PTY output) first, then enhance with JSONL if needed
                void this.sendTaskHistory(task);
            } else {
                // Notify backend if using OpenCode
                const taskBackend = this.taskBackends.get(taskId);
                if (taskBackend === 'opencode' && this.backend) {
                    this.backend.setTaskActive(taskId, false);
                }
            }
        } else if (active) {
            // Task not found in active or disconnected maps - still notify frontend
            // so it can clear the loading spinner (prevents blank screen)
            console.warn(`[TaskSpawner] Task ${taskId} not found in tasks or disconnectedTasks, sending empty restore`);
            this.emit('taskRestore', taskId, '');
        }
    }

    /**
     * Send task history to the client.
     * Always emits taskRestore (even with empty string) so the frontend
     * knows history loading is complete and can clear the loading spinner.
     */
    private async sendTaskHistory(task: InternalTask): Promise<void> {
        let history = await this.getCombinedHistory(task);
        // Append the resume separator for display (it's not in outputHistory / not saved to disk)
        if (task.resumeSeparator) {
            history = (history || '') + task.resumeSeparator;
        }
        this.emit('taskRestore', task.id, history || '');
    }

    /**
     * Get combined history: previous session output + current session output
     * This ensures historical terminal output is shown before live output
     * 
     * NOTE: We limit the history sent to prevent memory exhaustion on tasks
     * with very large histories (some can be 10+ MB).
     * 
     * This also handles lazy loading - history may be stored as base64 and
     * decoded only when the task is actually selected.
     */
    private async getCombinedHistory(task: InternalTask): Promise<string | null> {
        // Limit history sent to frontend. Smaller = faster xterm rendering.
        // 512KB is ~128 full terminal screens, well beyond what's visually useful.
        const MAX_HISTORY_TO_SEND = 2 * 1024 * 1024; // 2MB max

        // Handle lazy loading from file
        if (!task.previousHistory && !task.lazyHistoryBase64) {
            const historyPath = this.getTaskHistoryPath(task.id);
            if (existsSync(historyPath)) {
                try {
                    const stat = await statAsync(historyPath);
                    const fileSize = stat.size;

                    // Check file format (Base64 vs Raw Text) by reading a small sample
                    const checkHandle = await openAsync(historyPath, 'r');
                    const checkBuf = Buffer.alloc(Math.min(100, fileSize));
                    let bytesReadCheck: number;
                    try {
                        ({ bytesRead: bytesReadCheck } = await checkHandle.read(checkBuf, 0, checkBuf.length, 0));
                    } finally {
                        await checkHandle.close();
                    }

                    const sample = checkBuf.subarray(0, bytesReadCheck).toString('utf8');
                    // Heuristic: Raw terminal output contains ESC or spaces.
                    // Base64 does not contain spaces (usually) and definitely no ESC.
                    const isRawText = sample.includes('\x1b') || sample.includes(' ') || sample.includes('[') || sample.includes(']');

                    let base64Content: string;
                    // Base64 encoding inflates size by ~33%, so calculate raw max size
                    const maxBase64Size = Math.floor(MAX_HISTORY_TO_SEND * 1.33);

                    if (isRawText) {
                        // Raw text file - read strictly the last portion as utf8
                        if (fileSize > MAX_HISTORY_TO_SEND) {
                            const handle = await openAsync(historyPath, 'r');
                            const buffer = Buffer.alloc(MAX_HISTORY_TO_SEND);
                            const offset = fileSize - MAX_HISTORY_TO_SEND;
                            try {
                                await handle.read(buffer, 0, MAX_HISTORY_TO_SEND, offset);
                            } finally {
                                await handle.close();
                            }
                            // Since it's raw text, we treat it as the decoded content directly
                            // But we need to pretend it was base64 for the logic below, OR change logic below.
                            // Changing logic below is better.
                            // Actually, let's just encode it to base64 here so the rest of the function works as is
                            base64Content = buffer.toString('base64');
                            console.log(`[TaskSpawner] Loaded tail of RAW history: ${fileSize} bytes -> ${MAX_HISTORY_TO_SEND} bytes`);
                        } else {
                            const rawContent = await readFileAsync(historyPath, 'utf8');
                            base64Content = Buffer.from(rawContent, 'utf8').toString('base64');
                            console.log(`[TaskSpawner] Loaded complete RAW history: ${fileSize} bytes`);
                        }
                    } else {
                        // Base64 file (standard path)
                        // If file is larger than MAX_HISTORY_TO_SEND, only read the tail

                        if (fileSize > maxBase64Size) {
                            // Only read the last portion of the file
                            const handle = await openAsync(historyPath, 'r');
                            const buffer = Buffer.alloc(maxBase64Size);
                            const offset = fileSize - maxBase64Size;
                            try {
                                await handle.read(buffer, 0, maxBase64Size, offset);
                            } finally {
                                await handle.close();
                            }
                            base64Content = buffer.toString('utf-8');
                            console.log(`[TaskSpawner] Loaded tail of Base64 history from file for ${task.id}: ${fileSize} bytes (file) -> ${maxBase64Size} bytes (loaded)`);
                        } else {
                            // File is small enough, read it all
                            base64Content = await readFileAsync(historyPath, 'utf-8');
                            console.log(`[TaskSpawner] Loaded complete Base64 history from file for ${task.id}: ${fileSize} bytes`);
                        }
                    }

                    // Decode base64 to buffer
                    const decoded = Buffer.from(base64Content, 'base64');

                    // Add truncation message if we only loaded partial history
                    if (fileSize > maxBase64Size) {
                        const truncationMessage = Buffer.from('\r\n\x1b[90m─── [History truncated - showing last 512KB] ───\x1b[0m\r\n');
                        task.previousHistory = Buffer.concat([truncationMessage, decoded]);
                    } else {
                        task.previousHistory = decoded;
                    }
                } catch (e) {
                    console.error(`[TaskSpawner] Failed to load history file for ${task.id}:`, e);
                }
            }
        }

        // Handle lazy loading: decode base64 history on first access
        if (task.lazyHistoryBase64 && !task.previousHistory) {
            try {
                const fullHistory = Buffer.from(task.lazyHistoryBase64, 'base64');
                if (fullHistory.length > MAX_HISTORY_TO_SEND) {
                    // Only keep the last 2MB
                    const truncationMessage = Buffer.from('\r\n\x1b[90m─── [History truncated - showing last 512KB] ───\x1b[0m\r\n');
                    task.previousHistory = Buffer.concat([
                        truncationMessage,
                        fullHistory.slice(fullHistory.length - MAX_HISTORY_TO_SEND)
                    ]);
                    console.log(`[TaskSpawner] Lazy loaded and truncated history from ${fullHistory.length} to ${task.previousHistory.length} bytes`);
                } else {
                    task.previousHistory = fullHistory;
                    console.log(`[TaskSpawner] Lazy loaded ${task.previousHistory.length} bytes of history`);
                }
                // Clear the base64 string to free memory
                task.lazyHistoryBase64 = undefined;

            } catch (e) {
                console.error(`[TaskSpawner] Failed to lazy load history:`, e);
                task.lazyHistoryBase64 = undefined;
            }
        }

        const parts: Buffer[] = [];
        let totalSize = 0;

        // Add current session output first (we want to keep recent output)
        for (let i = task.outputHistory.length - 1; i >= 0 && totalSize < MAX_HISTORY_TO_SEND; i--) {
            parts.unshift(task.outputHistory[i]);
            totalSize += task.outputHistory[i].length;
        }

        // Only include previousHistory as a FALLBACK when the current session
        // has no output. For reconnected tasks the new Claude Code process
        // redraws the entire TUI from scratch (via --resume), so stale TUI
        // frames from the old session would just create visual artifacts.
        if (totalSize === 0 && task.previousHistory && task.previousHistory.length > 0) {
            if (task.previousHistory.length <= MAX_HISTORY_TO_SEND) {
                parts.push(task.previousHistory);
            } else {
                const truncationMessage = Buffer.from('\r\n\x1b[90m─── [History truncated - showing last 512KB] ───\x1b[0m\r\n');
                parts.push(truncationMessage);
                parts.push(task.previousHistory.slice(task.previousHistory.length - MAX_HISTORY_TO_SEND));
            }
        }

        if (parts.length === 0) return null;

        return Buffer.concat(parts).toString('utf8');
    }

    /**
     * Render JSONL conversation history as terminal-like output
     * This provides accurate history from Claude's perspective, including plan approvals
     */
    /**
     * Convert basic markdown formatting to ANSI terminal escape codes.
     * Handles bold, italic, inline code, code blocks, and headings.
     */
    private markdownToAnsi(text: string): string {
        // Remove code blocks entirely (they don't render well in this context)
        let result = text.replace(/```[\s\S]*?```/g, (match) => {
            const lines = match.split('\n');
            // Strip the opening/closing ``` lines, dim the content
            const codeLines = lines.slice(1, -1);
            return codeLines.map(l => `\x1b[90m  ${l}\x1b[0m`).join('\n');
        });

        // Bold: **text** or __text__
        result = result.replace(/\*\*(.+?)\*\*/g, '\x1b[1m$1\x1b[22m');
        result = result.replace(/__(.+?)__/g, '\x1b[1m$1\x1b[22m');

        // Italic: *text* or _text_ (but not inside words for underscore)
        result = result.replace(/(?<!\w)\*([^*\n]+?)\*(?!\w)/g, '\x1b[3m$1\x1b[23m');
        result = result.replace(/(?<!\w)_([^_\n]+?)_(?!\w)/g, '\x1b[3m$1\x1b[23m');

        // Inline code: `text`
        result = result.replace(/`([^`\n]+?)`/g, '\x1b[36m$1\x1b[0m');

        // Headings: # text (at start of line)
        result = result.replace(/^(#{1,4})\s+(.+)$/gm, (_match, _hashes: string, heading: string) => {
            return `\x1b[1;4m${heading}\x1b[0m`;
        });

        return result;
    }

    private async renderConversationAsTerminal(workspaceId: string, sessionId: string): Promise<string | null> {
        try {
            const conversation = await getConversationHistory(workspaceId, sessionId);
            if (!conversation || conversation.messages.length === 0) {
                return null;
            }

            const lines: string[] = [];
            lines.push('\x1b[90m─── Conversation History (from session file) ───\x1b[0m\r\n');

            for (const msg of conversation.messages) {
                if (msg.role === 'user') {
                    // User messages in cyan
                    lines.push(`\x1b[36m┌─ User\x1b[0m\r\n`);
                    // Truncate very long messages for display
                    const content = msg.content.length > 2000
                        ? msg.content.substring(0, 2000) + '... (truncated)'
                        : msg.content;
                    const formatted = this.markdownToAnsi(content);
                    for (const line of formatted.split('\n')) {
                        lines.push(`\x1b[36m│\x1b[0m ${line}\r\n`);
                    }
                    lines.push(`\x1b[36m└─\x1b[0m\r\n\r\n`);
                } else {
                    // Assistant messages in green
                    lines.push(`\x1b[32m┌─ Claude\x1b[0m\r\n`);
                    // Truncate very long messages for display
                    const content = msg.content.length > 3000
                        ? msg.content.substring(0, 3000) + '... (truncated)'
                        : msg.content;
                    const formatted = this.markdownToAnsi(content);
                    for (const line of formatted.split('\n')) {
                        lines.push(`\x1b[32m│\x1b[0m ${line}\r\n`);
                    }
                    lines.push(`\x1b[32m└─\x1b[0m\r\n\r\n`);
                }
            }

            lines.push('\x1b[90m─── End of Conversation History ───\x1b[0m\r\n\r\n');

            return lines.join('');
        } catch (e) {
            logger.error('Failed to render conversation history', { error: e, workspaceId, sessionId });
            return null;
        }
    }

    writeToTask(taskId: string, data: string, source: string = 'internal', isInternalRedelivery: boolean = false): void {
        // Safety guard: a runaway client looping a context-destroying slash command
        // (/clear, /compact, /reset) can wipe a Claude session. Allow one legitimate
        // manual use, then drop the input once it repeats rapidly to the same task
        // within a short window — and log the source so the culprit is named.
        //
        // Internal re-deliveries (e.g. a queued follow-up flushed once the task returns
        // to idle) bypass the guard entirely: the external entry point that first
        // received the command already counted it, so counting it again here would
        // spuriously trip the guard and drop a legitimate command.
        // Real user intent — the only signal the idle reaper trusts.
        const writeTarget = this.tasks.get(taskId);
        if (writeTarget && !isInternalRedelivery) {
            writeTarget.lastUserActivity = new Date();
        }

        if (!isInternalRedelivery && isContextDestroyingInput(data)) {
            const destructiveCmd = data.replace(/[\r\n]+$/, '').trim();
            const now = Date.now();
            const { blocked, timestamps } = evaluateDestructiveInputThrottle(
                this.recentDestructiveInputs.get(taskId) || [],
                now,
            );
            this.recentDestructiveInputs.set(taskId, timestamps);
            const windowSec = DESTRUCTIVE_INPUT_WINDOW_MS / 1000;
            if (blocked) {
                console.warn(`[TaskSpawner] BLOCKED '${destructiveCmd}' to task ${taskId} — ${timestamps.length}x in ${windowSec}s from source=${source} (runaway client — close that client!)`);
                logger.warn('Blocked repeated context-destroying input', { taskId, command: destructiveCmd, countInWindow: timestamps.length, windowSec, source });
                return;
            }
            console.log(`[TaskSpawner] '${destructiveCmd}' -> task ${taskId} from source=${source} (${timestamps.length}/${DESTRUCTIVE_INPUT_MAX_PER_WINDOW} allowed in ${windowSec}s window)`);
        }

        let task = this.tasks.get(taskId);

        // If task not found in active tasks, check if it's disconnected and needs reconnecting
        if (!task) {
            if (this.disconnectedTasks.has(taskId)) {
                console.log(`[TaskSpawner] Task ${taskId} is disconnected — reconnecting and queueing input for delivery once the resumed session is ready`);
                console.log(`[TaskSpawner] Input length: ${data.length}, Data preview: ${JSON.stringify(data.substring(0, 50))}`);
                // Hand the input to reconnectTask so it is delivered through the SAME
                // TUI-ready detection + Enter-retry path that delivers a new task's
                // initial prompt. reconnectTask creates the task with the message as a
                // pendingPrompt and waits for the resumed Claude TUI to actually signal
                // readiness before sending it. This is deterministic — the previous
                // approach raced a one-shot 'idle' transition that reconnectTask had
                // usually already emitted by the time a listener could attach, so the
                // first message stalled behind a 15s fallback (or was lost entirely).
                const reconnectedTask = this.reconnectTask(taskId, data);
                if (!reconnectedTask) {
                    console.log(`[TaskSpawner] Failed to reconnect task ${taskId} for write`);
                }
            } else {
                console.log(`[TaskSpawner] Cannot write to task ${taskId}: task not found`);
            }
            return;
        }

        // Check if this task uses the OpenCode backend
        const taskBackend = this.taskBackends.get(taskId);
        if (taskBackend === 'opencode' && this.backend) {
            logger.debug(`Writing to OpenCode backend for task ${taskId}`);
            this.backend.sendInput(taskId, data);
            return;
        }

        // Terminal protocol traffic that xterm auto-sends — cursor-position reports
        // (\x1b[r;cR), device attributes (\x1b[?...c) and SGR mouse reports
        // (\x1b[<b;x;yM) — is pure noise. Mouse reports in particular arrive on every
        // move and click over a focused terminal, each one an 11-13 char write, and
        // they buried the log in "Writing to PTY" lines. They are still written
        // normally; they just never deserved a log line of their own.
        const isTerminalResponse = /^\x1b\[[\d;?]*[A-Za-z~]$/.test(data)
            || /^\x1b\[<[\d;]*[Mm]$/.test(data);
        // Debug level: one line per write earns its keep when tracing input delivery
        // and is spam the rest of the time. Run the backend with DEBUG=1 to see them.
        if (data.length > 1 && !isTerminalResponse) {
            logger.debug('Writing to PTY', { taskId, chars: data.length, source });
        }

        // Claude Code PTY-based input handling
        // Check if this is a message with Enter at the end (from input bar)
        const endsWithEnter = data.endsWith('\r') || data.endsWith('\n');
        const hasMessageContent = data.length > 1 && endsWithEnter;

        // A reconnect (or fresh start) is still delivering its initial prompt /
        // continuation (queued as pendingPrompt, sent when the TUI signals ready).
        // If a second message arrives in that window, DON'T write it raw — that would
        // race ahead of the not-yet-delivered prompt and arrive out of order (or be
        // dropped by the not-yet-ready TUI). Queue it so it is delivered in order once
        // the pending prompt lands and the task returns to idle.
        //
        // Also queue when a follow-up is already outstanding (pendingFollowupInputs
        // non-empty): the initial prompt may have been sent (initialPromptSent=true)
        // and the task gone busy, but an earlier-typed message is still waiting to
        // flush on the next idle. Writing this one raw now would let it land ahead of
        // that earlier message — an ordering inversion. Queue it to preserve FIFO.
        const followupOutstanding = (task.pendingFollowupInputs?.length ?? 0) > 0;
        if (hasMessageContent && !isInternalRedelivery &&
            ((!task.initialPromptSent && task.pendingPrompt != null) || followupOutstanding)) {
            task.pendingFollowupInputs = task.pendingFollowupInputs || [];
            task.pendingFollowupInputs.push(data);
            console.log(`[TaskSpawner] Task ${taskId} still delivering earlier input — queued follow-up message (${data.length} chars) behind it (queue depth ${task.pendingFollowupInputs.length})`);
            return;
        }

        if (hasMessageContent && (task.state === 'idle' || task.state === 'waiting_input')) {
            // Split message from Enter key - write message first, then retry Enter
            const messageContent = data.slice(0, -1);
            const enterKey = data.slice(-1);

            // Scale Enter delay based on message length - Claude Code's TUI needs time to render large pastes.
            // Large pastes (36+ lines) can take >200ms to process before Enter is accepted.
            // Base: 500ms, +50ms per 100 chars, capped at 2500ms.
            const enterDelayMs = Math.min(500 + Math.floor(messageContent.length / 100) * 50, 2500);
            console.log(`[TaskSpawner] Writing message to task ${taskId} (${messageContent.length} chars), sending Enter in ${enterDelayMs}ms`);
            // Wrap in bracketed paste so the TUI handles it as one atomic paste,
            // preventing front-truncation on large/multi-line messages.
            const safeMsg = messageContent.replace(/\x1b\[201~/g, '');
            task.process.write(`\x1b[200~${safeMsg}\x1b[201~`);
            task.promptSubmitAttempts = 0;

            // Use consolidated retry mechanism with follow-up input options (5 retries for reliability)
            setTimeout(() => this.sendEnterWithRetry(task, 5, { isInitialPrompt: false, enterKey }), enterDelayMs);
        } else if (task.state === 'exited') {
            // Task's PTY has exited — reconnect it (with --resume) and hand the write to
            // reconnectTask so it is delivered through the SAME ready-detection path used
            // for disconnected tasks (queued as pendingPrompt, sent once the resumed TUI
            // signals ready). The previous approach attached a post-hoc 'idle' listener
            // AFTER reconnectTask ran and then recursively called writeToTask, which:
            //   (a) raced the 'idle' transition reconnectTask may already have emitted —
            //       causing a possible 15s stall until the fallback fired; and
            //   (b) re-entered the context-destroying-input guard, so a legitimate
            //       /clear (already counted on this external call) was blocked as a
            //       "2nd hit in 30s" and never reached the PTY.
            // Routing through reconnectTask's pendingPrompt eliminates both.
            console.log(`[TaskSpawner] Task ${taskId} is exited, auto-reconnecting before write`);
            const reconnectedTask = this.reconnectTask(taskId, data);
            if (!reconnectedTask) {
                console.log(`[TaskSpawner] Failed to reconnect exited task ${taskId} for write`);
            }
        } else {
            // Single keypress or task is busy - write raw, exactly as received.
            //
            // Do NOT wrap busy-task input in bracketed paste (ESC[200~ ... ESC[201~).
            // #69 added that wrapping here to stop front-truncation of large pastes,
            // but it regressed the common case: while Claude is mid-turn its TUI is
            // rapidly re-rendering, and a bracketed-paste sequence arriving in that
            // window gets mishandled, so the queued message is silently dropped.
            // Raw passthrough lets the TUI queue the input exactly as if it had been
            // typed locally - which is why the plain `claude` CLI never had this bug,
            // nothing wraps its stdin. The idle/initial paths above keep the
            // bracketed-paste treatment, where it is correct and needed.
            task.process.write(data);
        }
    }

    /**
     * The size a task's terminal is running at — the dimensions it was spawned
     * with, updated by every applied resize. Undefined for a task this process
     * has never spawned. A disconnected task keeps its last size, because that
     * is what it will respawn at. Used by the server to tell non-owner viewers
     * what dimensions to render at (see viewer-registry.ts).
     */
    getTaskDimensions(taskId: string): { cols: number; rows: number } | undefined {
        return this.taskDimensions.get(taskId);
    }

    resizeTask(taskId: string, cols: number, rows: number): void {
        const task = this.tasks.get(taskId);
        if (!task) {
            // Task is disconnected — store the desired size so it can be applied
            // when the task is reconnected (e.g., when the user sends input).
            this.pendingResizes.set(taskId, { cols, rows });
            return;
        }

        this.taskDimensions.set(taskId, { cols, rows });

        // Check if this task uses the OpenCode backend
        const taskBackend = this.taskBackends.get(taskId);
        if (taskBackend === 'opencode' && this.backend) {
            try {
                this.backend.resizeTask(taskId, cols, rows);
            } catch (error) {
                logger.warn('Ignoring backend resize failure', {
                    taskId,
                    cols,
                    rows,
                    error: error instanceof Error ? error.message : String(error)
                });
            }
            return;
        }

        try {
            task.process.resize(cols, rows);
        } catch (error) {
            // PTY can exit between task lookup and resize; ignore noisy race.
            logger.warn('Ignoring PTY resize failure', {
                taskId,
                cols,
                rows,
                error: error instanceof Error ? error.message : String(error)
            });
        }
    }

    interruptTask(taskId: string): boolean {
        const task = this.tasks.get(taskId);
        if (!task || task.state !== 'busy') return false;

        // Check if this task uses the OpenCode backend
        const taskBackend = this.taskBackends.get(taskId);
        if (taskBackend === 'opencode' && this.backend) {
            return this.backend.interruptTask(taskId);
        }

        console.log(`[TaskSpawner] Interrupting task ${taskId}`);
        task.process.write('\x1b');
        return true;
    }

    /**
     * Stop a running task by sending ESC (interrupt) and then killing the process
     * Returns true if task was stopped, false if task wasn't running
     */
    stopTask(taskId: string): boolean {
        const task = this.tasks.get(taskId);
        if (!task) {
            // Check if it's a disconnected task (zombie)
            const disconnected = this.disconnectedTasks.get(taskId);
            if (disconnected) {
                logger.info(`stopTask: task is disconnected, transitioning to disconnected state`, { taskId });
                // Clear stale flags
                disconnected.wasInterrupted = false;
                disconnected.shouldContinue = false;
                disconnected.lastState = 'disconnected';
                this.scheduleSave();
                this.emit('taskStateChanged', {
                    id: disconnected.id,
                    prompt: disconnected.prompt,
                    state: 'disconnected' as TaskState,
                    workspaceId: disconnected.workspaceId,
                    createdAt: new Date(disconnected.createdAt),
                    lastActivity: new Date(disconnected.lastActivity),
                    displayName: disconnected.displayName,
                    displayNameEditedByUser: disconnected.displayNameEditedByUser,
                    sessionId: disconnected.sessionId || undefined,
                    backendType: disconnected.backendType || 'claude-code',
                });
                return true;
            }
            logger.info(`stopTask: task not found`, { taskId });
            return false;
        }

        if (task.state === 'busy' || task.state === 'starting' || task.state === 'waiting_input') {
            // Check if this task uses the OpenCode backend
            const taskBackend = this.taskBackends.get(taskId);
            if (taskBackend === 'opencode' && this.backend) {
                return this.backend.stopTask(taskId);
            }

            logger.info(`Stopping task`, { taskId, state: task.state });
            // Send ESC to interrupt Claude first (more graceful)
            try {
                task.process.write('\x1b');
            } catch (_e) {
                // Process might already be dead
            }
            return true;
        }

        logger.info(`stopTask: task not in stoppable state`, { taskId, state: task.state });
        return false;
    }

    /**
     * Destroys a task, killing its process and removing it from all maps
     * @param taskId - The task ID to destroy
     */
    destroyTask(taskId: string): void {
        logger.info(`Destroying task`, { taskId });
        let destroyed = false;
        let source = '';

        // Clean up any pending session capture for this task
        this.clearSessionCapture(taskId);

        // Delete the task's on-disk history file so it doesn't become an
        // orphan (prior versions leaked these — 118 files, ~3 GB in prod).
        const historyPath = this.getTaskHistoryPath(taskId);
        if (existsSync(historyPath)) {
            try {
                unlinkSync(historyPath);
            } catch (e) {
                logger.warn('Failed to delete history file on destroyTask', {
                    taskId, error: (e as Error).message,
                });
            }
        }

        // Clean up MCP temp config files
        this.cleanupMcpTempFiles(taskId);
        // A destroyed task can no longer act on its PR. (Disconnect deliberately
        // keeps this, so a reconnect doesn't re-alert the same failing run.)
        this.ciAlertsSent.delete(taskId);

        // Check if this task uses the OpenCode backend
        const taskBackend = this.taskBackends.get(taskId);

        const task = this.tasks.get(taskId);
        if (task) {
            logger.info(`Found task in live tasks`, { taskId, state: task.state });

            // If using OpenCode backend, use backend's destroy method
            if (taskBackend === 'opencode' && this.backend) {
                this.backend.destroyTask(taskId);
                this.tasks.delete(taskId);
                this.removeVisibleTask(taskId);
                this.taskBackends.delete(taskId);
                destroyed = true;
                source = 'live (opencode)';
            } else {
                // Claude Code: If task is running, first try to stop it gracefully
                if (task.state === 'busy' || task.state === 'starting' || task.state === 'waiting_input') {
                    logger.info(`Task is running, sending interrupt first`, { taskId, state: task.state });
                    try {
                        task.process.write('\x1b'); // Send ESC to interrupt
                    } catch (_e) {
                        // Process might already be dead
                    }
                }

                // Delete from map FIRST to prevent onExit handler from emitting state changes
                this.tasks.delete(taskId);
                this.removeVisibleTask(taskId);
                this.taskBackends.delete(taskId);
                this.killTaskTree(task);
                destroyed = true;
                source = 'live';
            }
        }

        if (this.disconnectedTasks.has(taskId)) {
            logger.info(`Found task in disconnected tasks`, { taskId });
            this.disconnectedTasks.delete(taskId);
            destroyed = true;
            source = source ? 'both' : 'disconnected';
        }

        // Clean up any pending resize for this task
        this.pendingResizes.delete(taskId);
        this.taskDimensions.delete(taskId);

        // Only emit once, regardless of which map(s) the task was in
        if (destroyed) {
            logger.info(`Task destroyed`, { taskId, source });
            // Save immediately — destructive operations must not be lost to debounce
            this.saveTasks();
            this.emit('taskDestroyed', taskId);
        } else {
            logger.warn(`Task not found in any map`, { taskId });
        }
    }

    /**
     * Archive a task, moving it out of the sidebar into archived storage.
     *
     * @param source - who triggered this. Archiving is the main way a task silently
     *                 vanishes on a user, and without provenance there is no way to
     *                 tell an accidental UI click from an agent-initiated delete.
     */
    archiveTask(taskId: string, source: 'user' | 'mcp' | 'workspace-reset' | 'unknown' = 'unknown'): void {
        // Archive moves task from active list to archived storage
        let archived = false;
        let wasLive = false;

        const task = this.tasks.get(taskId);
        if (task) {
            // Convert live task to persisted format for archiving
            let historyBase64: string;
            let historySize: number;

            // Handle lazy loading case - avoid decoding if possible
            if (task.lazyHistoryBase64 && !task.previousHistory) {
                const currentOutputSize = task.totalOutputSize;
                if (currentOutputSize < 1024) {
                    historyBase64 = task.lazyHistoryBase64;
                    historySize = Math.floor(historyBase64.length * 0.75);
                } else {
                    const currentOutput = Buffer.concat(task.outputHistory);
                    const lazyHistory = Buffer.from(task.lazyHistoryBase64, 'base64');
                    historyBase64 = Buffer.concat([lazyHistory, currentOutput]).toString('base64');
                    historySize = Math.floor(historyBase64.length * 0.75);
                }
            } else {
                const buffers: Buffer[] = [];
                if (task.previousHistory) {
                    buffers.push(task.previousHistory);
                }
                buffers.push(...task.outputHistory);
                const historyBuffer = Buffer.concat(buffers);
                historyBase64 = historyBuffer.toString('base64');
                historySize = historyBuffer.length;
            }

            // Save history to disk instead of keeping in memory
            try {
                const historyDir = this.getArchivedHistoryDir();
                if (!existsSync(historyDir)) {
                    mkdirSync(historyDir, { recursive: true });
                }
                atomicWriteFileSync(this.getArchivedHistoryPath(taskId), historyBase64);
                console.log(`[TaskSpawner] Saved archived task history to disk: ${historySize} bytes`);
            } catch (e) {
                console.error(`[TaskSpawner] Failed to save archived history:`, e);
            }

            // Store only metadata in memory
            const archivedMetadata: ArchivedTaskMetadata = {
                id: task.id,
                prompt: task.prompt,
                workspaceId: task.workspaceId,
                createdAt: task.createdAt.toISOString(),
                lastActivity: task.lastActivity.toISOString(),
                sessionId: task.sessionId,
                gitState: task.gitState,
                systemPrompt: task.systemPrompt,
                historySize,
                displayName: task.displayName,
                displayNameEditedByUser: task.displayNameEditedByUser,
                parentTaskId: task.parentTaskId,
            };
            this.archivedTasks.set(taskId, archivedMetadata);
            this.archivedDirty = true;

            // If task is running, first try to stop it gracefully
            if (task.state === 'busy' || task.state === 'starting' || task.state === 'waiting_input') {
                logger.info(`Task is running, sending interrupt before archive`, { taskId, state: task.state });
                try {
                    task.process.write('\x1b'); // Send ESC to interrupt
                } catch (_e) {
                    // Process might already be dead
                }
            }

            // Delete from map FIRST to prevent onExit handler from emitting state changes
            this.tasks.delete(taskId);
            this.removeVisibleTask(taskId);
            this.killTaskTree(task);
            archived = true;
            wasLive = true;
        }

        // Also check disconnected tasks
        const disconnected = this.disconnectedTasks.get(taskId);
        if (disconnected) {
            // Save history to disk
            if (disconnected.outputHistory) {
                try {
                    const historyDir = this.getArchivedHistoryDir();
                    if (!existsSync(historyDir)) {
                        mkdirSync(historyDir, { recursive: true });
                    }
                    atomicWriteFileSync(this.getArchivedHistoryPath(taskId), disconnected.outputHistory);
                    const historySize = Math.floor(disconnected.outputHistory.length * 0.75);
                    console.log(`[TaskSpawner] Saved disconnected task history to disk: ${historySize} bytes`);
                } catch (e) {
                    console.error(`[TaskSpawner] Failed to save archived history:`, e);
                }
            }

            // Store only metadata in memory
            const archivedMetadata: ArchivedTaskMetadata = {
                id: disconnected.id,
                prompt: disconnected.prompt,
                workspaceId: disconnected.workspaceId,
                createdAt: disconnected.createdAt,
                lastActivity: disconnected.lastActivity,
                sessionId: disconnected.sessionId,
                gitState: disconnected.gitState,
                systemPrompt: disconnected.systemPrompt,
                historySize: disconnected.outputHistory ? Math.floor(disconnected.outputHistory.length * 0.75) : 0,
                displayName: disconnected.displayName,
                displayNameEditedByUser: disconnected.displayNameEditedByUser,
                parentTaskId: disconnected.parentTaskId,
            };
            this.archivedTasks.set(taskId, archivedMetadata);
            this.archivedDirty = true;
            this.disconnectedTasks.delete(taskId);
            archived = true;
        }

        // Only emit once, regardless of which map(s) the task was in
        if (archived) {
            // Save immediately — destructive operations must not be lost to debounce
            this.saveTasks();
            this.emit('taskDestroyed', taskId);
            console.log(`[TaskSpawner] Archived ${wasLive ? 'live' : 'disconnected'} task ${taskId} (source: ${source})`);
            logger.info('Task archived', { taskId, source, wasLive });
        }
    }

    /**
     * Get all archived tasks
     */
    getArchivedTasks(): Task[] {
        return Array.from(this.archivedTasks.values()).map(persisted => ({
            id: persisted.id,
            prompt: persisted.prompt,
            state: 'archived' as TaskState,
            workspaceId: persisted.workspaceId,
            createdAt: new Date(persisted.createdAt),
            lastActivity: new Date(persisted.lastActivity),
            gitState: persisted.gitState,
            systemPrompt: persisted.systemPrompt,
            displayName: persisted.displayName,
            parentTaskId: persisted.parentTaskId,
        }));
    }

    /**
     * Restore an archived task back to disconnected state (can then be reconnected)
     */
    restoreArchivedTask(taskId: string): Task | null {
        const archived = this.archivedTasks.get(taskId);
        if (!archived) {
            console.log(`[TaskSpawner] Cannot restore: archived task ${taskId} not found`);
            return null;
        }

        // Load history from disk
        let outputHistory: string | undefined;
        const historyPath = this.getArchivedHistoryPath(taskId);
        if (existsSync(historyPath)) {
            try {
                outputHistory = readFileSync(historyPath, 'utf-8');
                console.log(`[TaskSpawner] Loaded archived history from disk: ${archived.historySize || 0} bytes`);
            } catch (e) {
                console.error(`[TaskSpawner] Failed to load archived history:`, e);
            }
        }

        // Convert metadata to PersistedTask for disconnectedTasks
        const persistedTask: PersistedTask = {
            id: archived.id,
            prompt: archived.prompt,
            workspaceId: archived.workspaceId,
            createdAt: archived.createdAt,
            lastActivity: archived.lastActivity,
            lastState: 'disconnected',
            sessionId: archived.sessionId,
            outputHistory,
            gitState: archived.gitState,
            systemPrompt: archived.systemPrompt,
            displayName: archived.displayName,
            // Fresh number: archived tasks are unnumbered, and the number it
            // held before archiving is retired, never reused.
            taskNumber: this.nextTaskNumber++,
            parentTaskId: archived.parentTaskId,
        };

        // Move from archived to disconnected
        this.disconnectedTasks.set(taskId, persistedTask);
        this.archivedTasks.delete(taskId);
        this.archivedDirty = true;

        // Delete history file since it's now in disconnectedTasks
        if (existsSync(historyPath)) {
            try {
                unlinkSync(historyPath);
            } catch (e) {
                console.error(`[TaskSpawner] Failed to delete archived history file:`, e);
            }
        }

        this.scheduleSave();

        console.log(`[TaskSpawner] Restored archived task ${taskId} to disconnected state`);

        // Return the task in disconnected format
        return {
            id: archived.id,
            prompt: archived.prompt,
            state: 'disconnected' as TaskState,
            workspaceId: archived.workspaceId,
            createdAt: new Date(archived.createdAt),
            lastActivity: new Date(archived.lastActivity),
            gitState: archived.gitState,
            systemPrompt: archived.systemPrompt,
            displayName: archived.displayName,
            sessionId: archived.sessionId || undefined,
            taskNumber: persistedTask.taskNumber,
            parentTaskId: archived.parentTaskId,
        };
    }

    /**
     * Continue an archived task - restores it and immediately reconnects it
     * This is a convenience method that combines restore + reconnect
     */
    continueArchivedTask(taskId: string): Task | null {
        // Use restoreArchivedTask which handles loading history from disk
        const restoredTask = this.restoreArchivedTask(taskId);
        if (!restoredTask) {
            return null;
        }

        console.log(`[TaskSpawner] Continuing archived task ${taskId}`);

        // Now reconnect the task
        const reconnectedTask = this.reconnectTask(taskId);
        if (!reconnectedTask) {
            console.log(`[TaskSpawner] Failed to reconnect archived task ${taskId}`);
            // If reconnection fails, it stays in disconnected state
            return restoredTask;
        }

        return reconnectedTask;
    }

    /**
     * Permanently delete an archived task
     */
    deleteArchivedTask(taskId: string): boolean {
        if (this.archivedTasks.has(taskId)) {
            this.archivedTasks.delete(taskId);
            this.archivedDirty = true;
        this.archivedDirty = true;

            // Also delete history file from disk
            const historyPath = this.getArchivedHistoryPath(taskId);
            if (existsSync(historyPath)) {
                try {
                    unlinkSync(historyPath);
                    console.log(`[TaskSpawner] Deleted archived history file for ${taskId}`);
                } catch (e) {
                    console.error(`[TaskSpawner] Failed to delete archived history file:`, e);
                }
            }

            this.scheduleSave();
            console.log(`[TaskSpawner] Permanently deleted archived task ${taskId}`);
            return true;
        }
        return false;
    }

    getAllTasks(): Task[] {
        const liveTasks = Array.from(this.tasks.values()).map(task => this.toPublicTask(task));

        const disconnectedTasks = Array.from(this.disconnectedTasks.values()).map(persisted => ({
            id: persisted.id,
            prompt: persisted.prompt,
            // Show 'interrupted' if task was mid-turn (busy/starting) when killed, otherwise 'disconnected'.
            // wasInterrupted=true now applies to all live tasks killed by a server restart, so use
            // lastState to distinguish mid-turn interruptions from idle reconnects.
            state: ((persisted.wasInterrupted && (persisted.lastState === 'busy' || persisted.lastState === 'starting')) ? 'interrupted' : 'disconnected') as TaskState,
            workspaceId: persisted.workspaceId,
            createdAt: new Date(persisted.createdAt),
            lastActivity: new Date(persisted.lastActivity),
            displayName: persisted.displayName,
            displayNameEditedByUser: persisted.displayNameEditedByUser,
            sessionId: persisted.sessionId || undefined,
            gitState: persisted.gitState,
            systemPrompt: persisted.systemPrompt,
            backendType: this.taskBackends.get(persisted.id) || 'claude-code' as const,
            order: persisted.order,
            tokenUsage: persisted.tokenUsage,
            parentTaskId: persisted.parentTaskId,
            taskNumber: persisted.taskNumber,
        }));

        return [...liveTasks, ...disconnectedTasks];
    }

    /** Prompt preview length for the bulk broadcast — see getTaskListForBroadcast. */
    private static readonly BROADCAST_PROMPT_PREVIEW_CHARS = 500;

    /**
     * Same data as getAllTasks(), trimmed for the tasks:updated/init
     * broadcasts. systemPrompt has no frontend consumer at all (confirmed by
     * grep) so it's dropped entirely; prompt is truncated to a preview —
     * every bulk-list consumer (sidebar rows, tooltips, notification
     * fallbacks, voice-announcement labels) only ever shows a short string
     * anyway. Measured on a real 89-task workspace this cuts the payload from
     * 1.09MB to roughly a tenth of that. The one consumer that needs the full
     * prompt (TerminalView's copy button/header, scoped to the single open
     * task) fetches it via GET /api/tasks/:taskId instead.
     */
    getTaskListForBroadcast(): Task[] {
        return this.getAllTasks().map(t => ({
            ...t,
            prompt: t.prompt.length > TaskSpawner.BROADCAST_PROMPT_PREVIEW_CHARS
                ? t.prompt.slice(0, TaskSpawner.BROADCAST_PROMPT_PREVIEW_CHARS) + '…'
                : t.prompt,
            systemPrompt: undefined,
        }));
    }

    reconnectTask(taskId: string, pendingInput?: string): Task | null {
        // Single-writer guard. Resuming is the more dangerous of the two doors:
        // it reattaches to an EXISTING agent session, which is precisely the
        // thing the other host is now doing.
        this.assertNotHandedOff('resume tasks');

        // This task is coming back to life — any undelivered "has exited"
        // notice queued for its parent is now stale and must not be delivered.
        this.retractParentNotificationsFor(taskId);

        // Guard: if the task is already live, return it without spawning a second process
        if (this.tasks.has(taskId)) {
            const existing = this.tasks.get(taskId)!;
            if (existing.state !== 'exited') {
                console.log(`[TaskSpawner] Task ${taskId} is already live (state=${existing.state}), skipping reconnect`);
                return this.toPublicTask(existing);
            }
            // Task's PTY exited but task is still in the live map — move it to
            // disconnectedTasks so it can be properly reconnected with --resume
            console.log(`[TaskSpawner] Task ${taskId} is exited, moving to disconnected for reconnect`);
            const persisted: PersistedTask = {
                id: existing.id,
                prompt: existing.prompt,
                workspaceId: existing.workspaceId,
                createdAt: existing.createdAt.toISOString(),
                lastActivity: existing.lastActivity.toISOString(),
                lastState: 'exited',
                sessionId: existing.sessionId,
                backendType: this.taskBackends.get(existing.id) || 'claude-code',
                gitState: existing.gitState,
                systemPrompt: existing.systemPrompt,
                displayName: existing.displayName,
                displayNameEditedByUser: existing.displayNameEditedByUser,
                order: existing.order,
                tokenUsage: existing.tokenUsage,
                parentTaskId: existing.parentTaskId,
                taskNumber: existing.taskNumber,
            };
            this.disconnectedTasks.set(taskId, persisted);
            this.tasks.delete(taskId);
            // Same reasoning as disconnectTask: this demotes a live task so it
            // can be respawned below. The client's pane never went away, so its
            // declaration must survive or the pane would come back silent.
            this.recomputeVisible();
            // Fall through to normal reconnect logic below
        }

        const persisted = this.disconnectedTasks.get(taskId);
        if (!persisted) {
            console.log(`[TaskSpawner] Cannot reconnect: task ${taskId} not found`);
            return null;
        }

        // Guard: the task's working directory must still exist before we spawn a PTY
        // into it. Worktree directories can be removed after their PR merges; spawning
        // with a non-existent cwd throws ENOENT, which was previously swallowed so the
        // user's input vanished with no feedback. Fail the reconnect explicitly instead.
        if (!existsSync(persisted.workspaceId)) {
            console.error(`[TaskSpawner] Cannot reconnect task ${taskId}: workspace directory no longer exists: ${persisted.workspaceId}`);
            logger.error('Reconnect failed: workspace directory missing', { taskId, workspaceId: persisted.workspaceId });
            return null;
        }

        // Determine which backend was used to create this task
        // Use persisted backendType, fallback to 'claude-code' for backwards compatibility
        const taskBackendType = persisted.backendType || 'claude-code';

        console.log(`[TaskSpawner] Reconnecting task ${taskId} using ${taskBackendType} backend`);
        console.log(`[TaskSpawner] Persisted session ID: ${persisted.sessionId}`);


        // Get environment with API mode settings
        const taskEnv = this.getTaskEnvironment();

        let ptyProcess: IPty;

        // Check if the session file exists before trying to resume. findSessionFile
        // also covers the case where the .jsonl lives under a different project
        // folder than the workspace path implies (workspace moved, worktree recreated
        // at a new path), which a bare existsSync on the expected path misses.
        let sessionIdToUse = persisted.sessionId;
        if (sessionIdToUse) {
            const claudeDir = this.getSessionDir(persisted.workspaceId);
            const sessionFilePath = this.findSessionFile(persisted.workspaceId, sessionIdToUse);
            if (!sessionFilePath) {
                // The persisted session file is gone. Starting fresh here would make the
                // PTY capture a brand-new empty session ID and permanently orphan the
                // task's real conversation (this is exactly how a chaotic multi-task
                // restart lost sessions). Before giving up, try to recover the real
                // session: scan this workspace's Claude project dir for the most recent
                // session that references this task's ID (Claude embeds the owning task
                // ID via the claudia MCP context) and resume that instead.
                const recovered = this.findSessionForTask(taskId, claudeDir);
                if (recovered) {
                    console.log(`[TaskSpawner] Session file missing for ${taskId}; recovered real session ${recovered}`);
                    sessionIdToUse = recovered;
                    persisted.sessionId = recovered;
                    this.scheduleSave();
                } else {
                    // Skip --resume for THIS launch, but do NOT null persisted.sessionId.
                    // Nulling it was destructive: a single transient miss (worktree
                    // briefly unmounted, FS hiccup, file not yet flushed) permanently
                    // discarded the session, so recovery was impossible even after the
                    // file reappeared. Keeping the id lets a later reconnect succeed.
                    // If Claude instead starts a genuinely new session, the capture
                    // handler notices the id is stale and swaps in the new one.
                    logger.warn('Session file not found; starting fresh this launch but preserving sessionId for future recovery', {
                        taskId,
                        sessionId: sessionIdToUse,
                        workspaceId: persisted.workspaceId,
                    });
                    sessionIdToUse = null; // skip --resume for this launch only
                    // NOTE: persisted.sessionId is intentionally left intact.
                }
            }
        }


        if (taskBackendType === 'opencode') {
            // Use OpenCode backend for reconnection
            const opencodeArgs: string[] = [];

            if (sessionIdToUse) {
                opencodeArgs.push('--session', sessionIdToUse);
                console.log(`[TaskSpawner] Reconnecting OpenCode task ${taskId} with session ${sessionIdToUse}`);
            } else {
                console.log(`[TaskSpawner] Reconnecting OpenCode task ${taskId} (fresh start)`);
            }

            const pendingSizeOC = this.pendingResizes.get(taskId);
            this.taskDimensions.set(taskId, {
                cols: pendingSizeOC?.cols || 120,
                rows: pendingSizeOC?.rows || 40,
            });
            ptyProcess = spawn(exe('opencode'), opencodeArgs, {
                name: 'xterm-256color',
                cols: pendingSizeOC?.cols || 120,
                rows: pendingSizeOC?.rows || 40,
                cwd: persisted.workspaceId,
                env: taskEnv,
            });
        } else {
            // Use Claude Code backend for reconnection (default)
            const customArgs = process.env['CC_CLAUDE_ARGS']
                ? process.env['CC_CLAUDE_ARGS'].split(' ')
                : [];

            const claudeArgs = [...customArgs];

            const skipPermsReconnect = this.configStore?.getSkipPermissions();
            if (skipPermsReconnect) {
                claudeArgs.push('--dangerously-skip-permissions');
            }

            // When skip-permissions is enabled, allow ALL tools to avoid
            // the narrow MCP-only allowlist reintroducing permission prompts.
            if (skipPermsReconnect) {
                claudeArgs.push('--allowedTools', '*');
            } else {
                claudeArgs.push('--allowedTools', 'mcp__*');
            }

            // Add Claude Code CLI switches from settings
            if (this.configStore) {
                const switches = this.configStore.getClaudeCodeSwitches();
                const switchArgs = buildClaudeCodeSwitchArgs(switches);
                if (switchArgs.length > 0) {
                    claudeArgs.push(...switchArgs);
                    console.log(`[TaskSpawner] Applied CLI switches for reconnect`, { switchArgs });
                }
            }

            // Same privacy pinning as the create path — a reconnect spawns a
            // fresh CLI process, so it re-opts into the cloud features unless
            // told otherwise.
            claudeArgs.push(...this.buildPrivacyArgs(claudeArgs));

            // Add MCP server configurations for reconnection
            const mcpResult = this.buildMcpConfig(persisted.workspaceId, taskId);
            if (mcpResult) {
                const mcpConfigJson = JSON.stringify({ mcpServers: mcpResult.mcpConfig }, null, 2);
                const mcpConfigFile = join(tmpdir(), `claudia-mcp-${taskId}-reconnect.json`);
                atomicWriteFileSync(mcpConfigFile, mcpConfigJson);
                claudeArgs.push('--mcp-config', mcpConfigFile);
                console.log(`[TaskSpawner] Added ${mcpResult.enabledMcpServers.length} MCP server(s) for reconnection via ${mcpConfigFile}`);
            }

            // Re-apply the persisted system prompt. This was silently DROPPED on
            // every reconnect (tsx-watch restart, sleep/wake, lazy restore) —
            // killing workspace prompts and any per-task guard (e.g. read-only)
            // exactly when the task resumed. Mirrors the create path.
            if (persisted.systemPrompt && persisted.systemPrompt.trim()) {
                claudeArgs.push('--system-prompt', persisted.systemPrompt.trim());
                console.log(`[TaskSpawner] Re-applied persisted system prompt on reconnect for ${taskId}`);
            }

            if (sessionIdToUse) {
                claudeArgs.push('--resume', sessionIdToUse);
                console.log(`[TaskSpawner] Reconnecting Claude Code task ${taskId} with session ${sessionIdToUse}`);
            } else {
                console.log(`[TaskSpawner] Reconnecting Claude Code task ${taskId} (fresh start)`);
            }

            // Use pending resize dimensions if the frontend already sent them while the
            // task was disconnected — avoids spawning at 120x40 then immediately resizing,
            // which causes Claude Code's initial TUI render to use the wrong width.
            const pendingSize = this.pendingResizes.get(taskId);
            const spawnCols = pendingSize?.cols || 120;
            const spawnRows = pendingSize?.rows || 40;
            this.taskDimensions.set(taskId, { cols: spawnCols, rows: spawnRows });
            const { command: claudeCmd2, prefixArgs: claudePrefix2 } = resolveClaudeSpawn();
            ptyProcess = spawn(claudeCmd2, [...claudePrefix2, ...claudeArgs], {
                name: 'xterm-256color',
                cols: spawnCols,
                rows: spawnRows,
                cwd: persisted.workspaceId,
                env: taskEnv,
                ...(USE_WINPTY ? { useConpty: false } : {}),
            });
        }

        console.log(`[TaskSpawner] Process spawned for task ${taskId}, PID: ${ptyProcess.pid}`);
        console.log(`[TaskSpawner] PTY Details: cols=${ptyProcess.cols}, rows=${ptyProcess.rows}`);


        const now = new Date();

        // Preserve previous history so it can be shown when the task is selected.
        // Only load the TAIL of the file (512KB max) since getCombinedHistory caps
        // at 512KB when sending to clients anyway. Loading entire 5MB files wastes
        // memory and can cause OOM with many active tasks.
        const MAX_RECONNECT_HISTORY = 512 * 1024; // 512KB — matches MAX_HISTORY_TO_SEND
        let previousHistory: Buffer | undefined;
        try {
            const historyPath = this.getTaskHistoryPath(taskId);
            if (existsSync(historyPath)) {
                const stat = statSync(historyPath);
                if (stat.size <= MAX_RECONNECT_HISTORY) {
                    const fileContent = readFileSync(historyPath, 'utf-8');
                    const sample = fileContent.substring(0, 100);
                    const isRawText = sample.includes('\x1b') || sample.includes(' ') || sample.includes('[') || sample.includes(']');
                    previousHistory = isRawText
                        ? Buffer.from(fileContent, 'utf-8')
                        : Buffer.from(fileContent, 'base64');
                } else {
                    // Large file — read only the tail
                    const fd = openSync(historyPath, 'r');
                    const buf = Buffer.alloc(MAX_RECONNECT_HISTORY);
                    const offset = stat.size - MAX_RECONNECT_HISTORY;
                    readSync(fd, buf, 0, MAX_RECONNECT_HISTORY, offset);
                    closeSync(fd);
                    previousHistory = buf;
                    console.log(`[TaskSpawner] Large history file (${stat.size} bytes), loaded tail ${MAX_RECONNECT_HISTORY} bytes for ${taskId}`);
                }
                console.log(`[TaskSpawner] Preserved ${previousHistory.length} bytes of history for ${taskId} on reconnect`);
            }
        } catch (e) {
            console.error(`[TaskSpawner] Failed to load history file for ${taskId} on reconnect:`, e);
        }
        // Fallback: check in-memory persisted outputHistory
        if (!previousHistory && persisted.outputHistory) {
            try {
                previousHistory = Buffer.from(persisted.outputHistory, 'base64');
                console.log(`[TaskSpawner] Preserved ${previousHistory.length} bytes of in-memory history for ${taskId}`);
            } catch (e) {
                console.error(`[TaskSpawner] Failed to decode in-memory history for ${taskId}:`, e);
            }
        }

        // Create a separator message for the live output stream
        const resumeMessage = persisted.sessionId
            ? `\r\n\x1b[90m─── Resuming session ${persisted.sessionId} ───\x1b[0m\r\n\r\n`
            : `\r\n\x1b[90m─── Session reconnected ───\x1b[0m\r\n\r\n`;

        // Check if this task should auto-continue after reconnection
        const shouldContinue = persisted.shouldContinue && persisted.sessionId != null;
        if (shouldContinue) {
            logger.info(`Task was interrupted, will auto-continue`, { taskId });
        }

        // A message the user typed into a disconnected task (pendingInput) is delivered
        // the same way as a new task's initial prompt: queued as pendingPrompt and sent
        // by the ready-detection in setupProcessHandlers (with the fallback timer below)
        // once the resumed Claude TUI actually signals it can accept input.
        //
        // planReconnectDelivery decides WHAT to deliver: an interrupted mid-turn task
        // (shouldContinue) resumes with a 'continue' first and then re-delivers the
        // user's typed message (if any) as a follow-up once the continuation returns to
        // idle — so the user's message is never silently dropped. Otherwise the user's
        // message is delivered on ready.
        const { deliverOnReady, followupInputs, needsDelivery } = planReconnectDelivery({
            shouldContinue: !!shouldContinue,
            pendingInput,
        });

        const task: InternalTask = {
            id: persisted.id,
            prompt: persisted.prompt,
            workspaceId: persisted.workspaceId,
            process: ptyProcess,
            state: needsDelivery ? 'starting' : 'idle',  // 'starting' while we wait to deliver a prompt/message
            processStartedAt: needsDelivery
                ? (persisted.processStartedAt ? new Date(persisted.processStartedAt) : now)
                : undefined,  // Preserve original start time across reconnect, or use now as fallback
            outputHistory: [], // Start empty — resume separator is emitted live but not persisted
            previousHistory, // Historical output from before reconnect (loaded from file or in-memory)
            resumeSeparator: resumeMessage, // Shown live when task becomes active, not saved to disk
            lastActivity: now,
            // Carry the persisted timestamp, NOT `now`: a startup auto-reconnect is
            // not the user touching the task, and resetting here would make every
            // reconnected task immortal across restarts. Falls back to lastActivity
            // for tasks.json files written before this field existed.
            lastUserActivity: new Date(persisted.lastUserActivity ?? persisted.lastActivity),
            createdAt: new Date(persisted.createdAt),
            isActive: false,
            initialPromptSent: !needsDelivery,  // False if we have a prompt/message to deliver on ready
            pendingPrompt: deliverOnReady,  // Continuation or the user's first message
            pendingFollowupInputs: followupInputs.length > 0 ? [...followupInputs] : undefined,  // User's message, delivered after a 'continue' resolves
            // Keep the original persisted.sessionId even when we skipped --resume this
            // launch (file temporarily missing), so recovery stays possible if the file
            // reappears. If Claude starts a genuinely new session instead, the
            // session-capture handler detects the stale id and overwrites it.
            sessionId: persisted.sessionId,
            lastOutputLength: 0,  // Initialize for state polling
            totalOutputSize: 0,  // Incremental output size tracking
            savedBufferCount: 0,  // Incremental history saves
            hasStartedProcessing: !needsDelivery,  // Will be set true when the queued prompt/message starts
            shouldContinue,
            continuationSent: false,
            displayName: persisted.displayName,  // Preserve user-set display name across reconnection
            displayNameEditedByUser: persisted.displayNameEditedByUser,  // Preserve user-edit flag
            systemPrompt: persisted.systemPrompt,  // Preserve custom system prompt
            gitStateBefore: persisted.gitState ? persisted.gitState : undefined,  // Preserve git state
            tokenUsage: persisted.tokenUsage,  // Preserve token usage across reconnection
            parentTaskId: persisted.parentTaskId,  // Preserve spawner relationship across reconnection
            taskNumber: persisted.taskNumber,  // Preserve short id across reconnection
        };

        // Remove from disconnectedTasks FIRST before registering handlers or emitting events.
        // If we delete after emitting taskStateChanged, a concurrent writeToTask call can see
        // the task still in disconnectedTasks and trigger a second reconnectTask, causing the
        // "Resuming session X" message to appear multiple times and old history to be shown.
        this.disconnectedTasks.delete(taskId);

        console.log(`[TaskSpawner] reconnectTask: Setting up process handlers for ${task.id}, ptyPid=${ptyProcess.pid}`);
        this.setupProcessHandlers(task);
        this.tasks.set(task.id, task);
        this.taskBackends.set(task.id, taskBackendType);
        console.log(`[TaskSpawner] reconnectTask: Task ${task.id} added to tasks map (backend: ${taskBackendType})`);

        // Apply pending resize if the frontend sent one while the task was disconnected.
        // Without this, the new PTY starts at default 80x24 while the frontend terminal
        // is at the actual container size, causing cursor positioning to be wrong.
        const pendingResize = this.pendingResizes.get(taskId);
        if (pendingResize) {
            try {
                ptyProcess.resize(pendingResize.cols, pendingResize.rows);
                console.log(`[TaskSpawner] Applied pending resize for ${taskId}: ${pendingResize.cols}x${pendingResize.rows}`);
            } catch (e) {
                // PTY might not be ready yet; ignore
            }
            this.pendingResizes.delete(taskId);
        }

        // Arm the ready-signal fallback timer whenever we have something to deliver
        // (a continuation or the user's first message) — same race window as new tasks.
        // The ready-fallback timer watches for the interactive TUI's ready
        // banner, which only exists for a PTY agent that polls its own state.
        if (needsDelivery && resolveAgentCapabilities(taskBackendType).ptyStatePolling) {
            this.startReadyFallbackTimer(task);
        }

        // A user-initiated reconnect (they typed into the task) should stream the
        // resumed session's output back immediately so they see their message land and
        // the response. Background reconnects (auto-reconnect, sleep/wake, continuation)
        // stay inactive until the user selects the task.
        if (pendingInput) {
            // Ensure the client that typed sees the resumed session immediately.
            // Recorded in the set rather than written onto the task directly: a raw
            // `task.isActive = true` is clobbered by the next syncIsActiveFlag().
            this.addForClient('__server__', taskId);
        }
        // Re-derive isActive from the visible set. The task was just re-entered into
        // `this.tasks` with isActive:false, so without this a pane that stayed mounted
        // across a server-side disconnect would never stream again.
        this.recomputeVisible();

        this.scheduleSave();

        // Start session capture so we detect the new/resumed session file
        // This is critical for fresh starts (no sessionId) and also covers cases where
        // Claude Code creates a new session file even when resuming
        if (resolveAgentCapabilities(taskBackendType).sessionFileCapture) {
            this.startSessionCapture(taskId, persisted.workspaceId);
        }

        this.emit('taskStateChanged', this.toPublicTask(task));

        // Reconnect assigns 'idle' directly, without a transitionTaskState —
        // so the idle-transition flush never fires for notices queued while
        // this task (as a PARENT) was disconnected. Attempt delivery once the
        // resumed TUI has settled; the fire-time re-check inside the flush
        // handles a parent that is actually mid-continuation.
        if (this.pendingParentNotifications.has(taskId)) {
            setTimeout(() => this.flushParentNotifications(taskId), 2000);
        }

        return this.toPublicTask(task);
    }

    destroy(): void {
        // Cancel any pending debounced save FIRST to prevent it from firing
        // after tasks.clear() — which would overwrite valid data with an empty list
        if (this.saveDebounceTimer) {
            clearTimeout(this.saveDebounceTimer);
            this.saveDebounceTimer = null;
        }
        this.saveTasks();

        // Stop state polling
        if (this.statePollingInterval) {
            clearInterval(this.statePollingInterval);
            this.statePollingInterval = null;
        }
        // Stop idle-task reaper
        if (this.idleReaperInterval) {
            clearInterval(this.idleReaperInterval);
            this.idleReaperInterval = null;
        }
        if (this.memoryGuardInterval) {
            clearInterval(this.memoryGuardInterval);
            this.memoryGuardInterval = null;
        }

        // Clean up all session capture intervals to prevent memory leaks
        for (const taskId of this.sessionCaptureIntervals.keys()) {
            this.clearSessionCapture(taskId);
        }

        const destroyPids: number[] = [];
        for (const task of this.tasks.values()) {
            // Clean up MCP temp files
            this.cleanupMcpTempFiles(task.id);
            const destroyPid = task.process?.pid;
            if (destroyPid) destroyPids.push(destroyPid);
            try {
                task.process?.kill();
            } catch (_e) {
                // Process might already be dead
            }
        }
        this.taskkillTrees(destroyPids, true);
        this.tasks.clear();
    }

    saveNow(): void {
        if (this.saveDebounceTimer) {
            clearTimeout(this.saveDebounceTimer);
            this.saveDebounceTimer = null;
        }
        this.saveTasks();
    }

    /**
     * Disconnect a task (simulate server restart or connection loss)
     * Kills the process but keeps the task state as 'disconnected'
     */
    disconnectTask(taskId: string): boolean {
        const task = this.tasks.get(taskId);
        if (!task) {
            // Already disconnected or doesn't exist?
            if (this.disconnectedTasks.has(taskId)) return true;
            return false;
        }

        console.log(`[TaskSpawner] Disconnecting task ${taskId} (simulating restart)`);

        // Last-chance session capture: if this task never got a sessionId (a legacy
        // task, or an OpenCode task whose backend event never landed), try to resolve
        // it from disk before we persist. A null sessionId here means the conversation
        // is lost on the next resume. findSessionForTask is the safe resolver - it
        // only adopts an UNAMBIGUOUS match on the task id, never "the newest file",
        // because adopting the wrong session is worse than starting fresh: it gets
        // persisted and resumed forever.
        // Only for claude-code tasks: findSessionForTask greps Claude transcripts,
        // which is both meaningless and wasted I/O for any other backend. With
        // --session-id pre-assignment a claude-code task normally already has an id,
        // so this scan is reached only by legacy tasks persisted before that change.
        let recoveredSessionAtDisconnect = false;
        if (!task.sessionId && (this.taskBackends.get(taskId) || 'claude-code') === 'claude-code') {
            const recovered = this.findSessionForTask(taskId, this.getSessionDir(task.workspaceId));
            if (recovered && !this.sessionToTaskId.has(recovered)) {
                logger.info('Recovered sessionId at disconnect', { taskId, sessionId: recovered });
                task.sessionId = recovered;
                this.sessionToTaskId.set(recovered, taskId);
                recoveredSessionAtDisconnect = true;
            }
        }

        // Kill the process (and anything it spawned)
        this.killTaskTree(task);

        // Create persisted task entry - preserve all metadata from the active task
        const persisted: PersistedTask = {
            id: task.id,
            prompt: task.prompt,
            workspaceId: task.workspaceId,
            createdAt: task.createdAt.toISOString(),
            lastActivity: task.lastActivity.toISOString(),
            lastUserActivity: (task.lastUserActivity ?? task.lastActivity).toISOString(),
            lastState: task.state,
            sessionId: task.sessionId,
            // We don't save full history to memory here, it's already on disk/in memory
            backendType: this.taskBackends.get(task.id) || 'claude-code',
            outputHistory: undefined, // Will be lazy loaded
            gitState: task.gitState,
            systemPrompt: task.systemPrompt,
            displayName: task.displayName,
            wasInterrupted: true, // Mark as interrupted so it shows correct state on resume
            shouldContinue: false,
            parentTaskId: task.parentTaskId,
            taskNumber: task.taskNumber,
        };

        this.disconnectedTasks.set(taskId, persisted);
        this.tasks.delete(taskId);
        // Deliberately NOT removeVisibleTask(): a disconnect is the SERVER shedding
        // a PTY (memory budget, idle reaper), not the user closing a pane. The pane
        // is still mounted and the client's declaration is still correct. Erasing it
        // here would leave that pane permanently silent, because nothing on the
        // client changes and so nothing ever re-declares it. recomputeVisible keeps
        // the id in the effective set; reconnectTask re-derives isActive from it.
        this.recomputeVisible();

        // A just-recovered sessionId is exactly the state a debounced save loses on
        // an abrupt restart, which is the failure this recovery exists to prevent.
        // Flush it synchronously; the ordinary path stays debounced.
        if (recoveredSessionAtDisconnect) {
            this.saveTasks();
        } else {
            this.scheduleSave();
        }
        this.emit('taskStateChanged', { ...this.toPublicTask(task), state: 'disconnected' });
        this.emit('tasksUpdated');

        return true;
    }

    /**
     * Clear all tasks (active, disconnected, archived) and delete their data
     */
    clearAllTasks(): void {
        console.log('[TaskSpawner] Clearing ALL tasks');

        // 1. Kill all active tasks (and anything they spawned)
        const clearPids: number[] = [];
        for (const task of this.tasks.values()) {
            const clearPid = task.process?.pid;
            if (clearPid) clearPids.push(clearPid);
            try {
                task.process?.kill();
            } catch (e) { }
        }
        this.taskkillTrees(clearPids);
        this.tasks.clear();

        // 2. Clear persisted maps
        this.disconnectedTasks.clear();
        this.archivedTasks.clear();
        this.archivedDirty = true;

        // 3. Delete tasks.json
        try {
            if (existsSync(this.persistencePath)) {
                unlinkSync(this.persistencePath);
            }
        } catch (e) {
            console.error('[TaskSpawner] Failed to delete tasks.json', e);
        }

        // 4. Delete all history files in task-histories
        try {
            const historyDir = this.getHistoryDir();
            if (existsSync(historyDir)) {
                const files = readdirSync(historyDir);
                for (const file of files) {
                    unlinkSync(join(historyDir, file));
                }
            }
        } catch (e) {
            console.error('[TaskSpawner] Failed to clear history directory', e);
        }

        this.emit('tasksUpdated');
    }
}
