import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent"

export const DEFAULT_MAX_PACKET_CHARS = 64_000
export const DEFAULT_MAX_CHAIN_DEPTH = 5
const MAX_NEWER_BRANCHES = 3
const MAX_JSONL_BYTES = 128 * 1024 * 1024

export type TerminalState = "completed" | "aborted_mid_turn" | "error" | "open_tail" | "empty"

export interface SessionMeta {
  sessionId: string
  sessionFile?: string
  cwd?: string
  timestamp?: string
  parentSession?: string
  leafId: string | null
}

export interface LineageNode {
  sessionId: string
  sessionFile?: string
  cwd?: string
  timestamp?: string
  initialRequest: string
  missing?: boolean
}

export interface TurnSummary {
  turn: number
  userLine: number
  user: string
  imageCount: number
  assistantLine?: number
  assistantReply?: string
  stopReason?: string
  userShell: string[]
  toolStubs: string[]
}

export interface FileTouch {
  path: string
  added: number
  removed: number
  ops: Array<"edit" | "write">
  errored: boolean
}

export interface TransferArtifacts {
  filesTouched: FileTouch[]
  skillsUsed: string[]
  externalRefs: string[]
  verifications: string[]
  terminalErrors: string[]
}

/** Work on a branch outside the active one whose last message is later than the active branch's. */
export interface NewerBranch {
  leafId: string
  leafLine: number
  endedAt: string
  userTurns: number
  lastUser?: { line: number; text: string }
  lastReply?: { line: number; text: string }
}

export interface TransferPacket {
  source: {
    sessionId: string
    sessionFile?: string
    cwd?: string
    leafId: string | null
    startedAt?: string
    endedAt?: string
    elapsedMs?: number
    elapsedLabel: string
  }
  stats: {
    activeEntries: number
    totalEntries: number
    forksInFile: number
    abortsOnBranch: number
    compactionsOnBranch: number
    userTurns: number
  }
  newerBranches: NewerBranch[]
  lineage: LineageNode[]
  terminalState: TerminalState
  compactionSummaries: string[]
  priorHandoffNotes: string[]
  turns: TurnSummary[]
  artifacts: TransferArtifacts
}

export interface ExtractOptions {
  leafId?: string | null
  maxChainDepth?: number
  nowMs?: number
  sessionsRoot?: string
}

export type TransferMode = "verbatim" | "fresh"

export interface FormatOptions {
  maxChars?: number
  mode?: TransferMode
}

type IndexedEntry = { line: number; entry: Record<string, any> }

const RE_PEM = /-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/g
const RE_KNOWN_TOKENS =
  /\b(?:glpat-[\w.-]{10,}|gh[pousr]_[\w]{10,}|AIza[\w-]{20,}|sk-[\w-]{16,}|ya29\.[\w.-]{20,}|xox[baprs]-[\w-]{10,}|eyJ[\w-]{16,}\.eyJ[\w-]{16,}\.[\w-]{10,})/g
const RE_CRED_KV =
  /\b(?:bearer\s+|(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|password|passwd|secret|client_secret)\s*[:=]\s*)["']?[^\s"',;]{4,}/gi
const RE_DATA_URI_B64 = /data:[^;\s]+;base64,[A-Za-z0-9+/=]{40,}/g
const RE_B64_BLOB = /(?<![A-Za-z0-9+/=/-])[A-Za-z0-9+_=]{140,}(?![A-Za-z0-9+/=])/g

const RE_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const RE_JSONL_PATH = /(?:\/|[A-Za-z]:\\)[^\s"'`<>|;(){}\[\],]+?\.jsonl\b/g
const RE_SKILL_TAG = /<skill\s+name="([^"]+)"/g
const RE_EXTERNAL_URL =
  /https?:\/\/[^\s"'`<>)\]\\]+(?:merge_requests\/\d+|work_items\/\d+|issues\/\d+|pull\/\d+|atlassian\.net\/[^\s"'`<>)\]\\]+|run\.rewe\.cloud[^\s"'`<>)\]\\]*|pipelines\/\d+|jobs\/\d+)/gi
const RE_CODEMODE_FILE_OP = /tools\.(edit|write)\(\s*\{[^}]*?\bpath\s*:\s*["'`]([^"'`\r\n]+)["'`]/g
const RE_TEST_CMD =
  /\b(pytest|vitest|jest|unittest|npm\s+test|pnpm\s+test|yarn\s+test|node\s+[^\n]*--test|go\s+test|cargo\s+test|mvn\s+test|gradle\s+test|playwright\s+test|ruff\s+check|mypy|tsc\b|biome\s+check|eslint)\b/i
const RE_BUILD_SHIP_CMD =
  /\b(npm\s+run\s+build|pnpm\s+build|yarn\s+build|cargo\s+build|go\s+build|docker\s+build|terraform\s+(?:plan|apply)|tofu\s+(?:plan|apply)|gcloud\s+run\s+deploy|git\s+commit\b|git\s+push\b|glab\s+mr\s+(?:create|merge|rebase|update)|gh\s+pr\s+(?:create|merge))\b/i
const RE_BRANCH_CMD =
  /\bgit\s+(?:checkout\s+(?:-b\s+)?|switch\s+(?:-c\s+)?|push\s+(?:-u\s+)?\S+\s+)([A-Za-z0-9._\/-]+)/g
const RE_PASS_LINE = /\b(\d+\s+passed|pass\s+\d+|ok\b|PASS\b|0 errors|All checks passed|smoke ok|Merged|Created)\b/i
const RE_FAIL_LINE =
  /\b(FAILED|FAIL\b|fail\s+[1-9]|AssertionError|Traceback|SyntaxError|TypeError|error TS\d+|npm ERR!|exit code [1-9]|rejected|CONFLICT)\b/i
const RE_TRANSFER_BOILERPLATE = /^Continue from the transferred session \(ID:\s*[0-9a-f-]+\b/i

export function redactText(text: string): string {
  if (!text) return ""
  return text
    .replace(RE_PEM, "[REDACTED_PRIVATE_KEY]")
    .replace(RE_KNOWN_TOKENS, "[REDACTED_TOKEN]")
    .replace(RE_CRED_KV, "[REDACTED_CREDENTIAL]")
    .replace(RE_DATA_URI_B64, "[DATA_URI_OMITTED]")
    .replace(RE_B64_BLOB, "[BASE64_OMITTED]")
}

export function middleTruncate(text: string, limit: number): string {
  if (text.length <= limit) return text
  if (limit <= 48) return text.slice(0, Math.max(0, limit - 1)) + "…"
  const head = Math.floor(limit * 0.64)
  const tail = Math.max(0, limit - head - 30)
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n[… ${omitted} chars omitted …]\n${text.slice(text.length - tail)}`
}

export function formatElapsed(elapsedMs: number | undefined): string {
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return "unknown"
  const mins = Math.floor(elapsedMs / 60_000)
  if (mins < 2) return "just now"
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 48) return remMins > 0 ? `${hours}h ${remMins}m ago` : `${hours}h ago`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h ago` : `${days}d ago`
}

function parseIsoMs(ts: unknown): number | undefined {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts
  if (typeof ts !== "string" || !ts) return undefined
  const ms = Date.parse(ts)
  return Number.isFinite(ms) ? ms : undefined
}

function extractTextAndImages(content: unknown): { text: string; imageCount: number } {
  if (typeof content === "string") return { text: content, imageCount: 0 }
  if (!Array.isArray(content)) return { text: "", imageCount: 0 }
  const parts: string[] = []
  let imageCount = 0
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text)
    else if (block.type === "image") imageCount += 1
  }
  return { text: parts.join("\n"), imageCount }
}

function extractToolCalls(content: unknown): Array<{ id?: string; name: string; args: Record<string, any> }> {
  if (!Array.isArray(content)) return []
  const calls: Array<{ id?: string; name: string; args: Record<string, any> }> = []
  for (const block of content) {
    if (!block || typeof block !== "object" || block.type !== "toolCall") continue
    const name = typeof block.name === "string" ? block.name : "unknown"
    const args = block.arguments && typeof block.arguments === "object" ? block.arguments : {}
    const id = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : undefined
    calls.push({ id, name, args })
  }
  return calls
}

function lineDelta(oldText: string, newText: string): { added: number; removed: number } {
  const oldLines = oldText ? oldText.split(/\r?\n/) : []
  const newLines = newText ? newText.split(/\r?\n/) : []
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++
  let suffix = 0
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }
  return {
    removed: Math.max(0, oldLines.length - prefix - suffix),
    added: Math.max(0, newLines.length - prefix - suffix),
  }
}

function computeEditDelta(args: Record<string, any>): { added: number; removed: number } {
  const pairs: Array<[string, string]> = []
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (item && typeof item === "object") {
        pairs.push([String(item.oldText ?? item.old_str ?? ""), String(item.newText ?? item.new_str ?? "")])
      }
    }
  } else if ("oldText" in args || "newText" in args) {
    pairs.push([String(args.oldText ?? ""), String(args.newText ?? "")])
  } else if ("old_str" in args || "new_str" in args) {
    pairs.push([String(args.old_str ?? ""), String(args.new_str ?? "")])
  }
  let added = 0
  let removed = 0
  for (const [oldText, newText] of pairs) {
    const delta = lineDelta(oldText, newText)
    added += delta.added
    removed += delta.removed
  }
  return { added, removed }
}

function compactSnippet(value: unknown, limit: number): string {
  const clean = redactText(String(value ?? "")).replace(/\s+/g, " ").trim()
  if (!clean) return ""
  return clean.length <= limit ? clean : clean.slice(0, Math.max(0, limit - 1)) + "…"
}

function formatToolCallStub(
  call: { name: string; args: Record<string, any> },
  resText: string,
  isErr: boolean,
): string {
  const low = call.name.toLowerCase()
  const errSuffix = isErr ? ` [${summarizeResult(resText, true).slice(0, 80)}]` : ""
  if (low === "read") {
    const p = compactSnippet(call.args.path ?? call.args.file_path ?? "", 90)
    return p ? `read \`${p}\` (not in context)${errSuffix}` : `read (not in context)${errSuffix}`
  }
  if (low === "edit" || low === "multi_edit" || low === "apply_patch") {
    const p = compactSnippet(call.args.path ?? call.args.file_path ?? "", 90)
    const delta = computeEditDelta(call.args)
    const deltaLabel = delta.added || delta.removed ? ` (+${delta.added}/-${delta.removed})` : ""
    return p ? `edit \`${p}\`${deltaLabel}${errSuffix}` : `edit${deltaLabel}${errSuffix}`
  }
  if (low === "write") {
    const p = compactSnippet(call.args.path ?? call.args.file_path ?? "", 90)
    const content = String(call.args.content ?? "")
    const lines = content ? content.split(/\r?\n/).length : 0
    return p ? `write \`${p}\` (+${lines} lines)${errSuffix}` : `write (+${lines} lines)${errSuffix}`
  }
  if (low === "bash") {
    const cmd = compactSnippet(call.args.command ?? "", 72)
    const summary = summarizeResult(resText, isErr)
    const shortStatus = summary.length <= 72 ? summary : summary.slice(0, 71) + "…"
    return cmd ? `bash \`${cmd}\` -> ${shortStatus} (output not in context)` : `bash -> ${shortStatus} (output not in context)`
  }
  if (low === "grep") {
    const pat = compactSnippet(call.args.pattern ?? "", 48)
    const p = compactSnippet(call.args.path ?? "", 56)
    const target = p ? ` in \`${p}\`` : ""
    return pat ? `grep \`${pat}\`${target} (not in context)${errSuffix}` : `grep${target} (not in context)${errSuffix}`
  }
  if (low === "find" || low === "ls") {
    const hint = compactSnippet(call.args.pattern ?? call.args.path ?? "", 64)
    return hint ? `${low} \`${hint}\` (not in context)${errSuffix}` : `${low} (not in context)${errSuffix}`
  }
  if (low === "codemode") {
    const codeRaw = String(call.args.code ?? "")
    const ops: string[] = []
    for (const opMatch of codeRaw.matchAll(RE_CODEMODE_FILE_OP)) {
      const target = compactSnippet(opMatch[2], 56)
      if (target) ops.push(`${opMatch[1]} \`${target}\``)
    }
    if (ops.length) {
      const shown = ops.slice(0, 3).join(", ") + (ops.length > 3 ? `, +${ops.length - 3}` : "")
      return `codemode (${shown}) -> ${isErr ? summarizeResult(resText, true).slice(0, 64) : "OK"} (output not in context)`
    }
    const firstLine = compactSnippet(
      codeRaw.split(/\r?\n/).find((line) => line.trim() && !line.trim().startsWith("//")) ?? "",
      64,
    )
    return firstLine
      ? `codemode \`${firstLine}\` -> ${isErr ? summarizeResult(resText, true).slice(0, 64) : "OK"} (output not in context)`
      : `codemode -> ${isErr ? summarizeResult(resText, true).slice(0, 64) : "OK"} (output not in context)`
  }
  const firstArg = Object.values(call.args).find((v) => typeof v === "string" && v.trim())
  const argHint = firstArg ? ` \`${compactSnippet(firstArg, 64)}\`` : ""
  return `${call.name}${argHint} (not in context)${errSuffix}`
}

function summarizeResult(text: string, isError: boolean): string {
  const clean = redactText(text).trim()
  if (!clean) return isError ? "ERR" : "OK"
  const lines = clean.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (isError) {
    const tail = lines.slice(-2).join(" | ")
    return `ERR: ${tail.slice(0, 160)}`
  }
  const interesting = lines.filter((line) => RE_PASS_LINE.test(line) || RE_FAIL_LINE.test(line))
  const chosen = (interesting.length ? interesting : lines).slice(-2).join(" | ")
  return `OK: ${chosen.slice(0, 160)}`
}

function countForks(entries: Array<Record<string, any>>): number {
  const children = new Map<string, number>()
  for (const entry of entries) {
    const pid = entry.parentId
    if (typeof pid === "string" && pid) children.set(pid, (children.get(pid) ?? 0) + 1)
  }
  let forks = 0
  for (const count of children.values()) {
    if (count > 1) forks += 1
  }
  return forks
}

function messageTimeMs(entry: Record<string, any>): number | undefined {
  if (entry.type !== "message") return undefined
  return parseIsoMs(entry.timestamp ?? entry.message?.timestamp)
}

/**
 * Find branches with messages later than the active branch's last message, newest first.
 * Each subtree hanging off the active branch yields at most one result: the path to its latest message.
 */
function collectNewerBranches(branch: IndexedEntry[], allEntries: IndexedEntry[]): NewerBranch[] {
  const activeIds = new Set(branch.map((item) => item.entry.id))
  const activeEnd = branch.reduce((max, { entry }) => Math.max(max, messageTimeMs(entry) ?? -Infinity), -Infinity)
  const byId = new Map<string, IndexedEntry>()
  for (const item of allEntries) {
    if (typeof item.entry.id === "string" && item.entry.id) byId.set(item.entry.id, item)
  }

  const pathOutsideActive = (leaf: IndexedEntry): IndexedEntry[] => {
    const path: IndexedEntry[] = []
    const seen = new Set<string>()
    let cursor: IndexedEntry | undefined = leaf
    while (cursor && !activeIds.has(cursor.entry.id) && !seen.has(cursor.entry.id)) {
      seen.add(cursor.entry.id)
      path.push(cursor)
      cursor = byId.get(cursor.entry.parentId)
    }
    return path.reverse()
  }

  const newer = allEntries
    .filter(({ entry }) => typeof entry.id === "string" && !activeIds.has(entry.id))
    .map((item) => ({ item, ms: messageTimeMs(item.entry) }))
    .filter((candidate): candidate is { item: IndexedEntry; ms: number } => (candidate.ms ?? -Infinity) > activeEnd)
    .sort((a, b) => b.ms - a.ms || b.item.line - a.item.line)

  const claimedRoots = new Set<string>()
  const result: NewerBranch[] = []
  for (const { item, ms } of newer) {
    const path = pathOutsideActive(item)
    const rootId = path[0].entry.id
    if (claimedRoots.has(rootId)) continue
    claimedRoots.add(rootId)

    let userTurns = 0
    let lastUser: NewerBranch["lastUser"]
    let lastReply: NewerBranch["lastReply"]
    for (const { line, entry } of path) {
      const role = entry.type === "message" ? entry.message?.role : undefined
      if (role !== "user" && role !== "assistant") continue
      const text = redactText(extractTextAndImages(entry.message.content).text).replace(/\s+/g, " ").trim()
      if (role === "user") {
        userTurns += 1
        lastUser = { line, text }
        lastReply = undefined
      } else if (text) {
        lastReply = { line, text }
      }
    }
    result.push({
      leafId: item.entry.id,
      leafLine: item.line,
      endedAt: new Date(ms).toISOString(),
      userTurns,
      lastUser,
      lastReply,
    })
  }
  return result
}

function reconstructActiveBranch(allEntries: IndexedEntry[], leafId?: string | null): {
  branch: IndexedEntry[]
  resolvedLeafId: string | null
} {
  const byId = new Map<string, IndexedEntry>()
  let lastWithId: IndexedEntry | undefined
  for (const item of allEntries) {
    if (typeof item.entry.id === "string" && item.entry.id) {
      byId.set(item.entry.id, item)
      lastWithId = item
    }
  }
  const start = (leafId && byId.get(leafId)) || lastWithId
  if (!start) return { branch: allEntries, resolvedLeafId: null }

  const branch: IndexedEntry[] = []
  const seen = new Set<string>()
  let cursor: IndexedEntry | undefined = start
  while (cursor) {
    const id = cursor.entry.id
    if (typeof id === "string") {
      if (seen.has(id)) break
      seen.add(id)
    }
    branch.push(cursor)
    const pid: unknown = cursor.entry.parentId
    cursor = typeof pid === "string" && pid ? byId.get(pid) : undefined
  }
  branch.reverse()
  return { branch, resolvedLeafId: start.entry.id ?? null }
}

function readRegularJsonl(path: string): { header: Partial<SessionHeader>; entries: IndexedEntry[] } | undefined {
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_JSONL_BYTES) return undefined
    const raw = readFileSync(path, "utf8")
    const lines = raw.split(/\r?\n/)
    let header: Partial<SessionHeader> = {}
    const entries: IndexedEntry[] = []
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (!trimmed) continue
      let parsed: any
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== "object") continue
      if (i === 0 && parsed.type === "session") {
        header = parsed
      } else {
        entries.push({ line: i + 1, entry: parsed })
      }
    }
    return { header, entries }
  } catch {
    return undefined
  }
}

function extractReferencedSessionTargets(
  text: string,
  selfSessionId: string,
  currentSessionFile?: string,
  sessionsRoot?: string,
): Array<{ sessionId?: string; sessionFile?: string }> {
  if (!text) return []
  const targets: Array<{ sessionId?: string; sessionFile?: string }> = []
  const seenPaths = new Set<string>()
  const seenIds = new Set<string>([selfSessionId.toLowerCase()])

  // Match explicit .jsonl paths first (handles line-wrapped clipboard paths after stripping internal spaces only when exact fails).
  for (const match of text.matchAll(RE_JSONL_PATH)) {
    const candidate = match[0]
    if (seenPaths.has(candidate)) continue
    seenPaths.add(candidate)
    const idMatch = candidate.match(RE_UUID)
    const id = idMatch?.[idMatch.length - 1]?.toLowerCase()
    if (id && seenIds.has(id)) continue
    if (id) seenIds.add(id)
    targets.push({ sessionId: id, sessionFile: candidate })
  }

  // Match explicit `ID: <uuid>` or bare UUIDs referencing a sibling session, excluding screenshot clipboard filenames.
  for (const match of text.matchAll(RE_UUID)) {
    const uuid = match[0].toLowerCase()
    if (seenIds.has(uuid)) continue
    const idx = match.index ?? 0
    const around = text.slice(Math.max(0, idx - 24), idx + uuid.length + 12).toLowerCase()
    if (around.includes("clipboard-") || (around.includes("paste-") && around.includes(".png"))) continue
    seenIds.add(uuid)
    const resolved = findSessionFileById(uuid, currentSessionFile, sessionsRoot)
    if (resolved || /id\s*:\s*$/i.test(text.slice(Math.max(0, idx - 12), idx))) {
      targets.push({ sessionId: uuid, sessionFile: resolved })
    }
  }
  return targets
}

function findSessionFileById(uuid: string, currentSessionFile?: string, sessionsRoot?: string): string | undefined {
  const suffix = `_${uuid}.jsonl`
  const dirsToCheck = new Set<string>()
  if (currentSessionFile) dirsToCheck.add(dirname(resolve(currentSessionFile)))
  const root = sessionsRoot ?? (currentSessionFile ? dirname(dirname(resolve(currentSessionFile))) : undefined)

  for (const dir of dirsToCheck) {
    const found = findInDir(dir, suffix)
    if (found) return found
  }
  if (root) {
    try {
      const entries = readdirSync(root, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const dir = join(root, entry.name)
        if (dirsToCheck.has(dir)) continue
        const found = findInDir(dir, suffix)
        if (found) return found
      }
    } catch {
      // Missing or unreadable sessions root is non-fatal.
    }
  }
  return undefined
}

function findInDir(dir: string, suffix: string): string | undefined {
  try {
    for (const name of readdirSync(dir)) {
      if (name.toLowerCase().endsWith(suffix)) return join(dir, name)
    }
  } catch {
    return undefined
  }
  return undefined
}

function stripTransferFocus(text: string): string {
  const trimmed = text.trim()
  if (!RE_TRANSFER_BOILERPLATE.test(trimmed)) return trimmed
  const marker = "and then handle this request:\n\n"
  const idx = trimmed.indexOf(marker)
  if (idx >= 0) return trimmed.slice(idx + marker.length).trim()
  return ""
}

function firstMeaningfulUserText(branch: IndexedEntry[]): string {
  for (const { entry } of branch) {
    if (entry.type !== "message" || entry.message?.role !== "user") continue
    const { text } = extractTextAndImages(entry.message.content)
    const stripped = stripTransferFocus(redactText(text))
    if (stripped) return stripped
  }
  return ""
}

function canonicalOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function collectLineage(
  meta: SessionMeta,
  firstUserRaw: string,
  maxDepth: number,
  sessionsRoot?: string,
): LineageNode[] {
  const ancestors: LineageNode[] = []
  const visited = new Set<string>()
  if (meta.sessionId) visited.add(meta.sessionId.toLowerCase())
  if (meta.sessionFile) visited.add(canonicalOrSelf(meta.sessionFile))

  let nextFile = meta.parentSession
  let nextId: string | undefined
  let cursorFile = meta.sessionFile
  let cursorFirstUser = firstUserRaw

  for (let depth = 0; depth < maxDepth; depth++) {
    if (!nextFile && cursorFirstUser) {
      const refs = extractReferencedSessionTargets(
        cursorFirstUser,
        nextId ?? meta.sessionId,
        cursorFile,
        sessionsRoot,
      )
      if (refs.length > 0) {
        nextFile = refs[0].sessionFile
        nextId = refs[0].sessionId
      }
    }
    if (!nextFile && !nextId) break

    const canon = nextFile ? canonicalOrSelf(nextFile) : undefined
    if ((canon && visited.has(canon)) || (nextId && visited.has(nextId.toLowerCase()))) break
    if (canon) visited.add(canon)
    if (nextId) visited.add(nextId.toLowerCase())

    const parsed = nextFile ? readRegularJsonl(nextFile) : undefined
    if (!parsed) {
      ancestors.push({
        sessionId: nextId ?? (nextFile ? basename(nextFile, ".jsonl") : "unknown"),
        sessionFile: nextFile,
        initialRequest: "",
        missing: true,
      })
      break
    }

    const headerId = typeof parsed.header.id === "string" ? parsed.header.id : nextId ?? basename(nextFile!, ".jsonl")
    visited.add(headerId.toLowerCase())
    const { branch } = reconstructActiveBranch(parsed.entries)
    const firstRaw = (() => {
      for (const { entry } of branch) {
        if (entry.type === "message" && entry.message?.role === "user") {
          return extractTextAndImages(entry.message.content).text
        }
      }
      return ""
    })()

    const meaningful = firstMeaningfulUserText(branch)
    ancestors.push({
      sessionId: headerId,
      sessionFile: nextFile,
      cwd: typeof parsed.header.cwd === "string" ? parsed.header.cwd : undefined,
      timestamp: typeof parsed.header.timestamp === "string" ? parsed.header.timestamp : undefined,
      initialRequest: middleTruncate(meaningful || "(continued without new prompt)", 600),
    })

    cursorFile = nextFile
    cursorFirstUser = firstRaw
    nextFile = typeof parsed.header.parentSession === "string" ? parsed.header.parentSession : undefined
    nextId = undefined
  }

  ancestors.reverse()
  return ancestors
}

function addExternalRefs(text: string, refs: Set<string>) {
  if (!text) return
  for (const match of text.matchAll(RE_EXTERNAL_URL)) {
    refs.add(match[0].replace(/[.,;:]+$/, ""))
  }
}

function extractCore(
  meta: SessionMeta,
  branch: IndexedEntry[],
  allEntries: IndexedEntry[],
  opts: ExtractOptions,
): TransferPacket {
  const toolResults = new Map<string, { isError: boolean; text: string }>()
  for (const { entry } of branch) {
    if (entry.type !== "message" || entry.message?.role !== "toolResult") continue
    const msg = entry.message
    const id = typeof msg.toolCallId === "string" ? msg.toolCallId : typeof msg.id === "string" ? msg.id : undefined
    if (!id) continue
    const { text } = extractTextAndImages(msg.content)
    toolResults.set(id, { isError: Boolean(msg.isError), text })
  }

  const turns: TurnSummary[] = []
  const compactionSummaries: string[] = []
  const priorHandoffNotes: string[] = []
  const filesMap = new Map<string, FileTouch>()
  const skills = new Set<string>()
  const externalRefs = new Set<string>()
  const verifications: string[] = []
  const lastTurnErrors: string[] = []

  let abortsOnBranch = 0
  let compactionsOnBranch = 0
  let firstUserRaw = ""
  let startedAt = meta.timestamp
  let endedAt = meta.timestamp
  let currentTurn: TurnSummary | undefined
  let currentTurnErrors: string[] = []

  const touchFile = (path: string, op: "edit" | "write", added: number, removed: number, errored: boolean) => {
    const cleanPath = redactText(path).trim()
    if (!cleanPath) return
    const existing = filesMap.get(cleanPath)
    if (existing) {
      existing.added += added
      existing.removed += removed
      if (!existing.ops.includes(op)) existing.ops.push(op)
      existing.errored = existing.errored || errored
    } else {
      filesMap.set(cleanPath, { path: cleanPath, added, removed, ops: [op], errored })
    }
  }

  for (const { line, entry } of branch) {
    const ts = entry.timestamp ?? entry.message?.timestamp
    if (typeof ts === "string" && ts) {
      if (!startedAt) startedAt = ts
      endedAt = ts
    }

    if (entry.type === "compaction") {
      compactionsOnBranch += 1
      if (typeof entry.summary === "string" && entry.summary.trim()) {
        compactionSummaries.push(redactText(entry.summary.trim()))
      }
      continue
    }

    if (entry.type === "branch_summary") {
      if (typeof entry.summary === "string" && entry.summary.trim()) {
        compactionSummaries.push(redactText(entry.summary.trim()))
      }
      continue
    }

    if (entry.type === "custom_message") {
      if (entry.customType === "cache-guard.handoff-context") {
        const { text } = extractTextAndImages(entry.content)
        if (text.trim()) priorHandoffNotes.push(redactText(text.trim()))
      }
      continue
    }

    if (entry.type !== "message" || !entry.message) continue
    const msg = entry.message
    const role = msg.role

    if (role === "user") {
      const { text, imageCount } = extractTextAndImages(msg.content)
      if (!firstUserRaw) firstUserRaw = text
      for (const match of text.matchAll(RE_SKILL_TAG)) skills.add(match[1])
      addExternalRefs(text, externalRefs)
      currentTurnErrors = []
      currentTurn = {
        turn: turns.length + 1,
        userLine: line,
        user: redactText(text).trim(),
        imageCount,
        userShell: [],
        toolStubs: [],
      }
      turns.push(currentTurn)
      continue
    }

    if (role === "bashExecution") {
      const cmd = redactText(String(msg.command ?? extractTextAndImages(msg.content).text)).trim()
      if (cmd && currentTurn) currentTurn.userShell.push(cmd.slice(0, 140))
      continue
    }

    if (role === "assistant") {
      const { text } = extractTextAndImages(msg.content)
      const calls = extractToolCalls(msg.content)
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined
      if (stopReason === "aborted") abortsOnBranch += 1

      const cleanText = redactText(text).trim()
      addExternalRefs(cleanText, externalRefs)

      if (currentTurn) {
        if (stopReason === "aborted" || stopReason === "error") {
          currentTurn.stopReason = stopReason
          if (cleanText && !currentTurn.assistantReply) {
            currentTurn.assistantLine = line
            currentTurn.assistantReply = cleanText
          }
          if (stopReason === "error" && typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
            currentTurnErrors.push(`assistant error: ${redactText(msg.errorMessage.trim()).slice(0, 180)}`)
          }
        } else if (cleanText && (!calls.length || stopReason === "stop")) {
          currentTurn.assistantLine = line
          currentTurn.assistantReply = cleanText
          currentTurn.stopReason = stopReason ?? "stop"
        } else if (cleanText && !currentTurn.assistantReply) {
          currentTurn.assistantLine = line
          currentTurn.assistantReply = cleanText
          currentTurn.stopReason = stopReason
        }
      }

      for (const call of calls) {
        const res = call.id ? toolResults.get(call.id) : undefined
        const isErr = Boolean(res?.isError)
        const resText = res?.text ?? ""
        const low = call.name.toLowerCase()

        if (isErr && resText.trim()) {
          currentTurnErrors.push(`${call.name}: ${summarizeResult(resText, true)}`)
        }

        if (currentTurn) {
          const stub = formatToolCallStub(call, resText, isErr)
          if (stub && !currentTurn.toolStubs.includes(stub)) {
            currentTurn.toolStubs.push(stub)
          }
        }

        if (low === "edit" || low === "multi_edit" || low === "apply_patch") {
          const p = String(call.args.path ?? call.args.file_path ?? "")
          const delta = computeEditDelta(call.args)
          touchFile(p, "edit", delta.added, delta.removed, isErr)
        } else if (low === "write") {
          const p = String(call.args.path ?? call.args.file_path ?? "")
          const content = String(call.args.content ?? "")
          const lines = content ? content.split(/\r?\n/).length : 0
          touchFile(p, "write", lines, 0, isErr)
        } else if (low === "read") {
          const p = String(call.args.path ?? call.args.file_path ?? "")
          if (/(?:^|[\\/])SKILL\.md$/i.test(p)) {
            const skillName = basename(dirname(p))
            skills.add(skillName && skillName !== "." ? `${skillName} (${p})` : p)
          }
        } else if (low === "bash" || low === "codemode") {
          const cmdRaw = String(call.args.command ?? call.args.code ?? "")
          addExternalRefs(cmdRaw, externalRefs)
          addExternalRefs(resText, externalRefs)
          for (const branchMatch of cmdRaw.matchAll(RE_BRANCH_CMD)) {
            const branchName = branchMatch[1]
            if (branchName && !branchName.startsWith("-") && branchName !== "HEAD") {
              externalRefs.add(`branch:${branchName}`)
            }
          }
          if (low === "codemode") {
            for (const opMatch of cmdRaw.matchAll(RE_CODEMODE_FILE_OP)) {
              touchFile(opMatch[2], opMatch[1] as "edit" | "write", 0, 0, isErr)
            }
          }
          if (low === "bash" && (RE_TEST_CMD.test(cmdRaw) || RE_BUILD_SHIP_CMD.test(cmdRaw))) {
            const compactCmd = redactText(cmdRaw).replace(/\s+/g, " ").trim().slice(0, 110)
            const entryText = `\`${compactCmd}\` -> ${summarizeResult(resText, isErr)}`
            verifications.push(entryText)
          }
        }
      }
    }
  }

  let terminalState: TerminalState = "empty"
  const lastTurn = turns.at(-1)
  if (lastTurn) {
    if (lastTurn.stopReason === "aborted") terminalState = "aborted_mid_turn"
    else if (lastTurn.stopReason === "error") terminalState = "error"
    else if (lastTurn.assistantReply) terminalState = "completed"
    else terminalState = "open_tail"
  }

  // Only surface unresolved tool errors from interrupted or errored terminal turns.
  if (terminalState !== "completed" && terminalState !== "empty") {
    for (const err of currentTurnErrors.slice(-3)) lastTurnErrors.push(err)
  }

  const nowMs = opts.nowMs ?? Date.now()
  const endedMs = parseIsoMs(endedAt)
  const elapsedMs = endedMs !== undefined ? Math.max(0, nowMs - endedMs) : undefined
  const lineage = collectLineage(meta, firstUserRaw, opts.maxChainDepth ?? DEFAULT_MAX_CHAIN_DEPTH, opts.sessionsRoot)

  return {
    source: {
      sessionId: meta.sessionId,
      sessionFile: meta.sessionFile,
      cwd: meta.cwd,
      leafId: meta.leafId,
      startedAt,
      endedAt,
      elapsedMs,
      elapsedLabel: formatElapsed(elapsedMs),
    },
    stats: {
      activeEntries: branch.length,
      totalEntries: allEntries.length,
      forksInFile: countForks(allEntries.map((item) => item.entry)),
      abortsOnBranch,
      compactionsOnBranch,
      userTurns: turns.length,
    },
    newerBranches: collectNewerBranches(branch, allEntries),
    lineage,
    terminalState,
    compactionSummaries,
    priorHandoffNotes: lineage.length === 0 ? priorHandoffNotes : [],
    turns,
    artifacts: {
      filesTouched: [...filesMap.values()],
      skillsUsed: [...skills],
      externalRefs: [...externalRefs].slice(0, 20),
      verifications: verifications.slice(-10),
      terminalErrors: lastTurnErrors,
    },
  }
}

/**
 * Extract a TransferPacket directly from live SessionManager entries (supports file-less sessions).
 *
 * A SessionManager only knows the entries its own process loaded or wrote. When two Pi processes have the
 * same session open, the file also holds the other process's branch, so saved entries are merged in.
 */
export function extractFromSessionEntries(
  meta: SessionMeta,
  branchEntries: readonly SessionEntry[],
  allEntries: readonly SessionEntry[] = branchEntries,
  opts: ExtractOptions = {},
): TransferPacket {
  const saved = meta.sessionFile ? readRegularJsonl(meta.sessionFile) : undefined
  const merged: IndexedEntry[] = saved?.header.id === meta.sessionId ? [...saved.entries] : []
  const lineById = new Map<string, number>(merged.map(({ line, entry }) => [entry.id, line]))
  allEntries.forEach((entry, idx) => {
    if (!entry || lineById.has(entry.id)) return
    lineById.set(entry.id, idx + 2)
    merged.push({ line: idx + 2, entry: entry as Record<string, any> })
  })
  const branch: IndexedEntry[] = branchEntries.map((entry, idx) => ({
    line: lineById.get(entry.id) ?? idx + 2,
    entry: entry as Record<string, any>,
  }))
  return extractCore(meta, branch, merged, opts)
}

/** Extract a TransferPacket from a saved Pi session JSONL file, reconstructing its active parentId branch. */
export function extractFromSessionFile(sessionFile: string, opts: ExtractOptions = {}): TransferPacket {
  const parsed = readRegularJsonl(sessionFile)
  if (!parsed) throw new Error(`Cannot read regular session JSONL file: ${sessionFile}`)
  const { branch, resolvedLeafId } = reconstructActiveBranch(parsed.entries, opts.leafId)
  const meta: SessionMeta = {
    sessionId: typeof parsed.header.id === "string" ? parsed.header.id : basename(sessionFile, ".jsonl"),
    sessionFile,
    cwd: typeof parsed.header.cwd === "string" ? parsed.header.cwd : undefined,
    timestamp: typeof parsed.header.timestamp === "string" ? parsed.header.timestamp : undefined,
    parentSession: typeof parsed.header.parentSession === "string" ? parsed.header.parentSession : undefined,
    leafId: resolvedLeafId,
  }
  return extractCore(meta, branch, parsed.entries, opts)
}

function renderTurnBlock(
  t: TurnSummary,
  userLimit: number,
  asstLimit: number,
  includeAssistant: boolean,
  stubLimit = 0,
): string {
  const imgTag = t.imageCount > 0 ? ` [+${t.imageCount} image${t.imageCount === 1 ? "" : "s"}]` : ""
  const userBody = middleTruncate(t.user || "(empty)", userLimit)
  const lines = [`- **[L${t.userLine}] User (turn ${t.turn})${imgTag}:** ${userBody}`]
  if (t.userShell.length) {
    lines.push(`  - User shell: ${t.userShell.map((c) => `\`${c}\``).join(", ")}`)
  }
  if (stubLimit > 0 && t.toolStubs.length) {
    const shown = t.toolStubs.slice(0, stubLimit)
    const hidden = t.toolStubs.length - shown.length
    lines.push(`  - **Actions:** ${shown.join(" · ")}${hidden > 0 ? ` · (+${hidden} more)` : ""}`)
  }
  if (includeAssistant) {
    if (t.stopReason === "aborted") {
      const partial = t.assistantReply ? ` Partial before abort: ${middleTruncate(t.assistantReply, Math.min(asstLimit, 280))}` : ""
      lines.push(`  - **Assistant [ABORTED mid-turn]:** Request was interrupted before completion.${partial}`)
    } else if (t.stopReason === "error") {
      const partial = t.assistantReply ? ` Partial: ${middleTruncate(t.assistantReply, Math.min(asstLimit, 280))}` : ""
      lines.push(`  - **Assistant [ERROR]:** Turn ended with an error.${partial}`)
    } else if (t.assistantReply) {
      const lineTag = t.assistantLine ? `[L${t.assistantLine}] ` : ""
      lines.push(`  - **${lineTag}Assistant:** ${middleTruncate(t.assistantReply, asstLimit)}`)
    } else {
      lines.push(`  - **Assistant [NO COMPLETED REPLY]:** No completed assistant answer recorded for this turn.`)
    }
  }
  return lines.join("\n")
}

/** Render a bounded Markdown Transfer Packet prioritizing verbatim user prompts, inline tool stubs, recent turns, and artifacts. */
export function formatTransferPacketMarkdown(packet: TransferPacket, opts: FormatOptions = {}): string {
  const maxChars = Math.max(2_000, opts.maxChars ?? DEFAULT_MAX_PACKET_CHARS)
  const mode: TransferMode = opts.mode ?? "verbatim"

  const headerLines = [
    "# Deterministic Session Transfer Packet",
    "",
    `- **Source session ID:** \`${packet.source.sessionId}\``,
    ...(packet.source.sessionFile ? [`- **Source session file:** \`${packet.source.sessionFile}\``] : []),
    ...(packet.source.cwd ? [`- **Source CWD:** \`${packet.source.cwd}\``] : []),
    ...(packet.source.endedAt ? [`- **Last activity:** ${packet.source.endedAt} (${packet.source.elapsedLabel})`] : []),
    `- **Active branch:** ${packet.stats.userTurns} user turn${packet.stats.userTurns === 1 ? "" : "s"} · ${packet.stats.activeEntries}/${packet.stats.totalEntries} entries` +
      (packet.stats.forksInFile ? ` · ${packet.stats.forksInFile} fork${packet.stats.forksInFile === 1 ? "" : "s"} skipped` : "") +
      (packet.stats.abortsOnBranch ? ` · ${packet.stats.abortsOnBranch} abort${packet.stats.abortsOnBranch === 1 ? "" : "s"}` : "") +
      (packet.stats.compactionsOnBranch ? ` · ${packet.stats.compactionsOnBranch} compaction${packet.stats.compactionsOnBranch === 1 ? "" : "s"}` : ""),
    `- **Terminal state:** \`${packet.terminalState}\``,
  ]

  const newerBranchLines: string[] = []
  if (packet.newerBranches.length > 0) {
    newerBranchLines.push(
      "",
      "## Newer Work on Skipped Branches",
      "Not part of the active branch. Commits, releases or file changes made there may still apply, so check them against live state.",
    )
    for (const b of packet.newerBranches.slice(0, MAX_NEWER_BRANCHES)) {
      const turns = `${b.userTurns} user turn${b.userTurns === 1 ? "" : "s"}`
      newerBranchLines.push(`- **Branch ending at L${b.leafLine}** (\`${b.leafId}\`) · ${turns} · last activity ${b.endedAt}`)
      if (b.lastUser) newerBranchLines.push(`  - **[L${b.lastUser.line}] Last user message:** ${middleTruncate(b.lastUser.text || "(empty)", 240)}`)
      newerBranchLines.push(
        b.lastReply
          ? `  - **[L${b.lastReply.line}] Last reply:** ${middleTruncate(b.lastReply.text, 500)}`
          : "  - **Last reply:** none recorded",
      )
    }
    const hidden = packet.newerBranches.length - MAX_NEWER_BRANCHES
    if (hidden > 0) newerBranchLines.push(`- (+${hidden} more; inspect the source session file)`)
  }

  const lineageLines: string[] = []
  if (packet.lineage.length > 0) {
    lineageLines.push("", "## Lineage (Chained Ancestor Sessions)")
    packet.lineage.forEach((node, idx) => {
      const role = idx === 0 ? "Root" : `Hop ${idx + 1}`
      if (node.missing) {
        lineageLines.push(`- **${role} \`${node.sessionId}\`:** *(source file not found on disk)*`)
      } else {
        const fileNote = node.sessionFile ? ` · \`${node.sessionFile}\`` : ""
        lineageLines.push(`- **${role} \`${node.sessionId}\`**${fileNote}: ${middleTruncate(node.initialRequest, 420)}`)
      }
    })
  }

  const compactionLines: string[] = []
  if (packet.compactionSummaries.length > 0) {
    compactionLines.push("", "## Compaction & Branch Summaries")
    for (const summary of packet.compactionSummaries.slice(-2)) {
      compactionLines.push(middleTruncate(summary, 1_100))
    }
  } else if (packet.priorHandoffNotes.length > 0) {
    compactionLines.push("", "## Prior Saved Handoff Context")
    compactionLines.push(middleTruncate(packet.priorHandoffNotes[0], 1_100))
  }

  const artifactLines: string[] = ["", "## Artifacts & Verification Ledger"]
  const { filesTouched, skillsUsed, externalRefs, verifications, terminalErrors } = packet.artifacts
  if (filesTouched.length) {
    artifactLines.push(
      "- **Files modified:** " +
        filesTouched
          .slice(0, 25)
          .map((f) => `\`${f.path}\` (+${f.added}/-${f.removed}${f.errored ? ", had error" : ""})`)
          .join(", ") +
        (filesTouched.length > 25 ? ` (+${filesTouched.length - 25} more)` : ""),
    )
  } else {
    artifactLines.push("- **Files modified:** none recorded via edit/write tools")
  }
  if (skillsUsed.length) artifactLines.push(`- **Skills used:** ${skillsUsed.join(", ")}`)
  if (externalRefs.length) artifactLines.push(`- **External refs & branches:** ${externalRefs.join(" · ")}`)
  if (verifications.length) {
    artifactLines.push("- **Recent verifications & git actions:**")
    for (const v of verifications) artifactLines.push(`  - ${v}`)
  }
  if (terminalErrors.length) {
    artifactLines.push("- **Terminal tool errors:**")
    for (const err of terminalErrors) artifactLines.push(`  - ${err}`)
  }

  const fixedPrefix = [...headerLines, ...newerBranchLines, ...lineageLines, ...compactionLines].join("\n")
  const fixedSuffix = artifactLines.join("\n")

  // Progressive tightening trims tool stubs first, then assistant prose, preserving user prompts longest.
  const tiers: Array<{
    firstUser: number
    firstAsst: number
    tailCount: number
    tailUser: number
    tailAsst: number
    midUser: number
    midAsst: number
    midIncludeAsst: boolean
    tailStubs: number
    midStubs: number
  }> = mode === "fresh"
    ? [
        { firstUser: 8000, firstAsst: 0, tailCount: 4, tailUser: 6000, tailAsst: 0, midUser: 4000, midAsst: 0, midIncludeAsst: false, tailStubs: 0, midStubs: 0 },
        { firstUser: 4000, firstAsst: 0, tailCount: 3, tailUser: 2000, tailAsst: 0, midUser: 1200, midAsst: 0, midIncludeAsst: false, tailStubs: 0, midStubs: 0 },
        { firstUser: 1400, firstAsst: 0, tailCount: 2, tailUser: 800, tailAsst: 0, midUser: 300, midAsst: 0, midIncludeAsst: false, tailStubs: 0, midStubs: 0 },
      ]
    : [
        { firstUser: 8000, firstAsst: 8000, tailCount: 6, tailUser: 6000, tailAsst: 6000, midUser: 6000, midAsst: 6000, midIncludeAsst: true, tailStubs: 16, midStubs: 12 },
        { firstUser: 6000, firstAsst: 4000, tailCount: 4, tailUser: 4000, tailAsst: 4000, midUser: 4000, midAsst: 3000, midIncludeAsst: true, tailStubs: 10, midStubs: 4 },
        { firstUser: 4000, firstAsst: 2500, tailCount: 4, tailUser: 3000, tailAsst: 2500, midUser: 3000, midAsst: 1200, midIncludeAsst: true, tailStubs: 8, midStubs: 0 },
        { firstUser: 2000, firstAsst: 1000, tailCount: 3, tailUser: 1500, tailAsst: 1200, midUser: 1500, midAsst: 350, midIncludeAsst: true, tailStubs: 4, midStubs: 0 },
        { firstUser: 1200, firstAsst: 500, tailCount: 2, tailUser: 700, tailAsst: 700, midUser: 280, midAsst: 0, midIncludeAsst: false, tailStubs: 3, midStubs: 0 },
        { firstUser: 800, firstAsst: 250, tailCount: 2, tailUser: 500, tailAsst: 450, midUser: 140, midAsst: 0, midIncludeAsst: false, tailStubs: 0, midStubs: 0 },
      ]

  const sectionHeading =
    mode === "fresh"
      ? "## User Prompts & Constraints (Fresh Transfer — Prior Assistant Reasoning Omitted)"
      : "## Conversation Trajectory (Active Branch)"

  let best = ""
  for (const tier of tiers) {
    const turnBlocks: string[] = ["", sectionHeading]
    const total = packet.turns.length
    if (total === 0) {
      turnBlocks.push("*(No user messages on active branch)*")
    } else {
      const tailStart = Math.max(1, total - tier.tailCount)
      const includeFirstAsst = mode !== "fresh"
      const includeTailAsst = mode !== "fresh"
      for (let i = 0; i < total; i++) {
        const t = packet.turns[i]
        if (i === 0) {
          turnBlocks.push(renderTurnBlock(t, tier.firstUser, tier.firstAsst, includeFirstAsst, tier.tailStubs))
        } else if (i >= tailStart) {
          turnBlocks.push(renderTurnBlock(t, tier.tailUser, tier.tailAsst, includeTailAsst, tier.tailStubs))
        } else {
          turnBlocks.push(renderTurnBlock(t, tier.midUser, tier.midAsst, tier.midIncludeAsst, tier.midStubs))
        }
      }
    }
    const candidate = [fixedPrefix, turnBlocks.join("\n"), fixedSuffix].join("\n")
    best = candidate
    if (candidate.length <= maxChars) return candidate
  }

  // Final safety cap for very long sessions (keep Turn 1, summary count of middle turns, last 2 turns, and artifacts).
  if (packet.turns.length > 3) {
    const includeAsst = mode !== "fresh"
    const first = renderTurnBlock(packet.turns[0], 700, 250, includeAsst, 0)
    const skipped = packet.turns.length - 3
    const tail = packet.turns.slice(-2).map((t) => renderTurnBlock(t, 450, 450, includeAsst, 0))
    const compact = [
      fixedPrefix,
      "",
      sectionHeading,
      first,
      `- *(… ${skipped} intermediate user turn${skipped === 1 ? "" : "s"} omitted for length; inspect source session via \`pi-sessions\` for details …)*`,
      ...tail,
      fixedSuffix,
    ].join("\n")
    if (compact.length <= maxChars) return compact
    best = compact
  }

  return middleTruncate(best, maxChars)
}
