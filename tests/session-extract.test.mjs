import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { SessionManager } from "@earendil-works/pi-coding-agent"

import {
  extractFromSessionEntries,
  extractFromSessionFile,
  formatElapsed,
  formatTransferPacketMarkdown,
  redactText,
} from "../extensions/session-extract.ts"

function writeJsonl(path, lines) {
  writeFileSync(path, lines.map((obj) => JSON.stringify(obj)).join("\n") + "\n")
}

test("reconstructs active parentId branch and excludes abandoned forks", (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-extract-fork-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, "2026-12-16T09-00-00-000Z_01a20000-0000-7000-8000-000000000001.jsonl")
  writeJsonl(file, [
    { type: "session", version: 3, id: "01a20000-0000-7000-8000-000000000001", timestamp: "2026-12-16T09:00:00.000Z", cwd: "/repo/app" },
    { type: "message", id: "e1", parentId: null, timestamp: "2026-12-16T09:00:01.000Z", message: { role: "user", content: "Build option selector for templates" } },
    { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-16T09:00:10.000Z", message: { role: "assistant", content: [{ type: "text", text: "Here are Option A and Option B." }], stopReason: "stop" } },
    // Abandoned branch off e2
    { type: "message", id: "e3_dead", parentId: "e2", timestamp: "2026-12-16T09:01:00.000Z", message: { role: "user", content: "ABANDONED: try Option B with Redis" } },
    {
      type: "message",
      id: "e4_dead",
      parentId: "e3_dead",
      timestamp: "2026-12-16T09:01:05.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_dead", name: "write", arguments: { path: "src/abandoned_redis.ts", content: "export const dead = true\n" } },
          { type: "text", text: "Wrote abandoned Redis prototype." },
        ],
        stopReason: "aborted",
      },
    },
    // Active branch off e2
    { type: "message", id: "e3_live", parentId: "e2", timestamp: "2026-12-16T09:02:00.000Z", message: { role: "user", content: "Let us go with Option A on PostgreSQL." } },
    {
      type: "message",
      id: "e4_live",
      parentId: "e3_live",
      timestamp: "2026-12-16T09:02:10.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_edit", name: "edit", arguments: { path: "src/templates.ts", oldText: "old\n", newText: "new1\nnew2\n" } },
          { type: "toolCall", id: "tc_skill", name: "read", arguments: { path: "/skills/git-glab-commands/SKILL.md" } },
          { type: "toolCall", id: "tc_test", name: "bash", arguments: { command: "npm test" } },
        ],
        stopReason: "toolUse",
      },
    },
    { type: "message", id: "e5_live", parentId: "e4_live", timestamp: "2026-12-16T09:02:11.000Z", message: { role: "toolResult", toolCallId: "tc_edit", isError: false, content: [{ type: "text", text: "ok" }] } },
    { type: "message", id: "e6_live", parentId: "e5_live", timestamp: "2026-12-16T09:02:12.000Z", message: { role: "toolResult", toolCallId: "tc_test", isError: false, content: [{ type: "text", text: "14 passed in 0.4s" }] } },
    {
      type: "message",
      id: "e7_live",
      parentId: "e6_live",
      timestamp: "2026-12-16T09:02:20.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Implemented Option A in https://code.dev.rewe.cloud/aise/project/app/-/merge_requests/157 and verified tests." }],
        stopReason: "stop",
      },
    },
  ])

  const packet = extractFromSessionFile(file, { nowMs: Date.parse("2026-12-18T11:02:20.000Z") })
  assert.equal(packet.stats.forksInFile, 1)
  assert.equal(packet.stats.userTurns, 2)
  assert.equal(packet.terminalState, "completed")
  assert.equal(packet.source.elapsedLabel, "2d 2h ago")

  const md = formatTransferPacketMarkdown(packet)
  assert.match(md, /Build option selector for templates/)
  assert.match(md, /Option A on PostgreSQL/)
  assert.doesNotMatch(md, /ABANDONED: try Option B with Redis/)
  assert.doesNotMatch(md, /abandoned_redis\.ts/)
  assert.match(md, /src\/templates\.ts` \(\+2\/-1\)/)
  assert.match(md, /git-glab-commands/)
  assert.match(md, /merge_requests\/157/)
  assert.match(md, /npm test.*14 passed/)
})

test("walks multi-hop lineage across parentSession headers and Turn-0 UUID references without cycles", (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-extract-chain-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sessDir = join(root, "sessions", "--repo--")
  mkdirSync(sessDir, { recursive: true })

  const idA = "01a20000-0000-7000-8000-0000000000aa"
  const idB = "01a20000-0000-7000-8000-0000000000bb"
  const idC = "01a20000-0000-7000-8000-0000000000cc"
  const fileA = join(sessDir, `2026-12-14T08-00-00-000Z_${idA}.jsonl`)
  const fileB = join(sessDir, `2026-12-15T08-00-00-000Z_${idB}.jsonl`)
  const fileC = join(sessDir, `2026-12-16T08-00-00-000Z_${idC}.jsonl`)

  writeJsonl(fileA, [
    { type: "session", version: 3, id: idA, timestamp: "2026-12-14T08:00:00.000Z", cwd: "/repo" },
    { type: "message", id: "a1", parentId: null, timestamp: "2026-12-14T08:00:01.000Z", message: { role: "user", content: "ORIGINAL NORTH STAR: Build multi-tenant template library" } },
    { type: "message", id: "a2", parentId: "a1", timestamp: "2026-12-14T08:00:10.000Z", message: { role: "assistant", content: [{ type: "text", text: "Scoped v1." }], stopReason: "stop" } },
  ])
  // Session B referenced Session A manually via `ID: <uuid>` (no parentSession header)
  writeJsonl(fileB, [
    { type: "session", version: 3, id: idB, timestamp: "2026-12-15T08:00:00.000Z", cwd: "/repo" },
    { type: "message", id: "b1", parentId: null, timestamp: "2026-12-15T08:00:01.000Z", message: { role: "user", content: `ID: ${idA}\nContinue with room scoping` } },
    { type: "message", id: "b2", parentId: "b1", timestamp: "2026-12-15T08:00:10.000Z", message: { role: "assistant", content: [{ type: "text", text: "Added room scope." }], stopReason: "stop" } },
  ])
  // Session C links Session B via parentSession header (like /transfer-session)
  writeJsonl(fileC, [
    { type: "session", version: 3, id: idC, timestamp: "2026-12-16T08:00:00.000Z", cwd: "/repo", parentSession: fileB },
    { type: "message", id: "c1", parentId: null, timestamp: "2026-12-16T08:00:01.000Z", message: { role: "user", content: "Add REWE CI example templates" } },
    { type: "message", id: "c2", parentId: "c1", timestamp: "2026-12-16T08:00:10.000Z", message: { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" } },
  ])

  const packet = extractFromSessionFile(fileC, { sessionsRoot: join(root, "sessions") })
  assert.equal(packet.lineage.length, 2)
  assert.equal(packet.lineage[0].sessionId, idA)
  assert.match(packet.lineage[0].initialRequest, /ORIGINAL NORTH STAR: Build multi-tenant template library/)
  assert.equal(packet.lineage[1].sessionId, idB)

  const md = formatTransferPacketMarkdown(packet)
  assert.match(md, /## Lineage \(Chained Ancestor Sessions\)/)
  assert.match(md, /Root `01a20000-0000-7000-8000-0000000000aa`/)
})

test("attributes terminal abort accurately without leaking earlier turn answer onto interrupted request", (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-extract-abort-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, "2026-12-16T09-00-00-000Z_01a20000-0000-7000-8000-000000000002.jsonl")
  writeJsonl(file, [
    { type: "session", version: 3, id: "01a20000-0000-7000-8000-000000000002", timestamp: "2026-12-16T09:00:00.000Z", cwd: "/repo" },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-12-16T09:00:01.000Z", message: { role: "user", content: "Harmonize refresh buttons" } },
    { type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-16T09:00:10.000Z", message: { role: "assistant", content: [{ type: "text", text: "Harmonized refresh buttons in header." }], stopReason: "stop" } },
    { type: "message", id: "m3", parentId: "m2", timestamp: "2026-12-16T09:01:00.000Z", message: { role: "user", content: "Now install Biome and format everything" } },
    {
      type: "message",
      id: "m4",
      parentId: "m3",
      timestamp: "2026-12-16T09:01:05.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_err", name: "bash", arguments: { command: "npm install -D @biomejs/biome" } }],
        stopReason: "toolUse",
      },
    },
    { type: "message", id: "m5", parentId: "m4", timestamp: "2026-12-16T09:01:06.000Z", message: { role: "toolResult", toolCallId: "tc_err", isError: true, content: [{ type: "text", text: "npm ERR! 403 Forbidden" }] } },
    { type: "message", id: "m6", parentId: "m5", timestamp: "2026-12-16T09:01:10.000Z", message: { role: "assistant", content: [], stopReason: "aborted" } },
  ])

  const packet = extractFromSessionFile(file)
  assert.equal(packet.terminalState, "aborted_mid_turn")
  assert.equal(packet.turns[0].assistantReply, "Harmonized refresh buttons in header.")
  assert.equal(packet.turns[1].stopReason, "aborted")
  assert.equal(packet.turns[1].assistantReply, undefined)
  assert.ok(packet.artifacts.terminalErrors.some((e) => e.includes("403 Forbidden")))

  const md = formatTransferPacketMarkdown(packet)
  assert.match(md, /Terminal state:\*\* `aborted_mid_turn`/)
  assert.match(md, /Assistant \[ABORTED mid-turn\]/)
  assert.match(md, /403 Forbidden/)
})

test("preserves compaction summaries, redacts secrets, keeps local paths, and enforces maxChars", () => {
  const manager = SessionManager.inMemory("/Users/dev/project")
  manager.appendCompaction("Earlier work settled on OAuth PKCE and migrated 3 routes.", "root", 50000)
  for (let i = 1; i <= 25; i++) {
    manager.appendMessage({
      role: "user",
      content: i === 1
        ? "NORTH STAR: Harden auth in /Users/dev/project/src/auth.ts using glpat-secretToken1234567890 and api_key=superSecretKey99"
        : `Follow-up step ${i}: ` + "detail ".repeat(80),
      timestamp: i * 1000,
    })
    manager.appendMessage({
      role: "assistant",
      provider: "github-copilot",
      api: "anthropic-messages",
      model: "claude-sonnet-5.5",
      content: [{ type: "text", text: `Completed step ${i}: ` + "explanation ".repeat(80) }],
      stopReason: "stop",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: i * 1000 + 500,
    })
  }

  const packet = extractFromSessionEntries(
    {
      sessionId: manager.getSessionId(),
      cwd: "/Users/dev/project",
      leafId: manager.getLeafId(),
    },
    manager.getBranch(),
    manager.getEntries(),
  )

  assert.equal(packet.stats.compactionsOnBranch, 1)
  assert.equal(packet.stats.userTurns, 25)
  const md = formatTransferPacketMarkdown(packet, { maxChars: 4500 })
  assert.ok(md.length <= 4500, `packet exceeded budget: ${md.length}`)
  assert.match(md, /OAuth PKCE/)
  assert.match(md, /\/Users\/dev\/project\/src\/auth\.ts/)
  assert.doesNotMatch(md, /glpat-secretToken/)
  assert.doesNotMatch(md, /superSecretKey99/)
  assert.match(md, /\[REDACTED_TOKEN\]/)
  assert.match(md, /\[REDACTED_CREDENTIAL\]/)
  assert.match(md, /Follow-up step 25/)
})

test("redactText strips PEM keys, tokens, credentials, and base64 blobs while preserving URLs and paths", () => {
  const sample = [
    "Path: /Users/A200048/w/harness/pi-cache-guard/extensions/transfer-session.ts",
    "URL: https://code.dev.rewe.cloud/aise/project/lea/-/merge_requests/320",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    "Token: ghp_1234567890abcdef1234567890abcdef",
    "Header: Bearer abcdef1234567890",
    "Img: data:image/png;base64," + "A".repeat(60),
  ].join("\n")

  const out = redactText(sample)
  assert.match(out, /\/Users\/A200048\/w\/harness\/pi-cache-guard\/extensions\/transfer-session\.ts/)
  assert.match(out, /merge_requests\/320/)
  assert.doesNotMatch(out, /MIIEowIBAAKCAQEA/)
  assert.doesNotMatch(out, /ghp_123456/)
  assert.doesNotMatch(out, /abcdef1234567890/)
  assert.match(out, /\[REDACTED_PRIVATE_KEY\]/)
  assert.match(out, /\[REDACTED_TOKEN\]/)
  assert.match(out, /\[REDACTED_CREDENTIAL\]/)
  assert.match(out, /\[DATA_URI_OMITTED\]/)
  assert.equal(formatElapsed(90_000), "just now")
  assert.equal(formatElapsed(3 * 3600_000 + 15 * 60_000), "3h 15m ago")
})

test("omits recovered mid-turn errors on completed turns, trims JSON-escaped URLs, and tracks codemode file ops", (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-extract-polish-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, "2026-12-16T09-00-00-000Z_01a20000-0000-7000-8000-000000000003.jsonl")
  writeJsonl(file, [
    { type: "session", version: 3, id: "01a20000-0000-7000-8000-000000000003", timestamp: "2026-12-16T09:00:00.000Z", cwd: "/repo" },
    { type: "message", id: "p1", parentId: null, timestamp: "2026-12-16T09:00:01.000Z", message: { role: "user", content: "Update widget and check Confluence" } },
    {
      type: "message",
      id: "p2",
      parentId: "p1",
      timestamp: "2026-12-16T09:00:05.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_cm", name: "codemode", arguments: { code: 'await tools.edit({ path: "src/widget.ts", edits: [] })' } },
          { type: "toolCall", id: "tc_b", name: "bash", arguments: { command: "echo fail" } },
        ],
        stopReason: "toolUse",
      },
    },
    { type: "message", id: "p3", parentId: "p2", timestamp: "2026-12-16T09:00:06.000Z", message: { role: "toolResult", toolCallId: "tc_cm", isError: false, content: [{ type: "text", text: '{"url":"https://rewe.atlassian.net/wiki/spaces/ATools/pages/12345/Doc\\n**Extra"}' }] } },
    { type: "message", id: "p4", parentId: "p3", timestamp: "2026-12-16T09:00:07.000Z", message: { role: "toolResult", toolCallId: "tc_b", isError: true, content: [{ type: "text", text: "transient failure" }] } },
    { type: "message", id: "p5", parentId: "p4", timestamp: "2026-12-16T09:00:10.000Z", message: { role: "assistant", content: [{ type: "text", text: "Recovered and finished widget update." }], stopReason: "stop" } },
  ])

  const packet = extractFromSessionFile(file)
  assert.equal(packet.terminalState, "completed")
  assert.deepEqual(packet.artifacts.terminalErrors, [])
  assert.ok(packet.artifacts.filesTouched.some((f) => f.path === "src/widget.ts"))
  assert.ok(packet.artifacts.externalRefs.includes("https://rewe.atlassian.net/wiki/spaces/ATools/pages/12345/Doc"))
  assert.equal(packet.artifacts.externalRefs.some((r) => r.includes("**Extra")), false)
})
