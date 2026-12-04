import { expect, test } from "bun:test"
import { hostVersions, parseVersions, preparedTemplate, sandboxInfo, sync, type Versions } from "../../extensions/agents/agents"
import type { Result, Runner } from "../../extensions/agents/client"
import { INSTALL_AGY, PIN_UPDATES } from "../../core/prepare"

// A sandbox whose tools are versions; installs move them, as npm and INSTALL_AGY would. fail: scripts that exit 1,
// as a given user ("root" or "user").
function sandbox(versions: Versions, latestAgy = "1.5.24", fail: Array<[string, "root" | "user"]> = []) {
  const calls: string[][] = []
  const runner: Runner = async (argv) => {
    calls.push(argv)
    const command = argv.slice(argv.indexOf("--") + 1), user = argv.includes("--user") ? "root" : "user"
    if (fail.some(([script, who]) => command[2]!.includes(script) && who === user)) return { exitCode: 1, stdout: "token-secret", stderr: "token-secret" }
    if (command[2] === INSTALL_AGY) versions.agy = latestAgy
    else if (command[3] === "npm") for (const spec of command.slice(4)) versions[spec.includes("claude") ? "claude" : "codex"] = spec.slice(spec.lastIndexOf("@") + 1)
    const stdout = command[2]?.startsWith("for t in") ? `claude=${versions.claude ? `${versions.claude} (Claude Code)` : ""}\ncodex=${versions.codex ? `codex-cli ${versions.codex}` : ""}\nagy=${versions.agy ?? ""}\n` : ""
    return { exitCode: 0, stdout, stderr: "" } satisfies Result
  }
  return { runner, calls, versions }
}
const script = (argv: string[]) => argv[argv.indexOf("--") + 3]
const asRoot = (calls: string[][]) => calls.filter((argv) => argv.includes("--user")).map(script)

test("versions are read from each tool's first --version line, and a missing tool is left out", () => {
  expect(parseVersions("claude=2.1.310 (Claude Code)\ncodex=codex-cli 0.172.0\nagy=\n")).toEqual({ claude: "2.1.310", codex: "0.172.0" })
  expect(parseVersions("other=1.2.3\nagy=1.5.24\n=9.9.9\nnothing")).toEqual({ agy: "1.5.24" })
})

test("a sandbox gets this machine's versions, npm as its user, with the agents' own updates turned off as root", async () => {
  const guest = sandbox({ claude: "2.1.336", codex: "0.174.0" })
  const report = await sync(guest.runner, "demo", { claude: "2.1.310", codex: "0.172.0", agy: "1.5.24" })
  expect(guest.calls.every((argv) => argv.slice(0, 3).join(" ") === "asd exec demo")).toBe(true)
  const npm = guest.calls.filter((argv) => argv.includes("npm"))
  expect(npm).toHaveLength(1)
  expect(npm[0]!.slice(3, 4)).toEqual(["--"])
  expect(npm[0]!.slice(-2)).toEqual(["@anthropic-ai/claude-code@2.1.310", "@openai/codex@0.172.0"])
  expect(asRoot(guest.calls)).toEqual([INSTALL_AGY, PIN_UPDATES])
  expect(report.changed).toEqual(["claude", "codex", "agy"])
  expect(report.notes).toEqual([])
})

test("npm falls back to root when the user cannot write, and the pins are applied even when an install fails", async () => {
  const fallback = sandbox({ claude: "2.1.336", codex: "0.172.0" }, "1.5.24", [["npm install", "user"]])
  expect((await sync(fallback.runner, "demo", { claude: "2.1.310", codex: "0.172.0" })).after.claude).toBe("2.1.310")
  expect(fallback.calls.filter((argv) => argv.includes("npm")).map((argv) => argv.includes("--user"))).toEqual([false, true])

  const broken = sandbox({ claude: "2.1.336", codex: "0.172.0" }, "1.5.24", [["npm install", "user"], ["npm install", "root"]])
  const failed = await sync(broken.runner, "demo", { claude: "2.1.310" }).catch((error: Error) => error)
  expect(String(failed)).toContain("Installing Claude Code and Codex failed (exit 1)")
  expect(String(failed)).not.toContain("token-secret")
  expect(asRoot(broken.calls).at(-1)).toBe(PIN_UPDATES)
})

test("agy that cannot be installed is reported, not fatal; agy behind the latest release is explained", async () => {
  const offline = sandbox({ claude: "2.1.310", codex: "0.172.0" }, "1.5.24", [["agy's release manifest", "root"]])
  const report = await sync(offline.runner, "demo", { claude: "2.1.310", agy: "1.5.24" })
  expect(report.notes.join(" ")).toContain("agy could not be installed")
  expect(asRoot(offline.calls).at(-1)).toBe(PIN_UPDATES)

  const ahead = sandbox({ claude: "2.1.310", codex: "0.172.0", agy: "1.5.30" }, "1.5.30")
  const behind = await sync(ahead.runner, "demo", { claude: "2.1.310", codex: "0.172.0", agy: "1.5.24" })
  expect(ahead.calls.some((argv) => argv.includes("npm"))).toBe(false)
  expect(behind.changed).toEqual([])
  expect(behind.notes.join(" ")).toContain("only agy's latest release")
})

test("a tool this machine lacks is left alone, and a sandbox with neither agent is not changed", async () => {
  const guest = sandbox({ claude: "2.1.300", codex: "0.172.0", agy: "1.5.24" })
  await sync(guest.runner, "demo", { codex: "0.172.0" })
  expect(guest.calls.some((argv) => argv.includes("npm") || argv.includes(INSTALL_AGY))).toBe(false)
  const plain = sandbox({})
  const report = await sync(plain.runner, "demo", { claude: "2.1.310", codex: "0.172.0" })
  expect(plain.calls).toHaveLength(1)
  expect(report.notes[0]).toContain("left as it is")
})

test("this machine's versions come from the programs found, and one that fails is left out", async () => {
  const runner: Runner = async ([program]) => program === "/bin/claude" ? { exitCode: 0, stdout: "2.1.310 (Claude Code)\n", stderr: "" } : { exitCode: 1, stdout: "", stderr: "" }
  expect(await hostVersions(runner, (tool) => tool === "agy" ? undefined : `/bin/${tool}`)).toEqual({ claude: "2.1.310" })
})

test("only a template asd template prepare made, on one engine, is refreshed; GPU containers are seen", async () => {
  const lists = (templates: object[]): Runner => async (argv) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify(argv[1] === "list"
    ? { ok: true, data: [{ name: "demo", spec: { template: "agent" } }, { name: "gpu", spec: { gpu: true } }] }
    : { ok: true, data: templates }) })
  const made = { name: "agent", engine: "gvisor:orbstack", source: "template-prep-6448eb" }
  expect(await preparedTemplate(lists([made]), "agent")).toEqual({ name: "agent", engine: "gvisor:orbstack" })
  expect(await preparedTemplate(lists([{ ...made, source: "demo" }]), "agent")).toBeUndefined()
  expect(await preparedTemplate(lists([made, { ...made, engine: "other" }]), "agent")).toBeUndefined()
  expect(await sandboxInfo(lists([]), "demo")).toEqual({ gpu: false, template: "agent" })
  expect(await sandboxInfo(lists([]), "gpu")).toEqual({ gpu: true })
  expect(await sandboxInfo(lists([]), "missing")).toBeUndefined()
})
