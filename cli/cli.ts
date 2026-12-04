#!/usr/bin/env bun
import { spawn } from "node:child_process"
import { mkdirSync, openSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { connect } from "node:net"
import { homedir } from "node:os"
import { resolve, dirname, join } from "node:path"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import { CHECKLIST, checklistFor, GPU_KIND, GPU_WARNING, WORKSPACE_CHECKLIST } from "../core/checks"
import type { WorkspaceReport, WorkspaceView, WorkspaceRemoval } from "../core/workspaces"
import { HOST_TEMP_DISCLOSURE, WORKSPACE_DISCLOSURE } from "../core/workspace-profile"
import type { ResizeChange, SandboxView } from "../core/core"
import { BUILD, readDaemonFile, runDaemon, VERSION } from "../core/daemon"
import { BUNDLED_RUN, type Available, type Extension } from "../core/extensions"
import { runBundled } from "./bundled"
import { FORWARD_REACH, type ForwardView } from "../core/forwards"
import { RELAY } from "../core/providers/gvisor"
import { LINK_LIMITS, type LinkView } from "../core/links"
import type { HostPlan } from "../core/hosts"
import { hostOption, type FleetView, type HostView } from "../core/machines"
import { bounded, PROTOCOL, transportStdio } from "../core/transport"
import { included, userConfig, type SshAccess } from "../core/ssh"
import { systemRunner } from "../core/run"
import { copyFlag, createSteps, runCreateSteps, type CreateSetup, type SetupStep } from "../core/create-setup"
import { hostVersion, validVersion, type Prepared, type Preparing } from "../core/prepare"
import { applySetup, ORBSTACK_DOWNLOAD, orbstackEngine, orbstackInstalled, planSetup, setupChanges, setupPlanLines } from "../core/setup"
import { checkSocketPath, DEFAULT_SPEC, defaultDirs, enrolledService, serviceProblem, socketPath, streamSocketPath, validTemplateName, type Config, type Defaults } from "../core/state"
import { dataFrames, frame, FrameReader, type OpenRequest, type EnrollmentRequest } from "../core/stream"
import { AsideeError, type CheckResult, type DiskWarning, type Engine, type ErrorCode, type RunResult, type Template } from "../core/types"

// A thin client: every command is one call to the daemon, which is started on first use.

// The help, grouped by task. `asd COMMAND --help` prints the lines for that command.
const GROUPS: Array<[string, string[]]> = [
  ["Start here", [
    "asd setup [--docker] [--accept-plan HASH]   give OrbStack gVisor after one plan you approve, then prove it with a test sandbox",
    "asd setup --remove [--accept-plan HASH]   undo it: remove the runtime, restart the engine, delete the download",
    "asd doctor                         engines on this machine and what each one needs",
    "asd create NAME [--docker | --gpu] [--image IMAGE | --template TEMPLATE] [--cpus N] [--memory GB] [--disk GB] [--pids N] [--engine ID]",
    "           --gpu makes a GPU container, not a sandbox: runc on the host's own Linux kernel with its NVIDIA GPU, as uid 1000",
    "           [--gh] [--claude PROFILE…] [--codex PROFILE…] [--antigravity default] [--repo OWNER/REPO] [--copy DIR[:DEST]…]",
    "           [--t3] [--t3-browser]",
    "           then, with the bundled extensions: this Mac's GitHub login, Claude or Codex logins with their setup (repeat",
    "           a flag for several), the Antigravity login (one, named default; agy must be in the sandbox, as in the agent",
    "           template), a clone into ~/workspace, folders of your home copied in (to the same place under",
    "           the sandbox's home, or DEST; login files, history and caches left out), T3 Code, T3's",
    "           browser (Chrome; sets T3 up too). Each token is copied into the sandbox, where anything running there can read it.",
    "asd create --retry NAME            finish a create that did not: its checks again if they failed, then the setup steps left",
    "asd create --keep NAME             keep a sandbox whose create did not finish as it is; otherwise it is removed 30 minutes after it stopped",
    "asd shell NAME [-- COMMAND…]       a shell, or one command on a terminal, inside the sandbox",
    "asd claude NAME [PROFILE] [-- ARG…]   Claude Code in ~/workspace with an imported login: PROFILE, or the only one",
    "asd codex NAME [PROFILE] [-- ARG…]    the same for Codex",
    "asd list                           your sandboxes and GPU containers",
    "asd get NAME                       one of them: its kind, state, sizes and engine",
    "asd list --all                     machines, including unavailable ones and unknown cached sandboxes (experimental)",
  ]],
  ["Use a sandbox", [
    "asd exec NAME [--user USER] [--stdin] -- COMMAND…   --stdin sends this command's input, bytes exact, up to 16 MiB;",
    "                                                        output comes back as text (invalid UTF-8 replaced). Piped input is sent only with --stdin or --stream.",
    "asd exec NAME --stream [--user USER] -- COMMAND…    bytes in and out as they come, any size",
    "asd verify NAME                    run every check against the sandbox and list each result",
    "asd start NAME",
    "asd stop NAME",
    "asd remove NAME --confirm NAME     deletes the sandbox and everything in it",
    "asd share NAME                     make it public: other machines that route here see and use it",
    "asd unshare NAME                   make it private again (the default for a sandbox made here); another",
    "                                   machine can unshare a public sandbox but never share one",
  ]],
  ["Reach in", [
    "asd forward add NAME --port PORT [--local-port PORT]   127.0.0.1 here to PORT on the sandbox's loopback",
    "asd forward list [NAME] | forward remove ID            a forward ends when its sandbox stops",
    "asd link add FROM TO --port PORT   programs in FROM connect to TO:PORT and reach PORT on TO's loopback, nothing else",
    "asd link add FROM NAME --address IP --port PORT   programs in FROM connect to NAME:PORT, and the daemon relays each",
    "                                   connection to IP:PORT from this machine (an IPv4 address outside Asidee, not 127.x)",
    "asd link add FROM TO --to-host HOST --port PORT   programs in FROM connect to TO:PORT and reach PORT on the loopback",
    "                                   of TO, a public sandbox on the connected host HOST, through its daemon over SSH",
    "asd link list [NAME] | link remove FROM TO --port PORT   FROM is on this machine; a link comes back after restarts",
    "asd ssh setup NAME [--write-config]   sshd inside, reached as NAME.asidee through the daemon, no port",
    "asd ssh access NAME                   the alias, user and home an editor uses, and whether it is ready",
  ]],
  ["Change a sandbox", [
    "asd resize NAME [--cpus N] [--memory GB] [--pids N] [--disk GB]   says which limits apply now and which at the next start",
    "asd snapshot NAME --as TEMPLATE    save the sandbox's files, minus the usual logins, as a template",
    "asd template list | template remove TEMPLATE [--engine ID]   sandboxes made from it keep working",
    "asd template prepare [TEMPLATE] [--claude VERSION] [--codex VERSION] [--script FILE] [--replace] [--refresh] [--default] [--engine ID]",
    "                                   a template for coding agents (default name agent): Claude Code and Codex at this",
    "                                   machine's versions (or latest), agy (latest), tmux, fd, zip, htop, vim, nano, with",
    "                                   the agents' own updates off; --script FILE runs as the sandbox's user before",
    "                                   saving; --default makes new sandboxes start from it; --refresh makes it again",
    "                                   with this machine's versions and the script it was made with",
  ]],
  ["Settings", [
    "asd config get                     settings on the selected machine",
    "asd config set require-probes on|off   require blocking isolation probes at create (default on)",
    "asd config set experimental on|off     features not yet proven on enough machines: other machines (default off)",
    "asd config set remote-create on|off    let other machines create sandboxes here (default off); theirs are public.",
    "                                           Only this machine can turn it on",
    "asd config set workspace-free-space GiB below this much free space, workspace launches are refused and running",
    "                                           workspaces are stopped (default 5; 0 turns it off; purgeable space not counted)",
    "asd config set disk-watch SECONDS      pause between two measurements of a watched disk limit (default 5; 1 to 30)",
    "asd config set engine ID|auto          engine for new sandboxes, as asd doctor prints it (auto: the first ready one)",
    "asd config set default-KEY VALUE|auto  what a new sandbox gets: default-image or default-template, default-cpus, default-memory (GiB),",
    "                                           default-pids, default-disk (GiB), default-docker on|off",
    "asd config set terminal NAME           what the dashboard's Terminal button opens: default (the app for .command",
    "                                           files), terminal, ghostty, iterm, custom",
    "asd config set terminal-command CMD|none  a command that opens a terminal, with {command} where the script to run",
    "                                           goes, e.g. 'kitty sh -c {command}'; sets terminal to custom",
  ]],
  ["Workspaces: on this Mac's own kernel, not a sandbox (macOS only)", [
    "asd workspace create NAME [--host-temp] [--disk GiB] [--copy PATH] [--read PATH]… [--path DIR]… [--no-logins | --claude-profile NAME --codex-profile NAME]",
    "                                       --host-temp opens shared per-user temp (default off); TMPDIR stays private",
    "                                       --disk is watched, not capped (default 20): past it the daemon stops its processes",
    "asd workspace shell NAME [-- COMMAND…]",
    "asd workspace exec NAME [--stdin | --stream] -- COMMAND…",
    "                                       Piped input is sent only with --stdin or --stream.",
    "asd workspace list | get NAME | stop NAME | verify NAME",
    "asd workspace set NAME host-temp on|off   stop first; applies to later processes; shared host temp weakens confinement",
    "asd workspace set NAME disk GiB            the watched disk limit; applies now, also while running",
    "asd workspace remove NAME --confirm NAME",
  ]],
  ["Other machines (experimental, off unless turned on: asd config set experimental on)", [
    "asd host list                       registered SSH daemons and their connection state",
    "asd host add NAME --ssh DEST --artifact PATH --sha256 HASH [--docker] [--sudo ask|never] [--disk-policy watched] [--accept-plan HASH]",
    "                                        installs or updates the same registered machine only after plan acceptance; --docker lets its sandboxes run Docker inside",
    "asd host attach NAME --ssh DEST --binary PATH --state-dir PATH   attach an already prepared daemon",
    "asd host remove NAME --confirm NAME  forget a prepared host; remote files and service stay",
  ]],
  ["Extensions, dashboard and daemon", [
    "asd ext list                       installed extensions, and the bundled ones you can install",
    "asd ext install EXTENSION          install a bundled extension: logins, folders, agents, repo, env-docs, t3, rotator",
    "asd ext remove EXTENSION           remove a bundled extension asd installed",
    "asd ext run EXTENSION ACTION [SANDBOX] [--set FIELD=VALUE]…",
    "                                   with --host, this machine's extension runs here and its asd commands act on that",
    "                                   machine's sandbox; ext list, install and remove with --host act on that machine's own",
    "asd ui [--open]                    the dashboard's address",
    "asd daemon status | stop | run",
    "asd transport stdio --protocol 1 [--stream]   internal SSH socket relay; starts nothing",
  ]],
]
const OPTIONS = `  --host NAME   select a registered machine (experimental); unqualified names always mean local. Without
                it, ASIDEE_HOST selects one (an extension acting on another machine's sandbox runs with it set)
  --json   print {"ok":true,"data":…} or {"ok":false,"error":{code,message}}
  --help   after any command, that command's usage`
const EXITS = "Exit codes: 0 ok, 1 runtime, 2 usage, 3 not found, 4 conflict, 5 missing dependency, 6 a check failed or required probes could not run, 7 unreachable, 8 incompatible, 9 identity changed, 10 outcome unknown."
const HELP = `asd ${VERSION}: sandboxes for coding agents that are checked, not assumed

${GROUPS.map(([group, lines]) => `${group}\n${lines.map((line) => `  ${line}`).join("\n")}`).join("\n")}

${OPTIONS}
${EXITS}`
// A command's lines, with the continuation lines under them. An action narrows workspace, host and the other nouns
// when it names one of their lines.
function commandHelp(words: string[]): string | undefined {
  const aliases: Record<string, string> = { ls: "list", rm: "remove", templates: "template", init: "doctor" }
  const command = aliases[words[0] ?? ""] ?? words[0]
  const action = words[1] && !words[1].startsWith("-") ? aliases[words[1]] ?? words[1] : undefined
  const pick = (match: (usage: string) => boolean) => {
    const picked: string[] = []; let taking = false
    for (const line of GROUPS.flatMap(([, lines]) => lines)) {
      if (line.startsWith("asd ")) taking = match(`${line.slice(4).split("   ")[0]} `)
      if (taking) picked.push(line)
    }
    return picked
  }
  if (!command) return undefined
  const narrowed = action ? pick((usage) => usage.startsWith(`${command} `) && (usage.startsWith(`${command} ${action} `) || usage.includes(`| ${action} `) || usage.includes(`| ${command} ${action} `))) : []
  const lines = narrowed.length ? narrowed : pick((usage) => usage.startsWith(`${command} `))
  return lines.length ? `${lines.map((line) => `  ${line}`).join("\n")}\n\n${OPTIONS}` : undefined
}
// parseArgs explains its own syntax; a person needs the option it stopped at and where the usage is.
function argumentError(error: unknown, words: string): AsideeError {
  const message = (error as Error).message
  const option = /'(-[^' ]+)/.exec(message)?.[1]
  const code = (error as NodeJS.ErrnoException).code
  const see = `See \`asd ${words} --help\`.`
  return new AsideeError("usage", !option ? `${message} ${see}` : code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? `asd ${words} has no option ${option}. ${see}`
    : /does not take an argument/.test(message) ? `${option} takes no value. ${see}` : `${option} needs a value. ${see}`)
}
// Text from a daemon, which may be another machine's, on its way to a terminal: without control characters (an escape
// sequence can redraw the screen or forge a check mark) and line breaks (a forged line), and bounded. lines keeps breaks
// for output that is several lines by nature, such as an extension's.
const shown = (value: unknown, lines = false) => String(value ?? "").replace(lines ? /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g : /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, lines ? 64_000 : 4000)

// An enrollment plan as a person reviews it: every privileged command with what it leaves, each file's diff, everything
// delivered with its checksum, and what a restart interrupts. Its text comes from the destination, so each piece goes
// through shown(). The probe evidence the hash also covers is left to --json.
function planLines(plan: HostPlan): string[] {
  const word = (text: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : JSON.stringify(text)
  const list = (items: string[]) => items.map((item) => shown(item)).join(", ")
  const { destination, runtime, restart, verification: smoke } = plan
  const lines = [
    `Enrollment plan for ${shown(plan.options.name)} (${shown(plan.options.ssh)})`,
    `  Machine: ${shown(destination.os.PRETTY_NAME ?? destination.os.ID)} on ${shown(destination.arch)}, account ${shown(destination.user)} (uid ${shown(destination.uid)}), machine id ${shown(destination.machine)}, host key ${shown(destination.hostKey)}`,
    `  Mode: ${plan.mode !== "reuse" ? plan.mode : "reuse. Nothing is installed; what is already there is verified and registered"}`,
    `  Asidee: ${shown(plan.options.artifact.path)} (sha256 ${shown(plan.options.artifact.sha256)}) as ${shown(plan.binary)}; service ${shown(plan.service)}; state in ${shown(plan.stateDir)}`,
    `  Runtime: gVisor ${shown(runtime.release)} registered with Docker as ${shown(runtime.name)}: ${shown([runtime.path, ...runtime.runtimeArgs].map(word).join(" "))}`,
    `  Docker inside sandboxes: ${runtime.innerDocker ? "offered (--docker)" : "not offered (enroll with --docker to offer it)"}`,
    `  Disk limit: ${shown(plan.options.diskPolicy)}`,
    "",
    plan.steps.length ? `Privileged commands (${plan.steps.length}), run in this order. ${plan.authentication.length ? `Interactive apply may ask for a password with \`${plan.authentication.join(" ")}\`; --accept-plan never prompts and requires noninteractive sudo.` : "No authentication prompt."}` : "Privileged commands: none.",
  ]
  plan.steps.forEach((step, index) => lines.push(
    `  ${index + 1}. ${shown(step.label)}`, `       ${shown(step.argv.map(word).join(" "))}`, `       leaves: ${list(step.leaves) || "nothing"}`))
  lines.push("", plan.changes.length ? `Files written (${plan.changes.length}):` : "Files written: none.")
  for (const change of plan.changes) {
    lines.push(`  ${shown(change.path)}: ${change.beforeSha256 ? `sha256 ${shown(change.beforeSha256)}` : "absent"} becomes sha256 ${shown(change.sha256)}`)
    for (const line of change.diff.split("\n").filter(Boolean)) lines.push(`    ${shown(line)}`)
  }
  lines.push("", plan.uploads.length ? `Delivered to the destination (${plan.uploads.length}), each checked there before any command runs:` : "Delivered to the destination: nothing.")
  for (const upload of plan.uploads) {
    lines.push(`  ${shown(upload.name)}: ${upload.algorithm} ${shown(upload.checksum)}, ${upload.kind === "artifact" ? `uploaded from ${shown(upload.source)}` : `downloaded by the destination from ${shown(upload.url)}`}`)
    if (upload.kind === "download" && upload.extract) for (const [name, checksum] of Object.entries(upload.extract.files)) lines.push(`    takes ${shown(name)}: sha256 ${shown(checksum)}`)
  }
  const recipe = plan.packageRecipe
  if (recipe.downloads.length) lines.push(
    "", `Packages installed (${recipe.downloads.length}): ${list(recipe.downloads.map((download) => `${download.package} ${download.version}`))}`,
    `  chosen by apt from ${list(Object.keys(recipe.repositories)) || "its sources"}; ${Object.keys(recipe.repositoryHashes).length} apt source, key and index files are hashed into this plan`)
  lines.push(
    "",
    restart.required ? `Docker restart: planned. It may interrupt every running container (${restart.containers.length}): ${list(restart.containers) || "none is running"}` : "Docker restart: none planned.",
    restart.service ? `Asidee service restart: planned. It stops these running sandboxes (${restart.sandboxes.length}): ${list(restart.sandboxes) || "none is running"}` : "Asidee service restart: none planned.",
    "",
    `Verification before the host is registered: sandbox ${shown(smoke.name)} from ${shown(smoke.image)} (${smoke.cpus} CPU, ${smoke.memoryGb} GB memory, ${smoke.diskGb} GB disk, ${smoke.pids} processes), ${smoke.docker ? "with Docker inside" : "without Docker inside"}`,
    ...smoke.operations.map((operation) => `  - ${shown(operation)}`),
    `  Helper image ${shown(smoke.helperImage)}, built on the destination from this Dockerfile:`,
    ...smoke.helperDockerfile.trimEnd().split("\n").map((line) => `    ${shown(line)}`),
    "", "Notes:", ...plan.warnings.map((warning) => `  - ${shown(warning)}`),
  )
  if (plan.blockers.length) lines.push("", `Blockers (${plan.blockers.length}); nothing is installed while one remains:`, ...plan.blockers.map((blocker) => `  ✗ ${shown(blocker)}`))
  lines.push("", `Plan hash: ${shown(plan.hash)}`)
  return lines
}
// What a refused enrollment carries: a revised plan as a plan, anything else as JSON.
function detailLines(details: unknown): string[] {
  const { plan, ...others } = details as { plan?: HostPlan }
  const lines = plan && Array.isArray(plan.steps) ? planLines(plan) : []
  const rest = plan && Array.isArray(plan.steps) ? others : details
  return Object.keys(rest as object).length ? [...lines, shown(JSON.stringify(rest, null, 2), true)] : lines
}

// A refused enrollment says what was changed and what was left, which is longer than other errors: all of it, on one line.
const refusal = (message: string) => shown(message.replace(/\s+/g, " "), true)

// The config words for what a new sandbox gets, and the fields of `defaults` they set.
const DEFAULT_KEYS: Record<string, keyof Defaults> = { ...Object.fromEntries((Object.keys(DEFAULT_SPEC) as Array<keyof typeof DEFAULT_SPEC>).map((field) => [`default-${field.replace(/Gb$/, "").toLowerCase()}`, field])), "default-template": "template" }
const defaultShown = (config: Config, field: keyof Defaults) => {
  const text = (value: unknown) => value === undefined ? "none" : typeof value === "boolean" ? value ? "on" : "off" : field === "memoryGb" || field === "diskGb" ? `${value} GiB` : String(value)
  return config.defaults[field] === undefined ? `auto (${text((DEFAULT_SPEC as Defaults)[field])})` : text(config.defaults[field])
}
// `asd claude|codex NAME [PROFILE]`, inside the sandbox: $1 agent, $2 profile or empty, $3 the variable that selects it.
const AGENT_LAUNCH = `cd "$HOME/workspace" 2>/dev/null || cd
agent=$1 profile=$2 variable=$3; shift 3; dir=
if [ -n "$profile" ]; then
  dir="$HOME/.$agent-$profile"
  [ -d "$dir" ] || { echo "There is no $agent login $profile in this sandbox. Import it: asd ext run logins import NAME --set agent=$agent --set profile=$profile" >&2; exit 3; }
else
  count=0; for found in "$HOME/.$agent"-*/; do [ -d "$found" ] && { dir=\${found%/}; count=$((count + 1)); }; done
  [ "$count" -gt 1 ] && { echo "This sandbox has several $agent logins; name one: asd $agent NAME PROFILE" >&2; exit 2; }
fi
[ -n "$dir" ] && export "$variable=$dir"
exec "$agent" "$@"`
const EXIT: Record<ErrorCode, number> = { runtime: 1, usage: 2, "not-found": 3, conflict: 4, dependency: 5, "check-failed": 6, "probes-required": 6, offline: 7, incompatible: 8, "identity-changed": 9, "outcome-unknown": 10 }
let selectedHost: string | undefined
// On a machine enrolled from another one, this account's daemon is that system service, with its folders.
const service = enrolledService()
const dirs = defaultDirs(process.env, service)
const compiled = Bun.main.startsWith("/$bunfs/")
const self = compiled ? [process.execPath] : [process.execPath, Bun.main]
const cliDir = compiled ? dirname(process.execPath) : join(dirname(Bun.main), "..", "bin")

// Bun's fetch gives up after 360 seconds by default, and an exec runs as long as its command does: the daemon's own
// deadlines (none locally, 45 minutes for a remote mutation) are the ones that apply.
async function request<T>(method: string, body: object = {}): Promise<T> {
  const response = await fetch(`http://asidee/api/${method}`, { unix: socketPath(dirs), method: "POST", body: JSON.stringify(body), timeout: false } as RequestInit)
  const reply = await response.json() as { ok: true; data: T } | { ok: false; error: { code: ErrorCode; message: string; details?: unknown } }
  if (!reply.ok) throw new AsideeError(reply.error.code, reply.error.message, reply.error.details)
  return reply.data
}

// Waits for a stopping daemon to finish: it may still be stopping sandboxes, and a second daemon must not start beside it.
async function daemonGone(): Promise<boolean> {
  const answers = () => request("version").then(() => true, () => false)
  for (let attempt = 0; attempt < 1200; attempt++) { if (!await answers()) return true; await Bun.sleep(100) }
  return false
}

// Starts the daemon when none runs, and replaces one left over from another version of Asidee (its sandboxes keep
// running through the switch).
let daemonReady = false
async function ensureDaemon(): Promise<void> {
  if (daemonReady) return
  checkSocketPath(dirs)
  const probe = () => request<{ version: string; build?: string; stopping?: boolean }>("version").catch(() => undefined)
  const build = () => probe().then((reply) => reply?.build)
  let running = await probe()
  if (service) {
    const problem = serviceProblem(service, running, BUILD)
    if (problem) throw new AsideeError(running ? "incompatible" : "dependency", problem)
    daemonReady = true
    return
  }
  if (running?.stopping) { await daemonGone(); running = undefined }
  if (running?.build !== BUILD) {
    if (running) {
      await request("shutdown", { keepSandboxes: true }).catch(() => {})
      await daemonGone()
    }
    mkdirSync(dirs.state, { recursive: true, mode: 0o700 })
    const log = openSync(join(dirs.state, "daemon.log"), "a", 0o600)
    spawn(self[0]!, [...self.slice(1), "daemon", "run"], { detached: true, stdio: ["ignore", log, log] }).unref()
    for (let attempt = 0; attempt < 100 && await build() !== BUILD; attempt++) await Bun.sleep(100)
    if (await build() !== BUILD) throw new AsideeError("runtime", `The daemon did not start. See ${join(dirs.state, "daemon.log")}.`)
  }
  daemonReady = true
}

// watch: a sandbox whose progress is printed (to stderr) while the call runs.
async function call<T>(method: string, body: object = {}, watch?: string): Promise<T> {
  await ensureDaemon()
  let last = ""
  const timer = watch === undefined ? undefined : setInterval(async () => {
    const view = await request<SandboxView>("get", { name: watch, host: selectedHost }).catch(() => undefined)
    if (view?.activity && view.activity !== last) { last = view.activity; console.error(`  … ${last}`) }
  }, 400)
  const interrupted = () => {
    const name = "name" in body ? shown(body.name) : "NAME"
    const workspace = method === "workspaceCreate" ? ["workspace"] : []
    // Only a create makes something to remove; a resize or snapshot of an existing sandbox must not suggest removing it.
    if (method === "resize") console.error(`The daemon is still resizing ${name}. See the result with \`${next("list")}\`.`)
    else if (method === "templatePrepare") { const template = "name" in body ? shown(body.name) : "agent"; console.error(`The daemon is still preparing template ${template}; it will appear in \`${next("template", "list")}\`, and it removes its sandbox itself.`) }
    else if (method === "snapshot") { const template = "as" in body ? shown(body.as) : "TEMPLATE"; console.error(`The daemon is still saving ${name} as template ${template}; it will appear in \`${next("template", "list")}\`. Remove it with \`${next("template", "remove", template)}\`.`) }
    else console.error(`The daemon is still finishing ${name}; it will appear in \`${next(...workspace, "list")}\`. Remove it with \`${next(...workspace, "remove", name, "--confirm", name)}\`.`)
    process.exit(130)
  }
  const buffered = ["create", "workspaceCreate", "resize", "snapshot", "templatePrepare"].includes(method)
  if (buffered) process.once("SIGINT", interrupted)
  try { return await request<T>(method, { host: selectedHost, ...body }) } finally { clearInterval(timer); if (buffered) process.off("SIGINT", interrupted) }
}

// A session on the daemon's stream socket (core/stream.ts). This process only moves bytes between its own stdio and the
// socket, and waits whenever the other side has not taken what it was given. On a terminal the session gets one too:
// keystrokes, Ctrl-C included, go to the sandbox, and the terminal's settings are put back however the session ends.
async function session(request: OpenRequest | EnrollmentRequest): Promise<never> {
  request = { ...request, host: selectedHost }
  await ensureDaemon()
  const socket = connect(streamSocketPath(dirs))
  const raw = process.stdin.isTTY && (request.kind === "enroll" || (request.kind === "exec" || request.kind === "workspace") && request.tty)
  let restored = !raw
  const restore = () => { if (!restored) { restored = true; try { process.stdin.setRawMode(false) } catch {} } }
  process.on("exit", restore)
  let wrote: Promise<unknown> = Promise.resolve()
  const leave = async (code: number, message?: string): Promise<never> => {
    await wrote
    restore()
    if (message) process.stderr.write(`${raw ? "\r\n" : ""}asd: ${message}\n`)
    process.exit(code)
  }
  // ssh ends its ProxyCommand with a hangup once it is done, which is not worth a word.
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => void leave(129, request.kind === "ssh" ? undefined : "the session was interrupted."))
  const out = (stream: NodeJS.WriteStream, bytes: Uint8Array) => {
    wrote = new Promise((resolve) => { if (!stream.write(bytes, resolve)) { socket.pause(); stream.once("drain", () => socket.resume()) } })
  }
  const reader = new FrameReader()
  let ready = false
  socket.on("connect", () => socket.write(frame("open", request)))
  socket.on("error", (error) => void leave(1, `could not reach the daemon's session socket: ${error.message}`))
  socket.on("close", () => void leave(1, ready ? "the session was lost before the command ended." : "the daemon closed the session."))
  socket.on("data", (chunk: Buffer) => {
    for (const { kind, payload } of reader.push(chunk)) {
      if (kind === "stdout") out(process.stdout, payload)
      else if (kind === "stderr") out(process.stderr, payload)
      else if (kind === "exit") { socket.removeAllListeners("close"); void leave(Number(JSON.parse(payload.toString()).code)) }
      else if (kind === "error") {
        socket.removeAllListeners("close")
        const error = JSON.parse(payload.toString()) as { code: ErrorCode; message: string }
        void leave(EXIT[error.code] ?? 1, request.kind === "enroll" ? refusal(error.message) : shown(error.message))
      } else if (kind === "ready" && !ready) {
        ready = true
        const warning = (JSON.parse(payload.toString()) as { diskWarning?: DiskWarning }).diskWarning
        if (warning) process.stderr.write(`${shown(warning.message)}\n`)
        if (raw) {
          process.stdin.setRawMode(true); restored = false
          // A terminal that reports no size (0 by 0) keeps the sandbox's default.
          const resize = () => { if (process.stdout.columns > 0 && process.stdout.rows > 0) socket.write(frame("resize", { cols: process.stdout.columns, rows: process.stdout.rows })) }
          process.on("SIGWINCH", resize); resize()
        }
        process.stdin.on("data", (bytes: Buffer) => { if (!dataFrames("stdin", bytes).map((piece) => socket.write(piece)).at(-1)) process.stdin.pause() })
        socket.on("drain", () => process.stdin.resume())
        process.stdin.on("end", () => socket.write(frame("eof")))
        process.stdin.resume()
      }
    }
  })
  return new Promise<never>(() => {})
}

const APPLIES: Record<ResizeChange["applies"], string> = { now: "now", "next start": "at the next start", unchanged: "unchanged", "not enforced": "recorded, not enforced" }
const LIMIT: Record<ResizeChange["limit"], string> = { cpus: "CPUs", memoryGb: "memory (GB)", pids: "task limit", diskGb: "disk (GB)" }
const MARK: Record<CheckResult["status"], string> = { pass: "✓", weak: "~", fail: "✗", unsupported: "–", unknown: "?", info: "i" }
const MEANING: Record<CheckResult["status"], string> = { pass: "holds", weak: "holds in a weaker form", fail: "does not hold", unsupported: "not available on this engine", unknown: "could not be checked", info: "for your information" }
// full lists every check; otherwise the passes are counted on one line, with the command that lists them, and every
// other result is printed in full. The legend names only the marks shown.
function workspaceListeners(detail: string): string {
  const match = /Current listeners, including wildcard binds reachable on loopback: (.*)\. Services started later are also reachable\./.exec(detail)
  if (!match) return detail
  const pairs = [...new Set(match[1]!.split("; ").flatMap((line) => {
    const port = /\bTCP \S+:(\d+) \(LISTEN\)/.exec(line)?.[1]
    return port ? [`${port} (${line.trim().split(/\s+/)[0]})`] : []
  }))]
  return `Open. Current listeners: ${pairs.slice(0, 8).join(", ") || "none found"}${pairs.length > 8 ? `; ${pairs.length - 8} more (full detail in --json)` : ""}. Services started later are also reachable.`
}

function printChecks(checks: CheckResult[], checklist = CHECKLIST, full: string | true = true): void {
  const passed = checks.filter((check) => check.status === "pass")
  if (full !== true && passed.length) console.log(`  ✓ ${passed.length} ${passed.length === 1 ? "check holds" : "checks hold"}. Each one is listed by \`${full}\`.`)
  for (const check of full === true ? checks : checks.filter((check) => check.status !== "pass")) {
    const item = checklist.find((entry) => entry.id === check.id)
    console.log(`  ${MARK[check.status] ?? "?"} ${item?.title ?? shown(check.id)}${check.status === "pass" || check.status === "info" ? "" : ` [${shown(check.status)}]`}\n      ${shown(checklist === WORKSPACE_CHECKLIST && check.id === "loopback" ? workspaceListeners(check.detail) : check.detail)}${check.evidence === "none" ? "" : ` (${shown(check.evidence)})`}`)
  }
  const shownMarks = (Object.keys(MARK) as Array<CheckResult["status"]>).filter((status) => checks.some((check) => check.status === status))
  if (shownMarks.length) console.log(`\n  ${shownMarks.map((status) => `${MARK[status]} ${MEANING[status]}`).join("   ")}`)
}

function printSandbox(view: SandboxView): void {
  console.log(`${displayName(view.name)}: ${view.spec?.gpu ? `${GPU_KIND}, ` : ""}${shown(view.status)} on ${shown(view.engine)}${view.visibility ? `, ${view.visibility}` : ""}${view.stopReason ? `\n  ${shown(view.stopReason)}` : ""}`)
  if (view.diskWarning) console.log(`  ${shown(view.diskWarning.message)}`)
  if (view.enforcementProblem) console.log(`  Enforcement problem at ${shown(view.enforcementProblem.at)}: ${shown(view.enforcementProblem.message)}`)
  for (const line of unfinishedLines(view.name, view.unfinished)) console.log(`  ${line}`)
}
// A create that did not finish: when it goes, and the commands that finish, keep or remove it.
function unfinishedLines(name: string, unfinished: SandboxView["unfinished"]): string[] {
  if (!unfinished) return []
  return [`${unfinished.stage === "checks" ? "Its create did not finish" : "Its setup did not finish"}: ${shown(unfinished.reason)} It is removed at ${utc(unfinished.removeAt)} unless that is done: ${next("create", "--retry", name)}`,
    `To keep it as it is: ${next("create", "--keep", name)}. To remove it now: ${next("remove", name, "--confirm", name)}`]
}
const displayName = (name: string) => shown(selectedHost && selectedHost !== "local" ? `${selectedHost}/${name}` : name)
// A command to run next, on the machine this one addressed.
const next = (...words: string[]) => `asd${selectedHost && selectedHost !== "local" ? ` --host ${selectedHost}` : ""} ${words.map((word) => shown(word)).join(" ")}`
// Engines report times with their own offset; shown in UTC, as labelled.
const utc = (at: string) => { const date = new Date(at); return Number.isNaN(date.getTime()) ? shown(at) : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC` }

// Buffered input travels as base64 so every byte arrives as it was; a string would lose bytes that are not UTF-8.
const stdinBytes = async () => ({ stdinBase64: Buffer.from(await Bun.stdin.arrayBuffer()).toString("base64") })
// Waits for the output to be written before exiting: into a pipe, an exit right after a write loses what did not fit.
async function printRun(output: RunResult & { diskWarning?: DiskWarning }, asJson = false): Promise<never> {
  const write = (stream: NodeJS.WriteStream, text: string) => new Promise<void>((resolve, reject) => stream.write(text, (error) => error ? reject(error) : resolve()))
  if (!asJson && output.diskWarning) await write(process.stderr, `${shown(output.diskWarning.message)}\n`)
  await write(process.stdout, asJson ? `${JSON.stringify({ ok: true, data: output })}\n` : output.stdout)
  if (!asJson) await write(process.stderr, output.stderr)
  process.exit(output.exitCode)
}

async function main(argv: string[]): Promise<void> {
  try {
    const parsed = hostOption(argv); argv = parsed.argv
    selectedHost = parsed.host ?? (process.env.ASIDEE_HOST ? hostOption(["--host", process.env.ASIDEE_HOST]).host : undefined)
  } catch (error) {
    const message = (error as Error).message
    if (argv.slice(0, argv.indexOf("--") < 0 ? undefined : argv.indexOf("--")).includes("--json")) console.log(JSON.stringify({ ok: false, error: { code: "usage", message } }))
    else console.error(`asd: ${message}`)
    process.exit(2)
  }
  const split = argv.indexOf("--")
  const head = split < 0 ? argv : argv.slice(0, split); const tail = split < 0 ? [] : argv.slice(split + 1)
  const asJson = head.includes("--json")
  const [command, ...rest] = head.filter((arg) => arg !== "--json")
  const out = (data: unknown, human: () => void) => { if (asJson) console.log(JSON.stringify({ ok: true, data })); else human() }
  // Progress lines only for a person: --json output stays one line.
  const watching = (name: string) => asJson ? undefined : name
  const parse = <T extends Record<string, { type: "string" | "boolean"; multiple?: boolean }>>(options: T, args = rest) => {
    try { return parseArgs({ args, options, allowPositionals: true }) }
    catch (error) { throw argumentError(error, args === rest ? command! : `${command} ${rest[0]}`) }
  }
  // The sandbox a create was making, for the next steps of a refusal; and whether it was a GPU container.
  let creating: string | undefined, creatingGpu = false
  const helpWords = [command, ...(["workspace", "host", "forward", "link", "template", "config", "ssh", "ext", "daemon"].includes(command ?? "") ? [rest[0]] : [])].filter(Boolean).join(" ")
  const need = (value: string | boolean | undefined, what: string) => { if (typeof value !== "string" || !value) throw new AsideeError("usage", `Missing ${what}. See \`asd ${helpWords} --help\`.`); return value }

  try {
    const asked = command === "help" || command === "--help" || command === "-h" ? rest : rest.includes("--help") || rest.includes("-h") ? [command!, ...rest.filter((arg) => arg !== "--help" && arg !== "-h")] : []
    if (asked.length) {
      const text = commandHelp(asked)
      if (!text) throw new AsideeError("usage", `Unknown command ${asked[0]}. See \`asd help\`.`)
      return out({ help: text }, () => console.log(text))
    }
    switch (command) {
      case "config": {
        const { positionals } = parse({})
        const [action, key, value] = positionals
        const settings: Record<string, keyof Config> = { "require-probes": "requireProbes", experimental: "experimental", "remote-create": "remoteCreate" }
        const numbers: Record<string, keyof Config> = { "workspace-free-space": "workspaceFreeSpaceGb", "disk-watch": "diskWatchSeconds" }
        const number = Object.hasOwn(numbers, key ?? "") && /^\d+(\.\d+)?$/.test(value ?? "")
        if (action === "set" && positionals.length === 3 && (key === "engine" || key === "terminal" || key === "terminal-command" || Object.hasOwn(DEFAULT_KEYS, key!))) {
          const field = DEFAULT_KEYS[key!]
          const current = field ? await call<Config>("configGet") : undefined
          const defaults = field ? { ...current!.defaults } as Record<string, unknown> : {}
          // An image and a template exclude each other, so setting one clears the other, and the reply says so.
          const cleared = field === "image" ? "template" : field === "template" ? "image" : undefined
          const clearing = value !== "auto" && cleared !== undefined && defaults[cleared] !== undefined
          if (field) { if (value === "auto") delete defaults[field]; else defaults[field] = typeof (DEFAULT_SPEC as Defaults)[field] === "boolean" ? value === "on" ? true : value === "off" ? false : value : field === "image" || field === "template" ? value : Number(value) }
          if (clearing) delete defaults[cleared!]
          const config = key === "terminal-command" ? await call<Config>("terminalCommandSet", { terminalCommand: value === "none" ? null : value })
            : await call<Config>("configSet", key === "engine" ? { engine: value === "auto" ? null : value } : key === "terminal" ? { terminal: value } : { defaults })
          const shownValue = key === "engine" ? config.engine ?? "auto" : key === "terminal" ? config.terminal : key === "terminal-command" ? `${config.terminalCommand ?? "none"} (terminal ${config.terminal})` : defaultShown(config, field!)
          return out(config, () => console.log(`${key} ${shownValue}${clearing ? ` (default-${cleared} is now auto)` : ""}`))
        }
        if (!((action === "get" && positionals.length === 1) || (action === "set" && positionals.length === 3 && (number || (Object.hasOwn(settings, key!) && (value === "on" || value === "off"))))))
          throw new AsideeError("usage", "Use asd config get, asd config set require-probes|experimental|remote-create on|off, workspace-free-space GiB, disk-watch SECONDS, engine ID|auto, default-KEY VALUE|auto, terminal NAME, or terminal-command CMD|none. See asd config --help.")
        const config = await call<Config>(action === "get" ? "configGet" : "configSet", action === "get" ? {} : number ? { [numbers[key!]!]: Number(value) } : { [settings[key!]!]: value === "on" })
        const lines = { "require-probes": config.requireProbes ? "on" : "off", experimental: config.experimental ? "on" : "off", "remote-create": config.remoteCreate ? "on" : "off", "workspace-free-space": `${config.workspaceFreeSpaceGb} GiB`, "disk-watch": `${config.diskWatchSeconds} s`, engine: config.engine ?? "auto",
          ...Object.fromEntries(Object.entries(DEFAULT_KEYS).map(([name, field]) => [name, defaultShown(config, field)])),
          terminal: config.terminal, "terminal-command": config.terminalCommand ?? "none" }
        return out(config, () => { for (const [name, text] of Object.entries(lines)) if (action === "get" || name === key) console.log(`${name} ${text}`) })
      }
      case "workspace": {
        if (selectedHost && selectedHost !== "local") throw new AsideeError("usage", "Workspaces run on this Mac; --host is not available.")
        if (process.platform !== "darwin") throw new AsideeError("dependency", "Workspaces are available only on macOS. A workspace is not a sandbox.")
        const action = rest[0]
        const { values, positionals } = (() => {
          try { return parseArgs({ args: rest.slice(1), allowPositionals: true, options: {
            read: { type: "string", multiple: true }, path: { type: "string", multiple: true }, copy: { type: "string" }, loopback: { type: "string" }, confirm: { type: "string" }, stdin: { type: "boolean" }, stream: { type: "boolean" },
            "host-temp": { type: "boolean" }, disk: { type: "string" }, "no-logins": { type: "boolean" }, "claude-profile": { type: "string" }, "codex-profile": { type: "string" },
          } }) } catch (error) { throw argumentError(error, `workspace ${action}`) }
        })()
        if (values["host-temp"] !== undefined && action !== "create") throw new AsideeError("usage", "--host-temp is a create option. Use workspace set NAME host-temp on|off to change it.")
        if (values.disk !== undefined && action !== "create") throw new AsideeError("usage", "--disk is a create option. Use workspace set NAME disk GiB to change it.")
        const localPath = (path: string) => path === "~" || path.startsWith("~/") ? path : resolve(path)
        if (values["no-logins"] && (values["claude-profile"] !== undefined || values["codex-profile"] !== undefined)) throw new AsideeError("usage", "Choose --no-logins or named login profiles, not both.")
        // Only list and get measure size; elsewhere the field is left out rather than shown as unknown.
        const show = (view: WorkspaceView, measured = false) => console.log(`${shown(view.name)}: workspace, not a sandbox; ${shown(view.status)}, host-temp ${view.spec ? view.spec.hostTemp ? "on (shared, weaker)" : "off" : "unknown"}, ${view.processes ?? "unknown"} processes${view.sizeBytes !== undefined ? `, ${(view.sizeBytes / 1024 ** 3).toFixed(2)} GiB` : measured ? ", size unknown" : ""}${view.spec?.diskGb !== undefined ? `, disk limit ${view.spec.diskGb} GiB (watched)` : ""}${view.folder ? `\n  ${shown(view.folder)}` : ""}${view.problem ? `\n  ${shown(view.problem)}` : ""}${view.stopReason ? `\n  ${shown(view.stopReason)}` : ""}${view.enforcementProblem ? `\n  Disk watch unknown at ${shown(view.enforcementProblem.at)}: ${shown(view.enforcementProblem.message)}` : ""}`)
        const disclose = (disclosure = WORKSPACE_DISCLOSURE) => console.log(`\n${shown(disclosure)}`)
        if (action === "list") {
          const workspaces = await call<WorkspaceView[]>("workspaceList")
          return out(workspaces, () => { for (const workspace of workspaces) { show(workspace, true); if (workspace.spec?.hostTemp) console.log(shown(workspace.disclosure)) } if (!workspaces.length) console.log("No workspaces."); disclose() })
        }
        const name = need(positionals[0], "a workspace name")
        if (action === "create" || action === "verify") {
          const report = await call<WorkspaceReport>(action === "create" ? "workspaceCreate" : "workspaceVerify", { name,
            ...(action === "create" ? { hostTemp: values["host-temp"] ?? false, ...(values.disk !== undefined ? { diskGb: values.disk } : {}), reads: values.read?.map(localPath), path: values.path?.map(localPath), copy: values.copy ? localPath(values.copy) : undefined, loopback: values.loopback,
              logins: values["no-logins"] ? { kind: "none" } : { kind: "profiles", claude: values["claude-profile"] ?? "default", codex: values["codex-profile"] ?? "default" } } : {}) })
          out(report, () => { show(report.workspace); printChecks(report.checks, WORKSPACE_CHECKLIST, action === "create" ? `asd workspace verify ${shown(name)}` : true); for (const path of report.pathSuggestions ?? []) console.log(`Tool folder under home, closed unless declared with --read: ${shown(path)}`)
            // The not-covered check already carries the disclosure when verification reached it.
            if (!report.checks.some((check) => check.detail.includes(WORKSPACE_DISCLOSURE))) disclose(report.workspace.disclosure)
            if (report.ok && action === "create") console.log(`\nNext: asd workspace shell ${shown(name)}`) })
          if (!report.ok) process.exit(EXIT["check-failed"])
          return
        }
        if (action === "set") {
          const [, key, value] = positionals
          const disk = key === "disk" && /^\d+(\.\d+)?$/.test(value ?? "")
          if (positionals.length !== 3 || !(disk || (key === "host-temp" && ["on", "off"].includes(value!)))) throw new AsideeError("usage", "Use asd workspace set NAME host-temp on|off (stop the workspace first), or asd workspace set NAME disk GiB.")
          const view = await call<WorkspaceView>("workspaceSet", disk ? { name, diskGb: Number(value) } : { name, hostTemp: value === "on" })
          return out(view, () => { show(view); disclose(view.disclosure) })
        }
        if (action === "get" || action === "stop") { const view = await call<WorkspaceView>(action === "get" ? "workspaceGet" : "workspaceStop", { name }); return out(view, () => { show(view, action === "get"); disclose(view.disclosure) }) }
        if (action === "remove") {
          const removed = await call<WorkspaceRemoval>("workspaceRemove", { name, confirm: values.confirm })
          return out(removed, () => { console.log(`Removed workspace ${shown(removed.removed)}, not a sandbox.`); for (const path of removed.hardLinks) console.log(`Multiple hard links: ${shown(path)}`); for (const issue of [...removed.launchServices, ...removed.launchd]) console.log(shown(issue)); console.log(`Not removed or not covered: ${removed.notRemoved.map((item) => shown(item)).join("; ")}.`); disclose(removed.disclosure) })
        }
        if (action === "exec") {
          if (!tail.length) throw new AsideeError("usage", "Give the workspace command after --.")
          if (values.stream && (asJson || values.stdin)) throw new AsideeError("usage", "--stream takes neither --json nor --stdin.")
          if (!asJson) {
            const view = await call<WorkspaceView>("workspaceGet", { name, withSize: false })
            console.error(`Workspace, not a sandbox. Network and loopback open; disk watched, no other resource limits.${view.spec?.hostTemp ? ` ${HOST_TEMP_DISCLOSURE}` : ""}`)
          }
          if (values.stream) return await session({ kind: "workspace", name, argv: tail, tty: false })
          return printRun(await call<RunResult>("workspaceExec", { name, argv: tail, ...(values.stdin ? await stdinBytes() : {}) }), asJson)
        }
        if (action === "shell") {
          if (asJson) throw new AsideeError("usage", "An interactive workspace shell does not support --json.")
          const prepared = await call<{ argv: string[]; workspace: WorkspaceView }>("workspaceShell", { name })
          console.error(shown(prepared.workspace.disclosure))
          const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)
          return await session({ kind: "workspace", name, argv: tail.length ? tail : prepared.argv, tty,
            ...(tty && process.stdout.columns > 0 && process.stdout.rows > 0 ? { cols: process.stdout.columns, rows: process.stdout.rows } : {}) })
        }
        throw new AsideeError("usage", "Use asd workspace create|set|shell|exec|list|get|stop|remove|verify.")
      }
      case undefined: case "help": case "--help": case "-h": return out({ help: HELP }, () => console.log(HELP))
      case "version": case "--version": return out({ version: VERSION }, () => console.log(VERSION))
      case "setup": {
        if (selectedHost && selectedHost !== "local") throw new AsideeError("usage", "asd setup changes the engine on this Mac only. For another machine, use asd host add.")
        const { values } = parse({ docker: { type: "boolean" }, remove: { type: "boolean" }, "accept-plan": { type: "string" } })
        if (process.platform !== "darwin") throw new AsideeError("dependency", "asd setup is for macOS. On Linux, enroll the machine from a Mac with asd host add, or follow the steps asd doctor prints.")
        const context = { home: homedir(), run: systemRunner }
        if (!values.remove && !await orbstackInstalled(context)) throw new AsideeError("dependency", `Asidee runs sandboxes on OrbStack, which is not installed. Download it from ${ORBSTACK_DOWNLOAD}, open it once, then run asd setup again.`)
        const plan = await planSetup(context, { docker: Boolean(values.docker), remove: Boolean(values.remove), engine: orbstackEngine(await call<Engine[]>("engines")), defaultEngine: (await call<Config>("configGet")).engine })
        if (asJson && values["accept-plan"] === undefined) return out(plan, () => {})
        if (!asJson) console.log(setupPlanLines(plan, context.home).join("\n"))
        if (values["accept-plan"] !== undefined && values["accept-plan"] !== plan.hash) throw new AsideeError("conflict", "The plan changed since that hash. Review the plan and accept its new hash. Nothing was changed.", { plan })
        if (plan.blockers.length) throw new AsideeError("conflict", `Nothing was changed: ${plan.blockers.join(" ")}`)
        if (setupChanges(plan) && values["accept-plan"] === undefined) {
          if (!process.stdin.isTTY) throw new AsideeError("usage", "Review asd setup --json and use --accept-plan HASH, or run from a terminal and enter yes. Nothing was changed.")
          const terminal = createInterface({ input: process.stdin, output: process.stdout })
          let answer: string
          try { answer = await terminal.question("\nApply this plan? Enter yes: ") } finally { terminal.close() }
          if (answer.trim() !== "yes") throw new AsideeError("conflict", "Setup declined. Nothing was changed.")
        }
        await applySetup(context, plan, (line) => { if (!asJson) console.log(line) })
        let checks: CheckResult[] | undefined
        if (plan.check) {
          // The proof: a real sandbox on the engine, with the checks every create runs. A failed check keeps it for diagnosis.
          const ready = orbstackEngine(await call<Engine[]>("engines"))
          if (!ready?.ready) throw new AsideeError("dependency", `OrbStack is not ready for Asidee: ${ready?.problems.join(" ") || "the daemon does not see it"}`)
          if (plan.docker && !ready.capabilities?.docker) throw new AsideeError("dependency", "OrbStack's gVisor runtime cannot run Docker inside sandboxes.")
          const name = `setup-check-${randomUUID().slice(0, 6)}`
          if (!asJson) console.log(`Creating the test sandbox ${name}…`)
          const made = await call<{ checks: CheckResult[] }>("create", { name, engine: ready.id, docker: plan.docker }, watching(name))
          await call("remove", { name, confirm: name })
          checks = made.checks
          if (plan.defaultEngine && !plan.defaultEngine.kept) await call("configSet", { engine: plan.defaultEngine.id })
        }
        return out({ plan, checks }, () => {
          if (checks) { printChecks(checks); console.log(`\nSetup is done: OrbStack runs Asidee sandboxes under gVisor, and the test sandbox passed every check a create requires. It was removed.${plan.defaultEngine && !plan.defaultEngine.kept ? ` New sandboxes use OrbStack by default (engine ${plan.defaultEngine.id}).` : ""}\nNext: asd create NAME`) }
          else if (setupChanges(plan)) console.log("Asidee's runtime is removed from OrbStack.")
        })
      }
      case "doctor": case "init": {
        const engines = await call<Engine[]>("engines")
        out(engines, () => {
          if (!engines.length) console.log(`No engine found. Asidee needs Docker with a gVisor runtime.${process.platform === "darwin" ? " Run asd setup: it sets up OrbStack." : ""}`)
          for (const engine of engines) {
            console.log(`${engine.ready ? "✓" : "✗"} ${shown(engine.label)}  [${shown(engine.id)}]`)
            if (engine.capabilities) console.log(`    kernel isolation: ${shown(engine.capabilities.kernelIsolation)}; network guard: ${engine.capabilities.networkGuard ? "yes" : "no"}; disk limit: ${shown(engine.capabilities.diskLimit)}; inner Docker: ${engine.capabilities.docker ? "yes" : "no"}`)
            for (const problem of engine.problems) console.log(`    ${shown(problem)}`)
            if (engine.fix) console.log(`    Fix: ${shown(engine.fix)}`)
          }
          if (engines.some((engine) => engine.ready)) console.log(`Next: ${next("create", "NAME")}`)
        })
        if (!engines.some((engine) => engine.ready)) process.exit(EXIT.dependency)
        return
      }
      case "create": {
        const { values, positionals } = parse({ docker: { type: "boolean" }, gpu: { type: "boolean" }, image: { type: "string" }, template: { type: "string" }, cpus: { type: "string" }, memory: { type: "string" }, disk: { type: "string" }, pids: { type: "string" }, engine: { type: "string" },
          gh: { type: "boolean" }, claude: { type: "string", multiple: true }, codex: { type: "string", multiple: true }, antigravity: { type: "string", multiple: true }, repo: { type: "string" }, copy: { type: "string", multiple: true }, t3: { type: "boolean" }, "t3-browser": { type: "boolean" },
          retry: { type: "boolean" }, keep: { type: "boolean" } })
        const name = need(positionals[0], "a name")
        // Runs the setup steps one by one, telling the daemon each result, so a failure is kept with the step it stopped at.
        const setUp = async (steps: SetupStep[], made: object) => {
          if (steps.length && !asJson) console.log("")
          let last: SandboxView | undefined
          const ran = await runCreateSteps(self, { ...process.env, PATH: `${cliDir}:${process.env.PATH ?? ""}` }, steps, (line) => { if (!asJson) console.log(line) },
            async (step) => { last = await call<SandboxView>("createStep", { name, step: step.label, ok: step.exitCode === 0 }) })
          const failed = ran.find((step) => step.exitCode !== 0)
          out({ ...made, ...(steps.length ? { setup: ran } : {}), ...(last?.unfinished ? { unfinished: last.unfinished } : {}) }, () => {
            for (const step of ran) if (step.output) console.log(shown(step.output, true).replace(/^/gm, "  "))
            if (failed) console.log(`\n${shown(failed.label)} failed with exit ${failed.exitCode}; the steps after it did not run.\n${unfinishedLines(name, last?.unfinished).join("\n")}`)
            else console.log(`\nNext: ${next("shell", name)}`)
          })
          if (failed) process.exit(1)
        }
        if (values.retry || values.keep) {
          if ((values.retry && values.keep) || Object.entries(values).some(([key, value]) => key !== "retry" && key !== "keep" && value !== undefined)) throw new AsideeError("usage", "--retry and --keep take only the sandbox's name.")
          if (values.keep) {
            const kept = await call<SandboxView>("createKeep", { name })
            return out(kept, () => console.log(`${displayName(name)} is kept as it is. The setup steps that did not run will not run; it is not removed.`))
          }
          const retried = await call<{ sandbox: SandboxView; checks?: CheckResult[]; setup?: CreateSetup; remaining: string[] }>("createRetry", { name }, watching(name))
          const steps = retried.setup ? createSteps(name, retried.setup).filter((step) => retried.remaining.includes(step.label)) : []
          if (steps.length && selectedHost && selectedHost !== "local") throw new AsideeError("usage", "A create's setup steps run for sandboxes on this Mac only.")
          if (!asJson) { printSandbox(retried.sandbox); if (retried.checks) printChecks(retried.checks, checklistFor(retried.sandbox.spec), next("verify", name)) }
          return await setUp(steps, retried)
        }
        // A relative --copy folder is from this command's folder; the daemon, which checks it, runs elsewhere.
        values.copy = values.copy?.map((value) => { const { source, dest } = copyFlag(value); const path = source === "~" || source.startsWith("~/") ? source : resolve(source); return dest ? `${path}:${dest}` : path })
        // Checked before anything is made. The logins come from this Mac, and the extensions reach local sandboxes only.
        const steps = createSteps(name, values)
        if (steps.length && selectedHost && selectedHost !== "local") throw new AsideeError("usage", "--gh, --claude, --codex, --antigravity, --repo, --copy, --t3 and --t3-browser work for sandboxes on this Mac only.")
        creating = name; creatingGpu = Boolean(values.gpu)
        if (values.gpu && !asJson) console.error(`asd: ${GPU_WARNING}`)
        const setup = { gh: values.gh, claude: values.claude, codex: values.codex, antigravity: values.antigravity, repo: values.repo, copy: values.copy, t3: values.t3, "t3-browser": values["t3-browser"] }
        const made = await call<{ sandbox: SandboxView; checks: CheckResult[]; hooks: Array<{ extension: string; exitCode: number; output: string }>; warning?: string }>("create",
          { name, docker: values.docker, ...(values.gpu ? { gpu: true } : {}), image: values.image, template: values.template, cpus: values.cpus, memoryGb: values.memory, diskGb: values.disk, pids: values.pids, engine: values.engine, ...(steps.length ? { setup } : {}) }, watching(name))
        if (!asJson) {
          printSandbox(made.sandbox); printChecks(made.checks, checklistFor(made.sandbox.spec), next("verify", name))
          for (const hook of made.hooks) console.log(`\n  ${shown(hook.extension)} (after create): ${hook.exitCode === 0 ? "done" : `failed with exit ${hook.exitCode}`}${hook.output ? `\n${shown(hook.output, true)}` : ""}`)
        }
        return await setUp(steps, made)
      }
      case "list": case "ls": {
        const { values } = parse({ all: { type: "boolean" } })
        if (values.all) {
          if (selectedHost && selectedHost !== "local") throw new AsideeError("usage", "Use --all or --host, not both.")
          const fleet = await call<FleetView>("fleet")
          return out(fleet, () => {
            for (const row of fleet.machines) {
              console.log(`${shown(row.machine.host.name)}: ${shown(row.machine.state)}${"error" in row.machine && row.machine.error ? ` (${shown(row.machine.error)})` : ""}${row.stale ? "; sandboxes unknown" : ""}`)
              for (const sandbox of row.cached?.sandboxes ?? []) console.log(`  ${shown(row.machine.host.name)}/${shown(sandbox.name)}: ${sandbox.spec?.gpu ? `${GPU_KIND}, ` : ""}${shown(sandbox.status)}${row.stale ? ` (last checked ${shown(row.cached?.checkedAt)})` : ""}${sandbox.status === "damaged" ? `\n    ${shown(sandbox.stopReason)}` : ""}${sandbox.enforcementProblem ? `\n    Enforcement unknown at ${shown(sandbox.enforcementProblem.at)}: ${shown(sandbox.enforcementProblem.message)}` : ""}`)
            }
          })
        }
        const list = await call<SandboxView[]>("list")
        return out(list, () => {
          if (!list.length) console.log("No sandboxes. Create one with `asd create NAME`.")
          for (const view of list) {
            const minutes = view.lastVerify ? Math.max(0, Math.floor((Date.now() - Date.parse(view.lastVerify.at)) / 60000)) : 0
            const verified = view.lastVerify ? `verified ${minutes < 120 ? `${minutes} min` : minutes < 2880 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1440)} d`} ago` : "never verified"
            if (view.status === "damaged") { console.log(`${displayName(view.name).padEnd(24)} damaged\n    ${shown(view.stopReason)}`); continue }
            console.log(`${displayName(view.name).padEnd(24)} ${shown(view.status).padEnd(8)} ${view.spec.gpu ? `${GPU_KIND}  ` : ""}${view.spec.cpus} CPU  ${view.spec.memoryGb} GB  disk limit ${view.spec.diskGb} GB  ${shown(view.engine)}${view.template ? `  template ${shown(view.template.name)}` : ""}${view.visibility ? `  ${view.visibility}` : ""}  (${verified})${view.stopReason ? `\n    ${shown(view.stopReason)}` : ""}`)
            if (view.enforcementProblem) console.log(`    Enforcement problem at ${shown(view.enforcementProblem.at)}: ${shown(view.enforcementProblem.message)}`)
            if (view.unfinished) console.log(`    Unfinished create, removed at ${utc(view.unfinished.removeAt)}: ${shown(view.unfinished.reason)} To finish it: ${next("create", "--retry", view.name)}`)
          }
          if (list.some((view) => view.lastVerify)) console.log("Verification is historical only; current checks are unknown.")
        })
      }
      case "get": {
        const view = await call<SandboxView>("get", { name: need(rest[0], "a name") })
        return out(view, () => {
          printSandbox(view)
          console.log(`  ${view.spec.gpu ? `${shown(GPU_WARNING)}\n  ` : ""}${view.spec.cpus} CPU, ${view.spec.memoryGb} GB memory, ${view.spec.pids} tasks, disk limit ${view.spec.diskGb} GB; ${view.template ? `template ${shown(view.template.name)}` : `image ${shown(view.spec.image)}`}${view.spec.docker ? "; Docker inside" : ""}`)
          console.log(`  ${view.lastVerify ? `Last verified ${utc(view.lastVerify.at)}; that result is history, not current.` : "Never verified."} To check it now: ${next("verify", view.name)}`)
        })
      }
      case "start": case "stop": {
        const view = await call<SandboxView>(command, { name: need(rest[0], "a name") }, watching(rest[0]!))
        return out(view, () => {
          printSandbox(view)
          if (command === "start") console.log(`  Its configuration was checked before it started and its runtime after; its network was not tested. To test it: ${next("verify", view.name)}`)
        })
      }
      case "share": case "unshare": {
        const view = await call<SandboxView>("visibilitySet", { name: need(rest[0], "a name"), visibility: command === "share" ? "public" : "private" })
        return out(view, () => console.log(view.visibility === "public"
          ? `${displayName(view.name)} is public: other machines that route here see and use it. To make it private: ${next("unshare", view.name)}`
          : `${displayName(view.name)} is private: only its own machine's Asidee sees it.${selectedHost && selectedHost !== "local" ? " This machine no longer sees it; only that machine can share it again." : ""} Anyone signed in to that machine's account can still see it.`))
      }
      case "verify": {
        const report = await call<{ sandbox: SandboxView; checks: CheckResult[]; ok: boolean; configurationOnly: boolean }>("verify", { name: need(rest[0], "a name") }, watching(rest[0]!))
        out(report, () => { if (report.configurationOnly) console.log(`${shown(report.sandbox.name)} is stopped; only its configuration was checked. Run \`${next("start", report.sandbox.name)}\`, then \`${next("verify", report.sandbox.name)}\` to check the rest.`); printSandbox(report.sandbox); printChecks(report.checks, checklistFor(report.sandbox.spec)) })
        if (!report.ok) process.exit(EXIT["check-failed"])
        return
      }
      case "resize": {
        const { values, positionals } = parse({ cpus: { type: "string" }, memory: { type: "string" }, pids: { type: "string" }, disk: { type: "string" } })
        const name = need(positionals[0], "a name")
        const resized = await call<{ sandbox: SandboxView; changes: ResizeChange[]; checks: CheckResult[] }>("resize", { name, cpus: values.cpus, memoryGb: values.memory, pids: values.pids, diskGb: values.disk }, watching(name))
        return out(resized, () => {
          printSandbox(resized.sandbox)
          for (const change of resized.changes) console.log(`  ${LIMIT[change.limit]}: ${change.from === change.to ? change.to : `${change.from} -> ${change.to}`}, ${APPLIES[change.applies]}${change.note ? `\n      ${shown(change.note)}` : ""}`)
          console.log(""); printChecks(resized.checks, checklistFor(resized.sandbox.spec), next("verify", name))
        })
      }
      case "snapshot": {
        const { values, positionals } = parse({ as: { type: "string" } })
        const name = need(positionals[0], "a name")
        const saved = await call<{ template: Template; contents: string }>("snapshot", { name, as: need(values.as, "--as TEMPLATE") }, watching(name))
        return out(saved, () => {
          console.log(`Saved ${name} as template ${shown(saved.template.name)} (${(saved.template.sizeBytes / 1024 ** 2).toFixed(0)} MB). Use it with \`asd create NAME --template ${shown(saved.template.name)}\`.`)
          console.log(`  Login files left out: ${shown(saved.template.loginsRemoved.join(", ")) || "none were present"}.`)
          console.log(`  ${shown(saved.contents)}`)
        })
      }
      case "template": case "templates": {
        const { values, positionals } = parse({ engine: { type: "string" }, ...(rest[0] === "prepare" ? { claude: { type: "string" }, codex: { type: "string" }, script: { type: "string" }, replace: { type: "boolean" }, refresh: { type: "boolean" }, default: { type: "boolean" } } as const : {}) }, rest.slice(1))
        if (rest[0] === "prepare") {
          const name = validTemplateName(positionals[0] ?? "agent")
          const given = values as { engine?: string; claude?: string; codex?: string; script?: string; replace?: boolean; refresh?: boolean; default?: boolean }
          let script: string | undefined
          if (given.script !== undefined) {
            try { script = await Bun.file(resolve(given.script)).text() } catch { throw new AsideeError("usage", `Cannot read the script ${given.script}.`) }
          }
          // The versions and the script are this machine's, also when the template is made on another one.
          const versions = { claude: given.claude === undefined ? await hostVersion(systemRunner, "claude") : validVersion("claude", given.claude), codex: given.codex === undefined ? await hostVersion(systemRunner, "codex") : validVersion("codex", given.codex) }
          // The daemon does the work (core/prepare.ts); its progress is read back and printed as it comes.
          let printed = 0, reading = false
          const print = (lines: string[]) => { for (const line of lines.slice(printed)) console.log(shown(line)); printed = Math.max(printed, lines.length) }
          const progress = asJson ? undefined : setInterval(async () => {
            if (reading) return
            reading = true
            print((await request<Preparing[]>("templatePreparing", { host: selectedHost }).catch(() => [])).find((entry) => entry.name === name)?.lines ?? [])
            reading = false
          }, 400)
          const prepared = await call<Prepared & { default: boolean; lines: string[] }>("templatePrepare", { name, engine: given.engine, ...versions, ...(script !== undefined ? { script } : {}), replace: Boolean(given.replace), ...(given.refresh ? { refresh: true } : {}), default: Boolean(given.default) }).finally(() => clearInterval(progress))
          return out(prepared, () => {
            print(prepared.lines)
            console.log(`\nSaved template ${shown(prepared.template.name)} (${(prepared.template.sizeBytes / 1024 ** 2).toFixed(0)} MB) on ${shown(prepared.template.engine)}. It has:\n${prepared.tools.map((line) => `  ${shown(line)}`).join("\n")}`)
            console.log(prepared.default ? `New sandboxes start from it. Back to the plain image: ${next("config", "set", "default-template", "auto")}` : `Use it: ${next("create", "NAME", "--template", name)}. Make it the default: ${next("config", "set", "default-template", name)}`)
          })
        }
        if (rest[0] === "list" || rest[0] === undefined) {
          const list = await call<Template[]>("templateList")
          return out(list, () => {
            if (!list.length) console.log("No templates. Save one with `asd snapshot NAME --as TEMPLATE`.")
            for (const template of list) console.log(`${shown(template.name).padEnd(24)} from ${shown(template.source)} (${shown(template.sourceImage)}), ${utc(template.createdAt)}, ${(template.sizeBytes / 1024 ** 2).toFixed(0)} MB, ${shown(template.engine)}${template.dependants.length ? `\n    used by ${shown(template.dependants.join(", "))}` : ""}`)
          })
        }
        if (rest[0] === "remove" || rest[0] === "rm") {
          const removed = await call<{ removed: string; note: string }>("templateRemove", { name: need(positionals[0], "a template name"), engine: values.engine })
          return out(removed, () => console.log(`Removed template ${shown(removed.removed)}. ${shown(removed.note)}`))
        }
        throw new AsideeError("usage", "Use `asd template list`, `asd template prepare [TEMPLATE]` or `asd template remove TEMPLATE`.")
      }
      case "remove": case "rm": {
        const { values, positionals } = parse({ confirm: { type: "string" } })
        const removed = await call<{ removed: string; warning?: string }>("remove", { name: need(positionals[0], "a name"), confirm: values.confirm })
        return out(removed, () => { console.log(`Removed ${shown(removed.removed)}.`); if (removed.warning) console.error(`asd: ${shown(removed.warning)}`) })
      }
      case "exec": {
        const { values, positionals } = parse({ user: { type: "string" }, stdin: { type: "boolean" }, stream: { type: "boolean" } })
        if (!tail.length) throw new AsideeError("usage", "Give the command after --, as in `asd exec NAME -- ls -la`.")
        if (values.stream && (asJson || values.stdin)) throw new AsideeError("usage", "--stream passes bytes through as they come, so it takes neither --json nor --stdin (its input is always this command's).")
        if (values.stream) return await session({ kind: "exec", name: need(positionals[0], "a name"), argv: tail, tty: false, ...(typeof values.user === "string" ? { user: values.user } : {}) })
        const output = await call<RunResult>("exec", { name: need(positionals[0], "a name"), argv: tail, user: values.user, ...(values.stdin ? await stdinBytes() : {}) })
        return printRun(output, asJson)
      }
      case "shell": {
        const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)
        return await session({ kind: "exec", name: need(rest[0], "a name"), argv: tail.length ? tail : ["sh", "-c", "command -v bash >/dev/null && exec bash -l || exec sh -l"], tty,
          ...(tty && process.stdout.columns > 0 && process.stdout.rows > 0 ? { cols: process.stdout.columns, rows: process.stdout.rows } : {}) })
      }
      case "claude": case "codex": {
        // The agent in ~/workspace with an imported login: PROFILE, else the only one imported, else its own.
        const { positionals } = parse({})
        const name = need(positionals[0], "a name"), profile = positionals[1] ?? ""
        if (profile && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(profile)) throw new AsideeError("usage", "A login profile is 1 to 48 letters, digits, underscores or hyphens.")
        const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)
        return await session({ kind: "exec", name, argv: ["sh", "-c", AGENT_LAUNCH, "asd", command, profile, command === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", ...tail], tty,
          ...(tty && process.stdout.columns > 0 && process.stdout.rows > 0 ? { cols: process.stdout.columns, rows: process.stdout.rows } : {}) })
      }
      case "forward": {
        const { values, positionals } = parse({ port: { type: "string" }, "local-port": { type: "string" } }, rest.slice(1))
        if (rest[0] === "add") {
          const made = await call<ForwardView>("forwardAdd", { name: need(positionals[0], "a name"), port: need(values.port, "--port"), localPort: values["local-port"] })
          // Read the listeners instead of connecting: a connection would use up a server that takes only one.
          const probe = await call<RunResult>("exec", { name: made.name, argv: [RELAY, "netstat", "-ltn"] }).catch(() => undefined)
          const listening = probe?.exitCode === 0 && new RegExp(`^tcp\\S*\\s+\\d+\\s+\\d+\\s+(127\\.0\\.0\\.1|0\\.0\\.0\\.0|::|::ffff:127\\.0\\.0\\.1):${made.port}\\s`, "m").test(probe.stdout)
          return out(made, () => {
            console.log(`Forwarding 127.0.0.1:${made.localPort} to port ${made.port} in ${displayName(made.name)} (forward ${shown(made.id)}). It ends when the sandbox stops or the daemon stops${selectedHost && selectedHost !== "local" ? "; also when the remote daemon stops or its SSH link is silent for 15 seconds" : ""}. Then add it again.`)
            if (probe?.exitCode !== 0) console.log(`  Could not check whether port ${made.port} listens inside.`)
            else if (!listening) console.log(`  nothing listens on ${made.port} inside yet.`)
            console.log(`  ${FORWARD_REACH.replace("these", "it")}`)
            console.log(`Remove it: ${next("forward", "remove", made.id)}`)
          })
        }
        if (rest[0] === "list" || rest[0] === undefined) {
          const list = await call<ForwardView[]>("forwardList", { name: positionals[0] })
          return out(list, () => {
            if (!list.length) console.log("No forwards. Add one with `asd forward add NAME --port PORT`.")
            for (const forward of list) console.log(`${shown(forward.id)}  127.0.0.1:${forward.localPort} -> ${shown(forward.name)}:${forward.port}  ${forward.connections} open, since ${utc(forward.createdAt)}`)
          })
        }
        if (rest[0] === "remove" || rest[0] === "rm") {
          const closed = await call<{ closed: string }>("forwardRemove", { id: need(positionals[0], "a forward id") })
          return out(closed, () => console.log(`Closed forward ${closed.closed}.`))
        }
        throw new AsideeError("usage", "Use `asd forward add NAME --port PORT`, `asd forward list [NAME]` or `asd forward remove ID`.")
      }
      case "link": {
        const { values, positionals } = parse({ port: { type: "string" }, address: { type: "string" }, "to-host": { type: "string" } }, rest.slice(1))
        const state = (link: LinkView) => link.state === "open" ? `open, ${link.connections} connection${link.connections === 1 ? "" : "s"}` : `${shown(link.state)}: ${shown(link.reason)}`
        if (rest[0] === "add") {
          const made = await call<LinkView>("linkAdd", { from: need(positionals[0], "FROM"), to: need(positionals[1], values.address ? "NAME" : "TO"), port: need(values.port, "--port"), ...(values.address ? { address: values.address } : {}), ...(values["to-host"] ? { toHost: values["to-host"] } : {}) })
          return out(made, () => {
            if (made.toAddress) console.log(made.state === "open"
              ? `Linked: programs in ${shown(made.from)} connect to ${shown(made.to)}:${made.port} (${shown(made.address)}:${made.port}), and the daemon relays each connection to ${shown(made.toAddress)}:${made.port} from this machine. Measured just now.`
              : `Linked ${shown(made.from)} to ${shown(made.to)}:${made.port} (${shown(made.toAddress)}:${made.port}). It opens, and is measured, once ${shown(made.from)} is running (${shown(made.reason)}).`)
            else if (made.toHost) console.log(made.state === "open"
              ? `Linked: programs in ${shown(made.from)} connect to ${shown(made.to)}:${made.port} (${shown(made.address)}:${made.port}) and reach port ${made.port} on the loopback of ${shown(made.to)} on ${shown(made.toHost)}, nothing else; the daemon relays each connection over SSH. Measured just now.`
              : `Linked ${shown(made.from)} to ${shown(made.to)}:${made.port} on ${shown(made.toHost)}. It opens, and is measured, once ${shown(made.from)} runs here and ${shown(made.to)} runs on ${shown(made.toHost)} (${shown(made.reason)}).`)
            else console.log(made.state === "open"
              ? `Linked: programs in ${shown(made.from)} connect to ${shown(made.to)}:${made.port} (${shown(made.address)}:${made.port}) and reach port ${made.port} on ${shown(made.to)}'s loopback, nothing else. Measured just now.`
              : `Linked ${shown(made.from)} to ${shown(made.to)}:${made.port}. It opens, and is measured, once both are running (${shown(made.reason)}).`)
            console.log(`  ${shown(made.trust)}`)
            console.log(`  ${LINK_LIMITS}`)
          })
        }
        if (rest[0] === "list" || rest[0] === undefined) {
          const list = await call<LinkView[]>("linkList", { name: positionals[0] })
          return out(list, () => {
            if (!list.length) console.log("No links. Add one with `asd link add FROM TO --port PORT`.")
            for (const link of list) console.log(`${shown(link.from)} -> ${shown(link.to)}:${link.port}${link.toAddress ? ` (${shown(link.toAddress)}:${link.port})` : ""}${link.toHost ? ` on ${shown(link.toHost)}` : ""}  ${state(link)}${link.measured ? `; measured ${utc(link.measured.at)}: ${shown(link.measured.status)}` : ""}`)
          })
        }
        if (rest[0] === "remove" || rest[0] === "rm") {
          const removed = await call<{ removed: { from: string; to: string; port: number }; measured: string }>("linkRemove", { from: need(positionals[0], "FROM"), to: need(positionals[1], "TO"), port: need(values.port, "--port") })
          return out(removed, () => console.log(`Removed the link from ${shown(removed.removed.from)} to ${shown(removed.removed.to)}:${removed.removed.port}. ${shown(removed.measured)}`))
        }
        throw new AsideeError("usage", "Use `asd link add FROM TO --port PORT`, `asd link add FROM NAME --address IP --port PORT`, `asd link add FROM TO --to-host HOST --port PORT`, `asd link list [NAME]` or `asd link remove FROM TO --port PORT`.")
      }
      case "ssh": {
        const { values, positionals } = parse({ "write-config": { type: "boolean" }, "sandbox-id": { type: "string" } }, rest.slice(1))
        // The ProxyCommand an alias runs; ssh speaks through this process's stdin and stdout.
        if (rest[0] === "proxy") return await session({ kind: "ssh", name: need(positionals[0], "a name"), ...(typeof values["sandbox-id"] === "string" ? { sandboxId: values["sandbox-id"] } : {}) })
        if (rest[0] === "setup") {
          const done = await call<SshAccess & { config: string; include: string; included: boolean; editorKey: string; keyFile: string }>("sshSetup", { name: need(positionals[0], "a name"), writeConfig: values["write-config"] === true }, positionals[0])
          return out(done, () => console.log(done.included
            ? `\`ssh ${shown(done.alias)}\` logs in as ${shown(done.user)} with the key ${shown(done.editorKey)} (${done.keyFile}).`
            : `Set up. Add this line at the top of ${done.config}, or run again with --write-config:\n  ${done.include}\nThen \`ssh ${shown(done.alias)}\` logs in as ${shown(done.user)} with the key ${shown(done.editorKey)}.`))
        }
        if (rest[0] === "access") {
          const name = need(positionals[0], "a name")
          const access = await call<SshAccess>("sshAccess", { name })
          // Why not, in the order a person fixes it: set up, running, included.
          const why = async () => {
            if (!access.user) return `: run \`${next("ssh", "setup", name)}\``
            const view = await call<SandboxView>("get", { name }).catch(() => undefined)
            if (view && view.status !== "running") return `: ${shown(name)} is ${shown(view.status)}. Start it with \`${next("start", name)}\``
            if (!await included(dirs)) return `: ${userConfig()} does not include Asidee's file. Run \`${next("ssh", "setup", name, "--write-config")}\`, or add the line it prints`
            return ""
          }
          const reason = asJson || access.batchReady ? "" : await why()
          return out(access, () => console.log(`${shown(access.alias)}: ${access.user ? `${shown(access.user)}, home ${shown(access.home)}` : "not set up"}; ${access.batchReady ? "ready" : `not ready${reason}`}`))
        }
        throw new AsideeError("usage", "Use `asd ssh setup NAME [--write-config]` or `asd ssh access NAME`.")
      }
      case "ext": {
        if (rest[0] === "list" || rest[0] === undefined) {
          const loaded = await call<{ extensions: Extension[]; errors: string[]; available?: Available[] }>("extensions")
          return out(loaded, () => {
            if (!loaded.extensions.length) console.log(`No extensions installed. Install a bundled one with \`asd ext install NAME\`, or put your own in ${join(dirs.config, "extensions")}.`)
            for (const extension of loaded.extensions) {
              console.log(`${shown(extension.id)}: ${shown(extension.name)}${extension.description ? ` (${shown(extension.description)})` : ""}`)
              for (const action of extension.actions) console.log(`  ${shown(action.id)}: ${shown(action.label)}${action.fields.length ? `  [${shown(action.fields.map((field) => field.id).join(", "))}]` : ""}`)
            }
            for (const error of loaded.errors) console.log(`! ${shown(error)}`)
            const installable = (loaded.available ?? []).filter((entry) => !entry.installed)
            if (installable.length) {
              console.log("\nBundled, not installed (asd ext install NAME):")
              for (const entry of installable) console.log(`  ${shown(entry.id)}: ${shown(entry.name)}${entry.description ? ` (${shown(entry.description)})` : ""}`)
            }
          })
        }
        if (rest[0] === "install") {
          const installed = await call<Extension>("extensionInstall", { id: need(rest[1], "an extension") })
          return out(installed, () => console.log(`Installed ${shown(installed.id)}: ${shown(installed.name)}. Its actions: ${shown(installed.actions.map((action) => action.id).join(", "))}. Run one with \`asd ext run ${shown(installed.id)} ACTION [SANDBOX]\`, or from the dashboard.`))
        }
        if (rest[0] === "remove" || rest[0] === "rm") {
          const removed = await call<{ removed: string }>("extensionRemove", { id: need(rest[1], "an extension") })
          return out(removed, () => console.log(`Removed ${shown(removed.removed)}. What it did inside sandboxes stays there.`))
        }
        if (rest[0] !== "run") throw new AsideeError("usage", "Use `asd ext list`, `asd ext install NAME`, `asd ext remove NAME` or `asd ext run EXTENSION ACTION [SANDBOX]`.")
        let parsed
        try { parsed = parseArgs({ args: rest.slice(1), options: { set: { type: "string", multiple: true } }, allowPositionals: true }) } catch (error) { throw argumentError(error, "ext run") }
        const { values, positionals } = parsed
        const fields = Object.fromEntries((values.set ?? []).map((pair) => { const at = pair.indexOf("="); return at < 0 ? [pair, "true"] : [pair.slice(0, at), pair.slice(at + 1)] }))
        // With another machine selected, this machine's extension runs, aimed at that machine (the daemon's action, machine).
        const remote = selectedHost && selectedHost !== "local" ? selectedHost : undefined
        const output = await call<RunResult>("action", { extension: need(positionals[0], "an extension"), action: need(positionals[1], "an action"), sandbox: positionals[2], values: fields, ...(remote ? { machine: remote, host: undefined } : {}) })
        return printRun(output, asJson)
      }
      case "ui": {
        if (selectedHost && selectedHost !== "local") throw new AsideeError("usage", "The dashboard is on the primary machine.")
        await ensureDaemon()
        const daemon = await readDaemonFile(dirs)
        if (!daemon) throw new AsideeError("runtime", "The daemon is not running.")
        const url = `http://127.0.0.1:${daemon.port}/#token=${daemon.token}`
        if (!daemon.port) return out({ url }, () => console.log("No dashboard: this daemon was started with ASIDEE_SOCKET_ONLY=1, so it answers on its socket only."))
        // On Windows `start` is part of cmd, not a program; its first quoted argument is a window title.
        if (rest.includes("--open")) Bun.spawn(process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url])
        return out({ url }, () => console.log(url))
      }
      case "daemon": {
        if (selectedHost && selectedHost !== "local") {
          if (rest[0] === "run") throw new AsideeError("usage", "Start a remote daemon through its service; routing never installs or starts one.")
          const result = await call(rest[0] === "stop" ? "shutdown" : "version")
          return out(result, () => console.log(JSON.stringify(result)))
        }
        if (service && (rest[0] === "run" || rest[0] === "stop"))
          throw new AsideeError("usage", `The daemon here is the system service ${service.unit}; ${rest[0] === "run" ? "start" : "stop"} it with: sudo systemctl ${rest[0] === "run" ? "start" : "stop"} ${service.unit}${rest[0] === "stop" ? ". Its sandboxes stop with it." : "."}`)
        if (rest[0] === "run") return await runDaemon(dirs, cliDir)
        if (rest[0] === "stop") {
          const asked = await request("shutdown").then(() => true, (error) => error instanceof AsideeError && error.code === "conflict")
          const stopped = asked && await daemonGone()
          return out({ stopped }, () => console.log(stopped ? "The daemon stopped, and with it every sandbox whose disk limit only the daemon enforces."
            : asked ? "The daemon is still stopping its sandboxes." : "The daemon was not running."))
        }
        const version = await request<{ version: string }>("version").catch(() => undefined)
        const daemon = version ? await readDaemonFile(dirs) : undefined
        return out({ running: Boolean(version), ...daemon, token: undefined, ...(service ? { service: service.unit } : {}) }, () => console.log(version ? `Running${service ? ` as the system service ${service.unit}` : ""}: version ${version.version}, pid ${daemon?.pid}, ${daemon?.port ? `dashboard on port ${daemon.port}` : "no dashboard (socket only)"}.`
          : service ? `Not running. It is the system service ${service.unit}; start it with: sudo systemctl start ${service.unit}` : "Not running. It starts with the first command."))
      }
      case "host": {
        if (selectedHost && selectedHost !== "local") throw new AsideeError("usage", "The host registry belongs to the primary machine.")
        const { values, positionals } = parse({ ssh: { type: "string" }, binary: { type: "string" }, "state-dir": { type: "string" }, confirm: { type: "string" }, artifact: { type: "string" }, sha256: { type: "string" }, sudo: { type: "string" }, "disk-policy": { type: "string" }, "accept-plan": { type: "string" }, docker: { type: "boolean" } }, rest.slice(1))
        if (rest[0] === "add") {
          const plan = await call<HostPlan>("hostPlan", { name: need(positionals[0], "a host name"), ssh: need(values.ssh, "--ssh DEST"), artifact: { path: resolve(need(values.artifact, "--artifact PATH")), sha256: need(values.sha256, "--sha256 HASH") }, sudo: values.sudo, diskPolicy: values["disk-policy"], docker: values.docker })
          if (asJson) return out(plan, () => {})
          console.log(planLines(plan).join("\n"))
          if (values["accept-plan"] !== undefined) {
            if (values["accept-plan"] !== plan.hash) throw new AsideeError("conflict", "Consent is stale. Review the revised plan above and accept its hash. Nothing was installed.", { plan })
          }
          if (plan.blockers.length) throw new AsideeError("dependency", `Enrollment refused before installation: ${plan.blockers.join(" ")}`)
          if (values["accept-plan"] === undefined) {
            if (!process.stdin.isTTY) throw new AsideeError("usage", "Review --json and use --accept-plan HASH, or run from a terminal and enter yes. Nothing was installed.")
            const terminal = createInterface({ input: process.stdin, output: process.stdout })
            let answer: string
            try { answer = await terminal.question("Apply this exact plan? Enter yes: ") } finally { terminal.close() }
            if (answer !== "yes") throw new AsideeError("conflict", "Enrollment declined. Nothing was installed or registered.")
            return await session({ kind: "enroll", hash: plan.hash, accepted: true })
          }
          const host = await call("hostApply", { hash: plan.hash, accepted: true })
          return out(host, () => console.log(`Enrolled ${plan.options.name}. Disk limit is watched. Verification passed; reboot persistence is not measured.`))
        }
        if (rest[0] === "list" || rest[0] === undefined) {
          const hosts = await call<HostView[]>("hostList")
          return out(hosts, () => {
            if (!hosts.length) console.log("No registered hosts. Attach an already prepared daemon with `asd host attach`.")
            for (const view of hosts) {
              if (view.state === "unknown-record") { console.log(`${shown(view.host.name)}: unknown record${view.host.ssh ? ` (${shown(view.host.ssh)})` : ""}\n  ${shown(view.error)}`); continue }
              const { host, state, receivedAt, hello, error } = view
              const runs = hello ? `${hello.listener === "socket-only" ? "socket-only" : hello.listener === "dashboard" ? "dashboard listener open on its loopback" : "listener unknown"}, ${hello.service === "systemd" ? "a systemd service" : hello.service === "none" ? "not a service" : "service unknown"}` : "listener and service unknown"
              console.log(`${shown(host.name)}: ${shown(state)} (${shown(host.ssh)} as ${shown(host.sshUser ?? "an unrecorded user")}, host key ${shown(host.hostKey ?? "not recorded")}), machine ${shown(host.machineId)}, ${shown(hello?.version ?? "version unknown")}, ${runs}, ${host.service}, disk ${shown(host.diskPolicy)}${receivedAt ? `, last contact ${shown(receivedAt)}` : ""}${error ? `\n  ${shown(error)}` : ""}`)
            }
          })
        }
        if (rest[0] === "attach") {
          const host = await call<{ sshUser: string; hostKey: string }>("hostAttach", { name: need(positionals[0], "a host name"), ssh: need(values.ssh, "--ssh DEST"), binary: need(values.binary, "--binary PATH"), stateDir: need(values["state-dir"], "--state-dir PATH") })
          return out(host, () => console.log(`Registered prepared daemon ${positionals[0]}, reached as ${shown(host.sshUser)} with host key ${shown(host.hostKey)}. No remote files or services were installed.`))
        }
        if (rest[0] === "remove") {
          const removed = await call<{ removed: string }>("hostRemove", { name: need(positionals[0], "a host name"), confirm: values.confirm })
          return out(removed, () => console.log(`Forgot ${removed.removed}. Its prepared remote daemon, service, sandboxes, images, runtime, packages and logs were retained.`))
        }
        throw new AsideeError("usage", "Use `asd host add`, `asd host list`, `asd host attach` or `asd host remove NAME --confirm NAME`.")
      }
      case "transport": {
        const { values } = parse({ protocol: { type: "string" }, stream: { type: "boolean" } }, rest.slice(1))
        if (selectedHost || asJson || rest[0] !== "stdio" || values.protocol !== String(PROTOCOL)) throw new AsideeError("incompatible", "Use `asd transport stdio --protocol 1` on the target machine.")
        await transportStdio(values.stream ? streamSocketPath(dirs) : socketPath(dirs))
        // Exits as soon as the daemon's side is closed (a lease ended, say), rather than waiting for SSH to close stdin,
        // which a partitioned link may never do. Ending stdout first flushes Bun's own pipe buffer, which a pending write
        // callback does not wait for (the tail of an 8 MiB stream was lost); a reader that never reads gets five seconds.
        await bounded(new Promise<void>((resolve) => process.stdout.end(() => resolve())), 5000)
        process.exit(0)
      }
      default: throw new AsideeError("usage", `Unknown command ${command}. See \`asd help\`.`)
    }
  } catch (error) {
    const code: ErrorCode = error instanceof AsideeError ? error.code : "runtime"
    const raw = (error as Error).message
    const message = code === "usage" && !raw.includes("See `asd") ? `${raw} See \`asd ${helpWords} --help\`.` : raw
    if (asJson) console.log(JSON.stringify({ ok: false, error: { code, message, details: error instanceof AsideeError ? error.details : undefined } }))
    else if (command === "host" && rest[0] === "add") {
      console.error(`asd: ${refusal(message)}`)
      if (error instanceof AsideeError && error.details !== undefined) for (const line of detailLines(error.details)) console.error(line)
    }
    else if (code === "probes-required") {
      console.error(`asd: ${refusal(message)}`)
      console.error(`To turn off the probe requirement on the selected machine: asd${selectedHost && selectedHost !== "local" ? ` --host ${selectedHost}` : ""} config set require-probes off`)
    }
    else if (code === "check-failed" && error instanceof AsideeError && Array.isArray(error.details)) {
      // Workspaces have their own checklist; some ids (credentials) are in both with different titles.
      // A GPU container's has other titles for some ids (kernel, hardening); a refused start or resize asks which it is.
      const gpu = creatingGpu || (command !== "workspace" && rest[0] ? Boolean((await request<SandboxView>("get", { name: rest[0], host: selectedHost }).catch(() => undefined))?.spec.gpu) : false)
      const checklist = command === "workspace" ? WORKSPACE_CHECKLIST : checklistFor({ gpu })
      console.error(`asd: ${shown(message.split(": ")[0]!.replace(/\.$/, ""))}. These checks did not hold:`)
      for (const check of error.details as CheckResult[]) console.error(`  ${MARK[check.status] ?? "?"} ${checklist.find((entry) => entry.id === check.id)?.title ?? shown(check.id)}\n      ${shown(check.detail)}`)
      const kept = /It is kept for diagnosis until .*$/.exec(message)?.[0]
      if (kept) console.error(shown(kept))
      else if (creating) console.error(`Remove it: ${next("remove", creating, "--confirm", creating)}`)
    } else console.error(`asd: ${shown(message)}`)
    process.exit(EXIT[code])
  }
}

if (process.argv[2] === BUNDLED_RUN) await runBundled(process.argv.slice(3))
else await main(process.argv.slice(2))
