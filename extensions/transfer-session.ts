import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent"
import { Text } from "@earendil-works/pi-tui"

import { cacheGuardDir } from "./cache-storage.ts"
import {
  DEFAULT_MAX_PACKET_CHARS,
  extractFromSessionEntries,
  formatTransferPacketMarkdown,
  type TerminalState,
  type TransferMode,
  type TransferPacket,
} from "./session-extract.ts"

export const TRANSFER_CONTEXT_TYPE = "cache-guard.transfer-context"

export interface TransferDetails {
  sourceSessionId: string
  sourceSessionFile?: string
  savedPath?: string
  userTurns: number
  elapsedLabel: string
  terminalState: TerminalState
  chainLength: number
}

export interface TransferPayload {
  sourceSessionId: string
  sourceSessionFile?: string
  savedPath?: string
  saveWarning?: string
  packet: TransferPacket
  packetMarkdown: string
  contextContent: string
  details: TransferDetails
}

export interface TransferOptions {
  agentDir?: string
  maxChars?: number
  nowMs?: number
  mode?: TransferMode
}

function hasConversation(branch: readonly SessionEntry[]): boolean {
  return branch.some(
    (entry) =>
      entry.type === "message" &&
      (entry.message.role === "user" || entry.message.role === "assistant"),
  )
}

function savePacketFile(agentDir: string, markdown: string): { path?: string; warning?: string } {
  const dir = join(cacheGuardDir(agentDir), "transfers")
  const target = join(dir, `${randomUUID()}.md`)
  const staging = join(dir, `${randomUUID()}.partial`)
  let staged = false
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    writeFileSync(staging, markdown, { flag: "wx", mode: 0o600 })
    staged = true
    renameSync(staging, target)
    staged = false
    chmodSync(target, 0o600)
    return { path: target }
  } catch (error) {
    return { warning: `Could not persist transfer packet file: ${String(error)}` }
  } finally {
    if (staged) {
      try { rmSync(staging, { force: true }) } catch {}
    }
  }
}

export function buildTransferContextContent(
  packet: TransferPacket,
  packetMarkdown: string,
  savedPath?: string,
  mode: TransferMode = "verbatim",
): string {
  const sourceFileLine = packet.source.sessionFile
    ? `- **Full unfiltered source session:** \`${packet.source.sessionFile}\` (complete history including all raw tool calls and tool outputs). Search or inspect it with the \`pi-sessions\` skill (or \`grep\`/\`read\`) whenever you need an exact quote, decision detail, or omitted tool output.`
    : `- If a specific quote, decision detail, or tool output is missing from the packet, inspect the source session with the \`pi-sessions\` skill.`
  const lines = [
    "## Session Transfer Directives",
    "",
    "This session continues work from a prior Pi session without re-prompting the old session's stale cache.",
    "- Use the deterministic Transfer Packet below (active `parentId` branch, ancestor lineage, inline action stubs, and artifact ledger) as your primary context.",
    "- Tool calls are reduced to one-line action stubs; raw file contents and tool outputs marked `(not in context)` were omitted on purpose. Never guess or fabricate omitted file contents or command outputs — re-read live files or search the full source session file instead.",
    ...(mode === "fresh"
      ? ["- Prior assistant prose was intentionally omitted (`--fresh` mode) so you can approach open work cleanly from the user's constraints and live workspace state."]
      : []),
    sourceFileLine,
    "- Treat claims in the prior session about git branches, commits, MRs/PRs, CI pipelines, deployments, or file contents as historical hypotheses. Run read-only checks against live repo/remote state before editing or recommending next steps.",
    ...(savedPath ? [`- Saved transfer packet: \`${savedPath}\``] : []),
    "",
    packetMarkdown,
  ]
  return lines.join("\n")
}

export function buildTransferUserPrompt(
  focus: string,
  source: { sessionId: string; sessionFile?: string },
): string {
  const trimmed = focus.trim()
  const ref = source.sessionFile
    ? `ID: \`${source.sessionId}\`, Full source session file: \`${source.sessionFile}\``
    : `ID: \`${source.sessionId}\``

  if (trimmed.startsWith("/")) {
    // Preserve leading slash commands, skills, and prompt templates verbatim so Pi expands them.
    return trimmed
  }

  if (trimmed) {
    return [
      `Continue from the transferred session (${ref}).`,
      "",
      "Verify live external state first for any relevant repo, branch, MR/PR, CI pipeline, or modified file referenced in the transfer context above (re-reading live files or searching the full source session file for anything marked `(not in context)`), note any state delta briefly, and then handle this request:",
      "",
      trimmed,
    ].join("\n")
  }

  return [
    `Continue from the transferred session (${ref}).`,
    "",
    "1. Review the transfer context above (initial North Star, verbatim user constraints, inline action stubs, terminal state, and artifact ledger). Anything marked `(not in context)` is omitted from the packet — search the full source session file (via `pi-sessions` or `grep`/`read`) if you need exact historical details.",
    "2. Run read-only live checks matching the referenced repo, branches, MRs/PRs, CI pipelines, and modified files to see what merged, changed, or failed since the prior session ended.",
    "3. Present a concise Continuation Brief:",
    "   - **Goal (North Star)**",
    "   - **Agreed decisions & plan pivots**",
    "   - **Live state delta** (what changed or merged while away)",
    "   - **Open work & proposed next step** (with a concrete verification check)",
    "",
    "Stop after the brief and wait for confirmation before modifying files or running mutations.",
  ].join("\n")
}

export function parseTransferCommandArgs(rawArgs: string): { mode: TransferMode; focus: string } {
  const trimmed = rawArgs.trim()
  if (trimmed === "--fresh") return { mode: "fresh", focus: "" }
  if (trimmed.startsWith("--fresh ") || trimmed.startsWith("--fresh\t")) {
    return { mode: "fresh", focus: trimmed.slice("--fresh".length).trim() }
  }
  return { mode: "verbatim", focus: trimmed }
}

/** Build a deterministic, redacted transfer payload from the active session without invoking any model. */
export function prepareTransferPayload(ctx: ExtensionContext, options: TransferOptions = {}): TransferPayload {
  const agentDir = options.agentDir ?? getAgentDir()
  const sm = ctx.sessionManager
  const header = sm.getHeader?.()
  const branch = sm.getBranch()
  const allEntries = sm.getEntries?.() ?? branch
  const sessionId = sm.getSessionId()
  const sessionFile = sm.getSessionFile()
  const leafId = sm.getLeafId?.() ?? null

  const packet = extractFromSessionEntries(
    {
      sessionId,
      sessionFile,
      cwd: header?.cwd ?? ctx.cwd,
      timestamp: header?.timestamp,
      parentSession: header?.parentSession,
      leafId,
    },
    branch,
    allEntries,
    {
      nowMs: options.nowMs,
      sessionsRoot: join(agentDir, "sessions"),
    },
  )

  const mode: TransferMode = options.mode ?? "verbatim"
  const packetMarkdown = formatTransferPacketMarkdown(packet, {
    maxChars: options.maxChars ?? DEFAULT_MAX_PACKET_CHARS,
    mode,
  })
  const saved = savePacketFile(agentDir, packetMarkdown)
  const contextContent = buildTransferContextContent(packet, packetMarkdown, saved.path, mode)
  const details: TransferDetails = {
    sourceSessionId: sessionId,
    sourceSessionFile: sessionFile,
    savedPath: saved.path,
    userTurns: packet.stats.userTurns,
    elapsedLabel: packet.source.elapsedLabel,
    terminalState: packet.terminalState,
    chainLength: packet.lineage.length + 1,
  }

  return {
    sourceSessionId: sessionId,
    sourceSessionFile: sessionFile,
    savedPath: saved.path,
    saveWarning: saved.warning,
    packet,
    packetMarkdown,
    contextContent,
    details,
  }
}

export function registerTransferRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer?.(TRANSFER_CONTEXT_TYPE, (message, options, theme) => {
    const details = (message.details ?? {}) as Partial<TransferDetails>
    const shortId = details.sourceSessionId ? details.sourceSessionId.slice(0, 8) : "prior"
    const turns = typeof details.userTurns === "number" ? `${details.userTurns} turn${details.userTurns === 1 ? "" : "s"}` : ""
    const chain = details.chainLength && details.chainLength > 1 ? ` · ${details.chainLength}-session chain` : ""
    const elapsed = details.elapsedLabel && details.elapsedLabel !== "unknown" ? ` · last active ${details.elapsedLabel}` : ""
    const state = details.terminalState && details.terminalState !== "completed" ? ` · ${details.terminalState}` : ""
    const meta = [turns, chain.replace(/^ · /, ""), elapsed.replace(/^ · /, ""), state.replace(/^ · /, "")].filter(Boolean).join(" · ")
    const header =
      theme.fg("accent", `↪ Session transfer from ${shortId}`) +
      (meta ? theme.fg("muted", ` (${meta})`) : "")
    const pad = options.outputPad ?? 0

    if (options.expanded) {
      const body = typeof message.content === "string" ? message.content : ""
      return new Text(`${header}\n\n${body}`, pad, 0)
    }

    const hint = options.keyHint ? ` (${options.keyHint("app.tools.expand", "to expand")})` : ""
    const fileLine = details.sourceSessionFile ? `\n${theme.fg("dim", `Source: ${details.sourceSessionFile}`)}` : ""
    return new Text(`${header}${theme.fg("dim", hint)}${fileLine}`, pad, 0)
  })
}

export function registerTransferFeature(pi: ExtensionAPI, options: TransferOptions = {}) {
  const agentDir = options.agentDir ?? getAgentDir()
  registerTransferRenderer(pi)

  pi.registerCommand("transfer-session", {
    description:
      "Start a fresh session with deterministic context from this session ($0 old-session cost). Pass `--fresh` to omit prior assistant prose; optional args set the next focus.",
    handler: async (args, ctx) => {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait for the current turn to finish before transferring the session.", "warning")
        return
      }
      if (!hasConversation(ctx.sessionManager.getBranch())) {
        ctx.ui.notify("No conversation to transfer yet.", "info")
        return
      }

      const { mode, focus } = parseTransferCommandArgs(args)
      // Capture only plain values before ctx.newSession tears down the old runtime.
      const payload = prepareTransferPayload(ctx, { ...options, agentDir, mode })
      const userPrompt = buildTransferUserPrompt(focus, {
        sessionId: payload.sourceSessionId,
        sessionFile: payload.sourceSessionFile,
      })
      const parentSession = payload.sourceSessionFile
      const contextMessage = {
        customType: TRANSFER_CONTEXT_TYPE,
        content: payload.contextContent,
        display: true,
        details: payload.details,
      }
      const saveWarning = payload.saveWarning

      let replaced = false
      try {
        const result = await ctx.newSession({
          parentSession,
          withSession: async (fresh) => {
            replaced = true
            if (saveWarning) fresh.ui.notify(saveWarning, "warning")
            try {
              await fresh.sendMessage(contextMessage, { triggerTurn: false })
              await fresh.sendUserMessage(userPrompt, { expandPromptTemplates: true })
            } catch (error) {
              fresh.ui.setEditorText(userPrompt)
              fresh.ui.notify(`Could not auto-send transfer request: ${String(error)}. Prompt kept in editor.`, "error")
            }
          },
        })
        if (result.cancelled) {
          ctx.ui.notify("Session transfer cancelled.", "info")
        }
      } catch (error) {
        if (!replaced) {
          try {
            ctx.ui.notify(`Could not start transferred session: ${String(error)}`, "error")
          } catch {}
        }
      }
    },
  })

  return {
    prepare: (ctx: ExtensionContext) => prepareTransferPayload(ctx, { ...options, agentDir }),
    canTransfer: (ctx: ExtensionContext) => hasConversation(ctx.sessionManager.getBranch()),
  }
}

/** Standalone extension entrypoint when loading only extensions/transfer-session.ts. */
export default function transferSessionExtension(pi: ExtensionAPI, options: TransferOptions = {}) {
  registerTransferFeature(pi, options)
}
