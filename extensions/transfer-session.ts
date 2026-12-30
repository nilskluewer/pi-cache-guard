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
  inlineMaxChars?: number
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
  packetMarkdown: string,
  savedPath?: string,
  mode: TransferMode = "verbatim",
): string {
  return [
    "Historical context only. Verify relevant live state and re-read omitted outputs as needed.",
    ...(mode === "fresh" ? ["--fresh: prior assistant prose omitted."] : []),
    ...(savedPath ? [`Saved packet: \`${savedPath}\``] : []),
    "",
    packetMarkdown,
  ].join("\n")
}

export function buildTransferUserPrompt(
  focus: string,
  source: { sessionId: string; sessionFile?: string },
): string {
  const request = focus.trim()
  // Slash templates and skills must start at column zero; the context still carries the source.
  if (request.startsWith("/")) return request
  return [
    `Session ID: ${source.sessionId}`,
    ...(source.sessionFile ? [`File: ${source.sessionFile}`] : []),
    "",
    request,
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
  const inline = saved.path && options.inlineMaxChars && packetMarkdown.length > options.inlineMaxChars
    ? formatTransferPacketMarkdown(packet, { maxChars: options.inlineMaxChars, mode })
    : packetMarkdown
  const contextContent = buildTransferContextContent(inline, saved.path, mode)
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
      "Open a linked session with an editable draft. Add a focus or use --fresh to omit prior assistant prose.",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("Session transfer requires an interactive editor.", "warning")
        return
      }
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
      const payload = prepareTransferPayload(ctx, { inlineMaxChars: 4_000, ...options, agentDir, mode })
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
            } catch (error) {
              fresh.ui.notify(`Could not attach transfer context: ${String(error)}. Check the source before sending.`, "error")
            }
            fresh.ui.setEditorText(userPrompt)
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
