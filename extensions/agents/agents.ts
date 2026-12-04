#!/usr/bin/env bun
import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGENT_NPM, INSTALL_AGY, PIN_UPDATES, hostProgram, versionIn } from "../../core/prepare"
import { json, object, run, sandboxName, type Result, type Runner } from "./client"

export const TOOLS = ["claude", "codex", "agy"] as const
export type Tool = typeof TOOLS[number]
export type Versions = Partial<Record<Tool, string>>
export type Report = { sandbox: string; before: Versions; after: Versions; host: Versions; changed: Tool[]; notes: string[]; refresh?: string }
const LABEL: Record<Tool, string> = { claude: "Claude Code", codex: "Codex", agy: "agy" }

// Each tool's first line of `--version`, as tool=line; a tool that is missing prints an empty line.
const GUEST_VERSIONS = `for t in ${TOOLS.join(" ")}; do echo "$t=$($t --version 2>/dev/null | head -n1)"; done`
const NPM_INSTALL = `npm install --global --no-fund --no-audit "$@" >/dev/null && npm cache clean --force 2>/dev/null`

export function parseVersions(text: string): Versions {
  const versions: Versions = {}
  for (const line of text.split("\n")) {
    const at = line.indexOf("="), tool = line.slice(0, at), version = versionIn(line.slice(at + 1))
    if (at > 0 && (TOOLS as readonly string[]).includes(tool) && version) versions[tool as Tool] = version
  }
  return versions
}

// The versions this machine runs; a tool it does not have is left out, and so is left alone in the sandbox.
export async function hostVersions(runner: Runner, find = hostProgram): Promise<Versions> {
  const versions: Versions = {}
  await Promise.all(TOOLS.map(async (tool) => {
    const program = find(tool)
    if (!program) return
    const result = await runner([program, "--version"]).catch(() => undefined)
    const version = result?.exitCode === 0 ? versionIn(result.stdout) : undefined
    if (version) versions[tool] = version
  }))
  return versions
}

// One step inside the sandbox. Its output is withheld: a guest may print anything, and the step's name says enough.
async function inside(runner: Runner, name: string, step: string, argv: string[], root = false): Promise<Result> {
  let result: Result
  try { result = await runner(["asd", "exec", sandboxName(name), ...(root ? ["--user", "root"] : []), "--", ...argv]) }
  catch { throw new Error(`${step}: asd exec could not run.`) }
  return result
}
async function must(runner: Runner, name: string, step: string, argv: string[], root = false): Promise<string> {
  const result = await inside(runner, name, step, argv, root)
  if (result.exitCode !== 0) throw new Error(`${step} failed (exit ${result.exitCode}); output withheld.`)
  return result.stdout
}

// Gives the sandbox this machine's Claude Code, Codex and agy, and turns their own updates off. A sandbox with neither
// Claude Code nor Codex is not an agent sandbox and is left as it is.
export async function sync(runner: Runner, name: string, host: Versions): Promise<Report> {
  const read = async () => parseVersions(await must(runner, name, "Reading the sandbox's versions", ["sh", "-c", GUEST_VERSIONS]))
  const before = await read()
  if (!before.claude && !before.codex) return { sandbox: name, before, after: before, host, changed: [], notes: ["It has neither Claude Code nor Codex, so it was left as it is."] }
  const notes: string[] = []
  try {
    const npm = (["claude", "codex"] as const).filter((tool) => host[tool] && before[tool] !== host[tool]).map((tool) => `${AGENT_NPM[tool]}@${host[tool]}`)
    if (npm.length) {
      // As the image's user, as a prepare installs them; as root only when files there are root's, as after an
      // agent's own update run as root.
      const argv = ["sh", "-c", NPM_INSTALL, "npm", ...npm]
      if ((await inside(runner, name, "Installing Claude Code and Codex", argv)).exitCode !== 0) await must(runner, name, "Installing Claude Code and Codex", argv, true)
    }
    if (host.agy && before.agy !== host.agy) {
      const agy = await inside(runner, name, "Installing agy", ["sh", "-c", INSTALL_AGY], true)
      if (agy.exitCode !== 0) notes.push(`agy could not be installed (exit ${agy.exitCode}): Google's release server may be unreachable.`)
    }
  } finally {
    await must(runner, name, "Turning the agents' own updates off", ["sh", "-c", PIN_UPDATES], true)
  }
  const after = await read()
  for (const tool of TOOLS) {
    if (!host[tool] || after[tool] === host[tool]) continue
    notes.push(tool === "agy"
      ? `agy is ${after.agy ?? "missing"} here and ${host.agy} on this machine: Google offers only agy's latest release. Update agy on this machine to match.`
      : `${LABEL[tool]} is ${after[tool] ?? "missing"} here and ${host[tool]} on this machine.`)
  }
  return { sandbox: name, before, after, host, changed: TOOLS.filter((tool) => after[tool] !== before[tool]), notes }
}

export type Sandbox = { gpu: boolean; template?: string }
export async function sandboxInfo(runner: Runner, name: string): Promise<Sandbox | undefined> {
  const listed = json(await asd(runner, ["list", "--json"]))
  const entry = object(listed) && Array.isArray(listed.data) ? listed.data.find((item: unknown) => object(item) && item.name === name) : undefined
  if (!object(entry) || !object(entry.spec)) return undefined
  return { gpu: entry.spec.gpu === true, ...(typeof entry.spec.template === "string" ? { template: entry.spec.template } : {}) }
}
async function asd(runner: Runner, argv: string[]): Promise<string> {
  const result = await runner(["asd", ...argv]).catch(() => undefined)
  if (result?.exitCode !== 0) throw new Error(`asd ${argv[0]} failed; output withheld.`)
  return result.stdout
}

// The template, when `asd template prepare` made it and only one engine has one of that name: one that a sandbox made
// from it needed changes in is out of date.
export async function preparedTemplate(runner: Runner, template: string): Promise<{ name: string; engine: string } | undefined> {
  const listed = json(await asd(runner, ["template", "list", "--json"]))
  const found = object(listed) && Array.isArray(listed.data) ? listed.data.filter((entry: unknown) => object(entry) && entry.name === template) : []
  const only = found.length === 1 ? found[0] : undefined
  return object(only) && typeof only.engine === "string" && typeof only.source === "string" && only.source.startsWith("template-prep-") ? { name: template, engine: only.engine } : undefined
}

// Makes the template again in the background with this machine's versions and the script it was made with, so the
// create that found it out of date is not held up. The prepare writes to log, replacing what an earlier one wrote.
export function refreshTemplate(template: { name: string; engine: string }, log: string): void {
  const out = openSync(log, "w", 0o600)
  try { spawn("asd", ["template", "prepare", template.name, "--refresh", "--engine", template.engine], { detached: true, stdio: ["ignore", out, out] }).on("error", () => {}).unref() }
  finally { closeSync(out) }
}

export function describe(report: Report): string[] {
  const shown = (versions: Versions) => TOOLS.filter((tool) => versions[tool]).map((tool) => `${LABEL[tool]} ${versions[tool]}`).join(", ") || "none"
  return [
    report.changed.length ? `${report.sandbox} now has ${shown(report.after)} (it had ${shown(report.before)}).` : `${report.sandbox} has ${shown(report.after)}.`,
    ...report.notes,
    ...(report.refresh ? [report.refresh] : []),
  ]
}

const HELP = `agents.ts sync [NAME] [--hook]
Gives a sandbox this machine's Claude Code, Codex and agy versions, and turns their own updates off. NAME defaults to
ASIDEE_SANDBOX. --hook (after a create): leave GPU containers and the sandbox a template prepare works in alone, and
make the sandbox's template again in the background when the sandbox needed changes.`

export async function main(argv: string[], env = process.env): Promise<void> {
  if (argv.includes("--help")) { console.log(HELP); return }
  const hook = argv.includes("--hook"), rest = argv.filter((arg) => arg !== "--hook")
  if (rest[0] !== "sync" || rest.length > 2) throw new Error("Use: agents.ts sync [NAME] [--hook].")
  const name = sandboxName(rest[1] ?? env.ASIDEE_SANDBOX ?? "")
  // A prepare installs the tools in its own sandbox itself.
  if (hook && name.startsWith("template-prep-")) return
  const info = await sandboxInfo(run, name)
  if (info?.gpu) { if (!hook) console.log(`${name} is a GPU container; its agents are left as they are.`); return }
  const report = await sync(run, name, await hostVersions(run))
  if (hook && report.changed.length && info?.template) {
    const template = await preparedTemplate(run, info.template).catch(() => undefined)
    if (template) {
      const dir = env.ASIDEE_EXTENSION_DIR ?? tmpdir()
      mkdirSync(dir, { recursive: true })
      const log = join(dir, "template-refresh.log")
      refreshTemplate(template, log)
      report.refresh = `Its template ${template.name} was out of date, so it is being made again in the background (log: ${log}). Sandboxes made from it keep working.`
    }
  }
  for (const line of describe(report)) console.log(line)
}
// The command line, run by Bun directly or from inside the asd binary for an installed extension.
export const command = (argv: string[]) => main(argv).catch((error) => { console.error(error instanceof Error ? error.message : "Agent versions failed."); process.exitCode = 1 })
if (import.meta.main) command(process.argv.slice(2))
