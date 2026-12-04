# Architecture

## The boundary

```
  CLI ─────────┐
  Dashboard ───┼──▶  daemon API  ──▶  core  ──▶  provider  ──▶  engine (Docker + gVisor, …)
  Extensions ──┘     (core/daemon.ts)
```

- **The core is rigid.** It is the only code that runs engine commands. It holds the sandbox spec, the checklist, the
  providers and the rule that a sandbox with a failed blocking check does not run.
- **Everything else is a client.** The CLI, the dashboard and extensions can only call the methods in `core/daemon.ts`.
- **The API cannot express an unsafe sandbox.** A spec is a name, an image or one of Asidee's templates, four sizes
  and a boolean `docker` option (`validSpec` in `core/state.ts`); unknown fields are dropped. There is no field for a
  mount, a capability, a runtime or a port. Each engine reports whether it supports `docker`; create refuses an
  unsupported request. The one other field, the boolean `gpu`, makes a GPU container, which is not a sandbox (see
  [GPU containers](#gpu-containers-are-a-separate-weaker-kind)).

A create failure before a container exists rolls back that attempt's labeled network and inner Docker data volume,
verifies their removal and the absent container, then removes the record. Its error says nothing was kept for that
name. Cached helper images and the shared guard remain engine setup. An image download failure names the image in
plain words before the engine's error. If cleanup cannot be verified, the record stays and the error lists the
remaining or uncertain objects with `asd remove NAME --confirm NAME`. Objects labeled for another attempt are
left alone. A container that was created and then failed a required check stays stopped for inspection. So does one whose first
checks could not finish (a probe that threw, for example): create reports it stopped and kept for diagnosis, whatever
`requireProbes` says, since turning that off accepts an unknown probe, not a run with no checks at all. Either is kept
for a bounded time only (see [Unfinished creates](#unfinished-creates)). Every start is
recorded in the sandbox's state file before the engine starts it, and cleared once its checks finish (for a create,
its first verify). A daemon that finds a running sandbox still marked, because the daemon that started it ended in
between, stops it on its next pass instead of checking it then, since a check can fail to finish too (H16).

## Owner decisions

These were settled with the owner; a change to one is a product decision, not a refactor.

- Sandboxes are gVisor **containers**, like a small machine rented from a cloud provider: they cannot reach the host,
  each other or the LAN (except through links); they have limits; they can run Docker inside, and inner containers
  have internet.
- What ships is OrbStack with gVisor on a Mac (`asd setup`) and experimental Linux machines. Nothing a user reads
  (CLI, dashboard, README, docs, skill) names another engine or platform, not even as "not supported yet". Every new
  option is still an engine *capability* (`Capabilities` in `core/types.ts`), so an engine can answer "not available
  here".
- One dashboard: the web one. No terminal dashboard.
- Ports: a forwarded port appears only on the loopback of the machine the person sits at. No LAN publishing, and no
  engine-level port publishing (`-p`) ever.
- Several machines: one Asidee daemon per machine that has an engine; the primary machine reaches the others over
  SSH (their Unix sockets). `asd host add` sets up a Linux machine and shows what it will do before doing it.
- A sandbox made on a machine is private to it; one another machine makes there is public, and making them is off
  until that machine turns it on (see Machines).

## The checklist

`core/checks.ts` lists the checks. Providers supply the evidence for each one; a check a provider does not report comes
out as "could not be checked", never as a pass.

A blocking check reported as `unsupported` refuses create/start and stops a running sandbox on enforcement or verify,
including a probe. Its error names the missing property. By default, an `unknown` blocking probe also refuses create.
The sandbox is stopped and retained for diagnosis, exactly as for a failed blocking probe. The error names each
unmeasured probe and its reason, with code `probes-required` (HTTP 422, CLI exit 6). Its `details` remains an array of
check results. Nonblocking unknown or unsupported checks remain disclosures.

`config.json` has a boolean `requireProbes`, default `true`, a boolean `experimental`, default `false` (see
[Machines](#machines)), a number `workspaceFreeSpaceGb`, default 5, from 0 to 100000 (see
[macOS workspaces](workspaces.md#disk-use-and-free-space)), and a number `diskWatchSeconds`, default 5, from 1 to 30
(see [Staying true after the start](#staying-true-after-the-start)). `asd config get` reads the effective configuration;
`asd config set require-probes on|off`, `asd config set experimental on|off`,
`asd config set workspace-free-space GiB` and `asd config set disk-watch SECONDS` change one setting each. Both support `--json` and `--host NAME`.
`defaults` holds what a new sandbox gets when its create does not say (`image`, `cpus`, `memoryGb`, `pids`, `diskGb`,
`docker`), checked like a create; `engine` is the engine id new sandboxes use, or none for the first ready one
(`asd config set default-cpus N`, `default-memory GiB`, … or `auto`; `asd config set engine ID|auto`). `terminal` is what
the dashboard's Terminal button opens: `default` (the Mac's app for `.command` files), `terminal`, `ghostty`, `iterm`
(not tested) or `custom`, which runs `terminalCommand`, one line with `{command}` where the shell-quoted script path goes.
With `requireProbes: false`, create accepts unknown blocking probes and reports them as unknown, never as passes.
Failed and unsupported blocking probes still refuse create. The dashboard's **Settings** page has the same toggle, named
**Require the network test**. A create refused for unknown probes offers **Open settings**, which navigates and focuses
the toggle without changing it. The sandbox list shows such a sandbox as **not checked**, never as passed; saved checks
remain dated history.

The daemon API exposes `configGet` and `configSet`; the latter accepts only `requireProbes` and `experimental`, each a
boolean, `workspaceFreeSpaceGb` and `diskWatchSeconds`, each a number, `defaults` and `engine` (`null` removes either)
and `terminal`, and at least one of them. `terminalCommand` is not among them: it runs on the Mac with the user's
rights, so a page holding the dashboard token could otherwise run anything. Only `terminalCommandSet`
(`asd config set terminal-command CMD|none`) sets it; setting one chooses `custom`, clearing it goes back to `default`.
From the dashboard, setting one first needs Allow in a dialog on the Mac ([Approval on the Mac](#approval-on-the-mac));
clearing it runs nothing and is not asked.
A settings write atomically replaces `config.json` with mode 0600, preserving defaults, engine selection and other fields.
Writes are serialized within the daemon, and each create reads the current file without a daemon restart.
Both methods are available over the user socket and on loopback with the dashboard token and accepted Host header.
They use the same handler checks as create; a cross-site page without that token, or using another Host, cannot change them.
Each daemon uses its own machine's configuration. A routed create uses the remote setting, and routing preserves its
error text, code and details. For example, `asd --host build config set require-probes off` changes only build.
This setting affects future create requests. It does not rerun probes or alter running sandboxes.

Explicit verify on a running sandbox still reports an unknown probe without stopping the sandbox, in either mode.
Its `ok` means no blocking failure was found, not that unknown probes passed. Start runs no probes, and enforcement's
four-pass budget is unchanged. These paths and the HTTP and CLI behavior are covered by unit fixtures; engine behavior
and browser appearance have not been measured for this change.

The gVisor provider must satisfy the whole blocking checklist. Any other provider needs reviewed evidence or an
explicit checklist decision before it may report an engine ready.

| Check | Blocking | When | How the gVisor provider checks it |
|---|---|---|---|
| Isolated kernel | yes | after start | The engine runs the container on a runtime registered at a gVisor binary. The kernel inside also identifies as gVisor, read with programs inside the sandbox, which its root could replace. |
| Docker inside the sandbox | yes | after start | Its Unix socket answers, its data root is /var/lib/docker, and its driver is the copy-on-write `overlayfs`, read with programs inside the sandbox, which its root could replace; that it runs inside gVisor rests on the isolated-kernel check. The detail discloses the public DNS fallback. Not requested is a disclosure. |
| Public DNS fallback is configured | yes | after start | Reads /etc/resolv.conf with programs inside the sandbox; only if it is not 1.1.1.1 and 8.8.8.8, rewrites it, reads it back and says it was restored. This measures configuration, not live resolution, and no isolation check depends on it. |
| No privileged mode, host namespaces, undeclared capabilities or devices | yes | before start | Engine configuration. With Docker, exactly NET_ADMIN and SYS_ADMIN added inside gVisor; otherwise no additions. |
| No host folders | yes | before start | Engine configuration; with Docker, volume driver options and ownership too. |
| Own network, guard loaded | yes | before start | Engine configuration, and the loaded firewall rules compared rule for rule with the shipped ones. |
| No engine-published ports; requested forwards are loopback-only | yes | before start | Engine configuration. Forwards are the daemon's, not the engine's. |
| Forwards to this machine's loopback | no | before start | Checked by the core: each active forward's address, its port inside, and its id; a disclosure. |
| SSH access for editors | no | before start | Checked by the core: whether `asd ssh setup` was run for this sandbox, its user, and the editor key's fingerprint; a disclosure. |
| Links to other sandboxes | no | before start | Checked by the core: each link from or to this sandbox, including links to addresses outside Asidee, its state and last measurement, and what the other side trusts; a disclosure. |
| Memory, process, CPU limits | yes | before start | Engine configuration: the values must be the spec's (as created or resized), with json-file host log rotation (10 MiB, two files) for every sandbox. |
| Disk limit | no | before start | The engine's capability: hard, watched or none. Watched needs a runtime with `--overlay2=none`. |
| The template it was made from | no | before start | The template recorded at creation and the image the container runs, which must be the template's; a disclosure. |
| Cannot reach the host | yes | verify | Live probe with controls. |
| Cannot reach other sandboxes | yes | verify | Live probe with controls. |
| Links reach only the sandboxes and ports they name | yes | verify | Checked by the core: each open link from or to this sandbox is measured live (see Links); a fail cuts that link. Only a link that reaches what it does not name fails the check; one that does not carry what it names is reported and stops neither sandbox. The attempts from FROM use programs inside FROM, which its root could replace; independently, the daemon dials only the link's own port, and the guard drops traffic between sandbox networks. A link to an address is measured as Links to an address outside Asidee says, and one to a sandbox on another machine as Links to a sandbox on another machine says. |
| Cannot reach LAN, tailnet, metadata, IPv6 | yes | verify | Live probe with controls of a stand-in address in each private range and the tailnet range; one attempt at the metadata address; IPv6 by the loaded rules. |
| Internet access | no | verify | Live attempt; a disclosure. |
| Logins inside | no | verify | Looks for the usual credential files with programs inside the sandbox, which its root could replace; a disclosure, not a guarantee. |

"Verify" runs after every create and on `asd verify`. A start runs the configuration and runtime checks. On a stopped sandbox, verify
reports the configuration checks only and marks the rest as not checked.

Verification results are measurements at the recorded `at` time, not continuing guarantees. Create and verify return
their newly measured checks. Every stored `lastVerify` returned by list/get, for sandboxes and workspaces, including
after create/start/stop/resize, is historical (`historical` in `core/checks.ts`): its results have current status
`unknown` and no current evidence, and the detail reads `Measured <at>: <status> (<evidence>). <detail>`. The dashboard
reads the measured status from that detail and shows it as a past result with its time: a past pass is a grey outline,
never the green mark it keeps for results just measured. A check that only reports (`info`: no links to measure, Docker
not asked for) neither passes nor fails: the headline counts it apart ("11 required checks passed · 1 has nothing to
pass"), and its row shows the first words of its detail ("No links") instead of a status; a remote sandbox whose host stopped answering adds "Last
contact lost." in front. The CLI and dashboard label this even with the checklist collapsed. The saved
manifest retains the original measurement. This deliberately conservative rule also covers an engine restart with
live restore, engine replacement/reconfiguration and a daemon restart without pretending that container start time
alone proves continuity. Use verify for a new measurement; even a recent historical pass is not a claim about now.

The isolated-kernel check also refuses a gVisor runtime registered with a flag that opens a path to the host or
switches a limit off (`unsafeRuntimeArgs` in `core/providers/gvisor.ts`), and `asd doctor` does not offer one.

### Staying true after the start

Every 30 seconds the daemon repeats the configuration and runtime checks and the disk measurement on each running sandbox, and stops
one that fails, recording the reason. A check that could not be made in one pass does not stop a running sandbox: that
is usually an engine that was busy. Four such passes in a row do, because by then nobody is checking it. The probes are not repeated on the timer: they start containers, and `asd verify` runs them.

Between those passes a second loop, the disk watch, measures only disk use on each running sandbox whose limit is
watched, and stops one that is over. The next round starts `diskWatchSeconds` after the last one ended (default 5,
from 1 to 30; `asd config set disk-watch SECONDS`), so slow measurements never stack up, and a changed setting applies
from the next round without a daemon restart. A sandbox found over is measured a second time, under its lock, before
it is stopped. A measurement that fails does nothing in this loop: the 30 second pass still measures, and only it
counts unknowns. Each measurement starts one short helper container per sandbox. H17 sets one second and writes past
a 1 GB limit three times: the sandbox was stopped 1.1 to 2.1 seconds after each write ended (OrbStack, a sandbox with
little data; a measurement walks the sandbox's files, so it takes longer on a large one, which was not measured).

Each unsuccessful enforcement pass records a timestamp and warning on that sandbox, shown by CLI list/get output
and the dashboard's list as "a limit is not being checked" (with "A limit was not checked at …" on its page). This includes thrown status/check/disk errors, unknown
blocking checks, unmeasured watched disk use and a failed stop attempt. These consume the same four-pass unknown
budget; a known blocking failure or a passed disk limit still requests a stop immediately. Once a stop succeeds, the
warning is cleared and the sandbox's stop reason carries the explanation; a warning remains only while enforcement is
unknown or a stop failed. One sandbox's error does not skip the others. A complete healthy enforcement pass, a pass
that finds the sandbox not running, and a successful explicit start each clear its warning and budget. Warnings survive a daemon restart when state is writable; if a write fails, the daemon
keeps a visible in-memory warning naming that failure, which cannot survive its restart. An engine inspection error
is unknown, not a missing sandbox. A failure of the whole pass is also written to the daemon's stderr as a structured
enforcement-error event. Unit fixtures cover these failures; no live engine failure was induced for this change.

A successful `start` clears the old stop reason and measures disk use when the engine's limit is watched. Measured
use above the limit adds `diskWarning` to the start result, with `usedBytes`, `limitBytes` and a message. CLI text
prints that message too: the sandbox runs so space can be freed with `asd exec NAME -- …`, but will be stopped
again within about 30 seconds unless space is freed or its limit is raised with `asd resize NAME --disk N`.
The warning describes that start's measurement and is not stored as a stop reason. An under-limit start omits it.
For 30 seconds after such a start the sandbox is not stopped for its disk use, by the disk watch or by the 30 second
pass, so there is time to free space; the window ends early at the disk watch's first measurement under the limit.
It is kept in the daemon's memory: after a daemon restart an over-limit sandbox is stopped at once.

### How the guard is compared

The helper loads the shipped rules into an empty network namespace of its own, lists them, and compares that listing
byte for byte with the listing of the engine's tables. "Loaded" therefore means these rules and no others; a rule added
in front of the drops shows as changed, and the sandbox is stopped.

### How the network probes work

A helper container joins the sandbox's own network with the sandbox's runtime and tries to connect to a listener on the
engine's host and to a listener on another guarded network. A blocked attempt counts only if its controls answered:
the host reached the helper, and the host reached each listener. Without that, the result is "could not be checked".

For the LAN and the tailnet there is nothing of yours to aim at safely, so the helper on the engine's host makes a
scratch network namespace, routes one unused address from each private range (10/8, 172.16/12, 192.168/16) and from the
tailnet range (100.64/10) to a listener inside it, and removes it all afterwards. From the sandbox's side these sit
where a device on your LAN would: beyond the host, at a private address. A range whose stand-in address the host
already routes somewhere is skipped and named in the result. The check is `pass` only when every range was probed; with
any range skipped, or none set up, it is `weak` and says which ranges were probed and which rest on the loaded rules
alone. `weak` does not stop the sandbox. Routes through a previous Asidee probe are awaited
with a bounded deadline instead of being counted as occupied addresses. A probe returns only after its own veth,
bridge and routes disappear. A teardown timeout fails the request instead of returning weaker evidence. A listener that was created but whose
host control failed is reported separately from an occupied address. One probe runs per engine at a time. A probe
that meets another one's routes waits up to 45 seconds for them to go, then fails without probing and says to run
verify again in a few seconds. Two Asidee daemons on one engine are not supported: each runs only its own probes one
at a time, so one's probe can meet the other's teardown, and each takes the engine's guard rules for its own, so two
versions whose rules differ would each find the other's changed.

The helper runs from an image built from `core/providers/helper.Dockerfile` (Alpine pinned by digest), never from the
sandbox's image, so a tampered image cannot fake a result or run as root on the engine's host.

With `docker` enabled, verify also runs containers from the helper image inside the sandbox's Docker daemon. The
network checks include their connection attempts. Those containers are started through the sandbox's own Docker,
which its root could replace; the helper's attempt from the sandbox's network does not depend on it, and the details
say which attempt was which. The image is the engine's own copy, read with `docker save` and
loaded with `docker load` on exec's stdin as bytes, so no registry is asked: I24 blocks Docker Hub inside the sandbox
(a control pull fails, HTTPS still works) and verify still probes. The inner probes run by the image's ID, which must
equal the helper's on the engine; I24 records every inner container verify creates and finds only that ID. An image
inside under the helper's name with another ID makes the network checks unknown and is left alone. Verify removes its
copy afterwards only if the image was absent before, so a pre-existing copy and the user's own tags stay (I19, both
cases). A failed removal makes the network results unknown. Before loading anything, verify needs 64 MiB of headroom
below the watched disk limit; with less, or with no disk measurement, the network checks are unknown with that reason
and nothing is loaded (I20, at 24 MiB of headroom). The reserve is checked, not held. An internet connection controls
whether the inner container has a working outward path; a failed control makes its isolation evidence unknown. The I
evals also remove the guard and show that the same inner probes then reach the host, another sandbox, and all four
private-range stand-ins.

### Inner Docker

`docker` adds exactly `NET_ADMIN` and `SYS_ADMIN` to Docker's default capabilities. These privileges apply inside
gVisor, whose kernel remains the boundary. I01 runs all four subsets on the live engine against the workload: a
copy-on-write daemon, image pull, container run, HTTPS, and a build with one RUN layer. Without `NET_ADMIN`, bridge
creation is denied. With only `NET_ADMIN`, overlayfs image extraction cannot mount its unpack directory. Both additions
pass the entire workload; no further capabilities were needed. This is an inclusion-minimal set for the measured
image and engine relative to Docker's unchanged defaults, not a minimum for every Docker implementation.

The provider starts Asidee's BusyBox shell as PID 1, with dockerd as its root child, on each start. The shell reaps
orphaned processes, forwards TERM and INT to dockerd, and exits with dockerd's status. It never restarts dockerd. Its fixed configuration enables the
containerd snapshotter and names `--storage-driver=overlayfs`, so dockerd fails to start rather than fall back to a
driver that copies layers; it adds `--iptables=false` and `--ip6tables=false`. The runtime check rejects any driver but
overlayfs. I01 runs this same start command for every capability subset. I15 measures allocated bytes from the engine
side: pulling BusyBox (a 6.0 MB image) added 6.1 MB, a second pull by digest and a second tag added nothing, and two
running containers from it added 94 KB. Layers are shared, not copied.

It clears stale PID files and sets the sandbox's DNS before starting dockerd, so inner containers inherit the same
resolvers rather than having a separate daemon DNS override. On this engine a user-defined network supplies
`127.0.0.11`: a runc control resolves through it, but gVisor refuses the connection. The engine's upstream,
`0.250.250.200`, is in the guard's blocked 0/8 range. Asidee therefore writes a **public DNS fallback, 1.1.1.1 and
8.8.8.8**, for the sandbox, which the inner daemon inherits. This is a product choice of where DNS queries go; the
`docker` check discloses it. Private DNS and split DNS were not measured.

Every start, including an already running sandbox and one with inner Docker, and every runtime enforcement pass reads
this file first. Only when it differs from the fallback (Docker can reset it, for example across an engine restart) or
cannot be read is it rewritten and read back, and the check's detail then says it was reset and restored; a file that
is already right is not written, so the 30-second pass does not rewrite it. A previous per-network resolver address is
never trusted. A file that cannot be restored and read back is `unknown`, never pass; start refuses it and enforcement
uses the usual four-pass unknown budget. The guard and bridge remain checked on every pass; a missing/changed guard
stops a running sandbox, and start reloads the guard and recreates a missing network before checking configuration.
Fake-runner unit tests cover reset resolver files, start paths and lost guard/network preparation. Recovery and live
name resolution after a real Docker engine restart remain unmeasured for this change. Existing inner containers may
retain their own resolver state; the DNS check makes no claim about them.

On a network the inner daemon creates (compose makes one per project), inner containers ask dockerd's own resolver at
`127.0.0.11`, which forwards to the sandbox's servers. Dockerd sets up that resolver with `iptables` even with
`--iptables=false`, and the image's `iptables` is the nft variant, which gVisor does not support ("Failed to initialize
nft"); names then failed to resolve. Dockerd therefore runs with a `PATH` in which `iptables` and `ip6tables` are the
legacy ones. I18 resolves on such a network and I17 runs `docker compose up` of a service that reaches HTTPS.

Start waits for Docker's socket and sets `iptables-legacy` masquerading out of `eth0`. The runtime needs `--net-raw`
and `--overlay2=none`. The host helper sets `gso_max_segs 1` on this sandbox's veth so forwarded traffic receives
separate packets. The NAT step checks for the rule before adding it, and the segmentation step sets the same value
without cycling the link. An exited dockerd stops the sandbox; there is no automatic restart. `asd start` starts
it again after the guard and configuration checks. The runtime check repeats the socket and driver probe on every
enforce pass.

`/var/lib/docker` uses a volume unique to the sandbox's random id, with ownership labels. It is not a host folder.
For Docker sandboxes, the mounts check also inspects every mounted engine volume. Only the local driver without
mount options is accepted; a bind-backed volume still reports type `volume`, so checking that type alone is insufficient.
The Docker data volume must have the sandbox's ownership labels. An unreadable volume is unknown, not a pass. I14
replaces the data volume with one backed by the engine host's `/tmp` and shows that start refuses it without running it.
The disk measurement adds the writable layer and engine-side `du` of volumes mounted read-only in the trusted
helper, and of the engine's own `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf` for the container (files on the
engine's host, bound read-only into the helper by their `HostsPath`, `HostnamePath` and `ResolvConfPath`). The sandbox's
root can grow those three files, and links and the DNS check write two of them from inside, so they stay writable and
are counted instead (H15 writes 1.3 GB into `/etc/hosts` under a 1 GB limit and expects the stop). It never asks the
sandbox to report its own usage. Remove deletes the Docker volume even if the sandbox's
container was already deleted.

Dockerd's output is the container's, which the engine stores on its host, outside the watched limit. I22's control, a
container whose cap is 1 GB, grew its host log from 38 MB to 75 MB with two 8 MiB writes while its own layer stayed the
same (the engine stores each short line as a JSON record several times its size). A sandbox without Docker can do the
same: anything running as its main process's user (root in Alpine) can write to `/proc/1/fd/1` (a user other than
PID 1's was refused; measured when that process was `sleep`, and I23 holds with the reaper below). Before the cap, two 8 MiB writes through `asd exec` grew
such a sandbox's host log to 75 MB and a third to 93 MB, where the engine's default rotation took over. Every sandbox therefore sets `json-file` logging with `max-size=10m` and `max-file=2`, and the limits check
fails on any other setting. After two 16 MiB writes the host log was 15 MB, then 11 MB, both for a Docker sandbox
(I22) and for one without Docker (I23); a replacement with a 1 GB cap is refused at start in both. This engine's own
default is already bounded (20 MB, five files); Asidee sets its own cap so the bound does not depend on the engine.

### Exec output

What `exec` returns is held in the daemon's memory, so each stream is limited to 16 MiB (`OUTPUT_LIMIT` in
`core/run.ts`; the same limit applies to every command the core runs, including the sandbox's own tools during
checks and extension commands). A command that passes it is not returned cut off: the core stops reading, kills the engine client, and
returns an error that names the limit and the stream. The engine leaves an exec's processes running when its client
is killed (measured: a `yes` kept a CPU busy), so each exec carries a random `ASIDEE_EXEC` variable and the core ends
every process that has it, as the same user (root inside gVisor cannot read another user's environment). A process
that cleared its environment or changed its user is not found. A zombie holds a slot against the task limit, so
the main process of a sandbox without Docker reaps: it is Asidee's static busybox (the relay, copied in before every
start) running `sh -c 'while :; do busybox sleep … & wait; done'` as the image's user. The kernel hands every orphan to
PID 1, and the shell's `wait` collects any child that ends. U13: twenty orphans left by five exec sessions ran as PID
1's children and ended, and no zombie was left; with `sleep infinity` as PID 1 all twenty stayed. The engine's own
`--init` also reaped them, but it mounts the engine host's `docker-init` read-only into the sandbox, a host file that
the engine's mount list does not show, so Asidee does not use it. Sandboxes created before this change keep `sleep`
until they are recreated. A sandbox with Docker also uses Asidee's BusyBox shell as PID 1, waiting for its dockerd
child instead of a sleep. U13 requires zero zombies in both kinds of sandbox, including after inner Docker work.
I07 measures a stop under ten seconds, retained inner container state across stop and start, and a stopped sandbox
when dockerd is killed. Dockerd's output still reaches the container log, with I22's rotation cap.
Docker sandboxes created before this change keep dockerd as PID 1 and do not reap these orphans until recreated;
a stop and start clears their zombies but does not change their main process. U12: exactly
16 MiB comes back whole; more on stdout, on stderr, and 1 GiB on stdout are each refused with the limit named, no
flooding process is left running, and the same daemon answers afterwards. U14: a buffered exec whose command ran 400
seconds returned its output and exit code. The CLI asks its daemon without Bun's default fetch timeout, which had
ended such a request after 360 seconds with "The operation timed out."; a local exec has no deadline, and a routed one
has the 45-minute mutation deadline below.

A local buffered exec also receives the HTTP request's abort signal. A disconnected client kills its engine client
and runs the same `ASIDEE_EXEC` cleanup as an output-limit failure. U16 kills the CLI after its sleeping command is
confirmed alive inside, requires that command to end within ten seconds, and checks that a connected client receives
its output and exit code. Commands that clear their environment or change user retain the cleanup limits above.
A buffered workspace exec closes its existing workspace session on disconnect, ending the command's starter. As
with a closed workspace stream, detached descendants remain tracked until `workspace stop` or `remove`; this does
not stop every process in that workspace. K30 measures a disconnected sleeper and a connected output/exit control.
Routed calls still close their SSH connection and report an unknown mutation outcome; target-side cancellation
across machines has not been measured for this change.

Buffered input is bytes: `--stdin` reads the caller's stdin whole and sends it as `stdinBase64`, which the daemon
decodes after checking that it is canonical base64 of at most 16 MiB (`execStdin` in `core/daemon.ts`); a request
with a string `stdin` is still accepted and sent as UTF-8, and one with both is refused. A routed request carries the
field unchanged, and a remote daemon built from other source is refused before it is asked. Buffered output is text:
stdout and stderr are decoded as UTF-8 and invalid sequences are replaced, so a command whose output is not text needs
`--stream`. Measured in `test/unit/exec-bytes.test.ts`: all 256 byte values and invalid UTF-8 sequences go from the
CLI's `--stdin` into the request unchanged for `exec` and `workspace exec`; through the daemon's method table they
reach a real `shasum` with the same hash, for a sandbox exec (the engine client faked, so the hasher runs on this
machine) and inside a real workspace; and a routed exec forwards them unchanged. A hash inside a live gVisor sandbox
and a live `--host` exec were not run for this.

### Sessions

`asd exec --stream` and `asd shell` are sessions. The daemon relays them on a second Unix socket in the state
folder, `stream.sock` (mode 0600), and on nothing else: the dashboard's port cannot open one, with or without its
token (S05). The protocol, asidee-stream/1 in `core/stream.ts`, is frames of a kind byte, a four-byte length and at
most 64 KiB of payload. The client sends `open` and waits for `ready`; then it sends input, end of input and terminal
sizes, and the daemon sends stdout and stderr apart and last the exit code or an error. The provider runs the command
through the engine's API (an exec whose start is upgraded to a raw stream on the engine's Unix socket), not through the
engine's CLI, and a closed session's processes are ended by their `ASIDEE_EXEC` tag as above. A transport FIN cancels a stream
session, including a terminal or SSH proxy. Input EOF is a protocol frame and does not disconnect the client. Each direction waits
for the other side to take what it was given, so nothing is buffered beyond a socket buffer and a frame. A session
ends with an error when its sandbox is stopped or removed or the daemon stops, and a stopped sandbox is refused, never
started. Buffered `exec` keeps its 16 MiB limit. S01: 256 MiB of random bytes went in and came back with the same
hash on both sides, the daemon grew by at most 5 MiB. The CLI's side of a stream is byte-exact in both directions
for `exec` and `workspace exec` (`test/unit/exec-bytes.test.ts`: every byte value, invalid UTF-8 and 3 MiB of random
bytes in, the same hash out, and stderr kept apart, against a stub session server). S02: stderr stayed apart, exit 5 and end of input came through.
S03: a shell saw this terminal's size and a resize, Ctrl-C ended a `sleep` inside, and the terminal was restored. S04:
a session ended within a second of `asd stop`. S06: a reader asleep for longer than the whole transfer takes held
the command in the sandbox back.

Buffered exec and extension output use process stream writes and wait for completion before exiting, preserving an
inherited regular file descriptor's current offset on stdout and stderr, including JSON output. Unit fixtures compare
the complete redirected files, with text written before and after the CLI, for source and compiled sandbox/workspace
exec. The reported `Bun.write` truncation did not reproduce with the project shell's Bun 1.4.2 in either mode; those
tests passed before this defensive change too. The tester's runtime-specific cause remains unverified.

### Forwards

`asd forward add NAME --port P` makes the daemon listen on 127.0.0.1, once, at `--local-port` or a port the
system picks (no port is probed and assumed free; one in use is refused). Each connection it accepts opens a session
that runs a relay on the sandbox's own loopback: `nc 127.0.0.1 P` from a static BusyBox the core copies into the
sandbox at `/.asidee/busybox` through the engine's archive API, because the image may have no `nc`, `socat` or
interpreter of its own. It is copied before every start and again by each `forward add`. gVisor does not show a file
the engine adds behind a running guest once the guest has looked in that folder, until the sandbox restarts: measured
with one `ls /.asidee` before the first forward, and also for a new top-level folder after a listing of `/`. A copy
made before the start exists before any guest process can look, and replacing a file the guest can see works. A guest
that removes the relay while running hides any new copy, so `forward add` runs the relay once and refuses with the
restart to make, instead of listening and relaying the engine's error. The relay gets the port as a number and nothing else. A forward holds 64
connections at once, counting ones still being dialled; past that a connection is closed before anything is opened for
it. The engine publishes nothing and gets no
listener on its host. Each direction waits for the other side. End of input passes on as a half-close: the relay
stays while the port answers and is ended after a minute of silence, since a client that has gone after its FIN
looks the same as one still waiting. Links do the same. A reply that keeps coming keeps the connection; a reply that
starts more than a minute after the client's FIN is cut. Before this was ten minutes, and five `nc </dev/null`
connections held five of a link's 64 slots, five relay processes in TO and their engine sessions for that long. W09 keeps a control connected
while dropping another connection and checks that its `nc` process ends within five seconds. A forward
belongs to one run of one sandbox (its id and the engine's start time): it ends on `forward remove`, when the sandbox
stops or is removed through Asidee, within two seconds when the engine restarts or stops it behind Asidee's back
(and any connection after that is refused), and when the daemon stops. A sandbox recreated under the same name starts
with none. The core, not the provider, reports the forwards disclosure. W01: a nonce on the sandbox's loopback came back
on 127.0.0.1 at the reported port, the daemon's only socket for it; the engine reported no port bindings and its host
had the same listeners before and after; verify listed the forward. W02: the forward did not answer at this machine's
other addresses or the engine host's, where control listeners did. W04: the listener was gone within 10 s of each
ending condition, an engine restart included. W05: a recreated name had no forward. W06: an occupied explicit port
was refused with exit 4 and nothing recorded. W07: 64 MiB of random bytes each way came back with the same hash. W08:
50 connections at once each got their own 256 KiB back, and no relay process was left. W10: after the guest listed
`/.asidee` before the first forward, the forward carried a nonce, as did a control where nothing looked (before this
change the first failed with `failed to load /.asidee/busybox`); after the guest removed the relay, `forward add` was
refused with the restart named and nothing recorded, and after a stop and start the forward worked.

### Links

`asd link add FROM TO --port P` lets programs in FROM connect to `TO:P` and reach port P on TO's loopback. It is
one-way and TCP only. FROM is always a sandbox of this machine: `route()` in `core/machines.ts` refuses `--host` before
anything else. TO is a sandbox of this machine, an address outside Asidee (below), or a public sandbox on a connected
host (below). Nothing is shared at the network level. The guard is not changed, no engine network joins the two, and
nothing new listens on this machine, so "Cannot reach other sandboxes" keeps its meaning for a linked pair.

Inside FROM, the daemon runs a listener as root through the engine's exec API: BusyBox `nc -lk` on a loopback address
of the link's own (`127.77.0.2` and up, one per linked TO; gVisor answers on all of 127.0.0.0/8) at port P. A line
ending in `# asidee-link` in FROM's `/etc/hosts` names that address TO; Asidee rewrites only its own lines and says
when another line names TO first. Each accepted connection runs a small shell that makes two FIFOs in
`/.asidee/links/ID.P` (mode 0700) and reports its process id on the listener's output. The daemon then opens two exec
sessions in FROM that read and write those FIFOs, and dials TO the way a forward does (`nc 127.0.0.1 P` from the
relay), joining the three. A connection costs FROM five processes (the accepting shell, its two `cat`s and the two
sessions' `cat`s), TO one relay process, and the daemon three engine sessions. FROM pays most, and not only while
the connection lasts. Measured on OrbStack by an audit, not by an eval: FROM's task count, which its pid limit caps and
which includes gVisor's own threads, rose to 958 with 64 held connections and stayed at 969 after they closed, since
gVisor keeps threads it has made; a FROM limited to 256 tasks ended itself while opening 70; TO rose from 60 to 162.
So a FROM with a small pid limit can be ended by connections over its own link. The port
the daemon dials is the link's own, from its record. Nothing a program in FROM writes chooses where it goes: the
listener's output may only say "ready", "error" or "connection PID", and any other line, a line over 32 bytes, or
more than 200 lines a second closes the listener as hostile. TO's side is a client only, so nothing in TO can open
a connection towards FROM.

Bounds, enforced by `Links` in `core/links.ts` before a connection's sessions are opened: 64 connections at once per
link, counting ones still being set up; 512 in the whole daemon; 20 new connections a second per link; 16 links per
sandbox, counting both ends. A connection past a bound is refused (its process in FROM is killed), and the listener is
paused while the daemon cannot write those refusals. The listener ends after 15 seconds without the daemon's
heartbeat, or when its input closes.

A link is bound to both sandboxes' ids, and while open to both runs (the engine id and start time, as a forward is).
Within two seconds of either side restarting behind Asidee's back, and at once when either stops through Asidee,
its connections end; it opens again, with a new measurement, when both run: after `asd start` and at each
30-second enforcement pass. A link that fails to open, or whose listener stops within ten minutes of opening, is tried
again after 30 seconds, then after twice as long each time in a row, up to 30 minutes, because every try runs its test
on the engine; `asd start` of either sandbox, or `link add` again, tries it at once. Links are recorded in `links.json` in the state folder, so they come back after a daemon
restart. While the daemon is down they are down. Removing either sandbox removes its links, and a sandbox made again
under the name inherits none. `link remove` closes the listener and then measures that its address and port refuse a
connection inside FROM.

Each time a link opens, and on verify of either sandbox, the core measures it with two test listeners in TO on
random ports that no link from FROM or to TO names, one on TO's loopback and one on every address, each answering a random value. The controls: both answer
on TO's own loopback, and the second answers the engine's host at TO's network address. A temporary route through
the link on the first test port must carry its value to FROM, by the name TO; with the controls answering, a value
that does not come through is the link failing (another `/etc/hosts` line naming TO first is one cause, and is
named). With that route closed, the link's address on that port, the name TO on the second port, and TO's network address on the second port
must not answer from FROM. A pass opens the link. A fail cuts it: it stays recorded as cut, carries nothing, and opens
again only on a new `link add`. At add the link is then refused and not kept.

On verify, the two kinds of failure count differently, in both directions:

- **The link does not carry what it names** (the value did not come through). The link is cut and the check reports
  it, and neither sandbox is stopped, whichever one is verified. Either end can cause this: FROM through its
  `/etc/hosts` or its relay, TO through its relay (`/.asidee/busybox`, which root in TO can replace) or its service.
  Counting it would let one sandbox have the other stopped (J10, J11).
- **The link reaches what it does not name** (the closed test route, the second port or TO's network address answered).
  The "Links reach only…" check fails, which stops the sandbox being verified, not the other one (J08). One exception:
  a closed test route that still answers is seen only inside FROM, which was given that test value, so it does not
  fail TO's check. The second port and the network address must return the second test value, which only TO's test
  listener holds, so FROM cannot report them falsely unless something in TO gives FROM that value (a service in TO
  reachable through the link that lets FROM read TO's process list would). TO cannot make FROM's dials receive it:
  they go to FROM's own loopback and to TO's network address, which the guard drops.

A measurement whose controls failed is unknown; with `require-probes` on, the link stays closed. Both sandboxes' checklists disclose each link and the trust it gives:
TO sees FROM's connections as local.

#### Links to an address outside Asidee

`asd link add FROM NAME --address A.B.C.D --port P` lets programs in FROM connect to `NAME:P`, and the daemon relays
each connection to A.B.C.D:P from this machine, with a plain TCP connection of its own. The use it is for is a
virtual machine on this Mac (Tart, say, at 192.168.64.5) that a sandbox should reach over SSH. The guard drops private
ranges from sandboxes, so the connection must come from the daemon; the guard is not changed. Inside FROM it works as a
link to a sandbox does: the same listener on a `127.77.0.x` address that `/etc/hosts` names NAME, the same bounds,
rate, hostile-listener handling and retries, and the destination is the record's address and port, never anything FROM
writes. The record holds `to: { name, address }` with no sandbox id (`links.json` stays version 1; a record is one kind
or the other, and a file from before still loads).

The address is an IPv4 literal: host names are refused, so DNS cannot re-point a link. 0.0.0.0/8, 224.0.0.0 and up
(multicast, reserved and broadcast) and 127.0.0.0/8 are refused. A link to this machine's own loopback would hand the
sandbox this machine's local services, and whether to allow that is a product decision not yet made. Private ranges
are allowed; they are the point. This machine's own addresses on other interfaces are not refused, so a link to one
reaches whatever listens there. NAME follows the rules of a sandbox name; it may not be `localhost`, FROM's name or the
name of a sandbox, and inside FROM one name means one place: a second link by that name must go to the same address.

Such a link is bound to FROM's id and run only. Removing FROM removes it; a sandbox made later under NAME does not
change it. It counts against FROM's 16 links.

No test listener can run at the address, so the measurement checks less than a link between sandboxes, and says so.
When the link opens and on FROM's verify: the daemon must open a TCP connection to A.B.C.D:P (if it cannot, the
measurement is unknown, since a blocked attempt from FROM would prove nothing; with `require-probes` on the link does
not open, and `link add` is refused); FROM must not connect to A.B.C.D:P directly (a connection there cuts the link and
fails FROM's check; a failure shows only that the connection failed, not why); and a connection made in FROM to
NAME on a random port, through a temporary route, must be relayed by the daemon to A.B.C.D:P (if not, the link is cut
and stops nothing, as a link that does not carry what it names). Not checked: what the service at the address does
with the connections, and what that address can reach. FROM's checklist discloses the link with that trust: FROM can
open connections to A.B.C.D:P as this machine, so whatever there trusts this machine trusts FROM.

#### Links to a sandbox on another machine

`asd link add FROM TO --to-host HOST --port P` lets programs in FROM, a sandbox on this machine, connect to `TO:P` and
reach port P on the loopback of TO, a sandbox on the connected host HOST (see [Machines](#machines); other machines must
be on). Inside FROM it works as any link does: the same listener on a `127.77.0.x` address that `/etc/hosts` names TO,
the same bounds, rate, hostile-listener handling and retries. Each connection goes, instead of to a local relay, through
the machinery a forward from this machine to a sandbox on a host uses (`hold()` in `core/machines.ts`, shared with
`forwardAdd`): while the link is open the daemon holds a `lease` remote session on TO's run and port P, renewed every
5 seconds and ended by either side after 15 seconds of silence, and opens a `dial` remote session per connection. HOST's
daemon opens a dial only to the leased port of the leased run of TO. No remote protocol was added: the link uses `get`,
`sessionTarget` and the `lease`/`dial` streams HOST's daemon already offers (feature `remote-forwards`).

Only a sandbox the primary may use can be linked to: a public one. `link add` reads TO's identity with the routed `get`,
which HOST's daemon refuses for a private sandbox; the link is then refused, saying TO must be made public on its own
machine (`asd share TO` there). HOST must be reachable at `link add`, since TO's identity is read from it; TO may be
stopped. The record holds `to: { name, host, machineId, sandboxId }` (`links.json` stays version 1). TO's name may not be
FROM's, `localhost` or the name of a sandbox on this machine, and inside FROM one name means one place.

The link is bound to FROM's id and run, HOST's machine identity and TO's sandbox id. Each time it opens, the daemon
checks the host record still names that machine, and `sessionTarget` that the sandbox running as TO on HOST has that id,
so a TO made again under the name, or another machine enrolled under the alias, never inherits it. It waits, with its
reason in `link list`, while HOST cannot be reached or used (offline, another build, other machines off here), while TO
is stopped there, or while TO is private there; such a link is tried again at most every 30 seconds (each try contacts
HOST), and at once when FROM is started through Asidee. It closes when its lease ends (TO stopped or restarted on HOST,
HOST's daemon stopped, the SSH link silent) and opens again on the next try. It is removed with FROM, with HOST's record
(`host remove` drops it at once; a record removed otherwise, at the next pass), and when HOST answers that TO does not
exist or is another sandbox. It counts against FROM's 16 links. Telling a private TO from a removed one relies on HOST's
words for each, which are this build's own, since two machines talk only when they run the same build.

No test listener can run in TO: HOST's daemon offers none, and adding one would change the remote protocol. So the
measurement checks less than a link between sandboxes here, and says so. When the link opens and on FROM's verify:
FROM must not connect to HOST directly at the IPv4 addresses this machine reaches it at (from `ssh -G` and a lookup
here), on port P and port 22 (a connection cuts the link and fails FROM's check; if the address cannot be read, the
measurement says that was not checked); and a connection made in FROM to TO on a random port, through a temporary
route, must be relayed by the daemon through a dial session HOST's daemon opened (if not, the link is cut and stops
nothing). Not checked, and said in every result: TO's address on HOST's engine network (HOST does not report it),
whether a service answers on TO's port P, and that TO's other ports do not answer through the link. FROM's checklist
discloses the link with its trust: TO sees these connections as local, so whatever in TO trusts local connections
trusts FROM; and the connections go from this machine to HOST over Asidee's SSH link to it.

### SSH for editors

`asd ssh setup NAME` runs a script as root inside the running sandbox (`GUEST_SETUP` in `core/ssh.ts`). It
installs OpenSSH's server with apk, apt-get or dnf when the image has none, makes a new Ed25519 host key in
`/.asidee/ssh`, and writes a configuration there that accepts only this machine's editor key, for exec's user
only, with no password, keyboard-interactive, agent, X11, tunnel, remote or Unix-socket forwarding, and local
forwarding only to the sandbox's own `127.0.0.1` and `localhost`. The user's own `~/.ssh` inside is not read. sshd
refuses an account whose password is locked, so a leading `!` is replaced by `*` (still no password), and the
checklist says so. The editor key pair is made once with `ssh-keygen` in the state folder's `ssh/` (mode 0700) and
only its public half leaves it. The core then writes `ssh/config`, an alias per set-up sandbox, and `ssh/known_hosts`,
its host key under `HostKeyAlias asidee-ID`, where ID is the sandbox's own id. The alias has
`StrictHostKeyChecking yes`, `IdentitiesOnly yes`, `IdentityAgent none`, `ForwardAgent no` and `GatewayPorts no`
(an `ssh -L` listens on this machine's loopback only), and its ProxyCommand
is this executable by absolute path, `ssh proxy NAME`, with the state and config folders set. That command opens an
`ssh` session on `stream.sock`, and the daemon runs `sshd -i` as root in the sandbox for that one connection; a
stopped sandbox is refused and not started. `--write-config` puts `Include` and the file's path first in
`~/.ssh/config` (`ASIDEE_SSH_CONFIG` names another file), once; without it the line is printed. A link there is
refused rather than replaced. Removing a sandbox removes its alias and host key. `sshAccess` reports the alias, the
user and home, and `batchReady` (set up, running, and included). A01: `ssh NAME.asidee` logged in as exec's user
and home, without a prompt; while a session was open the engine's host, the daemon, ssh and its ProxyCommand had no
new listener. A02: 4 MiB went in and out by scp and by SFTP with the same hash. A03: `ssh -L` reached a service on
the sandbox's loopback; a tunnel to the sandbox's own network address, where the sandbox reached the same kind of
service itself, was refused by sshd; a client asking to forward its agent got none. A04: another key with the same
alias was refused. A05: after removing and recreating the name, the old alias was refused before setup and failed host
key verification after it; the new files logged in. A06: SSH to a stopped sandbox failed and it stayed stopped.

### Resize

`asd resize NAME` changes the memory, task limit, CPUs and disk limit of a running or stopped sandbox, and says for
each whether it applies now or at the next start. The provider sets memory, tasks and CPUs with the engine's update
and, for a running sandbox, reads them back from the sandbox's cgroup on the engine's host; "now" is said only when
what it read is the new value, and otherwise the change is reported for the next start with the reason. A stopped
sandbox's change is "next start". The disk limit is the daemon's watch, so a new one applies at its next pass, within
30 seconds. The manifest records the new values and the limits check then fails on any other value, so a limit
changed behind Asidee's back stops the sandbox.

Inside, gVisor does not show the new limits: L01's `/proc/meminfo` kept the 512 MiB it started with after a resize to
1 GB, and L03's `nproc` said 2 under one CPU and under two. The engine's host enforces the new ones. L01: 700 MB in
one process was killed under 0.5 GB (the control) and completed after a resize to 1 GB, with `memory.max` at 1 GiB on
the engine's host. L02: lowering to 0.5 GB took effect on the running sandbox, and 1 GB and 1024 tasks set while
stopped were the host's values after the start and passed verify. L03: three busy loops used about one CPU, then about
two after `--cpus 2`; 300 sleeps failed under 256 tasks and ran after `--pids 2048`.

Lowering a running sandbox's memory or task limit is refused with a conflict (exit 4) when what it uses now is 90% or
more of the new limit, because the engine kills a sandbox that passes either; so is a disk limit below its disk use,
and a lowering whose use cannot be read is refused rather than guessed. Memory in use is counted as `docker stats`
counts it. Sizes outside the ranges of create are a usage error (exit 2), an unknown sandbox exit 3, and a refused
resize changes nothing. L04: 300 MB written to `/dev/shm`, which gVisor keeps in memory, was counted as in use and
refused a 0.25 GB limit, and 300 sleeping processes refused a task limit of 256; once the memory was freed, 0.5 GB
was allowed. L05: `docker update --memory 2g` behind Asidee's
back failed verify with exit 6 and stopped the sandbox. L06: 1.3 GB on disk refused a 1 GB disk limit; once freed, the
limit was set, and the same write was stopped by the disk watch.

### Templates

`asd snapshot NAME --as TEMPLATE` saves a sandbox's files as a template, and `asd create NEW --template
TEMPLATE` (or `"template"` in a spec) makes a sandbox from it. A template is an image under a repository named for
this daemon (`asidee-template-<owner>`, where the owner is a hash of this machine's name and the state folder), with
labels for its name, its owner, the sandbox it came from and the login files left out. `asd template list` shows
only images with all three: this owner's repository, its owner label, and a tag equal to its name label. An image name
in Asidee's template or snapshot space is refused as `--image` (C06); a template is chosen by name, resolved to its
image ID under the template's lock, and the manifest records the template and the ID. The checklist's template check
fails if the container runs another image and otherwise discloses the template, its source and date, whether it has
been removed since, and, for a sandbox given a template's image ID as a plain image, that it is one. A template sandbox
is created and checked like any other (C04: every blocking check held, with live network probes, and the host did not
answer it).

What a template holds: every file in the sandbox's own filesystem as the engine's layer has it, home folders included:
shell history, `.env` files, package-manager tokens and any login not in Asidee's list. Removed before saving: the
login files the credentials check looks for (Claude, Codex, Antigravity, GitHub, git, SSH keys, AWS, netrc) under `/root` and
`/home/*`, and Asidee's own relay and SSH host key. Not in it: processes and memory, `/dev/shm` and any other folder
gVisor keeps in memory (`/proc/mounts` inside shows them as tmpfs; it was so for `/tmp` in Alpine, whose `/tmp` is
empty, and not in the default image, whose `/tmp` is not empty, so that `/tmp` is saved), volumes (inner Docker's
`/var/lib/docker`, so no inner images or containers, and any volume the image declares), and the engine's
`/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf`. The snapshot's result states this. Asidee does not claim a
template has no secrets: C02 shows `.npmrc` is carried.

How it is made: the engine commits the sandbox, pausing a running one for the commit (C03: the engine's events show a
pause and an unpause; the sandbox kept running with its processes and the same start time). A container of that
image then runs under gVisor with no network and only Asidee's busybox, copied in to a randomly named folder, to
delete the login files and Asidee's own files; a second commit saves the result under the template's name, and the
intermediate image and container are removed. It needs a runtime with `--overlay2=none`, without which the engine does
not see the sandbox's writes (C01's control reads a file from the engine right after it was written inside). Asidee
refuses a snapshot otherwise; no engine here lacks the flag, so that refusal is not measured. The pause makes the copy
consistent at the file level for that moment, as a power cut would leave a disk: a program halfway through writing a
file is saved halfway.

C01 (Alpine): files written under `/root`, `/home` and `/opt` carried; `/dev/shm`, `/tmp` and source markers in
`/etc/hosts` and `/etc/hostname` did not. All three engine files were marked and read back in the planting exec.
A later start on the running source restored `/etc/resolv.conf` to the public fallback, leaving the hosts and
hostname markers intact; the template sandbox also started with the fallback. Enforcement can restore DNS before
that explicit start too. The eval therefore does not assume a resolver edit survives until snapshot, or claim that
this marker proves resolver exclusion by the snapshot. A user's resolver edits have the same restoration behavior.
C02: the three login files planted were absent from the
image as the engine copies it out, the template says it left them out, the new sandbox's credentials check found none,
`.npmrc` was there, and the image had neither the relay nor the snapshot's busybox. C05 (the default image): a Docker
sandbox made from a Docker sandbox's template had its files, `/tmp` included, its own data volume and none of the
source's inner images.

Removing a template removes its name. Sandboxes made from it keep running, stopping and starting, because the engine
keeps an image a container uses; the image is deleted when the last of them is removed (C07). A template no sandbox
uses is deleted at once (C05, C07). A stopped sandbox can be saved without starting it (C07).

## Where the guarantee ends

- **A forward is open to this machine.** It listens on loopback, which every process of every user here can connect
  to, as can anything the engine relays to this machine's loopback. On OrbStack, `host.docker.internal` from the
  engine's host and from ordinary containers arrives at this machine's 127.0.0.1, so they reach a forward as they
  reach any loopback service (W03). Sandboxes do not: their guard blocks that address.
- **A link makes TO trust FROM as much as it trusts its own loopback.** A service in TO that accepts local
  connections without a password accepts FROM's. The measurement covers the link's address, TO's name on another port,
  and TO's network address, each from FROM's own namespace; it does not repeat them from containers of FROM's inner
  Docker (the network checks do). A link carries whatever bytes FROM sends to that one port.
- **A link to an address makes the address trust FROM as much as it trusts this machine.** The daemon opens FROM's
  connections from this machine, so a service there that lets this machine in lets FROM in. What that address can
  reach (the internet, the local network) is outside Asidee's checks: a link to a virtual machine with internet gives
  FROM a way out that the guard does not see.
- **The editor key logs in.** Anything that can read `ssh/editor_ed25519` in the state folder, which is anything
  running as you, can log in to every sandbox set up for SSH as its user, run any command there, copy files in and out,
  and reach the sandbox's loopback with `ssh -L`. It cannot reach this machine or other addresses through sshd. The
  sandbox's own limits and guard still apply to what it runs.

- **Something with your rights on this machine can change Asidee itself.** An agent running outside a sandbox, or an
  extension's command, runs as you. It could edit the core or call the engine directly. The checks catch a
  customization or an engine update that weakened a sandbox; they do not defend against code that already runs as you.
- **Extensions run commands on this machine.** Install one the way you would install any script.
- **Egress is open.** A sandbox can reach the internet, so anything inside it, including logins you copy in, can be
  sent out. The checklist discloses both.
- **The disk limit is watched, not capped,** on engines without a hard cap. A sandbox can write past its limit for as
  long as one round of the disk watch takes: `diskWatchSeconds` (default 5) plus one measurement and the stop. In the
  30 seconds after a start that found it over its limit it is not stopped for disk use, unless it measured under the
  limit in between. A clean daemon stop stops the watched sandboxes first; after a daemon crash
  nothing watches until a daemon runs again (its first act is a pass over every sandbox). Volumes an image declares,
  the inner Docker data volume and the engine's `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf` are counted. The
  host log is not; it is bounded instead (two files of 10 MiB). Inner Docker shares this limit with the sandbox.
- **Inner privileges belong to the sandbox.** `--docker` grants `NET_ADMIN` and `SYS_ADMIN` inside gVisor, including
  control of its inner network and mounts. It does not grant host namespaces or devices. An inner privileged container
  still shares the outer sandbox's limits and guard. The evals exercised its memory limit with an inner privileged
  container. Independent limits set by the inner daemon are not an Asidee guarantee.
- **Between two passes, up to 30 seconds, a weakened sandbox keeps running.** So does one whose guard was changed by
  something with root on the engine's host.
- **The LAN and tailnet blocks are probed against stand-ins, not your devices.** IPv6 and the metadata address have no
  control: IPv6 is judged by the loaded rules, and metadata by one attempt that did not connect.
- **The limits are read, not re-measured, by the checklist.** The evals measure them. On OrbStack, passing the memory
  limit kills the sandbox, and so does running out of the task limit: gVisor's own threads count against it, so a
  limit of 256 held about a hundred processes. `asd list` says which of the two happened.
- **A template carries secrets that are not on Asidee's list.** Only the usual login files are removed. Shell history,
  `.env` files, package-manager tokens and logins kept elsewhere are saved, and every sandbox made from the template
  has them. A file being written at the moment of the save is saved as it was then.
- **Inside a resized sandbox, gVisor does not show the new limits.** The engine's host enforces them; resize's report
  and the limits check are the place to read them, not `/proc/meminfo` or `nproc`.
- **Two Asidees on one engine share the guard.** Each sweeps only its own probe helpers, but a guard changed for one
  is changed for both.
- **Measurements belong to an engine and OS.** See `evals/SCORECARD.md` for OrbStack on Apple Silicon and
  `evals/SCORECARD.linux.md` for native Linux Docker.
  Native Docker may still drop inter-bridge traffic with Asidee's guard removed. A Tailscale host may drop a synthetic
  tailnet control. Neither result establishes a controlled live probe for that target.

## Engine setup

`asd setup` (`core/setup.ts`) gives OrbStack a gVisor runtime. It runs in the CLI as the user, not in the daemon, so no
dashboard or extension can edit the engine or restart it. It reads first and builds one plan: the pinned release
host enrollment uses (archive sha512, every file's sha256) unpacked into `~/.local/share/asidee/gvisor/RELEASE`;
`asidee-runsc` added to `~/.orbstack/config/docker.json` with every other setting kept (`mergeRuntime`); and
`orb restart docker`, naming the running containers it stops. The person enters `yes`, or an agent passes the plan's
hash with `--accept-plan`. Applying checks the archive, refuses any entry the plan does not name, and refuses to write
the configuration if it changed since the plan. Then the CLI asks the daemon to create a test sandbox on the engine; it
counts as set up only when that create passes, and the test sandbox is removed. When `config.json` names no default
engine, the plan's last step saves OrbStack's (`engine gvisor:orbstack`) once that create passed; a default already set
is kept and shown in the plan. An engine the daemon already finds ready, with a default set, changes nothing and gets
only the test sandbox. `--remove` takes the runtime out, restarts and deletes the
download, and refuses while any container still runs on `asidee-runsc`.

## The daemon

One daemon per user owns all state and serializes operations per sandbox, so two clients cannot race. A CLI that finds
a daemon of another version, or of an older build of the same one, replaces it without stopping the sandboxes. At its start a daemon removes probe containers
and networks an interrupted verify left behind. A daemon that is stopping refuses new work and a client waits for it to
finish, so a second daemon never runs beside it. It listens on:

- a Unix socket in the state folder (mode 0600), used by the CLI;
- a second one, `stream.sock` (mode 0600), for sessions only, including the ones `ssh NAME.asidee` opens;
- `127.0.0.1` at each forward's port, relayed to the sandbox and nothing else;
- `127.0.0.1` on port 7717 (or a free port), used by the dashboard. Requests need the token from `asd ui` and a
  `Host` header naming this server. `shutdown`, `sshSetup` (it can change `~/.ssh/config`) and sessions are not
  available here. Its GETs need no token: a file in `CONFIG/ui` (kept inside that folder) comes first; then `/` and the
  dashboard's places (`DASHBOARD_ROUTE` in `core/daemon.ts`: `/sandboxes[/NAME]`, `/workspaces`, `/templates`,
  `/extensions[/ID]`, `/machines`, `/settings`, `/setup[/STEP]`) get the page, `CONFIG/ui/index.html` if there is one;
  any other path is 404.

Links add no listener here: each link's listener runs inside the sandbox that uses it, on that sandbox's loopback.

State is in `~/.local/state/asidee`, configuration in `~/.config/asidee` (`ASIDEE_STATE_DIR`, `ASIDEE_CONFIG_DIR`).
On a Linux machine enrolled from another one, this account's daemon is the system service `asidee@UID.service`, and
`asd` run there uses the folders that service runs with, read from the `ASIDEE_STATE_DIR` and `ASIDEE_CONFIG_DIR` lines
of `/etc/systemd/system/asidee@UID.service` (`enrolledService` in `core/state.ts`). Reading the unit enrollment already
writes needs no extra file, so a machine enrolled before this works as it is. With a service, `asd` never starts,
replaces or stops a daemon: if the service does not answer, it says to `sudo systemctl start` it (exit 5); if it runs
another build, it says to use `/usr/local/bin/asd` (exit 8); `asd daemon run` and `asd daemon stop` name the
`systemctl` command instead. Setting either `ASIDEE_STATE_DIR` or `ASIDEE_CONFIG_DIR` turns this off, as the service's
own daemon does.
Malformed request URLs, including invalid percent encoding in paths or query parameters, receive a generic HTTP 400
before routing or reading dashboard files. No parser diagnostic is returned.

## Machines

Other machines are experimental: `experimental` in `config.json` is off by default, because they are not yet proven on
enough machines. While it is off, the daemon (in `core/machines.ts` and `core/hosts.ts`, not only the CLI) refuses
`hostList`, `fleet` (`list --all`), `hostAttach`, `hostRemove`, `hostPlan`, `hostApply`, every request and stream with a
`host` other than `local`, with code `dependency` (exit 5) and one sentence naming `asd config set experimental on`.
Nothing is contacted and `hosts.json` is not changed. Turning the setting off ends the primary's hosted forwards and
streams. The target side is not gated: requests without a `host`, which another machine's primary sends through
`asd transport stdio`, are answered whatever this daemon's setting. Help marks the group experimental and off unless
turned on, since help may run without a daemon. The dashboard shows no machines. Unit tests and the M and N evals turn
the setting on themselves; F10 measures the refusal with it off. The rest of this section describes the feature on.

The first Machines unit registers an already prepared daemon with `host attach NAME --ssh DEST --binary PATH
--state-dir PATH`. It installs nothing. The primary alone writes `CONFIG/hosts.json` atomically, mode 0600. Each
daemon keeps a random persistent `STATE/machine-id`; each daemon process has a separate boot ID. Registry aliases
cannot be rebound implicitly. Attach records the account SSH uses, from `ssh -G`, and the outer host's public key with
its fingerprint (`SHA256:…`), captured as described below; `host list` shows them, with whether the remote daemon has its dashboard
listener and whether it runs under systemd. Removing a prepared host forgets its entry and cache and ends its open
sessions and forwards; its remote installation and data are retained. `host add` installs a reviewed Linux system
service as described below. On the same registered machine, it reviews an update without a separate command or flag.
Remote uninstall remains an explicit manual operation.

### The host-key pin

Enrollment (attach, and the probes of host add) records the destination's public key from OpenSSH itself: Asidee passes
a `KnownHostsCommand` that writes the key the server offered during key exchange to a private file and adds no trust;
the user's own known_hosts must still accept the key (`StrictHostKeyChecking=yes`), and a key is recorded only when ssh
got past that check (it did not exit 255) and reported exactly one plain key for the destination. This replaces a
KnownHostsCommand of the user's own for that connection and needs OpenSSH 8.5 or later on the primary.

Every later request and stream of a host with a recorded key, and every SSH command of an enrollment after consent,
runs with a private known_hosts file holding only that key under a fixed `HostKeyAlias`, `GlobalKnownHostsFile=/dev/null`,
`KnownHostsCommand=none`, `VerifyHostKeyDNS=no` and `CheckHostIP=no`. OpenSSH therefore checks the destination against
that one key before authentication, so no operation byte is sent and none is read from a server holding another key,
even if the user's known_hosts, DNS or a KnownHostsCommand now trusts it; such a refusal is `identity-changed`, never
`outcome-unknown`. A ProxyJump hop is a separate ssh that these options do not reach, so the user's own trust still
checks the jump host, and a jump's refusal is reported as offline, not as a changed destination key. Check the
destination, remove the record explicitly, and use host add/attach to re-enroll deliberately.

The pin used to be the `Server host key` line of `ssh -v`. That is not sound: OpenSSH prints a server's pre-authentication
banner to the same stderr, newlines included, after key exchange. Against a throwaway sshd on loopback (OpenSSH 10.3 on
macOS, its own host key and configuration) a banner line `debug1: Server host key: ssh-ed25519 SHA256:<another key>`
came after the real one and before `Sending command`, and the old parser read the forged fingerprint as verified.
Records from that version carry only a fingerprint; they are refused with `identity-changed` and the steps to re-attach,
never used unpinned. Records without any key, from before fingerprints, still rely on OpenSSH's strict known_hosts
check alone.

`test/unit/ssh-pin.test.ts` measures this with the real client and a throwaway sshd on loopback, skipped where
`/usr/sbin/sshd` is absent: the banner forgery against `ssh -v`; the captured key is the real one despite the banner;
a pinned call succeeds; a pin to another key is refused as `identity-changed` while the fixture's known_hosts trusts the
real key, and the server's command never ran; through ProxyJump the pinned destination answers and a jump the
known_hosts does not trust is refused as offline; a destination the known_hosts does not trust is not recorded. Unit
fixtures cover the options passed and the old-record refusal. Not measured: a real remote machine with a changed key, a
user `KnownHostsCommand` or `@cert-authority` setup at enrollment, and OpenSSH versions other than 10.3.

`hosts.json` must be `{version: 1, hosts: [...]}`; each record in it is then read on its own. A record this Asidee does
not know (a future service kind or disk policy) or a damaged one is listed by `host
list` and `list --all` as `unknown-record` with the reason, and routing to it is refused; the other hosts keep working.
`host remove NAME --confirm NAME` forgets such a record, and attaching another host writes it back unchanged.

`--host NAME` before the command's `--` selects a registered machine. The API uses `{host: "NAME", name: "demo"}`;
unqualified names are always local, even when absent. Sandbox views carry `machineId` and `sandboxId`, so identical
names on two machines have distinct identities. `machineId` can also be supplied as a precondition with `host`: every
routed call, stream, forward and SSH setup/access whose `machineId` differs from the host's record is refused before
any connection is opened. An unknown host never falls back. Buffered sandbox operations, engines, templates, extensions, checklist,
verify and daemon status/stop route over SSH. Streams, primary loopback forwards and SSH setup/access also select
the remote daemon. A link from a sandbox here may go to a public sandbox on a host (`link add --to-host`, see Links). The dashboard's Machines page lists each machine with its cached sandboxes and their use, GPU
containers nested under their machine, and starts, stops, verifies and opens terminals in them by `host`.

### Private and public sandboxes

Every sandbox is private or public (`visibility` in its manifest). One created on its own machine, by its CLI or its
dashboard, is private. One created by another machine through routing is public. A manifest without the field counts
as public, so sandboxes made before this existed stay visible to the machines that used them; nothing is rewritten.

The test for "another machine" is one rule, in the daemon (`routedRun` in `core/daemon.ts` and `Core.openSession`):
a request that carries the `x-asidee-machine` header, which every routed call from a primary's `HttpPeer` sends, or a
stream that names a `machineId`, is routed. Anything else is local, whichever socket or port it came in on. Host
enrollment's own checks and the `hello` handshake carry no header, so they count as local: the throwaway sandbox an
enrollment makes is private and is removed again.

A routed request:

- never lists a private sandbox: `list`, `summary` (and so the fleet and `list --all`), `usage`, and the dependants of
  `templateList` and `templateRemove` leave private ones out, and a routed `summary` reports no workspaces;
- is refused on a private sandbox with code `not-found` and "NAME is private on its machine, so other machines cannot
  see or use it. To share it, run `asd share NAME` on that machine." This covers `get`, `start`, `stop`, `remove`,
  `verify`, `resize`, `snapshot`, `exec`, `action`, the create retry and keep steps, SSH preparation and every stream
  (shell, exec, forward leases). The message, unlike a bare "not found", says how to fix it, and it stays true for a
  create of the same name, which names cannot hide;
- may create only when that machine has `remoteCreate` on (`asd config set remote-create on`, or "Let other machines
  create sandboxes here" in its dashboard's Settings), off by default on every machine; while it is off the create is
  refused with code `usage`, naming the command, and the dashboard only on a machine that has one (an enrolled
  machine's service is socket-only). What it creates is public;
- cannot make a sandbox public (`visibilitySet`) and cannot turn `remoteCreate` on. It may make a public sandbox
  private, after which it no longer sees it;
- is refused for any method the routing catalog keeps on the primary (workspaces, folders, hosts, terminals) with
  "X is not available to other machines."

`asd share NAME` and `asd unshare NAME` (method `visibilitySet`) change it on the sandbox's own machine. Private keeps a
sandbox from other machines. Anyone signed in to this machine's own account can still see it: the state folder, the
socket and the dashboard are that account's. Template preparation is not gated by `remoteCreate`: it makes no sandbox
that stays.

The dashboard lists the public sandboxes of other machines in Sandboxes, after this machine's, each with its machine as
a quiet tag. They come from the fleet's cache, so they show only while other machines are on. One opens at
`/sandboxes/MACHINE/NAME` with the same controls as a local one, each call carrying `host`. An offline machine's
sandboxes stay listed greyed as "MACHINE is offline" (the cached rows, whose state is unknown), never as running, and
do not open controls. A local sandbox's page has a Private/Public choice with the caveat above as its help; a remote
one's has "Make private…" with a confirm.

Extension actions reach a public sandbox of another machine without anything installed there: `action` with
`machine` checks that the sandbox is visible there (`get`, routed), then runs this machine's extension here with
`ASIDEE_SANDBOX` and `ASIDEE_HOST` set. The `asd` CLI takes `ASIDEE_HOST` as its `--host` when none is given, so the
extension's `asd exec`, `asd ssh access` and `asd verify` calls go to that machine. The daemon itself ignores
`ASIDEE_HOST`. `asd --host NAME ext run …` does this; `ext list`, `ext install` and `ext remove` with `--host` still
act on that machine's own extensions. Every bundled extension (logins, folders, agents, repo, T3 Code, env-docs, rotator) acts
on the sandbox only through `asd`, so each works this way; the folder, repository or login copied in comes from this
machine. Create setup steps (`--claude`, `--repo`, `--copy`, `--t3` and the like) still run for local creates only.

The gateway executes the registered absolute binary's fixed `transport stdio --protocol 1` command, with the state
directory set explicitly. That command only relays bytes to an existing daemon socket; it cannot install, start or
replace a daemon. When the daemon's side closes, it ends its stdout (up to five seconds for SSH to take the last
bytes) and exits without waiting for SSH to close stdin. On the primary, a stream's frames already received, its exit
status among them, are delivered after its ssh exits, and a request over an SSH link that has already ended fails at
once as offline. `ASIDEE_SOCKET_ONLY=1` when starting the remote daemon disables its dashboard TCP listener. No
remote Docker context is introduced. Only the target daemon's core operates its engine or supplies checks.

Each operation gets its own system SSH connection, reading the user's SSH config for ports and jump hosts. BatchMode
and strict host-key verification are required; UpdateHostKeys, agent/X11 forwarding, configured port forwarding and
shared control masters are disabled. Asidee writes no outer SSH config or trust file. The user must have established
outer host trust before attaching. The transport handshakes and sends the request on one HTTP connection. The
handshake carries the version, protocols, methods, features, the artifact's own SHA-256 (`buildDigest`) and a source
digest: SHA-256 over every file under `core/`, `cli/` and `ui/` and `package.json`, computed when the program is bundled
or loaded, so the x64 and arm64 binaries of one source tree have the same one. Exactly these are refused, with nothing
sent to the sandbox and nothing replaced:

- by the primary, on every connection: a remote version other than its own, a remote that does not offer protocol 1,
  a remote source digest other than its own (two builds of one version), and a machine ID other than the record's;
- by the remote daemon, on every routed request: a request whose machine ID, protocol, version or source digest
  headers differ from its own;
- by the remote stream socket: an open whose boot ID, protocol, version or source digest differs.

`buildDigest` is shown but not compared, because it differs between platforms. There is no negotiation and no upgrade:
the refusal says to build Asidee for that machine from this source (`bun build --compile --target=bun-linux-x64` or
`bun-linux-arm64`), put it in place of the recorded binary and restart that daemon. Local CLI build replacement retains
its previous behavior. After a mutation is sent, transport failure means `outcome-unknown`; no mutation is
automatically replayed.

Every remote call has a deadline: ten seconds for the handshake and reads, 45 minutes for a mutation (a `create` with
an image pull). A client that goes away (Ctrl-C, a closed dashboard request) closes that call's SSH connection; a
mutation already sent is then `outcome-unknown`, said as a cancellation. Closing an SSH process sends SIGTERM, then
SIGKILL after 1.5 seconds, and gives up after 1.5 more, so a stopped or wedged `ssh` cannot hold the primary: `daemon
stop` waits at most 4.5 seconds for remote links before it stops the local sandboxes whose disk limit it watches.

Lost, malformed or oversized mutation replies are unknown outcomes even if SSH had already accepted their bytes, and
the error says which of the three happened. A valid daemon refusal keeps its reported error, cut to 4000 characters, as
are remote stream errors. Transport unit tests drive real Unix byte connections for these
cases. M10 also substitutes a hostile SSH transport on the Linux fixture. On streams it sends malformed exit and error
JSON, an out-of-range exit code, a 65,000-character error, a 4 GiB length header, an unknown kind byte and output before
`ready`; for buffered calls a relay answers the handshake from the real daemon and then sends a reply of the wrong
shape, invalid JSON or 9 MiB. Each is refused (reads exit 8, mutations exit 10), the same primary daemon keeps
answering, and valid stream and buffered controls still work. M02 measured an unroutable host offline after about five
seconds (SSH's connect timeout) and a silent daemon after ten (the handshake deadline). M11 stopped the primary in under
five seconds with one of its SSH processes stopped by SIGSTOP, and its local watched sandbox was stopped.

The typed method catalog in `core/machines.ts` limits routing. The gateway checks socket-only access, and asks on the
Mac for an approvable method, before SSH is opened, and the target validates the ordinary request again. Bootstrap and primary resources are not a generic RPC
proxy. Remote JSON replies are capped at 8 MiB: past that a read fails as `incompatible` and a mutation is
`outcome-unknown`, both saying the reply exceeded 8 MiB. Every routed reply is checked against its method's shape
before it is used: a malformed one is refused (`incompatible` for a read, `outcome-unknown` for a mutation). A sandbox
row the primary cannot read is shown `damaged` with the reason, and the machine stays online with its other rows; a row
that names another machine rejects the whole reply. Machine summaries are validated before replacing cached evidence.
The CLI replaces control and bidirectional-override characters in any text a daemon sends before printing it. `host list` refreshes hosts concurrently with bounded read deadlines. `fleet`/`list --all`
return the cache and schedule independent refreshes with retries capped at 60 seconds. A lost or stale machine keeps
its last-known sandboxes with `unknown` status and unknown checks, with the original check time. A machine with no
successful summary has no sandbox inventory and is shown as connecting/offline, never as a successful empty list.

The M eval group needs `ASIDEE_EVAL_HOST` naming an authorized Linux SSH fixture. It builds a native Linux artifact
here, checks its checksum after copying, starts a socket-only daemon in a private temporary home directory, attaches
it, and removes it at teardown. It never installs packages, uses sudo, restarts Docker or edits system/SSH files.
Reboot persistence and automatic recovery are unmeasured; the fixture daemon runs only until stopped, killed or reboot.
The scorecards record the actual M results. Group N separately measures reviewed root installation on explicitly
provisioned disposable OrbStack machines. The routing fixture is used only for N01's read-only plan and the M evals.

### Reviewed host enrollment

`core/hosts.ts` owns `hostPlan` and `hostApply`. Both are socket-only primary methods; neither can be routed or called
with a dashboard token. The CLI prints the complete plan before consent. `--json` returns it without applying, even
when an acceptance hash is present. Interactive consent is exactly `yes`; automation supplies `--accept-plan HASH`.
The hash covers the primary's source/version, destination SSH host key, account, OS/machine/boot identities, relevant
file bytes and ownership, container inventory, artifacts, package transaction, paths, service, sudo vectors and watched
disk choice. For an update, the hash also covers the existing host record. Docker's current-time field is excluded;
installation-relevant engine fields are retained.

The Python bootstrap probe performs no sudo or destination writes. It needs existing Python 3, glibc and systemd,
readable system files, established SSH trust and readable Docker inventory when changing an existing engine. Apt
sources, keys and package indexes are hashed; source contents and the exact dependency URLs, versions and SHA-256
checksums appear when Docker is absent. Apply downloads and verifies that resolved transaction and uses `dpkg --install`
on those files. It does not add repositories, refresh apt metadata or resolve more dependencies after consent.

The primary verifies an explicitly supplied Linux ELF artifact before SSH and again before delivery. The destination
checks its SHA-256 before installation. It downloads the pinned gVisor release archive, checks its SHA-512, and takes
from it only the files the plan names, each against a pinned SHA-256; anything else in the archive refuses the
installation before its first step (N20). There is no signed release channel or implicit compilation. Root-owned immutable paths select the artifact; an unrelated command or service is
refused. Root paths through symlinks or directories writable by another account are refused. A backup with the wrong
bytes is refused. Exactly one named Docker runtime is merged, with full before/after contents and a line diff. A changed
runtime plans validation, backup, configuration installation and Docker restart. Every running container is listed,
even with live restore. An unchanged runtime that Docker has loaded plans no Docker restart. Only what is missing is
planned: a binary, runtime or unit already in place is not installed again. Another artifact plans a restart of the
Asidee service alone. `host add` on an existing alias shows `Mode: update`, refuses a changed daemon machine ID,
SSH public key or state directory, and keeps the registration until verification succeeds. The plan names the running sandboxes that restart stops (N17).
Each step records what it leaves on the host, and the CLI prints the plan as text with the destination's control characters removed.

The daemon re-probes before delivery. The destination probes again after delivery and optional sudo authentication,
before installation. Changed inputs return a revised plan and invalidate consent. Interactive enrollment opens a
bootstrap session only on the primary's private stream socket. Password input travels to `sudo -v` on the same forced
SSH terminal used by subsequent sudo commands; neither the HTTP API, plan nor journal contains it. This also works
with tty-scoped sudo timestamps. Automation uses `sudo -n` and needs noninteractive permission. Ctrl-C between SSH phases cancels verification, waits for smoke cleanup and returns exit 130 with the terminal
restored and no registration (N13). A disconnected terminal cannot commit a host registration; an interrupted install can have an unknown outcome and names its journal.

The system unit runs as the SSH user with `SupplementaryGroups=docker`, a fixed PATH, socket-only access and
`Restart=on-failure`, after Docker. State/configuration live under `/var/lib/asidee/UID`, and `asd` run on that
machine as that account uses them (see the state folders above). Login groups and sudoers are
not changed. Docker authority is effectively root. Installation progress and the interrupted step are journaled there,
separately from sandbox manifests. Failure reports the completed steps, what they left and what the interrupted step
may have left, without shared-package rollback; a failure before the first step says that none ran. An installer
session that reports success and exits nonzero is an unknown outcome and registers nothing (N17).
`--sudo never` reuses a verified enabled system service in this layout; user-unit installation is conservatively refused
because its boot behavior is unmeasured. Another prepared layout can still use `host attach`.

Startup verification opens one peer per `hello` attempt and retains the successful peer for smoke calls. Opening a
separate smoke peer before that wait caused a measured restart race on home-linux: its relay exited with socket ENOENT,
while a later `hello` succeeded. Startup failures now name `hello` and its last error; smoke failures name the failed call.
Registration failures name the SSH identity, handshake and registry-write stage.

A successful update atomically replaces the same host record after rechecking its reviewed contents, SSH key and daemon
identity. Its original `addedAt` is preserved. Failed updates retain the record, report completed changes and print the
`host add` command for reviewing a retry. The retained endpoint relays to the same socket, so a healthy daemon of the
primary's source stays usable even after a smoke failure. A daemon from another source is refused; `host list` names
`host add` to review its update with an explicitly built matching artifact. No automatic rollback is attempted.

Registration follows the artifact/source/protocol handshake, active/enabled service inspection, a ready local engine on
the runtime `asidee-runsc`, all applicable blocking smoke checks at creation and again after a real disk write with
host-side byte measurement, and smoke cleanup. `net-private` may be `weak` there: a host that already uses a stand-in
range cannot have that range probed, and the plan says so. The smoke sandbox has no links; enrollment requires its `link-scope`
result to be `info`, without claiming a link measurement. `verify` returns `diskUsedBytes` when measurable and omits it otherwise.
Disk enforcement remains watched. The daemon prefers `asidee-runsc` to any other gVisor runtime registered on its
engine (N16). That runtime is registered without `--net-raw` and does not advertise inner Docker, unless the host is
enrolled with `--docker`; the option is part of the plan and its hash, and the smoke sandbox then has to pass the inner
Docker check (N19). No hard disk helper, disk tools or sudoers entry is installed. No reboot recovery is claimed.
[Enrollment instructions](host-enrollment.md) include manual uninstall and explain which remote objects `host remove`
retains. N01 through N20 provide the outside controls; unavailable fixtures are not measured.

Hosted streams use the existing second Unix socket and frame protocol over their own SSH process. The gateway first
retrieves the current sandbox identity and run; the stream opens with that identity plus the expected daemon boot,
version and protocol. A stopped, replaced or restarted target refuses the stale request. Input and output use the same
bounded backpressure as local sessions. Losing SSH ends the session with an error; commands are never replayed.

A hosted forward binds once on the primary's `127.0.0.1`. Its remote control stream grants a lease for one sandbox ID,
engine start time and numeric loopback port. Each accepted connection gets a separate SSH dial stream validated
against that lease. The target checks the run every two seconds, and closes its lease and dials on stop/remove or
daemon exit. It reports the requested lease in verify, while explicitly saying that the primary's listener is unknown
from there; no check reports hosted forwards on the primary, where `asd --host HOST forward list` shows them. The
lease is renewed in both directions. The target's control emits a byte every five seconds; after fifteen seconds
without one, a primary timer closes the listener and active connections. The primary writes a renewal byte every five
seconds; after fifteen seconds without one (checked every two), the target ends the lease and its dials, and the
stream's `transport stdio` process exits, so a partitioned or stopped primary leaves nothing open on the target. An observed SSH/control/dial failure
closes it immediately when delivered. There is no automatic recreation. M08 measured closure within seventeen seconds
with a control SSH process stopped by SIGSTOP, beside a healthy forward that stayed open. With the primary daemon itself
stopped by SIGSTOP (so it neither renews nor closes, and its SSH links stay up), the target ended the lease and its
`transport stdio` relay exited after 16 to 17 seconds; after a killed SSH link, the remote daemon's exit and the primary's
exit, no relay was left on the target. These are awake-daemon measurements on one fixture, not a continuous enforcement
claim during a suspended machine.

Remote editor aliases are `SANDBOX.HOST.asidee`, preserving unqualified local aliases. Only the primary makes or
reads its editor private key. The target receives its public half through socket-only `sshPrepare`, prepares guest
sshd, and returns the guest public host key. The primary validates that data and writes its own state-directory SSH
files. Both machine and sandbox IDs form the pinned HostKeyAlias; ProxyCommand also sends the expected sandbox ID.
Removing a prepared host, or a remote sandbox through this primary's `--host HOST remove`, removes its primary
alias (a failure to update it is reported beside the completed removal). A sandbox removed on its own machine leaves
the alias, which then refuses to connect because the sandbox ID differs. Ordinary SSH configuration is modified only
when `--write-config` is explicitly requested; evals redirect it to a temporary file. M09 measured login and SFTP,
absence of a remote editor private key, and refusal of stopped/recreated sandboxes. Real editor bootstrap and T3 over
the remote alias remain unmeasured.

## macOS workspaces are a separate kind

`core/workspaces.ts` owns macOS workspaces. They have `WorkspaceSpec`, `WorkspaceManifest`, a `state/workspaces/`
directory and `WORKSPACE_CHECKLIST`. They reuse result types and the existing `complete`, `blockers` and `failures`
functions with their own checklist. A workspace is not a sandbox or a `Provider`; it cannot satisfy the sandbox's
isolated-kernel, network or resource-limit checks. No sandbox check is skipped or reworded for it.

The `workspaceList`, `workspaceGet`, `workspaceCreate`, `workspaceExec`, `workspaceShell`, `workspaceStop`,
`workspaceRemove`, `workspaceSet` and `workspaceVerify` methods are local. Shells and streamed exec use the
existing stream socket with `kind: "workspace"`; remote routes and a requested user are refused. The dashboard's
summary carries a separate workspace inventory. List, get and verify are open to the dashboard; create, set, exec (each
run), stop and remove are asked on the Mac first ([Approval on the Mac](#approval-on-the-mac)); `workspaceShell` stays
socket-only. Its Terminal button asks
`openTerminal` (see [Dashboard](#dashboard)) for a window that runs `asd workspace shell NAME`, which hands the page
nothing back. Summary reads manifests and tagged-process counts without identity repair, chmod or tree
walks. Of the status views, CLI list/get alone request live size measurements. The 30-second sandbox enforcement pass
does no workspace work. A separate 30-second pass (`Workspaces.watch`) measures each workspace with running processes
and stops it, recording `stopReason`, past its watched `diskGb` limit or below the `workspaceFreeSpaceGb` floor; a
launch measures too, and warns with `diskWarning` (in the buffered exec result, or in the stream's `ready` frame).
Measurements of one workspace are shared, never run at once. See [macOS workspaces](workspaces.md#disk-use-and-free-space).

Launch runs only blocking checks, then `du` for the disk warning. Create and verify additionally inspect listeners, logins, hard links, Time Machine
and an available ffmpeg hardware-only encode. Verify does not repair directory permissions for its hard-link walk;
remove does. Policy controls use confined processes with same-operation allowed decisions, and the daemon/socket
check includes real listeners, in a private fixture and in shared `T`, each with a working outside control. A `--` separator prevents command arguments from
changing sandbox-exec's parameters.

Credential reading and Claude's state allowlist live in `core/credentials.ts`, reused by the login extension.
Workspace specs explicitly select `default` or named profiles, or no logins. Daemon environment variables cannot
choose sources. Keychain password reads are bounded to 15 seconds, with no credential values in diagnostics or
manifests. Claude's private credential/state files were measured through product-path `auth status`; authenticated
requests and refresh remain unverified.

The profile is static SBPL plus parameter-name-only read and ancestor rules. Every path is canonical and passed
using `-D`. Tag denies come last. `workspace-processes.ts` uses `bun:ffi` and a small runtime C varargs wrapper for
Darwin's calling convention, without a helper binary. Both the allowed-folder/denied-tag criterion and the recheck
immediately before every signal are required. Source and compiled execution, empty/exact finder controls, detached
process cleanup and private project copying have local K evals. See [macOS workspaces](workspaces.md) for the complete
boundary, test-root validation, copied-login limits and temporary-source handling. In particular, Apple events and
Keychain authentication are not established by a policy decision or the presence of a credential file.

`ASIDEE_WORKSPACE_ONLY=1` disables providers for a daemon used solely for workspaces. The K-only runner sets this
with private state, so it neither discovers engines nor connects to registered machines. A normal daemon retains its
existing provider sweep and sandbox enforcement.

`spec.hostTemp` is an explicit boolean, defaulting to false for legacy manifests. Only the on profile adds a
parameter for the canonical per-user `T` folder, with a file read and write allowance and no network allowance, and
a `file-read-metadata` allowance for the literal folder that contains `T` (its listing and its `C` and `0` stay
denied), which tools that create folders under `T` need. The off profile is unchanged. `workspaceSet` refuses running
processes and clears old verification before later launches use the regenerated profile; setting the current value
again rewrites a profile that an Asidee update changed, and launch's refusal names that command. Verification probes real `T` reads and writes, still-denied sibling paths, and a refused
confined connection to a real listener in `T` beside an unconfined control, reporting the disclosed exception as
`weak`. Inventory and removal include its shared-file, socket-file, cleanup and size limits. The live Seatbelt and
`confstr` tests in `test/unit/workspaces.test.ts` measure temp-path, metadata and socket access, not PyTorch/MPS or
CoreML workloads. ONNX Runtime's CoreML provider running an ML Program on the GPU with the metadata rule was measured
by hand outside the test suite, with a profile that still allowed Unix socket connections in `T`. See [shared temp configuration](workspaces.md#allow-the-shared-per-user-temp-folder).

## GPU containers are a separate, weaker kind

`asd create NAME --gpu` makes a GPU container: a container on Docker's `runc`, on the host's own Linux kernel, with the
host's NVIDIA GPU. gVisor's GPU layer (nvproxy) does not support the measured machine's driver. A GPU container is
never called a sandbox: `asd list`, `asd get`, `--json` (`kind`, `spec.gpu`), the checklist and the dashboard label
it "GPU container · host kernel", and create prints its warning first. Only a request sets `gpu`, never `defaults`.

**What it claims.** It runs as uid 1000 with every capability dropped, `no-new-privileges`, Docker's default seccomp
filter and, where the engine's host has AppArmor, `docker-default`. The GPU arrives only as Docker's device request
(`--gpus all`). Everything else is a sandbox's: its own `asd*` network under the same guard, no host folders, no
published ports, no privileged mode or host namespaces, the same CPU, memory and task limits, and the disk watch.

**What is checked.** `GPU_CHECKLIST` in `core/checks.ts` is the sandbox's checklist with these changes. The kernel item
is a disclosure (`info`), never a pass; it fails on any runtime but `runc`, or a kernel inside that says gVisor. A
blocking confinement check reads the engine's configuration and `/proc` inside, for a command and for the main
process: uid and gid 1000, empty effective, permitted and bounding capability sets, `NoNewPrivs` 1, `Seccomp` 2 and,
where required, the AppArmor label. The hardening check allows exactly one device request, every NVIDIA GPU with the
`gpu` capability, and only for a GPU container; a sandbox with any device request still fails. A blocking GPU check
runs `nvidia-smi -L` as uid 1000. A disclosure lists, from the mount table inside, the host's driver files and device
nodes that NVIDIA's hook mounts, which `docker inspect` does not show. The probes join the container's network on
`runc`. The checks run again on the 30-second enforcement pass.

**What is refused.** An engine reports `gpu` only when Docker lists an `nvidia.com/gpu` CDI device or an `nvidia`
runtime; elsewhere (the Mac) create is refused. Also refused: `--gpu` with `--docker`, a template made from a GPU
container, links to or from one, and `exec`, `shell` or a stream with any user but uid 1000. Asidee's own steps
inside run as uid 0 without capabilities (the DNS fallback, the credentials disclosure), or as uid 1000 (the relay,
forwards, SSH).

**SSH runs as its user.** sshd cannot switch users without capabilities, so `asd ssh setup` on a GPU container runs as
uid 1000 and installs nothing: the image must already have OpenSSH's server, or setup is refused saying so. Its host
key, the editor's key and the configuration (the same one a sandbox gets) are in `~/.asidee/ssh`, which only that user
can write, and each connection runs `sshd -i` as uid 1000, which logs in only that user. Unlike a sandbox's, these
files are not root's, so a program in the container can change them; that gives it nothing it does not have already,
since it is that user. Measured on home-linux with a plain container run the same way (uid 1000, every capability
dropped, `no-new-privileges`): login, SFTP and `-L` worked, and another key and root were refused.

**Where the guarantee ends.** The kernel is the host's. A bug in it, or in the NVIDIA driver that the container
reaches through the device nodes, is a way out of the container onto the host, which gVisor would have stood in front
of. Seccomp and AppArmor narrow what the container can ask of the kernel; they are not a kernel of its own. The driver
files come from the host, so the host's driver version is the container's. Package managers that need root do not
work inside. Measurements of a live GPU container (each check passing, the probes on `runc`, the disk watch) are
pending on the Linux machine it was made for.

## Adding a provider

Implement `Provider` in `core/types.ts` and add it to the list in `core/daemon.ts`. `detect()` reports each engine with
its `capabilities`, and `checks()` must give honest evidence for every checklist item of the stage it is asked for.
Nothing a user reads names an engine before it is offered.

## Bundled clients

The bundled login extension imports selected Claude, Codex and Antigravity credentials and optional setup, imports GitHub tokens,
and lists or removes guest logins through the daemon's exec API. It runs host tools as the user, and the imported
credentials live inside the sandbox. See `extensions/logins/README.md` for the setup allowlist and measured limits.
Missing setup commands are named only from settings actually sent, with bounded printable names and credential
values withheld. The CLI also provides streamed exec, port forwards, and SSH access. Inner Docker is a checked core
option, and the core resizes sandboxes and saves them as templates. Buffered operations can select a prepared remote
daemon; streams, forwards and editor aliases use the same route. Reviewed system-service enrollment is available
with explicit artifacts. A hard disk cap, user-service installation and automatic reboot recovery are not built.

### Bundled extensions

logins, folders, agents, repo, env-docs, t3 and rotator are compiled into the `asd` binary (`extensions/catalog.ts`, `cli/bundled.ts`).
Installing one writes a marker folder, `~/.config/asidee/extensions/NAME/extension.json` containing only
`{"bundled":"NAME"}`. When the daemon loads extensions, a marker takes its declaration from the binary and each action's
`run` becomes `asd extension-run NAME …`, a hidden subcommand the daemon starts from its own binary. Neither Bun nor
PATH is needed to find it, and upgrading `asd` updates the extension. A marker that names an id this `asd` does not
have, or a different id from its folder's name, is reported as an extension error and not loaded. An id that was
bundled before (`RETIRED` in `extensions/catalog.ts`: `skills`, replaced by `folders`) is reported with what replaced it,
and `asd ext remove` still takes its marker away.

The folders extension copies a folder of this machine's home into a sandbox. `core/folders.ts` holds the rules, read by
the extension and by three daemon methods the dashboard uses to pick a folder: `folderBrowse` (`path`, default `~`)
returns the folder names in it and the quick picks that exist, `folderPreview` (`source`, `logins`) returns the
counts, size, what is left out and skipped, and warnings, and `folderChoose` opens Finder's own window on a Mac and
returns the picked folder. They read names, kinds and sizes only, accept only a folder in the home once links are
resolved, and are refused with `host`: the folder is on this Mac. A walk leaves out login files
everywhere (the agents' token files, `hosts.yml`, `.git-credentials`, `.netrc`, `.ssh`, `.aws`, `.gnupg`, `.claude.json`,
`.mcp.json`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `.env*`) unless `logins` is set, and history, sessions and caches
directly inside an agent's own folder (`.claude*`, `.codex*`, `opencode`, `antigravity-cli`) always. A link is kept when it points inside
the folder; one that points outside it or by an absolute path is skipped, never followed. Above 500 MB or 20000 entries a
preview warns; nothing is refused for size. The copy packs exactly the walked paths with tar (`--no-recursion`, the list
on stdin) and the guest script unpacks them beside the destination, refuses a path already there that no earlier copy
put there (unless `replace`), removes files an earlier copy put there that the folder no longer has, and records what it
copied in `~/.asidee/copies/` in the sandbox, which `list` reads and `remove` uses to delete exactly those files.

Two daemon methods manage the markers. `extensionInstall` (`asd ext install NAME`) writes a missing folder or rewrites
the same marker; `extensionRemove` (`asd ext remove NAME`) deletes only a marker folder. A user's own folder of the same
name is never written over or removed: both refuse with code `conflict`. Both are open to the dashboard, whose
Extensions page has Install and Remove buttons, and are writes, so a request with `host` routes them like other writes.
`extensions` also returns `available`: every bundled id with whether its marker is installed.

They are clients of the daemon like any other extension. Their commands run on this machine as the user, with
`ASIDEE_*` variables and `asd` first on PATH, and call only `asd`. Run directly with `bun extensions/NAME/….ts` from the
source, the same code still works for development.

### Agent template and one-step create

Both are compositions of methods any client may call, so they hold whatever a create holds. `asd template prepare` and
the dashboard's Prepare form call one daemon method, `templatePrepare` (`core/prepare.ts`), which calls the daemon's own
method table as a client would. It takes `name` (default `agent`), `engine`, `claude` and `codex` versions (default:
this machine's, read with `--version`; the CLI sends its own machine's), `script` (text) or `scriptFile: true`
(`CONFIG/agent-template.sh`, at most 1 MiB either way), `replace` and `default`. `templatePreparing` lists what is being
prepared with its progress lines, which the CLI prints and the page shows while their call waits; a second prepare of a
name already being prepared is refused. `templatePrepareInfo` gives the page this machine's versions and whether the
script file exists; it is not routed. All three are open to the dashboard: everything a prepare runs runs inside its
sandbox, and the token could already create, exec in and snapshot a sandbox. Reading the script file lets a token holder
see its text inside the sandbox; the token can already copy logins into a sandbox through the logins extension. Both
listeners have no idle timeout (`idleTimeout: 0`), so the minute or two a prepare takes is not cut off; a Ctrl-C in the
CLI leaves the daemon finishing, and it removes its sandbox itself. The prepare
chooses the engine as create would, creates a sandbox from the built-in image (never the default
template, which may be the one being made), runs its install steps with `exec` (versions and the user's script travel
as arguments and input, never as shell text), checks each tool, removes an existing template of that name on that
engine only with `--replace`, snapshots, and removes the sandbox whatever happened. Its steps install the packages,
Claude Code and Codex from npm, agy from Google's release server (only its latest release is offered; the download is
checked against the release's SHA-512 and run through a wrapper at `/usr/local/bin/agy`), and turn the agents' own
updates off for every user (`PIN_UPDATES`). The bundled [agents extension](../extensions/agents) does the same for each
new sandbox after its create, and makes its template again with `refresh` when the sandbox needed changes. A prepare
records the script it ran in `STATE/templates/NAME.json`; `refresh: true` (`--refresh`) replaces the template using
that script and this machine's versions, and is refused for a template with no record. The config's `defaults.template`
is used by `validSpec` only when a request names neither an image nor a template; a default image and a default
template exclude each other.

`asd create … --gh --claude P… --codex P… --antigravity default --repo OWNER/REPO --copy DIR[:DEST]… --t3` (`core/create-setup.ts`) checks its options before the
create (each `--copy` folder too: it exists, is a folder, and is in the home but not the home; the CLI makes a relative one
absolute first), then runs `asd extension-run` for GitHub, each login with its setup, the clone, each `--copy` (after the clone, which needs an empty
`~/workspace`), T3 and T3's browser (`--t3-browser`, which implies `--t3`), in that order, stopping
at the first failure and keeping the sandbox for a retry. The logins read this machine's credentials and the extensions reach
local sandboxes only, so these options are refused with `--host`. `asd claude|codex NAME [PROFILE]` is a session like
`shell` that selects an imported login with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`.

### Unfinished creates

A failed create must not hold disk for long, and must be easy to try again. The record of a create carries
`unfinished` from the moment it is written, before the engine is touched, until the create is done:

- stage `checks` until the first start and verify pass. If the container cannot be made, nothing is kept (the
  roll-back above). If the checks fail or cannot finish, the sandbox stays stopped with the reason.
- stage `setup`, when the create was given setup flags (sent as `setup`, the CLI's flags), until each step has run.
  The client runs the steps and reports each with `createStep`; the record holds the labels done and the one that
  failed.

Each change sets `removeAt` to 30 minutes later (`UNFINISHED_KEEP_MS`). The enforcement pass removes a sandbox whose
`removeAt` has passed, as `asd remove` would, unless a session or forward is open in it; it is then removed on the
first pass after they close. Thirty minutes is long enough to fix what failed (a login, a repository name, the network)
and retry, and short enough that a forgotten attempt does not keep its disk. One left by a daemon that ended
mid-create goes the same way. Removal needs the daemon, which any `asd` command starts.

`createRetry` (`asd create --retry NAME`, the dashboard's Retry) repeats the start and full verify for stage `checks`,
or starts a stopped sandbox in stage `setup`, and returns the setup and the steps left, from the failed one; the
client runs them. `createKeep` (`asd create --keep NAME`, Don't remove on the dashboard) drops the record: the sandbox stays as it is
and is not removed. A step that runs for over 30 minutes without a report can see its sandbox removed under it.

## Dashboard

`ui/index.html` is one page with no build step, a client of the API like any other. Light theme only; Reduce motion
turns its animation off. Each place has a path, and the tab's title follows it ("my-app · Asidee"): every move pushes
it, a redirect replaces it (`/` to `/sandboxes`, Machines while other machines are off, a removed sandbox's page),
a public sandbox of another machine is `/sandboxes/MACHINE/NAME`,
Back and Forward return through it, and a reload opens the same place once the data arrives. A sandbox or extension
that is not there says so, with a button back to its list. The token stays out of the path: `asd ui`'s link carries it
in `#token=`, which the page keeps in the tab's `sessionStorage` and strips from the address. A tab opened on a path
without it says it is not signed in and to open `asd ui`'s link. A sidebar holds five places and Settings:

- **Sandboxes**: one row per sandbox (state, kind, disk use), and a page for each. The page has the Checks card (what
  needs a look first; "Show all" gives every stored result, required and good to know), Use (CPU, memory, processes,
  disk, live), Agents (Claude Code, Codex, Terminal, logins), Connect (ports open on this Mac, connections to other
  sandboxes, SSH), and a part for each installed extension that acts on a sandbox. Resize, a command run with `sh -c`,
  save as template, CLI commands and Remove are under ⋯. The line under its name says the template it was made from
  (`template.name`). A create that did not finish shows what ran, what failed, when it is removed
  (`unfinished.removeAt`), and Retry, Don't remove (`createKeep`) and Remove now.
- **Workspaces**, **Templates** (with the coding-tools template form), **Extensions** and **Machines** (shown only with
  `experimental` on). Extensions are optional and none come installed. Their page lists the installed ones like the
  sandboxes (name, what it does, how many actions), then Install for each bundled one not installed. A row opens the
  extension's own page: its folder on hover, Remove under ⋯, a card per action with its fields (a sandbox action asks
  which running sandbox), Run, and the same run as an `asd ext run` command beneath it, then every command for a
  terminal at the bottom. A folder field (the folders extension's Copy a folder in) has quick picks for the agent
  folders that exist (`~/.agents`, `~/.claude`, `~/.codex`, `~/.config/opencode`; the path on hover), a browser of the
  home's folders, and a preview of what the copy takes, leaves out and skips, which reads the folder again when "Also
  copy login files" is ticked and then warns that anything in the sandbox can read them. The create form's "Copy folders
  in" uses the same picker for several folders, each a step in the order added. A machine's commands open on the right
  from a Commands link.
- **Settings**: every setting above, the engines with `asd setup` as commands, what this daemon is, and a table of the
  plain words the page uses with the exact terms.

**New ▾** opens the create form on the right, which shows the same create as a CLI command, opens the New workspace
form on the right, or goes to the template form. Each copyable command quotes a value for a POSIX shell when it needs it
(`'…'`, with a leading `~/` left outside), and leaves it bare otherwise. The list shows a Type column only when a GPU
container is in it. A value the page can list is picked, never typed: the New workspace form's Claude and Codex
logins come from this Mac's profiles (the logins extension's `profiles` action) with None, and say "Pick a Claude and a
Codex login, or None for both" with Create off while only one is set; the sandbox a connection goes to and the default
template are picked too. Where the list is unknown (the listing failed, or the logins extension is not installed) the
field is typed, with a note saying why. A workspace is a card like a sandbox page's head: Check now, Terminal and Stop, with its disk limit,
command and terminal commands under ⋯, each opening on the right. The page uses plain words; the exact term (a check's
title, `forward`, `pids`, …) shows beside a word on hover or keyboard focus, with a faint dotted line under short terms
and none under states, rows or sentences. "Walled off from your Mac" is said only of a sandbox on an engine with
`kernelIsolation: gvisor`. One indicator at the top, the island, shows each wait: the newest one, as a ring that fills
with progress or turns while it cannot be measured, and a ring that empties over 60 seconds while a dialog on the Mac
waits ("Allow on your Mac · Stop render · 49 s"). Idle, it says Ready only while the service answers and an engine is
ready (the page reads the engines every 15 seconds, and on each refresh while none is); otherwise "No engine", "Engine
not running", "Engine not set up" or "Not connected".

A first run opens by itself while no engine is ready, or while there is no sandbox and the browser has not finished it
before (`localStorage`): the engine (OrbStack only: Download or open it), `asd setup` as a command the page waits for,
a test that creates a throwaway `setup-check-XXXXXX` sandbox, shows its 12 required checks and removes it, the
coding-tools template (or Skip), the first sandbox, and opening an agent in it. It uses only what the daemon returns.

What acts on the Mac itself (workspace changes, SSH setup with `~/.ssh/config`, the custom terminal command, attaching
and forgetting machines, daemon stop) has a ⌘ on its button, explained on hover, and one line per card or form says
"Buttons marked ⌘ ask on your Mac". While it waits, it says that no answer within 60 seconds means no; there is no Cancel, since the API cannot take a request back. What
stays socket-only (`asd setup`, `host add`, shells and streamed sessions) is shown as the command, with a Copy button.
A unit test fails if the page calls a method that is not open to the dashboard.

### Approval on the Mac

A token in a page is weaker than the user socket: anything that reads the dashboard link, or a page or extension in the
same browser, may hold it. So a method that acts on the Mac itself carries an `approve` hook in `core/daemon.ts`. On the
loopback port, the handler first runs the hook, which validates the request (refusing extra keys, a remote `host`, a
missing confirmation) and returns the exact action to show, or nothing when the request needs no approval. It then shows a
native dialog (`core/approval.ts`) and runs the request only on Allow. Over the user socket nothing is asked.

The dialog is `/usr/bin/osascript` with fixed source; the request's text arrives only as arguments of `on run argv`,
never as AppleScript. Request-supplied strings are shown in quotes as JSON, with controls, invisible and
direction-changing characters as escapes, so they cannot pass for the dialog's own words. Deny is the default button.
No answer within 60 seconds denies (`giving up after`, and a kill at 75 seconds). One approval waits at a time; another
is refused at once as busy (409 `conflict`). Text over 3,000 characters is not asked. A refusal is 403 with
`details.approval` of `denied`, `timed-out` or `unavailable` and `details.command`, the same action as a CLI command,
which the page offers to copy. Where no dialog can be shown (Linux, osascript failing), the answer is `unavailable`.
The daemon is started detached by the CLI and runs in the user's Aqua session (`launchctl managername`), which is
where the dialog appears; a 5-second test dialog started from it timed out as expected on this Mac.

| Method | From the dashboard | Why |
|---|---|---|
| `sshSetup` | open without `writeConfig`; asked with it | Asidee's own SSH files only, or also the user's `~/.ssh/config` Include line |
| `terminalCommandSet` | asked when setting; open when clearing | the command runs as the user on each Terminal button |
| `workspaceCreate`, `workspaceSet`, `workspaceExec`, `workspaceStop`, `workspaceRemove` | asked (exec on every run, its text input shown in full; other input is CLI-only) | workspaces run on the Mac's own kernel as the user |
| `workspaceList`, `workspaceGet`, `workspaceVerify` | open | reads, and Asidee's own fixed probes |
| `hostAttach`, `hostRemove` | asked | SSH with the user's keys; ends sessions and forwards |
| `shutdown` | asked, no options | stops watched sandboxes; keeping them is the CLI's upgrade path |
| `hello`, `sessionTarget`, `sshPrepare`, `workspaceShell` | socket-only | handshake and sessions; their replies are authority, not results to show |
| `hostPlan`, `hostApply` | socket-only | enrollment is reviewed as a whole plan and may ask for sudo in a terminal |

`asd setup` is not a daemon method: it edits and restarts the engine after its plan is approved in a terminal.

Three methods exist for it. `usage` gives each sandbox's use against its limits: CPU as the share of one CPU between
two calls (none on the first; the engine's own CPU-time counter), memory and tasks as the engine reports them, and
disk as the last measurement the disk watch, a start or a verify made, with its time. It measures nothing new on disk.
Routed with `host`, it answers for that machine. `about` gives the version, platform, process, folders and built-in
defaults of this daemon. `openTerminal` takes `name`, `kind` (`sandbox`, `workspace`, `claude` or `codex`), an optional `machine` and,
for `claude` and `codex`, an optional login `profile`; it is macOS only and never routed. The caller chooses what to
open, never the command: it writes a script under `STATE/terminal/` (mode 0700, removed by itself when it starts, or
after an hour) that runs `asd shell NAME` (or `asd --host MACHINE shell NAME`, `asd workspace shell NAME`, or
`asd claude|codex NAME [PROFILE]`) with this daemon's folders, and opens it in the chosen
terminal. Nothing the window shows comes back to the caller.
