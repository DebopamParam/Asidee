export type Result = { exitCode: number; stdout: string; stderr: string }
export type Runner = (argv: string[], stdin?: string) => Promise<Result>
export { profileName } from "../../core/credentials"

// Never include subprocess output or thrown spawn errors in diagnostics. Either can contain a credential. Output past
// 16 MiB stops the command: a sandbox's answer is read here, and it need not be honest.
export const run: Runner = async (argv, stdin) => {
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    const spawned = Bun.spawn(argv, { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" }); child = spawned
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader(), chunks: Uint8Array[] = []; let size = 0
      try {
        while (true) {
          const next = await reader.read(); if (next.done) break
          size += next.value.length
          if (size > 16 * 1024 * 1024) throw new Error()
          chunks.push(next.value)
        }
        return Buffer.concat(chunks).toString("utf8")
      } finally { await reader.cancel().catch(() => {}) }
    }
    const [exitCode, stdout, stderr] = await Promise.all([spawned.exited, read(spawned.stdout), read(spawned.stderr)])
    return { exitCode, stdout, stderr }
  } catch {
    try { child?.kill() } catch { /* A command may already have exited when its output limit is detected. */ }
    throw new Error("Could not run the login command, or its output passed 16 MiB. Check that asd and the requested host tool are on PATH.")
  }
}

export function agentName(value: string): "claude" | "codex" | "antigravity" {
  if (value === "claude" || value === "codex" || value === "antigravity") return value
  throw new Error("Choose claude, codex or antigravity.")
}
export type Agent = ReturnType<typeof agentName>

export function sandboxName(value: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(value)) throw new Error("Give a sandbox name of lowercase letters, digits and hyphens.")
  return value
}

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Input goes with --stream: a setup with skills can pass the 16 MiB a buffered exec takes.
export async function execute(runner: Runner, name: string, script: string, args: string[], stdin?: string): Promise<unknown> {
  let result: Result
  try { result = await runner(["asd", "exec", sandboxName(name), ...(stdin === undefined ? [] : ["--stream"]), "--", "node", "-e", script, ...args], stdin) }
  catch { throw new Error("The sandbox login command could not run. Check asd and that the sandbox is running with Node installed.") }
  if (result.exitCode === 68) throw new Error("No matching sandbox login was found. List its logins first.")
  if (result.exitCode === 77) throw new Error("GitHub did not accept that token (HTTP 401). Nothing was written in the sandbox.")
  if (result.exitCode === 75) throw new Error("Another login operation holds ~/.asidee-logins.lock in the sandbox. If it was interrupted, remove that empty directory only after checking no login operation is running.")
  if (result.exitCode !== 0) throw new Error(`The sandbox login command failed (exit ${result.exitCode}). No subprocess output is shown because it may contain secrets. Check that the sandbox is running (asd list); the image needs Node, and GitHub also needs gh and git.`)
  try { return JSON.parse(result.stdout) } catch { throw new Error("The sandbox returned an invalid login response; contents withheld.") }
}
