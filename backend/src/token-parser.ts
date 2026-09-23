/**
 * Token Parser - Parses Claude Code session JSONL files to extract token usage data.
 *
 * Session JSONL files are located at ~/.claude/projects/<workspace-hash>/<session-id>.jsonl
 * Each line is a JSON object. Assistant messages contain usage data with token counts.
 *
 * IMPORTANT: There are TWO entries per assistant turn sharing the same UUID —
 * a partial (no stop_reason) and a final (with stop_reason). We only count the
 * FINAL entry to avoid double-counting. We track seen UUIDs for this purpose.
 */
import { open } from 'fs/promises';
import { TaskTokenUsage, ModelTokenUsage, ModelPricing } from '@claudia/shared';
// Session-file locations live behind the CodeBackend seam; this standalone
// module has no backend instance, so it uses the exported pure helper.
import { claudeSessionFiles } from './backends/claude-code-backend.js';


/** Usage fields from a Claude Code API response */
interface JsonlUsage {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
}

/**
 * Calculate cost in USD from token counts and pricing.
 * Returns 0 if no pricing is provided.
 */
export function calculateCost(
    usage: { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number },
    pricing?: ModelPricing
): number {
    if (!pricing) return 0;

    // Guard against NaN from malformed token counts
    const inputTokens = usage.inputTokens || 0;
    const outputTokens = usage.outputTokens || 0;
    const cacheCreationTokens = usage.cacheCreationTokens || 0;
    const cacheReadTokens = usage.cacheReadTokens || 0;

    const inputCost = (inputTokens / 1_000_000) * pricing.inputPer1MTokens;
    const outputCost = (outputTokens / 1_000_000) * pricing.outputPer1MTokens;
    const cacheCreateCost = (cacheCreationTokens / 1_000_000) * pricing.cacheCreatePer1MTokens;
    const cacheReadCost = (cacheReadTokens / 1_000_000) * pricing.cacheReadPer1MTokens;

    return inputCost + outputCost + cacheCreateCost + cacheReadCost;
}

interface UsageEntry { model: string; usage: JsonlUsage; costUSD?: number }
interface UsageIndex {
    identity: string;
    size: number;
    modified: string;
    offset: number;
    boundary: Buffer;
    entries: Map<string, UsageEntry>;
    models: Record<string, ModelTokenUsage>;
}

// Keep only small usage records, never transcript content. Bound both the number
// of cached sessions and their total UUID count; evicted sessions rebuild on demand.
const usageIndexes = new Map<string, UsageIndex>();
const scans = new Map<string, Promise<UsageIndex | null>>();
const scanWaiters: Array<() => void> = [];
let activeScans = 0;

function applyUsage(index: UsageIndex, key: string, next: UsageEntry): void {
    const previous = index.entries.get(key);
    const adjust = (entry: UsageEntry, sign: number) => {
        const totals = index.models[entry.model] ??= {
            inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, costUsd: 0,
        };
        totals.inputTokens += sign * (entry.usage.input_tokens || 0);
        totals.outputTokens += sign * (entry.usage.output_tokens || 0);
        totals.cacheCreationTokens += sign * (entry.usage.cache_creation_input_tokens || 0);
        totals.cacheReadTokens += sign * (entry.usage.cache_read_input_tokens || 0);
        totals.costUsd += sign * (entry.costUSD || 0);
    };
    if (previous) adjust(previous, -1);
    adjust(next, 1);
    index.entries.set(key, next);
}

function indexLine(index: UsageIndex, line: Buffer): void {
    try {
        const entry = JSON.parse(line.toString('utf8'));
        if (entry.type === 'assistant' && entry.uuid && entry.message?.usage && entry.message.stop_reason) {
            applyUsage(index, `assistant:${entry.uuid}`, {
                model: entry.message.model || 'unknown', usage: entry.message.usage, costUSD: entry.costUSD,
            });
        } else if (entry.type === 'user' && entry.uuid && entry.toolUseResult?.usage) {
            applyUsage(index, `tool:${entry.uuid}`, { model: 'subagent', usage: entry.toolUseResult.usage });
        }
    } catch { /* Incomplete last lines are re-read on the next scan. */ }
}

async function refreshUsageIndex(filePath: string): Promise<UsageIndex | null> {
    // Reserve a slot before yielding; a completing scan hands its slot directly
    // to the next waiter, avoiding bursts of unbounded filesystem work.
    if (activeScans >= 2) await new Promise<void>(resolve => scanWaiters.push(resolve));
    else activeScans++;
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
        file = await open(filePath, 'r');
        const stat = await file.stat();
        const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
        const modified = `${stat.mtimeMs}:${stat.ctimeMs}`;
        let index = usageIndexes.get(filePath);
        usageIndexes.delete(filePath);
        if (index && (index.identity !== identity || stat.size < index.size
            || (stat.size === index.size && modified !== index.modified))) index = undefined;
        // Detect replacement-in-place followed by growth at the saved boundary.
        if (index && stat.size !== index.size && index.boundary.length) {
            const boundary = Buffer.alloc(index.boundary.length);
            await file.read(boundary, 0, boundary.length, index.offset - boundary.length);
            if (!boundary.equals(index.boundary)) index = undefined;
        }
        index ??= {
            identity, size: 0, modified: '', offset: 0, boundary: Buffer.alloc(0),
            entries: new Map(), models: Object.create(null),
        };
        if (index.size !== stat.size || index.modified !== modified) {
            let position = index.offset;
            let pending: Buffer[] = [];
            let pendingBytes = 0;
            while (position < stat.size) {
                const chunk = Buffer.alloc(Math.min(64 * 1024, stat.size - position));
                const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
                if (!bytesRead) break;
                position += bytesRead;
                const data = chunk.subarray(0, bytesRead);
                let start = 0;
                for (let newline = data.indexOf(10, start); newline !== -1; newline = data.indexOf(10, start)) {
                    const tail = data.subarray(start, newline);
                    indexLine(index, pending.length ? Buffer.concat([...pending, tail], pendingBytes + tail.length) : tail);
                    pending = [];
                    pendingBytes = 0;
                    start = newline + 1;
                }
                if (start < data.length) {
                    pending.push(data.subarray(start));
                    pendingBytes += data.length - start;
                }
                index.offset = position - pendingBytes;
            }
            // Accept complete JSON at EOF for older files without a newline,
            // but retain the offset BEFORE it so split writes are retried.
            if (pending.length) indexLine(index, Buffer.concat(pending, pendingBytes));
            index.boundary = Buffer.alloc(Math.min(256, index.offset));
            if (index.boundary.length) await file.read(index.boundary, 0, index.boundary.length, index.offset - index.boundary.length);
            index.size = position;
            index.modified = modified;
        }
        usageIndexes.set(filePath, index);
        let entries = [...usageIndexes.values()].reduce((n, value) => n + value.entries.size, 0);
        while (usageIndexes.size > 32 || entries > 100_000) {
            const oldest = usageIndexes.keys().next().value!;
            entries -= usageIndexes.get(oldest)!.entries.size;
            usageIndexes.delete(oldest);
        }
        return index;
    } catch (error) {
        usageIndexes.delete(filePath);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    } finally {
        try { await file?.close(); } finally {
            const next = scanWaiters.shift();
            if (next) next();
            else activeScans--;
        }
    }
}

/** Read appended transcript bytes once, deduplicate UUID updates, and reprice
 * the small per-model aggregates without reparsing unchanged history. */
export async function parseSessionTokenUsage(
    sessionFilePath: string,
    pricingMap?: Record<string, ModelPricing>
): Promise<TaskTokenUsage | null> {
    let scan = scans.get(sessionFilePath);
    if (!scan) {
        scan = refreshUsageIndex(sessionFilePath).finally(() => scans.delete(sessionFilePath));
        scans.set(sessionFilePath, scan);
    }
    const index = await scan;
    if (!index) return null;
    const result: TaskTokenUsage = {
        inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
        totalCostUsd: 0, modelBreakdown: {}, lastUpdated: new Date().toISOString(),
    };
    for (const [model, usage] of Object.entries(index.models)) {
        const costUsd = pricingMap ? calculateCost(usage, pricingMap[model]) : usage.costUsd;
        result.modelBreakdown![model] = { ...usage, costUsd };
        result.inputTokens += usage.inputTokens;
        result.outputTokens += usage.outputTokens;
        result.cacheCreationTokens += usage.cacheCreationTokens;
        result.cacheReadTokens += usage.cacheReadTokens;
        result.totalCostUsd += costUsd;
    }
    return result;
}

/**
 * Convenience function: resolve session file path from workspace + session ID, then parse.
 * Uses same path resolution as conversation-parser.ts.
 *
 * @param workspacePath - Absolute path to the workspace directory
 * @param sessionId - Claude Code session UUID
 * @param pricingMap - Optional pricing map for cost calculation
 * @returns Aggregated token usage, or null if file not found
 */
export async function getTaskTokenUsage(
    workspacePath: string,
    sessionId: string,
    pricingMap?: Record<string, ModelPricing>
): Promise<TaskTokenUsage | null> {
    const [sessionFilePath] = claudeSessionFiles(workspacePath, sessionId);

    if (!sessionFilePath) return null;
    return parseSessionTokenUsage(sessionFilePath, pricingMap);
}
