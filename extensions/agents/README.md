# Agent versions

Keeps Claude Code, Codex and agy (Antigravity's CLI) in a sandbox at the versions this machine runs (the one whose
daemon runs the sandbox). A login and settings
copied from this Mac then meet the same program inside.

Install it with `asd ext install agents` (or the dashboard's Install button); `asd ext remove agents` takes it out.

```sh
asd ext run agents sync NAME      # match an existing sandbox now

# From the Asidee source, for development, with Bun and asd on PATH.
bun extensions/agents/agents.ts sync NAME
```

After each create it runs by itself, as a `postCreate` hook. GPU containers and the sandbox a template prepare works in
(`template-prep-…`) are left alone.

1. It reads `--version` of `claude`, `codex` and `agy` on this machine (from PATH, `/opt/homebrew/bin`,
   `/usr/local/bin` and `~/.local/bin`) and in the sandbox. A tool this machine lacks is left alone in the sandbox. A
   sandbox with neither Claude Code nor Codex is not changed at all.
2. Claude Code and Codex that differ are installed from npm at this machine's version into the sandbox's global npm
   folder, as the sandbox's user, as a template prepare installs them; as root only when that fails, as it does once
   files there belong to root.
3. agy that differs is installed from Google's release server, checked against the release's SHA-512, into
   `/usr/local/lib/agy`, behind a wrapper at `/usr/local/bin/agy`. Google offers only agy's latest release, so agy
   matches only while this machine runs the latest; the output says when it does not, and when the server could not
   be reached. A copy the user installed in `~/.local/bin` comes first on PATH and is the one reported.
4. The agents' own updates are turned off for every user, also when a step before failed: `DISABLE_AUTOUPDATER` in
   `/etc/claude-code/managed-settings.json`, `check_for_update_on_startup = false` in `/etc/codex/config.toml`, and
   `AGY_CLI_DISABLE_AUTO_UPDATE` in agy's wrapper.
5. If anything had to change and the sandbox came from a template `asd template prepare` made (on one engine only),
   that template is out of date. `asd template prepare NAME --refresh` makes it again in the background, with this
   machine's versions and the script it was made with, logging to `template-refresh.log` in this extension's folder.
   A template made before Asidee kept that record is not refreshed; the log says to prepare it once yourself. The old
   template is removed after the new one's tools are installed and checked, so for the moment the new one is saved, a
   create from it fails; sandboxes made from it keep working.

The `sync` action does steps 1 to 4 for one sandbox and never prepares a template.
