// Run with: node --test tests/
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { START_PROMPT, checkSchema, findRuns, formatSummary, formatTicket } from "../scripts/tokens.mts"

/** In-memory database with the subset of OpenCode's schema the report reads. */
class Fixture {
  db = new DatabaseSync(":memory:")
  private seq = 0

  constructor() {
    this.db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, agent TEXT,
                            time_created INTEGER NOT NULL);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL,
                            data TEXT NOT NULL);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
                         data TEXT NOT NULL);
    `)
  }

  session(id: string, time: number, parent: string | null = null, dir = "/work/repo"): string {
    this.db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run(id, parent, dir, null, time)
    return id
  }

  user(session: string, time: number, text: string): void {
    const id = `msg${++this.seq}`
    this.db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(id, session, time, JSON.stringify({ role: "user" }))
    this.part(id, session, { type: "text", text })
  }

  /** Assistant message with `n` tokens of each kind; returns its id for attaching tool parts. */
  assistant(session: string, time: number, agent: string, n: number, model = "m1"): string {
    const id = `msg${++this.seq}`
    const data = {
      role: "assistant",
      agent,
      modelID: model,
      tokens: { input: n, output: n, reasoning: n, cache: { read: n, write: n } },
    }
    this.db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(id, session, time, JSON.stringify(data))
    return id
  }

  prCreate(session: string, time: number, status: "completed" | "error"): void {
    const msg = this.assistant(session, time, "orchestrator", 1)
    this.part(msg, session, { type: "tool", tool: "pr_create", state: { status } })
  }

  private part(message: string, session: string, data: object): void {
    this.db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run(`prt${++this.seq}`, message, session, JSON.stringify(data))
  }
}

test("a finished run counts the orchestrator window and its subagents, per agent", () => {
  const f = new Fixture()
  const root = f.session("root", 0)
  f.user(root, 10, "can you check something unrelated first?")
  f.assistant(root, 11, "orchestrator", 1000) // before the run: excluded

  f.user(root, 100, "Run the pipeline for Jira ticket `CHAT-1`.\n\nIf no ticket key was given, ask for it.")
  f.assistant(root, 101, "orchestrator", 10)
  const planner = f.session("planner", 102, root)
  f.assistant(planner, 103, "planner", 20, "m2")
  const implementer = f.session("impl", 110, root)
  f.assistant(implementer, 111, "implementer", 30, "m2")
  f.assistant(implementer, 112, "implementer", 30, "m2")
  const nested = f.session("nested", 113, implementer) // subagent of a subagent: included
  f.assistant(nested, 114, "explore", 5)
  f.prCreate(root, 120, "error")
  f.user(root, 130, "can you try again") // retry inside the run: included
  f.prCreate(root, 131, "completed")
  f.assistant(root, 132, "orchestrator", 10) // step 11 (Jira) in the same turn

  f.user(root, 200, "thanks, now something else") // after the run: excluded
  f.assistant(root, 201, "orchestrator", 1000)
  const later = f.session("later", 202, root)
  f.assistant(later, 203, "planner", 1000)

  const [run, ...rest] = findRuns(f.db)
  assert.equal(rest.length, 0)
  assert.equal(run.ticket, "CHAT-1")
  assert.equal(run.start, 100)
  assert.equal(run.end, 200)
  assert.deepEqual(run.models, ["m1", "m2"])
  assert.deepEqual(
    run.agents.map((a) => [a.agent, a.messages, a.input]),
    [
      ["orchestrator", 4, 22], // 10 + 1 (failed pr) + 1 (pr) + 10
      ["planner", 1, 20],
      ["implementer", 2, 60],
      ["explore", 1, 5],
    ],
  )
  assert.deepEqual(run.total, {
    agent: "total",
    messages: 8,
    input: 107,
    output: 107,
    reasoning: 107,
    cacheRead: 107,
    cacheWrite: 107,
  })
  assert.equal(run.messagesWithoutTokens, 0)
})

test("runs without a completed PR are skipped, including ones superseded by a restart", () => {
  const f = new Fixture()
  const a = f.session("a", 0)
  f.user(a, 10, "Run the pipeline for Jira ticket CHAT-2.") // make ticket style, no backticks
  f.assistant(a, 11, "orchestrator", 1)
  f.prCreate(a, 12, "error") // only failed: not finished

  const b = f.session("b", 100)
  f.user(b, 110, "Run the pipeline for Jira ticket `CHAT-3`.") // abandoned run
  f.session("b-planner", 111, b)
  f.assistant("b-planner", 112, "planner", 500)
  f.user(b, 120, "Run the pipeline for Jira ticket `CHAT-3`.") // restart, finishes
  f.assistant(b, 121, "orchestrator", 7)
  f.prCreate(b, 122, "completed")

  const runs = findRuns(f.db)
  assert.deepEqual(
    runs.map((r) => [r.ticket, r.start, r.end]),
    [["CHAT-3", 120, null]],
  )
  // The abandoned attempt's planner is not attributed to the finished run.
  assert.deepEqual(runs[0].agents.map((a) => a.agent), ["orchestrator"])
  assert.equal(runs[0].total.input, 8)
})

test("ticket and project filters", () => {
  const f = new Fixture()
  for (const [id, key, dir, t] of [
    ["s1", "CHAT-4", "/work/repo", 0],
    ["s2", "CHAT-5", "/work/repo-other", 100],
    ["s3", "CHAT-4", "/work/repo/sub", 200],
  ] as const) {
    f.session(id, t, null, dir)
    f.user(id, t + 1, `Run the pipeline for Jira ticket \`${key}\`.`)
    f.prCreate(id, t + 2, "completed")
  }
  assert.deepEqual(findRuns(f.db, { ticket: "CHAT-4" }).map((r) => r.sessionId), ["s1", "s3"])
  // "/work/repo" must not match "/work/repo-other".
  assert.deepEqual(findRuns(f.db, { project: "/work/repo/" }).map((r) => r.sessionId), ["s1", "s3"])
  assert.deepEqual(findRuns(f.db, { ticket: "CHAT-9" }), [])
})

test("formatting: per-agent table, multi-run total, summary", () => {
  const f = new Fixture()
  for (const [id, t] of [["s1", 0], ["s2", 100]] as const) {
    f.session(id, t)
    f.user(id, t + 1, "Run the pipeline for Jira ticket `CHAT-6`.")
    f.assistant(id, t + 2, "orchestrator", 1500)
    f.prCreate(id, t + 3, "completed")
  }
  const runs = findRuns(f.db)
  const out = formatTicket("CHAT-6", runs)
  assert.match(out, /CHAT-6 {2}run 1\/2/)
  assert.match(out, /CHAT-6 {2}all 2 runs/)
  assert.match(out, /^total\s+4\s+3,002\s/m)
  assert.match(formatSummary(runs), /^CHAT-6 /m)
  assert.equal(formatTicket("CHAT-7", []), "CHAT-7: no finished pipeline run found.")
})

test("checkSchema rejects a changed storage format", () => {
  const db = new DatabaseSync(":memory:")
  db.exec("CREATE TABLE session (id TEXT, directory TEXT, time_created INTEGER); CREATE TABLE message (id TEXT)")
  assert.throws(() => checkSchema(db), /lacks parent_id.*"message" lacks session_id.*"part" is missing/s)
  assert.doesNotThrow(() => checkSchema(new Fixture().db))
})

test("both pipeline entry points send a prompt the report recognises", () => {
  const command = readFileSync(new URL("../.opencode/commands/ticket.md", import.meta.url), "utf8")
  const commandPrompt = command.split(/^---$/m)[2].trim().replace("$ARGUMENTS", "CHAT-42")
  assert.equal(START_PROMPT.exec(commandPrompt)?.[1], "CHAT-42")

  const makefile = readFileSync(new URL("../Makefile", import.meta.url), "utf8")
  const makePrompt = /--prompt "([^"]*)"/.exec(makefile)?.[1].replace("$(TICKET)", "CHAT-42")
  assert.ok(makePrompt, "make ticket prompt not found in Makefile")
  assert.equal(START_PROMPT.exec(makePrompt)?.[1], "CHAT-42")
})
