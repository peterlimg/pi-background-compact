import { createHash } from "node:crypto";
import { once } from "node:events";
import { contentText, getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  compact, estimateTokens, findCutPoint, getLatestCompactionEntry, SettingsManager,
  type CompactionEntry, type ExtensionAPI, type ExtensionContext,
  type FileOperations, type ProjectedSessionEntry, type SessionBeforeCompactEvent, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";

const cacheType = "background-compact:prepared:v1";
const shutdownGraceMs = 1000;
type Preparation = SessionBeforeCompactEvent["preparation"];
type Pending = {
  controller: AbortController;
  session: string;
  model: string;
  length: number;
  leaf: string;
  settings: Preparation["settings"];
  firstKeptEntryId: string;
  summary?: string;
};

function carryFiles(previous: CompactionEntry | null, ops: FileOperations) {
  const files = previous?.details as Partial<{ backgroundCompact: boolean; readFiles: string[]; modifiedFiles: string[] }> | undefined;
  if (!files || (previous?.fromHook && !files.backgroundCompact)) return;
  for (const path of files.readFiles ?? []) ops.read.add(path);
  for (const path of files.modifiedFiles ?? []) ops.edited.add(path);
}

function forSummary(message: Preparation["messagesToSummarize"][number]): typeof message {
  if (message.role !== "toolResult") return message;
  const text = contentText(message.content, "");
  const limit = 2000;
  if (text.length <= limit) return message;
  const gap = "\n[… middle omitted …]\n";
  const half = Math.floor((limit - gap.length) / 2);
  const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(-half).replace(/^[\uDC00-\uDFFF]/, "");
  return { ...message, content: [{ type: "text", text: head + gap + tail }] };
}

function messagesBetween(history: ProjectedSessionEntry[], from: number, to: number) {
  return history.slice(from, to).flatMap(e => e.sourceEntry.type === "compaction" ? [] : e.messages.filter(m => m.role !== "system")).map(forSummary);
}

function prepare(ctx: ExtensionContext, settings: Preparation["settings"], tokensBefore: number) {
  const history = ctx.sessionManager.buildSessionProjection().entries;
  const entries = history.map(e => e.sourceEntry);
  if (entries.some(e => e.type === "context_edit")) return;
  const previous = entries[0]?.type === "compaction" ? entries[0] : null;
  const start = previous ? 1 : 0;
  const cut = findCutPoint(entries, start, entries.length, settings.keepRecentTokens);
  const end = cut.firstKeptEntryIndex;
  if (end <= start || !entries[end]) return;

  const split = cut.isSplitTurn ? cut.turnStartIndex : end;
  const messagesToSummarize = messagesBetween(history, start, split);
  const turnPrefixMessages = messagesBetween(history, split, end);
  if (!messagesToSummarize.length && !turnPrefixMessages.length) return;

  return {
    settings, tokensBefore, firstKeptEntryId: entries[end].id, previousSummary: previous?.summary,
    messagesToSummarize, turnPrefixMessages, isSplitTurn: cut.isSplitTurn,
  };
}

function modelKey(ctx: ExtensionContext) {
  return JSON.stringify([ctx.model?.provider, ctx.model?.id, ctx.model?.api, ctx.model?.baseUrl, ctx.thinkingLevel]);
}

function newJob(ctx: ExtensionContext, settings: Preparation["settings"], firstKeptEntryId: string): Pending {
  const branch = ctx.sessionManager.getBranch();
  return {
    controller: new AbortController(), session: ctx.sessionManager.getSessionId(), model: modelKey(ctx),
    length: branch.length, leaf: branch.at(-1)!.id, settings: { ...settings }, firstKeptEntryId,
  };
}

function current(job: Pending, ctx: ExtensionContext) {
  const branch = ctx.sessionManager.getBranch();
  return job.session === ctx.sessionManager.getSessionId() && job.model === modelKey(ctx)
    && branch[job.length - 1]?.id === job.leaf
    && !branch.slice(job.length).some(e => e.type === "context_edit" || e.type === "compaction");
}

function matches(job: Pending, event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
  return event.reason === "threshold" && !event.customInstructions && !event.signal.aborted
    && job.settings.keepRecentTokens === event.preparation.settings.keepRecentTokens
    && job.settings.reserveTokens === event.preparation.settings.reserveTokens && current(job, ctx);
}

function fingerprint(ctx: ExtensionContext, settings: Preparation["settings"], firstKeptEntryId: string, summary: string) {
  const hash = createHash("sha256").update(JSON.stringify([
    ctx.sessionManager.getSessionId(), modelKey(ctx), settings.keepRecentTokens, settings.reserveTokens, firstKeptEntryId, summary,
  ]));
  for (const entry of ctx.sessionManager.buildSessionProjection().entries) {
    if (entry.sourceEntry.id === firstKeptEntryId) return hash.digest("hex");
    hash.update(JSON.stringify([entry.sourceEntry.id, entry.messages]));
  }
}

function savedEntry(ctx: ExtensionContext) {
  const entry = ctx.sessionManager.getBranch().findLast(e =>
    e.type === "compaction" || e.type === "context_edit" || (e.type === "custom" && e.customType === cacheType));
  return entry?.type === "custom" ? entry.data : undefined;
}

function fits(summary: string, preparation: Preparation, ctx: ExtensionContext) {
  if (!ctx.model) return false;
  const { entries, messages } = ctx.sessionManager.buildSessionProjection();
  const first = entries.findIndex(e => e.sourceEntry.id === preparation.firstKeptEntryId);
  if (first < 0) return false;
  const system = getCurrentSystemMessage(messages);
  let tokens = (system ? estimateTokens(system) : 0) + Math.ceil(summary.length / 4);
  for (const entry of entries.slice(first)) {
    for (const message of entry.messages) {
      if (message.role !== "system") tokens += estimateTokens(message);
    }
  }
  return tokens < Math.min(ctx.model.contextWindow * 0.75, ctx.model.contextWindow - preparation.settings.reserveTokens);
}

function checkpoint(summary: string, preparation: Preparation, ctx: ExtensionContext) {
  const { firstKeptEntryId, tokensBefore, fileOps } = preparation;
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter(path => !modified.has(path)).sort();
  const modifiedFiles = [...modified].sort();
  if (readFiles.length) summary += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
  if (modifiedFiles.length) summary += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;

  if (!fits(summary, preparation, ctx)) return;
  return { summary, firstKeptEntryId, tokensBefore, details: { readFiles, modifiedFiles, backgroundCompact: true } };
}

export default function backgroundCompact(pi: ExtensionAPI) {
  let mode: "off" | "shadow" | "on" = "on";
  let pending: Pending | undefined;
  let inFlight: Promise<void> | undefined;
  let closed = false;
  let status = "idle";
  let unsubscribe: (() => void) | undefined = pi.on("turn_end", prepareAfterTurn);

  function reset() {
    if (inFlight) pending?.controller.abort();
    pending = undefined;
    status = "idle";
  }

  pi.on("session_start", (_, ctx) => {
    if (!ctx.model || ctx.model.api === "pi-virtual" || !ctx.sessionManager.getSessionFile()) return;
    const saved = savedEntry(ctx) as { firstKeptEntryId?: unknown; summary?: unknown; fingerprint?: unknown } | undefined;
    if (!saved || typeof saved.firstKeptEntryId !== "string" || typeof saved.summary !== "string"
      || !saved.summary.trim() || typeof saved.fingerprint !== "string") return;
    const settings = SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(ctx.model);
    if (!settings.enabled || fingerprint(ctx, settings, saved.firstKeptEntryId, saved.summary) !== saved.fingerprint) return;
    pending = newJob(ctx, settings, saved.firstKeptEntryId);
    pending.summary = saved.summary;
    status = "restored from session";
  });

  pi.registerCommand("bg-compact", {
    description: "Background compaction for this session: shadow (measure only), on, off, or no argument for status",
    handler: async (args, ctx) => {
      const next = args.trim();
      if (next === "on" || next === "shadow" || next === "off") {
        if (mode !== next) {
          reset();
          unsubscribe?.();
          mode = next;
          unsubscribe = mode === "off" ? undefined : pi.on("turn_end", prepareAfterTurn);
          if (mode !== "on" && savedEntry(ctx)) {
            try {
              pi.appendEntry(cacheType, null);
            } catch {
              ctx.ui.notify("Could not discard the saved summary. It may be restored on reload.", "warning");
            }
          }
        }
      } else if (next) return ctx.ui.notify("Use /bg-compact [shadow|on|off]", "warning");
      ctx.ui.notify(`Background compaction: ${mode}, ${status}. ${mode === "off" ? "" : "Uses extra model quota if not applied."}`, "info");
    },
  });

  function prepareAfterTurn(event: TurnEndEvent, ctx: ExtensionContext) {
    if (pending || inFlight || event.outcome !== "completed" || event.entries.length) return;
    const model = ctx.model;
    const usage = ctx.getContextUsage();
    if (!model || model.api === "pi-virtual" || !usage?.tokens) return;
    const manager = SettingsManager.inMemory(pi.getSettings());
    const settings = manager.getCompactionSettings(model);
    const threshold = model.contextWindow - settings.reserveTokens;
    const start = Math.min(model.contextWindow * 0.60, threshold * 0.85);
    if (!settings.enabled || usage.tokens < start || usage.tokens >= threshold) return;
    const preparation = prepare(ctx, settings, usage.tokens);
    if (!preparation) return;
    const job = newJob(ctx, settings, preparation.firstKeptEntryId);
    pending = job;
    summarize(job, preparation, ctx, manager);
  }

  function summarize(job: Pending, preparation: Omit<Preparation, "fileOps">, ctx: ExtensionContext, manager: SettingsManager) {
    const earlier = job.summary;
    job.summary = undefined;
    if (!ctx.model) return;
    status = earlier ? "summarizing additional history" : "preparing";
    const signal = job.controller.signal;
    const focus = earlier
      ? "Summarize only this later interval. Identify corrections and superseded decisions with their replacements. Mark completed work with evidence, distinguish attempts from verified outcomes, and list only unresolved work under Next Steps, in order of current priorities. Do not infer changes to earlier instructions from silence."
      : undefined;
    const fileOps: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
    inFlight = compact({ ...preparation, fileOps }, ctx.model, undefined, undefined, focus, signal, ctx.thinkingLevel,
      async (target, context, options) => {
        signal.throwIfAborted();
        const stream = ctx.modelRegistry.streamSimple(target, context, options);
        const response = await stream.result();
        const actual = response.responseModel ?? response.model;
        if (!closed && ctx.sessionManager.getSessionId() === job.session) {
          pi.appendUsage({ kind: "background_compact", provider: response.provider, model: actual, usage: response.usage });
        }
        signal.throwIfAborted();
        if (response.stopReason === "error") return stream;
        const alias = actual.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "");
        const fallback = actual !== target.id && target.compat && "allowedFallbackModels" in target.compat
          && target.compat.allowedFallbackModels?.some(m => m.provider === response.provider && (m.model === actual || m.model === alias));
        if (response.model !== target.id || response.provider !== target.provider || fallback) {
          throw new Error("Different summary model");
        }
        if (response.stopReason !== "stop" || !response.content.some(b => b.type === "text" && b.text.trim())) {
          throw new Error("Incomplete background summary");
        }
        return stream;
      }, undefined, manager.getRetrySettings()).then(result => {
        if (pending !== job || signal.aborted) return;
        job.summary = earlier ? `${earlier}\n\n---\n\n## Later updates\n\nExplicit corrections and status changes below take precedence over earlier entries. Unchanged requirements still apply.\n\n${result.summary}` : result.summary;
        status = "ready";
        if (!earlier && mode === "on" && ctx.sessionManager.getSessionFile() && current(job, ctx)) {
          try {
            const { firstKeptEntryId, summary } = job;
            const key = fingerprint(ctx, job.settings, firstKeptEntryId, summary);
            if (key) pi.appendEntry(cacheType, { firstKeptEntryId, summary, fingerprint: key });
          } catch {
            status = "ready in memory; could not save to session";
          }
        }
      }).catch(() => {
        if (pending === job) status = "failed; using native compaction";
      }).finally(() => { inFlight = undefined; });
  }

  async function waitForSummary(job: Pending, event: SessionBeforeCompactEvent) {
    if (!inFlight) return;
    const signal = AbortSignal.any([job.controller.signal, event.signal]);
    if (!signal.aborted) await Promise.race([inFlight, once(signal, "abort")]);
  }

  pi.on("session_before_compact", async (event, ctx) => {
    // Pi skips file lists from extension checkpoints when preparing a native fallback.
    const previous = getLatestCompactionEntry(event.branchEntries);
    if (previous?.fromHook) carryFiles(previous, event.preparation.fileOps);
    const job = pending;
    if (!job) {
      if (mode === "shadow" && event.reason === "threshold") {
        status = "no summary prepared; using native";
        ctx.ui.notify(`Background compaction: ${status}`, "info");
      }
      return;
    }
    const preparation = event.preparation;
    const history = ctx.sessionManager.buildSessionProjection().entries;
    const start = history.findIndex(e => e.sourceEntry.id === job.firstKeptEntryId);
    const end = history.findIndex(e => e.sourceEntry.id === preparation.firstKeptEntryId);
    const eligible = () => pending === job && start >= 0 && end >= start && matches(job, event, ctx);
    if (mode === "on" && eligible()) {
      if (inFlight) {
        if (!fits("", preparation, ctx)) return reset();
        status = "waiting for background summary";
        await waitForSummary(job, event);
      }
      if (job.summary && eligible() && start < end) {
        const additional = messagesBetween(history, start, end);
        if (additional.length) {
          if (!fits(job.summary, preparation, ctx)) return reset();
          summarize(job, {
            ...preparation, messagesToSummarize: additional, turnPrefixMessages: [], isSplitTurn: false,
            previousSummary: undefined,
          }, ctx, SettingsManager.inMemory(pi.getSettings()));
          await waitForSummary(job, event);
        }
      }
    }
    if (pending !== job) return;
    const summary = eligible() ? job.summary : undefined;
    const compaction = summary && mode === "on" ? checkpoint(summary, preparation, ctx) : undefined;
    reset();
    if (compaction) {
      status = "prepared summary selected";
      return { compaction };
    }
    status = summary && mode === "shadow" ? "shadow summary ready; using native" : "native fallback";
    if (mode === "shadow") ctx.ui.notify(`Background compaction: ${status}`, "info");
  });

  pi.on("agent_settled", event => { if (event.aborted && !pending?.summary) reset(); });
  pi.on("session_tree", reset);
  pi.on("model_select", reset);
  pi.on("thinking_level_select", reset);
  pi.on("session_shutdown", async () => {
    unsubscribe?.();
    mode = "off";
    reset();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!inFlight) return;
      const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, shutdownGraceMs); });
      await Promise.race([inFlight, deadline]);
    } finally {
      closed = true;
      clearTimeout(timer);
    }
  });
}
