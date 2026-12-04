# Import logins into a sandbox

This bundled extension runs on your machine inside `asd` and calls only `asd exec`. It needs an already running sandbox
with Node on PATH. GitHub import also needs `gh`, `git`, and HTTPS access to `api.github.com` inside the sandbox.
It does not create or start a sandbox, install tools, or change the core.

Install its actions with `asd ext install logins` (or the dashboard's Install button) and check with `asd ext list`;
`asd ext remove logins` takes them out again. Neither Bun nor the Asidee source is needed. An installed extension reads
files and, for Claude and Antigravity on macOS, the login Keychain with your machine's rights. The token it copies into a sandbox can be
read there by anything that runs in it, and there is no host-side token proxy yet. Both copies then hold the same refresh
token: when one side refreshes it, the other can be logged out (seen on 2026-11-20: Claude in the sandbox emptied its
tokens). Importing again fixes it; an emptied file is not listed as a login.

```sh
# After installation, the dashboard and extension CLI offer the same non-secret fields.
asd ext run logins profiles --set agent=claude
asd ext run logins import demo --set agent=claude --set profile=work --set setup=true
asd ext run logins import demo --set agent=codex --set profile=default --set target=personal
asd ext run logins import demo --set agent=antigravity --set setup=true
asd ext run logins github demo --set account=octocat
asd ext run logins list demo
asd ext run logins logout demo --set agent=claude --set profile=work
asd ext run logins logout demo --set agent=all

# From the Asidee source, for development, with Bun and asd on PATH. Paste a GitHub token this way, in a terminal.
bun extensions/logins/login.ts profiles claude
bun extensions/logins/login.ts import demo claude --profile work --setup
bun extensions/logins/login.ts github demo --gh --account octocat
bun extensions/logins/login.ts github demo          # hidden prompt, or a token piped on stdin
bun extensions/logins/login.ts logout demo codex --profile '~'
```

`default` selects the host's canonical `~/.claude` or `~/.codex`. Other names select `~/.claude-PROFILE` or
`~/.codex-PROFILE`. Claude's Keychain entry takes precedence over a file on macOS, including the profile directory's
hashed service names. macOS may ask you to allow access. Credential files must be regular files under regular profile
directories; symlinked credential sources are refused. The credential must be a JSON object no larger than 1 MiB.

Imported logins live in the guest's `~/.claude-PROFILE` or `~/.codex-PROFILE`, including `-default` unless you choose a
different `--target`. Inside a guest shell, select a profile with `CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude` or
`CODEX_HOME="$HOME/.codex-personal" codex`. Configure an editor's agent home the same way. Plain `claude` and `codex`
continue to use their canonical directories. This extension does not change T3 Code settings or install profile launchers.
Every Claude import sets `env.ANTHROPIC_API_KEY` to an empty string in that profile's `settings.json`, as the
sandbox-manager reference did, so an API key in the guest environment does not take precedence over the imported
subscription login. Other `env` entries are kept.

An import overwrites an existing login of the same profile: asking for it is the choice. A profile's `settings.json` that
links to a shared one in the home, as profile launchers lay it out, has that shared file edited. Credentials travel
only on stdin to `asd exec NAME --stdin -- …`. Guest writes use private temporary files and atomic publication with
mode 0600, under a lock that refuses a concurrent login operation. Subprocess
output is withheld on errors. No token belongs in `--set`, an argument, an environment field, or an extension manifest.

## Antigravity

Antigravity's CLI (`agy`, checked with 1.5.24) has one login per user and no setting that moves its folder, so its only
profile is `default`. On macOS it keeps the login in the Keychain item `gemini`/`antigravity`, as go-keyring writes it
(`go-keyring-base64:` and the base64 of a JSON object); elsewhere this extension reads
`~/.gemini/antigravity-cli/antigravity-oauth-token`. Inside the sandbox it writes that same file: with no D-Bus session
bus, as in a sandbox, `agy` keeps and reads its login there. The extension does not install `agy`: the agent template
(`asd template prepare`) and the [agents extension](../agents) do, root-owned with its own updates off. Google's
`install.sh` puts a copy the user can update in `~/.local/bin`, which comes first on PATH and updates itself. Setup copying takes `settings.json` and
`keybindings.json` from `~/.gemini/antigravity-cli`, without `trustedWorkspaces`, which names folders of this machine.
The same note on a shared refresh token applies.

## Copy the selected profile's setup

Setup copying is opt-in with `--setup` and overwrites matching guest setup files. The allowlist is:

- Claude's settings, keybindings, top-level Markdown, agents, commands, skills, output styles, and hooks.
- Codex's `config.toml`, top-level Markdown, prompts, and skills.
- Antigravity's `settings.json` and `keybindings.json`, and top-level Markdown in `~/.gemini/antigravity-cli`.
- Claude's onboarding, theme, editor, and account display state. Account display state also accompanies a login-only import.
- Regular home files named by Claude hook and status-line commands, plus ccstatusline settings when referenced.

Top-level setup symlinks, including a linked profile directory, are followed. Below those directories, file symlinks are
followed and directory symlinks are skipped. Plugins, history, transcripts, caches, and MCP definition files are excluded.
MCP server and plugin configuration keys are removed from parsed settings and TOML. So is every key, at any depth, whose
name looks like a secret (ending in `API_KEY` or `TOKEN`, or containing `SECRET`, `PASSWORD`, `CREDENTIAL`,
`ACCESS_KEY`, `PRIVATE_KEY`, `BEARER` or `COOKIE`, or named `Authorization` or `*headers`), such as
`env.ANTHROPIC_API_KEY` in Claude settings or a Codex provider's bearer token; the selected login is the only credential
meant to reach the guest. This is a name filter: a secret under another name, inside a hook command, a skill, a
Markdown file or a referenced home script is copied as is, so review those before using `--setup`. The sandbox-manager
reference copied these keys. TOML is re-serialized, so its comments and formatting are not preserved. Setup is limited to 16 MiB and 2000 files. UTF-8 setup files have literal host-home paths
rewritten to the guest home. Existing guest setup files absent from the bundle stay in place.

Missing hook or status-line executables and interpreter script paths are counted without executing the commands.
The output names missing commands from the settings actually sent, up to 64 names of 160 printable ASCII characters
each. Names containing a credential value are withheld, as are names outside that sent allowlist. The total count
includes withheld names. JSON and the re-serialized TOML escape the rewritten home path, including quotes and backslashes.
This is a static check of simple shell commands. Dynamic shell expressions, dependencies inside scripts, and commands
fetched at runtime are not verified. Setup writes are atomic per file, not one transaction. An I/O failure can leave a
partially copied setup or an imported login; list logins after a failure before importing again.

## Give the sandbox a GitHub login

Use a repository-limited fine-grained token when possible. Importing this machine's `gh` token can give the sandbox
everything that account can access. A pasted token is read from stdin or a hidden prompt, never from an argument.
The extension action imports only the host's `gh` login because the extension API has no private prompt or stdin field.
Use the direct terminal command for pasted tokens.

**There is no secret proxy in a gVisor container. The token lives inside the sandbox and code there can read it and send
it out.** Import checks the account through GitHub's HTTPS API, then atomically writes `gh`'s `hosts.yml` with mode 0600,
normally under `~/.config/gh`. Guest `GH_CONFIG_DIR` and `XDG_CONFIG_HOME` are respected when they point inside the guest
home. Other GitHub hosts in that file are preserved. Git over HTTPS uses the `gh auth git-credential` helper; no token
is placed in Git config. Guest `GH_TOKEN` or `GITHUB_TOKEN` variables can override a file-backed login.

## List and remove guest copies

Listing shows agent, profile, and the cached account when available. Codex accounts come from the ID token's email;
API-key logins are labeled **API key**. Claude's account comes from its selected profile's cached account state.
These are local descriptions, not proof that a token is still valid. Canonical guest profiles are listed as `~`.

Logout removes the guest's credential and Claude's cached account, preserving the rest of its setup. It requests
termination of matching Claude, Codex or agy sessions under the same guest HOME and profile via Linux `/proc`. Other processes
may retain credentials in memory. GitHub logout removes the `github.com` section, preserving other hosts. It leaves the
Git helper installed. Logout never revokes tokens or logs this machine out.

Mutations hold the guest's empty `~/.asidee-logins.lock` directory. If a process is killed and leaves it behind, check
that no import or logout is running before removing that empty directory inside the guest and retrying.

The unit tests execute the receiver with temporary homes and fake transport, HTTPS, and host tools.

Checked live on 2026-11-11 in one sandbox on the default image, with the extension installed in a temporary
configuration directory. A stand-in `security` that always fails was placed first on PATH, so no Keychain was read:
- `profiles` listed this machine's file-backed Claude and Codex profiles. Importing one of each (Claude with `--setup`)
  and this machine's `gh` login, directly and through `asd ext run`, worked. In the guest, each credential was mode
  0600 with the same SHA-256 as the host file, `gh auth status` succeeded, Git's helper was `!gh auth git-credential`
  with no token in Git config, and Claude's `settings.json` had an empty `env.ANTHROPIC_API_KEY`. `--setup` reported a
  hook command missing in the guest.
- A second import overwrote the first (since 2026-11-21; before, it needed `--replace`). A pasted token GitHub refused (HTTP 401) gives
  "GitHub did not accept that token" and leaves the guest's login as it was.
- `list` showed the three logins. Logout of one agent, of GitHub, and of `all` removed them, kept Claude's other setup,
  and `list` then showed none.
- While imports ran, `ps` on this machine was sampled about 200 times: no token appeared in any argument or environment.

Not checked live in that run: the Claude Keychain path (no prompt may be triggered), ending a running agent session at
logout (the image has no Claude or Codex CLI), and whether an imported Claude or Codex login is accepted by its agent.
On 2026-11-18 a Keychain Claude login with its setup (1050 files, 19 MB) was imported and Claude Code inside answered a
prompt with it; Codex accepting an import was not checked.
The later change to report only missing-command counts and escape rewritten home paths has unit coverage only.
