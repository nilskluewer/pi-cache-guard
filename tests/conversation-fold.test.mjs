import assert from "node:assert/strict"
import test from "node:test"
import { SessionManager } from "@earendil-works/pi-coding-agent"

import {
  FOLD_ENTRY_TYPE,
  applyFoldToMessages,
  collectActiveFoldState,
  planConversationFold,
  resolveCompactionSettings,
} from "../extensions/conversation-fold.ts"
import { coldCost } from "../extensions/cache-guard-logic.ts"

const model = {
  provider: "github-copilot",
  id: "claude-sonnet-5.5",
  api: "anthropic-messages",
  name: "Claude Sonnet 5.5",
  contextWindow: 200_000,
  cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  promptCache: { short: 300, long: 3600 },
}

function appendTurn(manager, { user, toolCalls = [], toolResults = [], reply, thinking, ts }) {
  manager.appendMessage({ role: "user", content: user, timestamp: ts })
  if (toolCalls.length) {
    manager.appendMessage({
      role: "assistant",
      provider: model.provider,
      api: model.api,
      model: model.id,
      content: [
        ...(thinking ? [{ type: "thinking", thinking }] : []),
        ...toolCalls,
      ],
      stopReason: "toolUse",
      timestamp: ts + 100,
    })
    for (let i = 0; i < toolResults.length; i++) {
      manager.appendMessage({
        role: "toolResult",
        ...toolResults[i],
        timestamp: ts + 200 + i,
      })
    }
  }
  manager.appendMessage({
    role: "assistant",
    provider: model.provider,
    api: model.api,
    model: model.id,
    content: [
      ...(!toolCalls.length && thinking ? [{ type: "thinking", thinking }] : []),
      { type: "text", text: reply },
    ],
    stopReason: "stop",
    timestamp: ts + 500,
  })
}

test("plans deterministic fold for older tool outputs and thinking while protecting last 2 user turns and errors", () => {
  const manager = SessionManager.inMemory("/repo")
  const bigRead = "const line = 1;\n".repeat(1200) // ~4.8k tokens
  const bigErr = "Error: EACCES permission denied\n".repeat(600)
  const bigThinking = "Analyzing architecture tradeoffs carefully. ".repeat(200) // ~2.1k tokens

  // Turn 1 (old — eligible for folding)
  appendTurn(manager, {
    user: "Inspect auth module",
    thinking: bigThinking,
    toolCalls: [
      { type: "toolCall", id: "tc_old_read", name: "read", arguments: { path: "src/auth.ts" } },
      { type: "toolCall", id: "tc_old_err", name: "bash", arguments: { command: "npm test" } },
      { type: "toolCall", id: "tc_old_tiny", name: "edit", arguments: { path: "src/auth.ts" } },
    ],
    toolResults: [
      { toolCallId: "tc_old_read", toolName: "read", isError: false, content: [{ type: "text", text: bigRead }] },
      { toolCallId: "tc_old_err", toolName: "bash", isError: true, content: [{ type: "text", text: bigErr }] },
      { toolCallId: "tc_old_tiny", toolName: "edit", isError: false, content: [{ type: "text", text: "ok" }] },
    ],
    reply: "Checked auth module.",
    ts: 1000,
  })

  // Turn 2 (protected — second-to-last user turn)
  appendTurn(manager, {
    user: "Now inspect billing",
    toolCalls: [{ type: "toolCall", id: "tc_recent_1", name: "read", arguments: { path: "src/billing.ts" } }],
    toolResults: [{ toolCallId: "tc_recent_1", toolName: "read", isError: false, content: [{ type: "text", text: bigRead }] }],
    reply: "Checked billing.",
    ts: 2000,
  })

  // Turn 3 (protected — last user turn)
  appendTurn(manager, {
    user: "Summarize findings",
    toolCalls: [{ type: "toolCall", id: "tc_recent_2", name: "read", arguments: { path: "src/index.ts" } }],
    toolResults: [{ toolCallId: "tc_recent_2", toolName: "read", isError: false, content: [{ type: "text", text: bigRead }] }],
    reply: "Summary ready.",
    ts: 3000,
  })

  const tokens = 100_000
  const cold = coldCost(model, tokens, "short")
  const plan = planConversationFold(manager.getBranch(), {
    model,
    retention: "short",
    tokens,
    coldCostUsd: cold,
  })

  assert.ok(plan, "fold plan should be created")
  assert.equal(plan.toolResultCount, 1, "only the old non-error verbose tool result folds")
  assert.equal(plan.thinkingCount, 1, "old assistant thinking block folds")
  assert.ok("tc_old_read" in plan.record.toolResults)
  assert.equal("tc_old_err" in plan.record.toolResults, false, "error tool results stay protected")
  assert.equal("tc_old_tiny" in plan.record.toolResults, false, "tiny results are skipped")
  assert.equal("tc_recent_1" in plan.record.toolResults, false, "last 2 user turns stay protected")
  assert.equal("tc_recent_2" in plan.record.toolResults, false, "last 2 user turns stay protected")
  assert.match(plan.record.toolResults.tc_old_read, /folded by cache-guard/)
  assert.match(plan.record.toolResults.tc_old_read, /read path="src\/auth\.ts"/)
  assert.ok(plan.savedTokens >= 2_000)
  assert.ok(plan.foldedTokens < tokens)
  assert.ok(plan.foldedCostUsd < cold)
  assert.ok(plan.savingsUsd > 0)

  // Persisting the fold entry makes a second plan on the same branch return undefined (no double-folding).
  manager.appendCustomEntry(FOLD_ENTRY_TYPE, plan.record)
  const second = planConversationFold(manager.getBranch(), {
    model,
    retention: "short",
    tokens: plan.foldedTokens,
    coldCostUsd: plan.foldedCostUsd,
  })
  assert.equal(second, undefined, "already-folded outputs are not planned again")

  const auto = planConversationFold(manager.getBranch(), {
    model,
    retention: "short",
    tokens: plan.foldedTokens,
    coldCostUsd: plan.foldedCostUsd,
    forContextEdits: true,
  })
  assert.equal(auto, undefined, "projecting an existing fold is not a saving")

  // Applying fold to messages replaces targeted toolResult + strips targeted thinking deterministically.
  const rawMessages = manager
    .getBranch()
    .filter((e) => e.type === "message")
    .map((e) => structuredClone(e.message))
  const state = collectActiveFoldState(manager.getBranch())
  const foldedOnce = applyFoldToMessages(rawMessages, state)
  assert.ok(foldedOnce)
  const foldedOldRead = foldedOnce.find((m) => m.role === "toolResult" && m.toolCallId === "tc_old_read")
  assert.equal(foldedOldRead.content[0].text, plan.record.toolResults.tc_old_read)
  const keptOldErr = foldedOnce.find((m) => m.role === "toolResult" && m.toolCallId === "tc_old_err")
  assert.equal(keptOldErr.content[0].text, bigErr)
  const oldAsstWithCall = foldedOnce.find((m) => m.role === "assistant" && m.timestamp === 1100)
  assert.equal(oldAsstWithCall.content.some((b) => b.type === "thinking"), false, "old thinking block removed")
  assert.equal(oldAsstWithCall.content.some((b) => b.type === "toolCall"), true, "toolCall blocks remain intact")

  // Repeated application on already-folded messages returns undefined (no-op) and byte-identical on fresh copies.
  assert.equal(applyFoldToMessages(foldedOnce, state), undefined)
  assert.deepEqual(applyFoldToMessages(rawMessages, state), foldedOnce)
})

test("returns undefined from applyFoldToMessages when no fold state is active and resets across compaction", () => {
  const manager = SessionManager.inMemory("/repo")
  manager.appendMessage({ role: "user", content: "Hello", timestamp: 1000 })
  const msgs = manager.getBranch().map((e) => e.message)
  assert.equal(applyFoldToMessages(msgs, collectActiveFoldState(manager.getBranch())), undefined)

  manager.appendCustomEntry(FOLD_ENTRY_TYPE, {
    version: 1,
    createdAt: new Date().toISOString(),
    toolResults: { tc_pre: "[folded]" },
    thinkingKeys: ["1000:tx:hi"],
    savedTokensEstimate: 5000,
    toolResultCount: 1,
    thinkingCount: 1,
  })
  assert.equal(collectActiveFoldState(manager.getBranch()).toolResults.size, 1)

  manager.appendCompaction("Compacted summary", manager.getLeafId(), 50000)
  const afterCompaction = collectActiveFoldState(manager.getBranch())
  assert.equal(afterCompaction.toolResults.size, 0)
  assert.equal(afterCompaction.thinkingKeys.size, 0)
})

test("long single-turn session still folds older tool outputs while protecting the last 4 tool results", () => {
  const manager = SessionManager.inMemory("/repo")
  const bigRead = "export const value = 12345;\n".repeat(700)
  manager.appendMessage({ role: "user", content: "Audit the whole codebase", timestamp: 1000 })
  const calls = []
  const results = []
  for (let i = 1; i <= 6; i++) {
    calls.push({ type: "toolCall", id: `tc_${i}`, name: "read", arguments: { path: `src/file${i}.ts` } })
    results.push({ toolCallId: `tc_${i}`, toolName: "read", isError: false, content: [{ type: "text", text: bigRead }] })
  }
  manager.appendMessage({
    role: "assistant",
    provider: model.provider,
    api: model.api,
    model: model.id,
    content: calls,
    stopReason: "toolUse",
    timestamp: 1100,
  })
  for (let i = 0; i < results.length; i++) {
    manager.appendMessage({ role: "toolResult", ...results[i], timestamp: 1200 + i })
  }
  manager.appendMessage({
    role: "assistant",
    provider: model.provider,
    api: model.api,
    model: model.id,
    content: [{ type: "text", text: "Done." }],
    stopReason: "stop",
    timestamp: 1500,
  })

  const plan = planConversationFold(manager.getBranch(), {
    model,
    retention: "short",
    tokens: 60_000,
    coldCostUsd: coldCost(model, 60_000, "short"),
  })
  assert.ok(plan)
  assert.deepEqual(Object.keys(plan.record.toolResults).sort(), ["tc_1", "tc_2"])
})

test("summarizes codemode tool calls by invoked tools instead of raw first line", () => {
  const manager = SessionManager.inMemory("/repo")
  const bigOut = "payload line\n".repeat(1200)
  const script = [
    "// @options: {\"timeout_ms\": 60000}",
    "const [a, b, c, d] = await Promise.allSettled([",
    "  tools.web_fetch({ url: 'https://example.com' }),",
    "  tools.read({ path: 'README.md' }),",
    "  tools.read({ path: 'src/index.ts' }),",
    "  tools.bash({ command: 'git status' }),",
    "]);",
    "return { a, b, c, d };",
  ].join("\n")

  appendTurn(manager, {
    user: "Scout docs and repo",
    toolCalls: [{ type: "toolCall", id: "tc_cm", name: "codemode", arguments: { code: script } }],
    toolResults: [{ toolCallId: "tc_cm", toolName: "codemode", isError: false, content: [{ type: "text", text: bigOut }] }],
    reply: "Scouted.",
    ts: 1000,
  })
  appendTurn(manager, { user: "Follow up 1", reply: "Ack 1", ts: 2000 })
  appendTurn(manager, { user: "Follow up 2", reply: "Ack 2", ts: 3000 })

  const plan = planConversationFold(manager.getBranch(), {
    model,
    retention: "short",
    tokens: 30_000,
    coldCostUsd: coldCost(model, 30_000, "short"),
  })
  assert.ok(plan)
  assert.match(plan.record.toolResults.tc_cm, /codemode \(web_fetch, read ×2, bash\)/)
})

test("resolveCompactionSettings respects defaults, ordinary values, model overrides, and enabled flag", () => {
  const m = { provider: "google-vertex", id: "gemini-4-neon" }
  assert.deepEqual(resolveCompactionSettings(m, undefined), {
    enabled: true,
    reserveTokens: 16384,
    keepRecentTokens: 20000,
  })
  assert.deepEqual(
    resolveCompactionSettings(m, {
      compaction: {
        enabled: true,
        reserveTokens: 24000,
        modelOverrides: { "google-vertex/gemini-4-neon": { reserveTokens: 32000 } },
      },
    }),
    { enabled: true, reserveTokens: 32000, keepRecentTokens: 20000 },
  )
  assert.equal(resolveCompactionSettings(m, { compaction: { enabled: false } }).enabled, false)
})

test("planConversationFold emits native contextEdits and skips already context_edit-folded entries", () => {
  const manager = SessionManager.inMemory("/repo")
  const bigRead = "const x = 1;\n".repeat(1200)
  appendTurn(manager, {
    user: "Turn 1",
    toolCalls: [{ type: "toolCall", id: "tc_edit_1", name: "read", arguments: { path: "src/a.ts" } }],
    toolResults: [{ toolCallId: "tc_edit_1", toolName: "read", isError: false, content: [{ type: "text", text: bigRead }] }],
    reply: "Done 1",
    ts: 1000,
  })
  appendTurn(manager, { user: "Turn 2", reply: "Done 2", ts: 2000 })
  appendTurn(manager, { user: "Turn 3", reply: "Done 3", ts: 3000 })

  const plan = planConversationFold(manager.getBranch(), {
    model,
    retention: "short",
    tokens: 30_000,
    coldCostUsd: coldCost(model, 30_000, "short"),
  })
  assert.ok(plan)
  assert.equal(plan.contextEdits.length, 1)
  const targetId = plan.contextEdits[0].targetId

  manager.appendContextEdit(targetId, plan.contextEdits[0].replacement)
  const second = planConversationFold(manager.getBranch(), {
    model,
    retention: "short",
    tokens: 30_000,
    coldCostUsd: coldCost(model, 30_000, "short"),
    forContextEdits: true,
  })
  assert.equal(second, undefined, "already context_edit-folded entry must not be re-folded")
})

test("automatic planning projects old placeholders but prices only new savings at the model’s read/write rates", () => {
  const manager = SessionManager.inMemory("/repo")
  for (let i = 1; i <= 4; i++) {
    appendTurn(manager, {
      user: "Inspect " + i,
      toolCalls: [{ type: "toolCall", id: "tc" + i, name: "read", arguments: {} }],
      toolResults: [{ toolCallId: "tc" + i, toolName: "read", content: [{ type: "text", text: "x".repeat(40000) }] }],
      reply: "Read",
      ts: i * 1000,
    })
  }
  const astra = { ...model, id: "gpt-6.3-astra", cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 } }
  const input = { model: astra, retention: "short", tokens: 100000, coldCostUsd: 1 }
  const first = planConversationFold(manager.getBranch(), { ...input, protectedUserTurns: 3 })
  manager.appendCustomEntry(FOLD_ENTRY_TYPE, first.record)
  const plan = planConversationFold(manager.getBranch(), { ...input, forContextEdits: true })
  assert.equal(plan.contextEdits.length, 2)
  assert.deepEqual(Object.keys(plan.record.toolResults), ["tc2"])
  assert.equal(plan.savedTokens, first.savedTokens)
  assert.equal(plan.warmCostUsd, 0.04)
  assert.equal(plan.paybackHits, Math.ceil((plan.foldedCostUsd - 0.04) / (plan.savedTokens * 0.4 / 1e6)))
  assert.ok(plan.paybackHits > 200)
})
