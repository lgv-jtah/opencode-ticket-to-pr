/**
 * Token usage per Jira ticket, read from OpenCode's local session database.
 *
 * A pipeline run starts at the user message "Run the pipeline for Jira ticket KEY"
 * (sent by both `/ticket KEY` and `make ticket`). It counts only once it is finished,
 * i.e. a `pr_create` call completed before the next run started in the same session.
 * The run ends at the next user message after that `pr_create`, so chat before
 * the run and after it is not counted.
 *
 * Usage inside the run window:
 *   - assistant messages of the root session (the orchestrator)
 *   - every subagent session (and its descendants) created inside the window
 * grouped by the agent that produced each message.
 *
 * The database is OpenCode's internal storage, not a public API: checkSchema()
 * fails loudly when the expected tables or columns are missing instead of
 * reporting wrong numbers.
 *
 * Usage: node scripts/tokens.mts [TICKET] [--project PATH] [--db PATH]
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { parseArgs } from "node:util"

/** Matches the prompt of `/ticket KEY` (key in backticks) and `make ticket` (plain key). */
export const START_PROMPT = /^Run the pipeline for Jira ticket `?([A-Z][A-Z0-9_]+-[0-9]+)`?/

export const TICKET_KEY = /^[A-Z][A-Z0-9_]+-[0-9]+$/

export interface Tokens {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface AgentUsage extends Tokens {
  agent: string
  messages: number
}

export interface Run {
  ticket: string
  sessionId: string
  directory: string
  /** Epoch ms of the start prompt. */
  start: number
  /** Epoch ms of the first user message after the PR, or null if the session ended there. */
  end: number | null
  models: string[]
  /** Per agent, in order of first appearance. */
  agents: AgentUsage[]
  total: AgentUsage
  /** Assistant messages without token data (should be 0; non-zero hints at a format change). */
  messagesWithoutTokens: number
}

export interface FindOptions {
  ticket?: string
  /** Only runs whose session directory is this path or below it. */
  project?: string
}

const REQUIRED_COLUMNS: Record<string, string[]> = {
  session: ["id", "parent_id", "directory", "time_created"],
  message: ["id", "session_id", "time_created", "data"],
  part: ["id", "message_id", "session_id", "data"],
}

export function defaultDbPath(): string {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(dataHome, "opencode", "opencode.db")
}

export function openDb(path: string): DatabaseSync {
  if (!existsSync(path)) throw new Error(`OpenCode database not found: ${path}`)
  const db = new DatabaseSync(path, { readOnly: true })
  checkSchema(db)
  return db
}

/** Throw if the tables/columns this report relies on are missing. */
export function checkSchema(db: DatabaseSync): void {
  const problems: string[] = []
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const present = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
    )
    if (present.size === 0) {
      problems.push(`table "${table}" is missing`)
      continue
    }
    const missing = columns.filter((c) => !present.has(c))
    if (missing.length) problems.push(`table "${table}" lacks ${missing.join(", ")}`)
  }
  if (problems.length) {
    throw new Error(
      `OpenCode database has an unexpected schema (${problems.join("; ")}). ` +
        `The storage format probably changed; scripts/tokens.mts needs updating.`,
    )
  }
}

interface StartRow {
  session_id: string
  directory: string
  time: number
  text: string
}

function emptyUsage(agent: string): AgentUsage {
  return { agent, messages: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

function addTokens(into: AgentUsage, from: Tokens & { messages: number }): void {
  into.messages += from.messages
  into.input += from.input
  into.output += from.output
  into.reasoning += from.reasoning
  into.cacheRead += from.cacheRead
  into.cacheWrite += from.cacheWrite
}

function inProject(directory: string, project: string | undefined): boolean {
  if (!project) return true
  const root = resolve(project).replace(/\/+$/, "")
  return directory === root || directory.startsWith(root + "/")
}

/** All finished pipeline runs, oldest first. */
export function findRuns(db: DatabaseSync, opts: FindOptions = {}): Run[] {
  const starts = db
    .prepare(
      `SELECT p.session_id, s.directory, m.time_created AS time, json_extract(p.data, '$.text') AS text
         FROM part p
         JOIN message m ON m.id = p.message_id
         JOIN session s ON s.id = p.session_id
        WHERE s.parent_id IS NULL
          AND json_extract(m.data, '$.role') = 'user'
          AND json_extract(p.data, '$.type') = 'text'
          AND json_extract(p.data, '$.text') LIKE 'Run the pipeline for Jira ticket %'
        ORDER BY p.session_id, m.time_created`,
    )
    .all() as unknown as StartRow[]

  const prDone = db.prepare(
    `SELECT min(m.time_created) AS t
       FROM part p
       JOIN message m ON m.id = p.message_id
      WHERE p.session_id = ?
        AND json_extract(p.data, '$.type') = 'tool'
        AND json_extract(p.data, '$.tool') = 'pr_create'
        AND json_extract(p.data, '$.state.status') = 'completed'
        AND m.time_created >= ? AND m.time_created < ?`,
  )
  const nextUser = db.prepare(
    `SELECT min(time_created) AS t FROM message
      WHERE session_id = ? AND json_extract(data, '$.role') = 'user' AND time_created > ?`,
  )
  const windowMessages = db.prepare(
    `WITH RECURSIVE sub(id) AS (
       SELECT id FROM session WHERE parent_id = :root AND time_created >= :start AND time_created < :end
       UNION ALL
       SELECT s.id FROM session s JOIN sub ON s.parent_id = sub.id
     )
     SELECT m.data FROM message m
      WHERE json_extract(m.data, '$.role') = 'assistant'
        AND ((m.session_id = :root AND m.time_created >= :start AND m.time_created < :end)
             OR m.session_id IN (SELECT id FROM sub))
      ORDER BY m.time_created`,
  )

  const runs: Run[] = []
  for (let i = 0; i < starts.length; i++) {
    const row = starts[i]
    const ticket = START_PROMPT.exec(row.text)?.[1]
    if (!ticket) continue
    if (opts.ticket && ticket !== opts.ticket) continue
    if (!inProject(row.directory, opts.project)) continue

    const next = starts[i + 1]
    const nextStart = next && next.session_id === row.session_id ? next.time : Number.MAX_SAFE_INTEGER
    const pr = (prDone.get(row.session_id, row.time, nextStart) as { t: number | null }).t
    if (pr === null) continue // not finished: no PR before the session ended or the next run started

    const end = (nextUser.get(row.session_id, pr) as { t: number | null }).t
    const rows = windowMessages.all({
      root: row.session_id,
      start: row.time,
      end: end ?? Number.MAX_SAFE_INTEGER,
    }) as Array<{ data: string }>

    const byAgent = new Map<string, AgentUsage>()
    const models = new Set<string>()
    let messagesWithoutTokens = 0
    for (const { data } of rows) {
      const msg = JSON.parse(data)
      const agent: string = msg.agent ?? msg.mode ?? "unknown"
      if (msg.modelID) models.add(msg.modelID)
      const t = msg.tokens
      if (!t) messagesWithoutTokens++
      const usage = byAgent.get(agent) ?? emptyUsage(agent)
      byAgent.set(agent, usage)
      addTokens(usage, {
        messages: 1,
        input: t?.input ?? 0,
        output: t?.output ?? 0,
        reasoning: t?.reasoning ?? 0,
        cacheRead: t?.cache?.read ?? 0,
        cacheWrite: t?.cache?.write ?? 0,
      })
    }

    const agents = [...byAgent.values()]
    runs.push({
      ticket,
      sessionId: row.session_id,
      directory: row.directory,
      start: row.time,
      end,
      models: [...models].sort(),
      agents,
      total: sumUsage(agents, "total"),
      messagesWithoutTokens,
    })
  }
  return runs.sort((a, b) => a.start - b.start)
}

export function sumUsage(items: AgentUsage[], label: string): AgentUsage {
  const total = emptyUsage(label)
  for (const u of items) addTokens(total, u)
  return total
}

/** Per-agent usage summed over several runs, keeping first-appearance order. */
export function combineRuns(runs: Run[]): AgentUsage[] {
  const byAgent = new Map<string, AgentUsage>()
  for (const run of runs) {
    for (const u of run.agents) {
      const into = byAgent.get(u.agent) ?? emptyUsage(u.agent)
      byAgent.set(u.agent, into)
      addTokens(into, u)
    }
  }
  return [...byAgent.values()]
}

// ---------------------------------------------------------------- formatting

const num = (n: number): string => n.toLocaleString("en-US")

function formatTime(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Plain text table: the first `textColumns` columns left-aligned, the numbers right-aligned. */
function table(header: string[], rows: string[][], textColumns = 1): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i < textColumns ? c.padEnd(widths[i]) : c.padStart(widths[i])))
      .join("  ")
      .trimEnd()
  return [line(header), ...rows.map(line)].join("\n")
}

const USAGE_HEADER = ["agent", "msgs", "input", "output", "reasoning", "cache read", "cache write"]

function usageRow(u: AgentUsage): string[] {
  return [u.agent, num(u.messages), num(u.input), num(u.output), num(u.reasoning), num(u.cacheRead), num(u.cacheWrite)]
}

function usageTable(agents: AgentUsage[], total: AgentUsage): string {
  return table(USAGE_HEADER, [...agents.map(usageRow), usageRow(total)])
}

/** Detailed report for one ticket: one table per run, plus a ticket total if there are several. */
export function formatTicket(ticket: string, runs: Run[]): string {
  if (runs.length === 0) return `${ticket}: no finished pipeline run found.`
  const blocks = runs.map((run, i) => {
    const title = runs.length > 1 ? `${ticket}  run ${i + 1}/${runs.length}` : ticket
    const lines = [
      `${title}  ${formatTime(run.start)}  ${run.directory}`,
      `models: ${run.models.join(", ") || "-"}`,
      usageTable(run.agents, run.total),
    ]
    if (run.messagesWithoutTokens) {
      lines.push(`warning: ${run.messagesWithoutTokens} assistant message(s) had no token data`)
    }
    return lines.join("\n")
  })
  if (runs.length > 1) {
    const agents = combineRuns(runs)
    blocks.push(`${ticket}  all ${runs.length} runs\n${usageTable(agents, sumUsage(agents, "total"))}`)
  }
  return blocks.join("\n\n")
}

/** One line per finished run. */
export function formatSummary(runs: Run[]): string {
  if (runs.length === 0) return "No finished pipeline runs found."
  const header = ["ticket", "started", "project", "msgs", "input", "output", "reasoning", "cache read", "cache write"]
  const rows = runs.map((r) => [
    r.ticket,
    formatTime(r.start),
    basename(r.directory),
    num(r.total.messages),
    num(r.total.input),
    num(r.total.output),
    num(r.total.reasoning),
    num(r.total.cacheRead),
    num(r.total.cacheWrite),
  ])
  return table(header, rows, 3)
}

// ---------------------------------------------------------------------- CLI

function main(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      db: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help || positionals.length > 1) {
    console.log("Usage: node scripts/tokens.mts [TICKET] [--project PATH] [--db PATH]")
    return values.help ? 0 : 2
  }
  const ticket = positionals[0]
  if (ticket && !TICKET_KEY.test(ticket)) {
    console.error(`TICKET must look like CHAT-42, got '${ticket}'`)
    return 2
  }

  const db = openDb(values.db ?? defaultDbPath())
  try {
    const runs = findRuns(db, { ticket, project: values.project })
    console.log(ticket ? formatTicket(ticket, runs) : formatSummary(runs))
  } finally {
    db.close()
  }
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    console.error(`error: ${(err as Error).message}`)
    process.exitCode = 1
  }
}
