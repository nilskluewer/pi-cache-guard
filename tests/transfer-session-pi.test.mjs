import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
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
import standaloneTransferExtension, { TRANSFER_CONTEXT_TYPE } from "../extensions/transfer-session.ts"

const image = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
}

async function createOfflineRuntime(t, { extensionFactory = cacheGuardExtension, seedConversation = true, pick = () => undefined } = {}) {
  const root = mkdtempSync(join(tmpdir(), "transfer-real-pi-"))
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

  writeFileSync(join(agentDir, "cache-guard.json"), JSON.stringify({ budgetUsd: 0, placement: "off" }))
  writeFileSync(join(root, "fixture-template.md"), "Expanded template: $@")

  const requests = []
  const errors = []
  const notes = []
  const dialogs = []
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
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
        name: "Offline fixture",
        reasoning: false,
        input: ["text", "image"],
        contextWindow: 200000,
        maxTokens: 1000,
        promptCache: { short: 300, long: 300 },
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      },
    ],
    streamSimple: (model, context) => {
      requests.push({ sessionId: runtime.session.sessionManager.getSessionId(), messages: structuredClone(context.messages) })
      const stream = new AssistantMessageEventStream()
      const message = {
        role: "assistant",
        provider,
        api: model.api,
        model: model.id,
        timestamp: Date.now(),
        content: [{ type: "text", text: "Offline continuation response" }],
        stopReason: "stop",
        usage: {
          input: 20,
          output: 4,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 24,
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

  const sessionsDir = join(root, "sessions")
  const manager = SessionManager.create(cwd, sessionsDir)
  if (seedConversation) {
    const u1 = manager.appendMessage({
      role: "user",
      content: "NORTH STAR: Migrate template storage to Postgres in MR !157 using glpat-secret1234567890",
      timestamp: 0,
    })
    const a1 = manager.appendMessage({
      role: "assistant",
      provider,
      api: model.api,
      model: model.id,
      timestamp: 0,
      content: [
        { type: "toolCall", id: "tc1", name: "edit", arguments: { path: "src/store.ts", oldText: "gcs\n", newText: "pg\n" } },
        { type: "text", text: "Agreed to use Postgres schema v2." },
      ],
      stopReason: "stop",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 100000,
        cacheWrite: 0,
        totalTokens: 100000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    })
    // Create an abandoned branch off u1, then switch back to a1 so the file has a fork.
    manager.branch(u1)
    manager.appendMessage({ role: "user", content: "ABANDONED FORK: use SQLite instead", timestamp: 0 })
    manager.branch(a1)
    manager.appendMessage({
      role: "user",
      content: "Verify MR https://code.dev.rewe.cloud/aise/project/app/-/merge_requests/157 before deploying.",
      timestamp: 0,
    })
    manager.appendMessage({
      role: "assistant",
      provider,
      api: model.api,
      model: model.id,
      timestamp: 0,
      content: [{ type: "text", text: "Pushed schema v2 to MR !157; waiting on CI." }],
      stopReason: "stop",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 100000,
        cacheWrite: 0,
        totalTokens: 100000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    })
  }

  let replacementResolve
  let replacementDone = new Promise((resolve) => {
    replacementResolve = resolve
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
        promptsOverride: () => ({
          prompts: [
            {
              name: "fixture-template",
              description: "Offline test template",
              source: "user",
              filePath: join(root, "fixture-template.md"),
              content: "Expanded template: $@",
            },
          ],
          diagnostics: [],
        }),
        extensionFactories: [extensionFactory],
      },
    })
    return {
      ...(await createAgentSessionFromServices({ services, sessionManager: opts.sessionManager, model })),
      services,
      diagnostics: [],
    }
  }

  const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: manager })
  t.after(() => runtime.dispose())

  let draft = ""
  const bind = async (session) =>
    session.bindExtensions({
      mode: "tui",
      onError: (error) => errors.push(error),
      uiContext: {
        select: async (title, choices) => {
          dialogs.push({ title, choices: [...choices] })
          return pick(choices)
        },
        setEditorText: (text) => { draft = text },
        getEditorText: () => draft,
        notify: (text, level) => notes.push({ text, level }),
        setStatus: () => {},
        setWidget: () => {},
        theme: { fg: (_color, text) => text },
      },
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: async (opts) => {
          try {
            return await runtime.newSession(opts)
          } finally {
            replacementResolve()
          }
        },
        switchSession: (path, opts) => runtime.switchSession(path, opts),
      },
    })

  runtime.setRebindSession(bind)
  await bind(runtime.session)

  return {
    root,
    agentDir,
    runtime,
    requests,
    errors,
    notes,
    dialogs,
    parentFile: manager.getSessionFile(),
    parentId: manager.getSessionId(),
    draft: () => draft,
    waitReplaced: () => replacementDone,
  }
}

test("/transfer-session starts a fresh session with deterministic packet and zero old-session LLM calls", { timeout: 15000 }, async (t) => {
  const h = await createOfflineRuntime(t)
  const original = h.runtime.session

  await original.prompt("/transfer-session")
  await h.waitReplaced()

  assert.deepEqual(h.errors, [])
  assert.notEqual(h.runtime.session, original)
  assert.equal(h.runtime.session.sessionManager.getHeader().parentSession, h.parentFile)
  assert.equal(h.requests.length, 0)
  assert.equal(h.draft(), `Session ID: ${h.parentId}\nFile: ${h.parentFile}\n\n`)
  await h.runtime.session.prompt(h.draft() + "Check the migration")
  assert.equal(h.requests.length, 1)
  assert.notEqual(h.requests[0].sessionId, h.parentId, "old stale session must never be prompted")

  const sent = JSON.stringify(h.requests[0].messages)
  assert.ok(sent.includes("NORTH STAR: Migrate template storage to Postgres"))
  assert.ok(sent.includes("src/store.ts"))
  assert.ok(sent.includes("edit `src/store.ts` (+1/-1)"))
  assert.ok(sent.includes("Source session file:"))
  assert.ok(sent.includes(h.parentFile))
  assert.ok(sent.includes("Verify relevant live state"))
  assert.ok(sent.includes("merge_requests/157"))
  assert.ok(sent.includes(h.parentId))
  assert.ok(sent.includes("Check the migration"))
  assert.ok(!sent.includes("Continuation Brief"))
  assert.equal(sent.includes("ABANDONED FORK: use SQLite instead"), false, "abandoned fork must not leak into transfer packet")
  assert.equal(sent.includes("glpat-secret1234567890"), false, "tokens must be redacted")

  const transfersDir = join(h.agentDir, "cache-guard", "transfers")
  const files = readdirSync(transfersDir)
  assert.equal(files.length, 1)
  if (process.platform !== "win32") {
    assert.equal(statSync(join(transfersDir, files[0])).mode & 0o777, 0o600)
  }
  const savedMd = readFileSync(join(transfersDir, files[0]), "utf8")
  assert.match(savedMd, /NORTH STAR: Migrate template storage to Postgres/)
  assert.doesNotMatch(savedMd, /glpat-secret1234567890/)
})

test("hiding the cold-cache transfer option leaves /transfer-session available", async t => {
  const h = await createOfflineRuntime(t)
  const original = h.runtime.session
  await original.prompt("/cache-guard transfer off")
  await original.prompt("/transfer-session check the migration")
  await h.waitReplaced()
  assert.deepEqual(h.errors, [])
  assert.notEqual(h.runtime.session, original)
  assert.ok(h.draft().includes(h.parentId))
  assert.ok(h.draft().endsWith("check the migration"))
  assert.equal(h.requests.length, 0)
})

test("/transfer-session forwards explicit focus and expands leading slash templates", { timeout: 15000 }, async (t) => {
  const h = await createOfflineRuntime(t)
  await h.runtime.session.prompt("/transfer-session /fixture-template check if MR 157 merged")
  await h.waitReplaced()

  assert.deepEqual(h.errors, [])
  assert.equal(h.requests.length, 0)
  assert.ok(h.draft().endsWith("/fixture-template check if MR 157 merged"))
  await h.runtime.session.prompt(h.draft())
  assert.equal(h.requests.length, 1)
  const sent = JSON.stringify(h.requests[0].messages)
  assert.ok(sent.includes("Expanded template: check if MR 157 merged"))
  assert.ok(sent.includes("Deterministic Session Transfer Packet"))
})

test("cold-cache dialog Transfer option switches session with $0 old-session cost, preserving images and clearing draft", { timeout: 15000 }, async (t) => {
  const h = await createOfflineRuntime(t, {
    pick: (choices) => choices.find((c) => c.startsWith("Transfer to new session")),
  })
  const original = h.runtime.session

  await original.prompt("/fixture-template Check if MR 157 merged", { images: [image] })
  await h.waitReplaced()

  assert.deepEqual(h.errors, [])
  assert.equal(h.dialogs.length, 1)
  assert.ok(h.dialogs[0].choices.some((c) => c.startsWith("Transfer to new session · $0 old-session cost")))
  assert.notEqual(h.runtime.session, original)
  assert.equal(h.runtime.session.sessionManager.getHeader().parentSession, h.parentFile)
  assert.equal(h.requests.length, 1)
  assert.notEqual(h.requests[0].sessionId, h.parentId)

  const msgs = h.requests[0].messages
  const payload = JSON.stringify(msgs)
  assert.ok(payload.includes("Deterministic Session Transfer Packet"))
  assert.equal(payload.includes("/cache-guard --choice"), false)
  assert.ok(payload.includes("Expanded template: Check if MR 157 merged"))
  assert.ok(msgs.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((c) => c.type === "image")))

  const draftsDir = join(h.agentDir, "cache-guard", "drafts")
  assert.equal(readdirSync(draftsDir).length, 0, "source recovery draft cleared after disk-verified transfer")
})

test("standalone transfer-session extension registers command, renderer, and guards empty sessions", { timeout: 15000 }, async (t) => {
  const h = await createOfflineRuntime(t, {
    extensionFactory: standaloneTransferExtension,
    seedConversation: false,
  })
  const original = h.runtime.session

  await original.prompt("/transfer-session")
  assert.deepEqual(h.errors, [])
  assert.equal(h.runtime.session, original, "empty session must not switch")
  assert.equal(h.requests.length, 0)
  assert.ok(h.notes.some((n) => n.text.includes("No conversation to transfer")))

  // Verify standalone renderer contract directly with a mock pi.
  const renderers = new Map()
  standaloneTransferExtension({
    registerCommand: () => {},
    registerMessageRenderer: (type, fn) => renderers.set(type, fn),
  })
  const render = renderers.get(TRANSFER_CONTEXT_TYPE)
  assert.equal(typeof render, "function")
  const msg = {
    customType: TRANSFER_CONTEXT_TYPE,
    content: "# Full Packet Body",
    details: { sourceSessionId: "01a20000-0000-7000-8000-000000000001", sourceSessionFile: "/tmp/s.jsonl", userTurns: 3, elapsedLabel: "2h ago", terminalState: "completed", chainLength: 2 },
  }
  const theme = { fg: (_c, s) => s }
  const collapsed = render(msg, { expanded: false, outputPad: 0, keyHint: () => "Ctrl+O to expand" }, theme)
  const expanded = render(msg, { expanded: true, outputPad: 0 }, theme)
  assert.ok(collapsed.render(120).join("\n").includes("01a20000"))
  assert.ok(collapsed.render(120).join("\n").includes("Ctrl+O to expand"))
  assert.ok(expanded.render(120).join("\n").includes("# Full Packet Body"))
})

test("/transfer-session --fresh omits prior assistant prose while preserving user constraints, artifacts, and source file pointer", { timeout: 15000 }, async (t) => {
  const h = await createOfflineRuntime(t)
  await h.runtime.session.prompt("/transfer-session --fresh rethink storage migration")
  await h.waitReplaced()

  assert.deepEqual(h.errors, [])
  assert.equal(h.requests.length, 0)
  assert.ok(h.draft().endsWith("rethink storage migration"))
  await h.runtime.session.prompt(h.draft())
  assert.equal(h.requests.length, 1)
  const sent = JSON.stringify(h.requests[0].messages)
  assert.ok(sent.includes("NORTH STAR: Migrate template storage to Postgres"))
  assert.ok(sent.includes("src/store.ts"))
  assert.ok(sent.includes(h.parentFile))
  assert.ok(sent.includes("rethink storage migration"))
  assert.ok(sent.includes("--fresh"))
  assert.equal(sent.includes("Agreed to use Postgres schema v2."), false, "fresh mode must omit prior assistant prose")
})

test("/transfer-session keeps a long packet on disk and only attaches a preview", async t => {
  const h = await createOfflineRuntime(t)
  for (let i = 1; i <= 20; i++) {
    h.runtime.session.sessionManager.appendMessage({ role: "user", content: `Part ${i}: ` + "more context ".repeat(60), timestamp: i })
  }
  await h.runtime.session.prompt("/transfer-session")
  await h.waitReplaced()
  assert.deepEqual(h.errors, [])
  assert.equal(h.requests.length, 0)
  const message = h.runtime.session.messages.find(m => m.customType === TRANSFER_CONTEXT_TYPE)
  assert.ok(message.content.length < 4500)
  assert.ok(message.content.includes(message.details.savedPath))
  assert.ok(readFileSync(message.details.savedPath, "utf8").length > 10000)
})
