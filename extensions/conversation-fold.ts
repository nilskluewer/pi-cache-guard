import type { Api, Model } from "@earendil-works/pi-ai"
import {
  DEFAULT_COMPACTION_SETTINGS,
  calculateContextTokens,
  estimateTokens,
  shouldCompact,
  type ContextEditEntryDraft,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent"
import { Text } from "@earendil-works/pi-tui"

import { coldCost, formatTokens, formatUsd, getRetention, warmCost, type Retention } from "./cache-guard-logic.ts"
import { redactText } from "./session-extract.ts"

export const FOLD_ENTRY_TYPE = "cache-guard.fold"
export const DEFAULT_PROTECTED_USER_TURNS = 2
export const DEFAULT_PROTECTED_TAIL_TOOL_RESULTS = 4
export const DEFAULT_MIN_RESULT_TOKENS = 100
export const DEFAULT_MIN_NET_ITEM_SAVINGS = 60
export const DEFAULT_MIN_FOLD_SAVINGS_TOKENS = 2_000

// Avoid trading a warm prefix for a rebuild that needs many more requests to pay off.
const MAX_AUTO_FOLD_PAYBACK_HITS = 16

export interface FoldRecord {
  version: 1
  createdAt: string
  source?: "manual" | "dialog" | "auto"
  /** Frozen deterministic placeholder text keyed by toolCallId so subsequent turns stay cache-identical. */
  toolResults: Record<string, string>
  /** Assistant message keys whose thinking blocks are omitted on subsequent turns. */
  thinkingKeys: string[]
  savedTokensEstimate: number
  toolResultCount: number
  thinkingCount: number
}

export interface ActiveFoldState {
  toolResults: Map<string, string>
  thinkingKeys: Set<string>
  editedEntryIds: Set<string>
}

export interface FoldPlan {
  record: FoldRecord
  /** Native Pi context_edit drafts for boundary hooks (turn_end auto-fold) so Pi's projection and compaction see folded sizes. */
  contextEdits: ContextEditEntryDraft[]
  savedTokens: number
  foldedTokens: number
  foldedCostUsd: number
  savingsUsd: number
  warmCostUsd: number
  paybackHits: number
  toolResultCount: number
  thinkingCount: number
}

export interface FoldPlanInput {
  model: Model<Api>
  retention: Retention
  tokens: number
  coldCostUsd: number
  protectedUserTurns?: number
  protectedTailToolResults?: number
  minSavingsTokens?: number
  /** When true, also emit context_edit drafts for entries folded only via the context hook so Pi's projection reflects them. */
  forContextEdits?: boolean
}

type ToolCallMeta = { name: string; args: Record<string, any> }

function compactArg(value: unknown, limit: number): string {
  const clean = redactText(String(value ?? "")).replace(/\s+/g, " ").trim()
  if (!clean) return ""
  return clean.length <= limit ? clean : clean.slice(0, Math.max(0, limit - 1)) + "…"
}

function formatToolHint(toolName: string, meta?: ToolCallMeta): string {
  const name = meta?.name || toolName || "tool"
  const args = meta?.args ?? {}
  const low = name.toLowerCase()
  if (low === "read" || low === "edit" || low === "write" || low === "multi_edit" || low === "apply_patch") {
    const p = compactArg(args.path ?? args.file_path ?? "", 90)
    return p ? `${name} path="${p}"` : name
  }
  if (low === "bash") {
    const cmd = compactArg(args.command ?? "", 72)
    return cmd ? `bash cmd="${cmd}"` : "bash"
  }
  if (low === "grep") {
    const pat = compactArg(args.pattern ?? "", 48)
    const p = compactArg(args.path ?? "", 56)
    if (pat && p) return `grep pattern="${pat}" path="${p}"`
    if (pat) return `grep pattern="${pat}"`
    return "grep"
  }
  if (low === "find" || low === "ls") {
    const hint = compactArg(args.pattern ?? args.path ?? "", 64)
    return hint ? `${low} "${hint}"` : low
  }
  if (low === "codemode") {
    const codeRaw = String(args.code ?? "")
    const counts = new Map<string, number>()
    for (const match of codeRaw.matchAll(/\btools\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)?)\s*\(/g)) {
      const tool = match[1]
      counts.set(tool, (counts.get(tool) ?? 0) + 1)
    }
    if (counts.size) {
      const items = [...counts.entries()].map(([tool, n]) => (n > 1 ? `${tool} ×${n}` : tool))
      const shown = items.slice(0, 4).join(", ") + (items.length > 4 ? `, +${items.length - 4}` : "")
      return `codemode (${shown})`
    }
    const firstLine = compactArg(
      codeRaw.split(/\r?\n/).find((line) => line.trim() && !line.trim().startsWith("//")) ?? "",
      64,
    )
    return firstLine ? `codemode "${firstLine}"` : "codemode"
  }
  const firstArg = Object.values(args).find((v) => typeof v === "string" && v.trim())
  const hint = firstArg ? compactArg(firstArg, 64) : ""
  return hint ? `${name} "${hint}"` : name
}

function sliceAfterLastCompaction(branch: readonly SessionEntry[]): readonly SessionEntry[] {
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]?.type === "compaction") return branch.slice(i + 1)
  }
  return branch
}

export function assistantThinkingKey(message: Record<string, any> | undefined): string | undefined {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return undefined
  let hasThinking = false
  let nonThinkingSig: string | undefined
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue
    if (block.type === "thinking") {
      hasThinking = true
    } else if (!nonThinkingSig) {
      if (block.type === "toolCall") {
        nonThinkingSig = `tc:${String(block.id ?? block.toolCallId ?? block.name ?? "")}`
      } else if (block.type === "text" && typeof block.text === "string") {
        nonThinkingSig = `tx:${block.text.slice(0, 32)}`
      } else {
        nonThinkingSig = `b:${String(block.type ?? "")}`
      }
    }
  }
  if (!hasThinking || !nonThinkingSig) return undefined
  const ts = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? String(message.timestamp) : "na"
  return `${ts}:${nonThinkingSig}`
}

function estimateThinkingTokens(message: Record<string, any>): number {
  if (!Array.isArray(message.content)) return 0
  let chars = 0
  for (const block of message.content) {
    if (!block || typeof block !== "object" || block.type !== "thinking") continue
    if (typeof block.thinking === "string") chars += block.thinking.length
    else if (typeof block.text === "string") chars += block.text.length
  }
  return Math.ceil(chars / 4)
}

function extractToolCallId(message: Record<string, any> | undefined): string | undefined {
  if (!message || message.role !== "toolResult") return undefined
  if (typeof message.toolCallId === "string" && message.toolCallId) return message.toolCallId
  if (typeof message.id === "string" && message.id) return message.id
  return undefined
}

/** Rebuild the branch's active fold map from custom and context_edit entries after the latest compaction. */
export function collectActiveFoldState(branch: readonly SessionEntry[]): ActiveFoldState {
  const toolResults = new Map<string, string>()
  const thinkingKeys = new Set<string>()
  const editedEntryIds = new Set<string>()
  for (const entry of sliceAfterLastCompaction(branch)) {
    if (entry.type === "context_edit" && typeof (entry as any).targetId === "string" && (entry as any).targetId) {
      editedEntryIds.add((entry as any).targetId)
      continue
    }
    if (entry.type !== "custom" || entry.customType !== FOLD_ENTRY_TYPE) continue
    const data = (entry as any).data as Partial<FoldRecord> | undefined
    if (!data || typeof data !== "object") continue
    if (data.toolResults && typeof data.toolResults === "object") {
      for (const [id, placeholder] of Object.entries(data.toolResults)) {
        if (typeof placeholder === "string" && placeholder) toolResults.set(id, placeholder)
      }
    }
    if (Array.isArray(data.thinkingKeys)) {
      for (const key of data.thinkingKeys) {
        if (typeof key === "string" && key) thinkingKeys.add(key)
      }
    }
  }
  return { toolResults, thinkingKeys, editedEntryIds }
}

/**
 * Compute a deterministic, non-destructive fold plan for older tool outputs and thinking blocks
 * outside the protected recent tail. Returns undefined if folding would not save meaningful tokens.
 */
export function planConversationFold(
  branch: readonly SessionEntry[],
  input: FoldPlanInput,
): FoldPlan | undefined {
  if (!Number.isFinite(input.tokens) || input.tokens <= 0) return undefined
  const protectedUserTurns = input.protectedUserTurns ?? DEFAULT_PROTECTED_USER_TURNS
  const protectedTailToolResults = input.protectedTailToolResults ?? DEFAULT_PROTECTED_TAIL_TOOL_RESULTS
  const minSavingsTokens = input.minSavingsTokens ?? DEFAULT_MIN_FOLD_SAVINGS_TOKENS

  const active = sliceAfterLastCompaction(branch)
  const existing = collectActiveFoldState(branch)

  const toolCalls = new Map<string, ToolCallMeta>()
  const userIndices: number[] = []
  const toolResultIndices: number[] = []

  for (let i = 0; i < active.length; i++) {
    const entry = active[i]
    if (entry.type !== "message" || !entry.message) continue
    const msg = entry.message as Record<string, any>
    if (msg.role === "user") {
      userIndices.push(i)
    } else if (msg.role === "toolResult") {
      toolResultIndices.push(i)
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object" || block.type !== "toolCall") continue
        const id = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : undefined
        if (!id) continue
        toolCalls.set(id, {
          name: typeof block.name === "string" ? block.name : "tool",
          args: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
        })
      }
    }
  }

  // Protect the last N user turns; in long single/two-turn sessions, fall back to protecting the last few tool results.
  let cutoffIndex = -1
  let allowThinkingFold = false
  if (userIndices.length > protectedUserTurns) {
    cutoffIndex = userIndices[userIndices.length - protectedUserTurns]
    allowThinkingFold = true
  } else if (toolResultIndices.length > protectedTailToolResults) {
    cutoffIndex = toolResultIndices[toolResultIndices.length - protectedTailToolResults]
  }
  if (cutoffIndex <= 0) return undefined

  const newToolResults: Record<string, string> = {}
  const newThinkingKeys: string[] = []
  const contextEdits: ContextEditEntryDraft[] = []
  let rawSavedTokens = 0

  for (let i = 0; i < cutoffIndex; i++) {
    const entry = active[i]
    if (entry.type !== "message" || !entry.message) continue
    const entryId = typeof entry.id === "string" && entry.id ? entry.id : undefined
    if (entryId && existing.editedEntryIds.has(entryId)) continue
    const msg = entry.message as Record<string, any>

    if (msg.role === "toolResult") {
      if (msg.isError) continue
      const id = extractToolCallId(msg)
      if (!id || id in newToolResults) continue
      const existingPlaceholder = existing.toolResults.get(id)
      if (existingPlaceholder && !input.forContextEdits) continue
      const origTokens = estimateTokens(msg as any)
      if (origTokens < DEFAULT_MIN_RESULT_TOKENS) continue
      const placeholder = existingPlaceholder ?? (() => {
        const hint = formatToolHint(typeof msg.toolName === "string" ? msg.toolName : "", toolCalls.get(id))
        return `[folded by cache-guard · ~${formatTokens(origTokens)} tokens · ${hint} (not in context — re-read file or inspect session file if needed)]`
      })()
      const placeholderTokens = Math.ceil(placeholder.length / 4)
      const netSaved = origTokens - placeholderTokens
      if (netSaved < DEFAULT_MIN_NET_ITEM_SAVINGS) continue
      if (entryId) {
        contextEdits.push({
          type: "context_edit",
          targetId: entryId,
          replacement: { content: [{ type: "text", text: placeholder }] },
        })
      }
      // Persist prior hook-only folds in Pi’s projection without counting them as new savings.
      if (existingPlaceholder) continue
      newToolResults[id] = placeholder
      rawSavedTokens += netSaved
      continue
    }

    if (allowThinkingFold && msg.role === "assistant") {
      const key = assistantThinkingKey(msg)
      if (!key || newThinkingKeys.includes(key)) continue
      if (existing.thinkingKeys.has(key) && !input.forContextEdits) continue
      const thinkingTokens = estimateThinkingTokens(msg)
      if (thinkingTokens < DEFAULT_MIN_NET_ITEM_SAVINGS) continue
      const nonThinking = Array.isArray(msg.content)
        ? msg.content.filter((block: any) => !block || block.type !== "thinking")
        : []
      if (nonThinking.length === 0 || nonThinking.length === msg.content.length) continue
      if (entryId) {
        contextEdits.push({
          type: "context_edit",
          targetId: entryId,
          replacement: { content: nonThinking },
        })
      }
      if (existing.thinkingKeys.has(key)) continue
      newThinkingKeys.push(key)
      rawSavedTokens += thinkingTokens
    }
  }

  const toolResultCount = Object.keys(newToolResults).length
  const thinkingCount = newThinkingKeys.length
  if (toolResultCount === 0 && thinkingCount === 0) return undefined

  // Cap estimated savings at 90% of the reported prompt size so estimates remain conservative.
  const savedTokens = Math.min(rawSavedTokens, Math.floor(input.tokens * 0.9))
  if (savedTokens < minSavingsTokens) return undefined

  const foldedTokens = Math.max(1, input.tokens - savedTokens)
  const foldedCostUsd = coldCost(input.model, foldedTokens, input.retention)
  const savingsUsd = Math.max(0, input.coldCostUsd - foldedCostUsd)

  // Worst case: the edit invalidates the entire warm prefix. Each subsequent hit
  // saves only the read cost of the removed tokens, not their write cost.
  const warmCostUsd = warmCost(input.model, input.tokens)
  const premium = foldedCostUsd - warmCostUsd
  const savedPerHit = warmCostUsd - warmCost(input.model, foldedTokens)
  const paybackHits = premium <= 0 ? 0 : savedPerHit > 0 ? Math.ceil(premium / savedPerHit) : Infinity

  const record: FoldRecord = {
    version: 1,
    createdAt: new Date().toISOString(),
    toolResults: newToolResults,
    thinkingKeys: newThinkingKeys,
    savedTokensEstimate: savedTokens,
    toolResultCount,
    thinkingCount,
  }

  return {
    record,
    contextEdits,
    savedTokens,
    foldedTokens,
    foldedCostUsd,
    savingsUsd,
    warmCostUsd,
    paybackHits,
    toolResultCount,
    thinkingCount,
  }
}

/**
 * Apply active fold records to Pi's `context` event messages non-destructively.
 * Returns undefined when nothing changes so Pi preserves mid-conversation system messages and prefix caches.
 */
export function applyFoldToMessages<T extends Record<string, any>>(
  messages: readonly T[],
  state: ActiveFoldState,
): T[] | undefined {
  if (state.toolResults.size === 0 && state.thinkingKeys.size === 0) return undefined

  let changed = false
  const next = messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg

    if (msg.role === "toolResult") {
      const id = extractToolCallId(msg)
      const placeholder = id ? state.toolResults.get(id) : undefined
      if (!placeholder) return msg
      if (
        Array.isArray(msg.content) &&
        msg.content.length === 1 &&
        msg.content[0]?.type === "text" &&
        msg.content[0]?.text === placeholder
      ) {
        return msg
      }
      changed = true
      return {
        ...msg,
        content: [{ type: "text", text: placeholder }],
      }
    }

    if (msg.role === "assistant" && state.thinkingKeys.size > 0 && Array.isArray(msg.content)) {
      const key = assistantThinkingKey(msg)
      if (!key || !state.thinkingKeys.has(key)) return msg
      const filtered = msg.content.filter((block: any) => !block || block.type !== "thinking")
      if (filtered.length === 0 || filtered.length === msg.content.length) return msg
      changed = true
      return {
        ...msg,
        content: filtered,
      }
    }

    return msg
  })

  return changed ? next : undefined
}

/** Resolve Pi's effective compaction settings for a model (model override -> ordinary setting -> default). */
export function resolveCompactionSettings(
  model: Pick<Model<Api>, "provider" | "id">,
  piSettings: Record<string, any> | undefined,
): { enabled: boolean; reserveTokens: number; keepRecentTokens: number } {
  const compaction = piSettings?.compaction
  const enabled = typeof compaction?.enabled === "boolean" ? compaction.enabled : DEFAULT_COMPACTION_SETTINGS.enabled
  const modelKey = `${model.provider}/${model.id}`
  const override = compaction?.modelOverrides?.[modelKey]
  const pickTokenSetting = (field: "reserveTokens" | "keepRecentTokens"): number => {
    const ov = override?.[field]
    if (typeof ov === "number" && Number.isSafeInteger(ov) && ov >= 0) return ov
    const ord = compaction?.[field]
    if (typeof ord === "number" && Number.isSafeInteger(ord) && ord >= 0) return ord
    return DEFAULT_COMPACTION_SETTINGS[field]
  }
  return {
    enabled,
    reserveTokens: pickTokenSetting("reserveTokens"),
    keepRecentTokens: pickTokenSetting("keepRecentTokens"),
  }
}

/** Estimate projected context tokens at a turn boundary without trusting pre-edit assistant usage. */
export function estimateBoundaryContextTokens(event: Pick<TurnEndEvent, "context">): number {
  const entries = event.context?.contextEntries ?? []
  const messages = event.context?.contextMessages ?? []
  let latestEditIndex = -1
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.sourceEntry?.type === "context_edit") latestEditIndex = i
  }
  let usageIndex = -1
  let usageTokens = 0
  for (let i = entries.length - 1; i > latestEditIndex; i--) {
    for (const msg of entries[i]?.messages ?? []) {
      const assistant = msg as Record<string, any>
      if (
        assistant.role === "assistant" &&
        assistant.stopReason !== "aborted" &&
        assistant.stopReason !== "error" &&
        assistant.usage
      ) {
        const total = calculateContextTokens(assistant.usage)
        if (total > 0) {
          usageIndex = i
          usageTokens = total
          break
        }
      }
    }
    if (usageIndex >= 0) break
  }
  if (usageIndex >= 0) {
    let trailing = 0
    for (let i = usageIndex + 1; i < entries.length; i++) {
      for (const msg of entries[i]?.messages ?? []) trailing += estimateTokens(msg as any)
    }
    return usageTokens + trailing
  }
  return messages.reduce((sum, msg) => sum + estimateTokens(msg as any), 0)
}

export interface ConversationFolderOptions {
  onApplied?: () => void
  isCacheCold?: (ctx: ExtensionContext) => boolean
  isAutoFoldEnabled?: () => boolean
}

export interface ConversationFolder {
  plan(ctx: ExtensionContext, input: FoldPlanInput): FoldPlan | undefined
  apply(ctx: ExtensionContext, plan: FoldPlan, source?: "manual" | "dialog"): void
  getActiveState(ctx: ExtensionContext): ActiveFoldState
}

export function registerConversationFold(
  pi: ExtensionAPI,
  options?: (() => void) | ConversationFolderOptions,
): ConversationFolder {
  const resolved: ConversationFolderOptions = typeof options === "function" ? { onApplied: options } : (options ?? {})
  const onApplied = resolved.onApplied
  const isAutoFoldEnabled = resolved.isAutoFoldEnabled ?? (() => false)

  pi.on("context", (event, ctx) => {
    const state = collectActiveFoldState(ctx.sessionManager.getBranch())
    const folded = applyFoldToMessages(event.messages as readonly Record<string, any>[], state)
    return folded ? { messages: folded as any } : undefined
  })

  // Native edits let Pi evaluate compaction against the folded projection.
  pi.on("turn_end", (event, ctx) => {
    if (!isAutoFoldEnabled() || event.outcome !== "completed") return undefined
    const model = ctx.model
    if (!model || !model.contextWindow || model.contextWindow <= 0) return undefined
    const compactionSettings = resolveCompactionSettings(model, pi.getSettings?.() as Record<string, any> | undefined)
    if (!compactionSettings.enabled) return undefined

    const contextTokens = estimateBoundaryContextTokens(event)
    if (!shouldCompact(contextTokens, model.contextWindow, compactionSettings)) return undefined

    const retention = getRetention()
    const plan = planConversationFold(ctx.sessionManager.getBranch(), {
      model,
      retention,
      tokens: contextTokens,
      coldCostUsd: coldCost(model, contextTokens, retention),
      minSavingsTokens: DEFAULT_MIN_FOLD_SAVINGS_TOKENS,
      forContextEdits: true,
    })
    if (!plan || plan.contextEdits.length === 0) return undefined

    // Leave room for more work, not just enough to postpone compaction by one small result.
    const threshold = model.contextWindow - compactionSettings.reserveTokens
    if (plan.foldedTokens > threshold * 0.9 || plan.paybackHits > MAX_AUTO_FOLD_PAYBACK_HITS) return undefined

    const autoRecord: FoldRecord = { ...plan.record, source: "auto" }
    onApplied?.()
    if (ctx.hasUI) {
      const detail = [
        plan.toolResultCount ? `${plan.toolResultCount} tool output${plan.toolResultCount === 1 ? "" : "s"}` : undefined,
        plan.thinkingCount ? `${plan.thinkingCount} thinking block${plan.thinkingCount === 1 ? "" : "s"}` : undefined,
      ]
        .filter(Boolean)
        .join(" and ")
      ctx.ui.notify(
        `Auto-folded ${detail} before compaction (-~${formatTokens(plan.savedTokens)} tokens). Originals remain in the session file.`,
        "info",
      )
    }
    return {
      entries: [
        ...event.entries,
        ...plan.contextEdits,
        { type: "custom", customType: FOLD_ENTRY_TYPE, data: autoRecord },
      ],
    }
  })

  pi.registerEntryRenderer?.(FOLD_ENTRY_TYPE, (entry, _options, theme) => {
    const data = ((entry as any).data ?? {}) as Partial<FoldRecord>
    const parts: string[] = []
    if (data.toolResultCount) parts.push(`${data.toolResultCount} tool output${data.toolResultCount === 1 ? "" : "s"}`)
    if (data.thinkingCount) parts.push(`${data.thinkingCount} thinking block${data.thinkingCount === 1 ? "" : "s"}`)
    const saved = typeof data.savedTokensEstimate === "number" && data.savedTokensEstimate > 0
      ? ` (-~${formatTokens(data.savedTokensEstimate)} tokens)`
      : ""
    const detail = parts.length ? parts.join(" & ") : "older outputs"
    const verb = data.source === "auto" ? "Auto-folded" : "Folded"
    return new Text(theme.fg("dim", `↪ ${verb} ${detail}${saved} · originals preserved in session file`), 0, 0)
  })

  const apply = (_ctx: ExtensionContext, plan: FoldPlan, source: "manual" | "dialog" = "dialog") => {
    pi.appendEntry(FOLD_ENTRY_TYPE, { ...plan.record, source })
    onApplied?.()
  }

  pi.registerCommand("fold-conversation", {
    description:
      "Fold older tool outputs and thinking blocks non-destructively (originals stay in the session file; next send writes a smaller prompt cache).",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait for the current turn to finish before folding the conversation.", "warning")
        return
      }
      const model = ctx.model
      if (!model) {
        ctx.ui.notify("No active model selected.", "warning")
        return
      }
      const retention = getRetention()
      const usageTokens = ctx.getContextUsage()?.tokens
      const branch = ctx.sessionManager.getBranch()
      const fallbackTokens = branch.reduce(
        (sum, entry) => sum + (entry.type === "message" && entry.message ? estimateTokens(entry.message as any) : 0),
        0,
      )
      const tokens = typeof usageTokens === "number" && usageTokens > 0 ? usageTokens : fallbackTokens
      const cost = coldCost(model, tokens, retention)
      const plan = planConversationFold(branch, {
        model,
        retention,
        tokens,
        coldCostUsd: cost,
        minSavingsTokens: 500,
      })
      if (!plan) {
        ctx.ui.notify("Nothing substantial to fold yet (recent turns and errors stay protected).", "info")
        return
      }
      if (plan.paybackHits > 0 && !resolved.isCacheCold?.(ctx)) {
        const payback = Number.isFinite(plan.paybackHits)
          ? `About ${plan.paybackHits} subsequent cache hits to break even.`
          : "Cache reads alone won’t recover the extra cost."
        const warning = `Folding removes ~${formatTokens(plan.savedTokens)} tokens but may cost ~${formatUsd(plan.foldedCostUsd)} to rebuild vs ~${formatUsd(plan.warmCostUsd)} for a cache hit. ${payback}`
        if (!ctx.hasUI || !(await ctx.ui.confirm("Fold a potentially warm cache?", warning))) return
      }
      apply(ctx, plan, "manual")
      const summary = [
        plan.toolResultCount ? `${plan.toolResultCount} tool output${plan.toolResultCount === 1 ? "" : "s"}` : undefined,
        plan.thinkingCount ? `${plan.thinkingCount} thinking block${plan.thinkingCount === 1 ? "" : "s"}` : undefined,
      ].filter(Boolean).join(" and ")
      ctx.ui.notify(
        `Folded ${summary} (-~${formatTokens(plan.savedTokens)} tokens · est. rebuild ~${formatUsd(plan.foldedCostUsd)} vs ~${formatUsd(cost)} cold). Originals remain in the session file.`,
        "info",
      )
    },
  })

  return {
    plan(ctx: ExtensionContext, input: FoldPlanInput) {
      return planConversationFold(ctx.sessionManager.getBranch(), input)
    },
    apply,
    getActiveState(ctx: ExtensionContext) {
      return collectActiveFoldState(ctx.sessionManager.getBranch())
    },
  }
}
