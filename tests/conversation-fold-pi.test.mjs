import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { AssistantMessageEventStream } from "@earendil-works/pi-ai"
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"

import cacheGuardExtension from "../extensions/cache-guard.ts"
import { FOLD_ENTRY_TYPE } from "../extensions/conversation-fold.ts"

async function createFoldRuntime(t, {
  pick = () => undefined,
  confirm = () => false,
  cacheReadPrice = 0.5,
  compaction = { enabled: false },
  contextWindow = 200_000,
  initialTotalTokens = 120_000,
  initialTimestamp = 0,
  responseTotalTokens = 80_014,
  cacheGuardSettings = { budgetUsd: 0, placement: "off" },
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "fold-real-pi-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, "workspace")
  const agentDir = join(root, "agent")
  mkdirSync(cwd)
  mkdirSync(agentDir)

  const oldAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  t.after(() => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir
  })

  writeFileSync(join(agentDir, "cache-guard.json"), JSON.stringify(cacheGuardSettings))

  const requests = []
  const errors = []
  const notes = []
  const dialogs = []
  const settings = SettingsManager.inMemory({
    compaction,
    retry: { enabled: false },
    cacheWarming: { enabled: false },
  })
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "catalog.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  const provider = "github-copilot"
  modelRuntime.registerProvider(provider, {
    api: "anthropic-messages",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "not-a-real-key",
    models: [
      {
        id: "claude-sonnet-5.5",
        name: "Claude Sonnet 5.5",
        reasoning: true,
        input: ["text"],
        contextWindow,
        maxTokens: 1000,
        promptCache: { short: 300, long: 300 },
        cost: { input: 5, output: 25, cacheRead: cacheReadPrice, cacheWrite: 6.25 },
      },
    ],
    streamSimple: (model, context) => {
      requests.push({ messages: structuredClone(context.messages) })
      const stream = new AssistantMessageEventStream()
      const message = {
        role: "assistant",
        provider,
        api: model.api,
        model: model.id,
        timestamp: Date.now(),
        content: [{ type: "text", text: "Folded reply ok" }],
        stopReason: "stop",
        usage: {
          input: 10,
          output: 4,
          cacheRead: Math.max(0, responseTotalTokens - 14),
          cacheWrite: 0,
          totalTokens: responseTotalTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message })
        stream.push({ type: "done", reason: "stop", message })
        stream.end()
      })
      return stream
    },
  })
  const model = modelRuntime.getModel(provider, "claude-sonnet-5.5")
  assert.ok(model)

  const manager = SessionManager.create(cwd, join(root, "sessions"))
  const rawBigBody = "ORIGINAL_SECRET_LINE_MARKER_42 ".repeat(1500) // ~12k tokens

  const emptyUsage = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
  // Turn 1 (old — eligible for folding)
  manager.appendMessage({ role: "user", content: "Inspect legacy module", timestamp: 1 })
  manager.appendMessage({
    role: "assistant",
    provider,
    api: model.api,
    model: model.id,
    timestamp: 2,
    usage: emptyUsage,
    content: [{ type: "toolCall", id: "tc_old", name: "read", arguments: { path: "src/legacy.ts" } }],
    stopReason: "toolUse",
  })
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc_old",
    toolName: "read",
    isError: false,
    content: [{ type: "text", text: rawBigBody }],
    timestamp: 3,
  })
  manager.appendMessage({
    role: "assistant",
    provider,
    api: model.api,
    model: model.id,
    timestamp: 4,
    usage: emptyUsage,
    content: [{ type: "text", text: "Inspected legacy.ts." }],
    stopReason: "stop",
  })

  // Turn 2 (recent — protected)
  manager.appendMessage({ role: "user", content: "Check recent module", timestamp: 5 })
  manager.appendMessage({
    role: "assistant",
    provider,
    api: model.api,
    model: model.id,
    timestamp: 6,
    usage: emptyUsage,
    content: [{ type: "toolCall", id: "tc_recent", name: "read", arguments: { path: "src/recent.ts" } }],
    stopReason: "toolUse",
  })
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc_recent",
    toolName: "read",
    isError: false,
    content: [{ type: "text", text: "RECENT_PROTECTED_CONTENT" }],
    timestamp: 7,
  })
  manager.appendMessage({
    role: "assistant",
    provider,
    api: model.api,
    model: model.id,
    timestamp: 8,
    usage: emptyUsage,
    content: [{ type: "text", text: "Checked recent.ts." }],
    stopReason: "stop",
  })

  // Turn 3 (latest — protected)
  manager.appendMessage({ role: "user", content: "Ready for next step", timestamp: 9 })
  manager.appendMessage({
    role: "assistant",
    provider,
    api: model.api,
    model: model.id,
    timestamp: initialTimestamp,
    content: [{ type: "text", text: "Standing by." }],
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: initialTotalTokens,
      cacheWrite: 0,
      totalTokens: initialTotalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  })

  const createRuntime = async (opts) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager: settings,
      modelRuntime,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [cacheGuardExtension],
      },
    })
    return {
      ...(await createAgentSessionFromServices({ services, sessionManager: opts.sessionManager, model, noTools: true })),
      services,
      diagnostics: [],
    }
  }

  const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: manager })
  t.after(() => runtime.dispose())
  await runtime.session.bindExtensions({
    mode: "tui",
    onError: (error) => errors.push(error),
    uiContext: {
      select: async (title, choices) => {
        dialogs.push({ title, choices: [...choices] })
        return pick(choices)
      },
      confirm: async (title, warning) => confirm(title, warning),
      setEditorText: () => {},
      getEditorText: () => "",
      notify: (text, level) => notes.push({ text, level }),
      setStatus: () => {},
      setWidget: () => {},
      theme: { fg: (_c, s) => s },
    },
  })

  return { runtime, manager, requests, errors, notes, dialogs, sessionFile: manager.getSessionFile() }
}

test("cold-cache dialog offers Fold conversation with savings, sends folded prefix non-destructively, and keeps it byte-identical on next warm turn", { timeout: 15000 }, async (t) => {
  const h = await createFoldRuntime(t, {
    pick: (choices) => choices.find((c) => c.startsWith("Fold conversation & continue with")),
  })

  await h.runtime.session.prompt("Continue refactoring")

  assert.deepEqual(h.errors, [])
  assert.equal(h.dialogs.length, 1)
  const foldRow = h.dialogs[0].choices.find((c) => c.startsWith("Fold conversation & continue with"))
  assert.ok(foldRow, `expected Fold conversation choice, got ${JSON.stringify(h.dialogs[0].choices)}`)
  assert.match(foldRow, /saves ~\$/)
  assert.match(foldRow, /-~\d+/)

  assert.equal(h.requests.length, 1)
  const firstSent = h.requests[0].messages
  const oldResult = firstSent.find((m) => m.role === "toolResult" && m.toolCallId === "tc_old")
  const recentResult = firstSent.find((m) => m.role === "toolResult" && m.toolCallId === "tc_recent")
  assert.ok(oldResult)
  assert.match(oldResult.content[0].text, /folded by cache-guard/)
  assert.match(oldResult.content[0].text, /read path="src\/legacy\.ts"/)
  assert.equal(JSON.stringify(firstSent).includes("ORIGINAL_SECRET_LINE_MARKER_42"), false, "folded output must not reach model")
  assert.equal(recentResult.content[0].text, "RECENT_PROTECTED_CONTENT", "recent turns remain intact")

  // Verify the original raw output is untouched on disk in the JSONL session file.
  const jsonl = readFileSync(h.sessionFile, "utf8")
  assert.ok(jsonl.includes("ORIGINAL_SECRET_LINE_MARKER_42"), "raw tool output stays preserved in JSONL")
  assert.ok(jsonl.includes(FOLD_ENTRY_TYPE), "fold custom entry persisted to JSONL")
  assert.equal(h.manager.getBranch().find(e => e.customType === FOLD_ENTRY_TYPE).data.source, "dialog")

  // Follow-up warm turn must reuse the exact byte-identical placeholder (preserving the newly written prompt cache).
  await h.runtime.session.prompt("Follow-up on warm cache")
  assert.equal(h.dialogs.length, 1, "warm follow-up does not reopen cold-cache dialog")
  assert.equal(h.requests.length, 2)
  const secondOldResult = h.requests[1].messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc_old")
  assert.equal(secondOldResult.content[0].text, oldResult.content[0].text, "folded placeholder stays byte-identical")
})

test("/fold-conversation command folds older tool outputs manually and reports when nothing remains", { timeout: 15000 }, async (t) => {
  const h = await createFoldRuntime(t)
  await h.runtime.session.prompt("/fold-conversation")
  assert.deepEqual(h.errors, [])
  assert.equal(h.requests.length, 0)
  assert.ok(h.notes.some((n) => n.text.includes("Folded 1 tool output")))
  assert.equal(h.manager.getBranch().find(e => e.customType === FOLD_ENTRY_TYPE).data.source, "manual")

  await h.runtime.session.prompt("/fold-conversation")
  assert.ok(h.notes.some((n) => n.text.includes("Nothing substantial to fold")))
})

test("hiding fold and transfer options in settings removes them from the cold-cache dialog", { timeout: 15000 }, async (t) => {
  const h = await createFoldRuntime(t, {
    pick: (choices) => choices.find((c) => c.startsWith("Cancel")),
  })
  await h.runtime.session.prompt("/cache-guard fold off")
  await h.runtime.session.prompt("/cache-guard transfer off")

  await h.runtime.session.prompt("Continue refactoring")
  assert.deepEqual(h.errors, [])
  assert.equal(h.dialogs.length, 1)
  const choices = h.dialogs[0].choices
  assert.equal(choices.some((c) => c.startsWith("Fold conversation")), false, "Fold option must be hidden")
  assert.equal(choices.some((c) => c.startsWith("Transfer to new session")), false, "Transfer option must be hidden")
  assert.ok(choices.some((c) => c.startsWith("Continue with")), "Continue stays visible")
})

test("auto-fold emits native context_edit entries at Pi compaction threshold and avoids auto-compaction", { timeout: 15000 }, async (t) => {
  // Context window 30k, reserve 10k -> compaction threshold 20k.
  // Start below threshold (15k) so only the new response (25k) crosses 20k.
  const h = await createFoldRuntime(t, {
    compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 4_000 },
    contextWindow: 30_000,
    initialTotalTokens: 15_000,
    initialTimestamp: Date.now() - 1000,
    responseTotalTokens: 25_000,
    cacheGuardSettings: { budgetUsd: 10, placement: "off", autoFold: true },
  })

  await h.runtime.session.prompt("Push context above 20k threshold")
  assert.deepEqual(h.errors, [])

  const branch = h.manager.getBranch()
  const contextEdits = branch.filter((e) => e.type === "context_edit")
  const compactions = branch.filter((e) => e.type === "compaction")
  const foldEntries = branch.filter((e) => e.type === "custom" && e.customType === FOLD_ENTRY_TYPE)

  assert.equal(contextEdits.length, 1, "expected 1 native context_edit for tc_old")
  assert.equal(compactions.length, 0, "auto-fold should drop projected tokens below threshold and prevent auto-compaction")
  assert.equal(foldEntries.length, 1)
  assert.equal(foldEntries[0].data.source, "auto")
  assert.equal(h.requests.length, 1, "no extra LLM summarization call for compaction")
  assert.ok(h.notes.some((n) => n.text.includes("Auto-folded 1 tool output before compaction")))

  // Follow-up turn must receive the natively folded placeholder while raw text remains in JSONL.
  await h.runtime.session.prompt("Verify projected context")
  assert.equal(h.requests.length, 2)
  const sentOld = h.requests[1].messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc_old")
  assert.ok(sentOld)
  assert.match(sentOld.content[0].text, /folded by cache-guard/)
  assert.ok(readFileSync(h.sessionFile, "utf8").includes("ORIGINAL_SECRET_LINE_MARKER_42"))
})

test("auto-fold does nothing below compaction threshold and respects /cache-guard autofold off", { timeout: 15000 }, async (t) => {
  const h = await createFoldRuntime(t, {
    compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 4_000 },
    contextWindow: 30_000,
    initialTotalTokens: 15_000,
    initialTimestamp: Date.now() - 1000,
    responseTotalTokens: 16_000,
    cacheGuardSettings: { budgetUsd: 10, placement: "off", autoFold: true },
  })

  // Below threshold (16k <= 20k): must NOT fold and break warm cache.
  await h.runtime.session.prompt("Stay under threshold")
  assert.equal(h.manager.getBranch().filter((e) => e.type === "context_edit").length, 0)

  // Turn autofold off via CLI and verify persistence.
  await h.runtime.session.prompt("/cache-guard autofold off")
  assert.ok(h.notes.some((n) => n.text.includes("Auto-fold before compaction: off")))
})

test("manual folding asks before breaking a warm prefix and cancel leaves the session untouched", async t => {
  let warning
  const h = await createFoldRuntime(t, {
    initialTimestamp: Date.now(),
    confirm: (_title, message) => { warning = message; return false },
  })
  await h.runtime.session.prompt("/fold-conversation")
  assert.deepEqual(h.errors, [])
  assert.match(warning, /subsequent cache hits to break even/)
  assert.equal(h.manager.getBranch().some(e => e.customType === FOLD_ENTRY_TYPE), false)
  assert.equal(h.requests.length, 0)
})

test("cold dialog skips folds that save less than 5% of a large prompt", async t => {
  const h = await createFoldRuntime(t, { initialTotalTokens: 300_000, contextWindow: 400_000 })
  await h.runtime.session.prompt("Continue")
  assert.deepEqual(h.errors, [])
  assert.ok(!h.dialogs[0].choices.some(c => c.startsWith("Fold conversation")))
})

for (const [reason, cacheReadPrice, responseTotalTokens] of [
  ["rebuild needs too many hits", 0.25, 25_000],
  ["too little headroom after folding", 2, 31_000],
]) {
  test("skip auto-fold when " + reason, async t => {
    const h = await createFoldRuntime(t, {
      compaction: { enabled: true, reserveTokens: 15_000, keepRecentTokens: 4_000 },
      contextWindow: 35_000,
      initialTotalTokens: 15_000,
      initialTimestamp: Date.now(),
      cacheReadPrice,
      responseTotalTokens,
      cacheGuardSettings: { budgetUsd: 10, placement: "off", autoFold: true },
    })
    await h.runtime.session.prompt("Cross the threshold")
    assert.deepEqual(h.errors, [])
    assert.ok(h.manager.getBranch().some(e => e.type === "compaction"))
    assert.ok(!h.manager.getBranch().some(e => e.type === "context_edit" || e.customType === FOLD_ENTRY_TYPE))
  })
}
