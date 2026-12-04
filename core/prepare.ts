import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { DEFAULT_SPEC, validTemplateName, type Config, type Dirs } from "./state"
import { AsideeError, type Engine, type RunResult, type Runner, type Template } from "./types"

// `asd template prepare`: a template for coding agents, made only from what any client may do (create, exec, snapshot,
// remove), so it holds whatever checks a create holds. The tools come from the image's own package sources, npm and,
// for agy, Google's release server.
export const AGENT_APT = ["tmux", "fd-find", "zip", "htop", "vim", "nano"]
export const AGENT_NPM = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex" } as const
export type Agent = keyof typeof AGENT_NPM
// Antigravity's CLI comes from Google's release server, which offers only its latest release, so agy can match this
// machine's only while this one runs the latest (agy updates itself here by default).
const AGY_RELEASES = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
// Inside a sandbox the agents keep the version they were given: the agent's own update would move it away from this
// machine's. Claude Code reads managed settings and Codex a system config for every user and profile; agy is reached
// through a small wrapper that sets its switch. Run as root; safe to run again.
export const PIN_UPDATES = String.raw`set -e
mkdir -p /etc/claude-code /etc/codex
node -e 'const fs = require("fs"), f = process.argv[1]; let s = {}; try { s = JSON.parse(fs.readFileSync(f, "utf8")) } catch {}
s.env = { ...s.env, DISABLE_AUTOUPDATER: "1" }; fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n")' /etc/claude-code/managed-settings.json
c=/etc/codex/config.toml
# First in the file, so it is a top-level key and not inside a table.
if ! grep -q '^check_for_update_on_startup' "$c" 2>/dev/null; then { echo 'check_for_update_on_startup = false'; cat "$c" 2>/dev/null || true; } > "$c.new"; mv "$c.new" "$c"; fi`
// agy's latest release into /usr/local/lib/agy, checked against the release's SHA-512, behind the wrapper. Run as root.
export const INSTALL_AGY = String.raw`set -e
case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; arm64|aarch64) arch=arm64 ;; *) echo "agy has no build for $(uname -m)" >&2; exit 1 ;; esac
manifest=$(curl -fsSL "${AGY_RELEASES}/linux_$arch.json")
field() { printf '%s' "$manifest" | node -e 'let t = ""; process.stdin.on("data", (d) => t += d).on("end", () => process.stdout.write(String(JSON.parse(t)[process.argv[1]] ?? "")))' "$1"; }
url=$(field url); sha=$(field sha512); version=$(field version)
[ -n "$url" ] && [ -n "$sha" ] && [ -n "$version" ] || { echo "agy's release manifest is not readable" >&2; exit 1; }
if [ "$(/usr/local/lib/agy/agy --version 2>/dev/null | head -n1)" != "$version" ]; then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "$url" -o "$tmp/agy.tar.gz"
  echo "$sha  $tmp/agy.tar.gz" | sha512sum -c - >/dev/null
  tar -xzf "$tmp/agy.tar.gz" -C "$tmp"
  mkdir -p /usr/local/lib/agy && install -m 755 "$tmp/antigravity" /usr/local/lib/agy/agy
fi
cat > /usr/local/bin/agy <<'WRAPPER'
#!/bin/sh
# Asidee pins agy to this machine's version; it does not update itself.
AGY_CLI_DISABLE_AUTO_UPDATE=1 exec /usr/local/lib/agy/agy "$@"
WRAPPER
chmod 755 /usr/local/bin/agy`
const VERSION = /^(latest|\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/

export type PrepareOptions = { name: string; engine?: string; versions: Record<Agent, string>; script?: string; replace: boolean }
export type Prepared = { template: Template; versions: Record<Agent, string>; tools: string[] }
export type Call = <T>(method: string, body?: object, watch?: string) => Promise<T>

export function validVersion(agent: Agent, value: string): string {
  if (!VERSION.test(value)) throw new AsideeError("usage", `--${agent} takes a version such as 2.1.0, or latest.`)
  return value
}

// Where this machine's agents may be when the caller's PATH lacks them: the daemon starts with a short PATH, without
// Homebrew's or the user's own bin.
const HOST_BIN = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")]
export function hostProgram(program: string): string | undefined {
  return [...(process.env.PATH ?? "").split(delimiter), ...HOST_BIN].filter(Boolean).map((dir) => join(dir, program)).find((path) => existsSync(path))
}
export const versionIn = (text: string) => /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(text)?.[1]

// The version this machine runs, so a login and setup copied from here meet the same program inside; latest when the
// program is not here or prints no version.
export async function hostVersion(run: Runner, agent: Agent): Promise<string> {
  const result = await run([hostProgram(agent) ?? agent, "--version"], { timeoutMs: 15_000, maxOutputBytes: 4096 })
  return result.exitCode === 0 ? versionIn(result.stdout) ?? "latest" : "latest"
}

// Each step is one command inside the sandbox, run as root or as the image's user. An optional step that fails is
// reported and left out: agy comes from a server that may be unreachable, and a template without it still serves.
export function prepareSteps(options: PrepareOptions): Array<{ label: string; user?: string; argv: string[]; stdin?: string; optional?: boolean }> {
  return [
    { label: `Installing ${AGENT_APT.join(", ")}`, user: "root", argv: ["sh", "-c",
      `export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq --no-install-recommends "$@" >/dev/null && { [ -e /usr/local/bin/fd ] || ln -s "$(command -v fdfind)" /usr/local/bin/fd; } && apt-get clean && rm -rf /var/lib/apt/lists/*`, "apt", ...AGENT_APT] },
    { label: `Installing Claude Code ${options.versions.claude} and Codex ${options.versions.codex}`, argv: ["sh", "-c",
      `npm install --global --no-fund --no-audit "$1" "$2" >/dev/null && npm cache clean --force 2>/dev/null`, "npm", `${AGENT_NPM.claude}@${options.versions.claude}`, `${AGENT_NPM.codex}@${options.versions.codex}`] },
    { label: "Installing the Antigravity CLI (agy, latest)", user: "root", argv: ["sh", "-c", INSTALL_AGY], optional: true },
    { label: "Turning off the agents' own updates", user: "root", argv: ["sh", "-c", PIN_UPDATES] },
    ...(options.script === undefined ? [] : [{ label: "Running your script", argv: ["bash", "-s"], stdin: options.script }]),
    { label: "Checking the tools", argv: ["sh", "-c", `claude --version && codex --version && { agy --version || echo "agy not installed"; } && tmux -V && fd --version && gh --version | head -1 && git --version && node --version`] },
  ]
}

export async function prepareTemplate(call: Call, options: PrepareOptions, progress: (line: string) => void): Promise<Prepared> {
  // The engine is chosen here, as create would choose it, so only that engine's template of this name is replaced.
  const engine = options.engine ?? (await call<Config>("configGet")).engine ?? (await call<Engine[]>("engines")).find((entry) => entry.ready)?.id
  if (!engine) throw new AsideeError("dependency", "No engine is ready for sandboxes. Run `asd doctor` to see what each one needs.")
  const existing = (await call<Template[]>("templateList")).filter((template) => template.name === options.name && template.engine === engine)
  if (existing.length && !options.replace) throw new AsideeError("conflict", `A template named ${options.name} exists. Add --replace to make it again (sandboxes made from the old one keep working), or choose another name.`)
  const name = `template-prep-${randomUUID().slice(0, 6)}`
  progress(`Creating the sandbox ${name} from the default image…`)
  // The built-in image, never the default template, which may be the one being made.
  await call("create", { name, image: DEFAULT_SPEC.image, engine }, name)
  try {
    let checked: RunResult | undefined
    for (const step of prepareSteps(options)) {
      progress(`${step.label}…`)
      const result = await call<RunResult>("exec", { name, argv: step.argv, ...(step.user ? { user: step.user } : {}), ...(step.stdin !== undefined ? { stdinBase64: Buffer.from(step.stdin).toString("base64") } : {}) })
      if (result.exitCode !== 0 && step.optional) { progress(`${step.label} failed with exit ${result.exitCode}; the template is made without it.`); continue }
      if (result.exitCode !== 0) throw new AsideeError("runtime", `${step.label} failed with exit ${result.exitCode}. Nothing was saved.\n${`${result.stderr}${result.stdout}`.trim().split("\n").slice(-15).join("\n")}`)
      checked = result
    }
    for (const template of existing) {
      progress(`Removing the old template ${template.name}; if saving the new one fails, run asd template prepare again…`)
      await call("templateRemove", { name: template.name, engine: template.engine })
    }
    progress(`Saving it as template ${options.name}…`)
    const saved = await call<{ template: Template }>("snapshot", { name, as: options.name }, name)
    return { template: saved.template, versions: options.versions, tools: checked!.stdout.trim().split("\n") }
  } finally {
    progress(`Removing the sandbox ${name}…`)
    await call("remove", { name, confirm: name }).catch((error) => progress(`Could not remove ${name}: ${error instanceof Error ? error.message : String(error)}. Remove it with asd remove ${name} --confirm ${name}.`))
  }
}

// The user's own script for agent templates, in the config folder. It runs only inside the sandbox being prepared.
export const AGENT_SCRIPT = "agent-template.sh"
const SCRIPT_LIMIT = 1024 ** 2
export type Preparing = { name: string; startedAt: string; lines: string[] }
// How a template was made, so a refresh makes it the same way: the script it ran, if any. Versions are not kept; a
// refresh takes this machine's.
type Recipe = { script?: string }
const recipePath = (dirs: Dirs, name: string) => join(dirs.state, "templates", `${name}.json`)

// `templatePrepare`, which the CLI and the dashboard both call: one implementation, in the daemon. call is the daemon's
// own method table, so a prepare still does only what any client could (create, exec, snapshot, remove, configSet).
export class Preparations {
  private readonly running = new Map<string, Preparing>()
  constructor(private readonly call: Call, private readonly dirs: Dirs, private readonly run: Runner) {}

  // What is being prepared now, with its progress so far; a client polls it while its own call waits.
  list(): Preparing[] { return [...this.running.values()].map((entry) => ({ ...entry, lines: [...entry.lines] })) }

  // What the dashboard's form starts from: the versions the CLI would choose here, and whether the user's script exists.
  async info(): Promise<{ versions: Record<Agent, string>; script: { path: string; exists: boolean } }> {
    const path = join(this.dirs.config, AGENT_SCRIPT)
    const [claude, codex] = await Promise.all([hostVersion(this.run, "claude"), hostVersion(this.run, "codex")])
    return { versions: { claude, codex }, script: { path, exists: await Bun.file(path).exists() } }
  }

  // body: name (default agent), engine, claude and codex (default: this machine's), script (its text) or scriptFile
  // (true: CONFIG/agent-template.sh), replace, default. refresh: make it again with the script it was made with,
  // replacing it.
  async prepare(body: Record<string, unknown>): Promise<Prepared & { default: boolean; lines: string[] }> {
    const name = validTemplateName(body.name ?? "agent")
    for (const key of ["replace", "default", "scriptFile", "refresh"]) if (body[key] !== undefined && typeof body[key] !== "boolean") throw new AsideeError("usage", `${key} must be a boolean.`)
    if (body.engine !== undefined && typeof body.engine !== "string") throw new AsideeError("usage", "engine must be an engine id.")
    if (body.script !== undefined && (typeof body.script !== "string" || Buffer.byteLength(body.script) > SCRIPT_LIMIT)) throw new AsideeError("usage", `script must be the script's text, at most ${SCRIPT_LIMIT / 1024 ** 2} MiB.`)
    if (body.script !== undefined && body.scriptFile === true) throw new AsideeError("usage", "Send script or scriptFile, not both.")
    if (body.refresh === true && (body.script !== undefined || body.scriptFile === true)) throw new AsideeError("usage", "A refresh runs the script the template was made with; send no script.")
    for (const agent of ["claude", "codex"] as const) if (body[agent] !== undefined) validVersion(agent, String(body[agent]))
    // Taken before the first wait, so two requests for one name cannot both pass.
    if (this.running.has(name)) throw new AsideeError("conflict", `Template ${name} is being prepared already. Wait for it to finish.`)
    const entry: Preparing = { name, startedAt: new Date().toISOString(), lines: [] }
    this.running.set(name, entry)
    try {
      let script = body.script as string | undefined
      if (body.refresh === true) {
        const recipe = await readFile(recipePath(this.dirs, name), "utf8").then((text) => JSON.parse(text) as Recipe, () => undefined)
        if (!recipe) throw new AsideeError("usage", `Asidee has no record of how template ${name} was made, so it cannot make it again by itself. Prepare it once with asd template prepare ${name} --replace, and --script FILE if it had one.`)
        script = recipe.script
      }
      if (body.scriptFile === true) {
        const path = join(this.dirs.config, AGENT_SCRIPT)
        const file = Bun.file(path)
        if (!await file.exists()) throw new AsideeError("usage", `There is no script at ${path}.`)
        if (file.size > SCRIPT_LIMIT) throw new AsideeError("usage", `${path} is larger than ${SCRIPT_LIMIT / 1024 ** 2} MiB.`)
        script = await file.text()
      }
      const version = async (agent: Agent) => body[agent] === undefined ? hostVersion(this.run, agent) : String(body[agent])
      const versions = { claude: await version("claude"), codex: await version("codex") }
      const prepared = await prepareTemplate(this.call, { name, engine: body.engine as string | undefined, versions, script, replace: body.replace === true || body.refresh === true }, (line) => { entry.lines.push(line) })
      await mkdir(join(this.dirs.state, "templates"), { recursive: true, mode: 0o700 })
      await writeFile(recipePath(this.dirs, name), `${JSON.stringify(script === undefined ? {} : { script } satisfies Recipe)}\n`, { mode: 0o600 })
      const config = await this.call<Config>("configGet")
      if (body.default !== true) return { ...prepared, default: config.defaults.template === name, lines: entry.lines }
      entry.lines.push(`Making ${name} the default template…`)
      const set = await this.call<Config>("configSet", { defaults: { ...Object.fromEntries(Object.entries(config.defaults).filter(([key]) => key !== "image")), template: name } })
      return { ...prepared, default: set.defaults.template === name, lines: entry.lines }
    } finally { this.running.delete(name) }
  }
}
