# Loopback HAB host under a user LaunchAgent

This is an opt-in operator runbook for the [configured service](../host-service.md).
The application does not install a job itself. Starting a listener, saving stable
store keys and granting individual access have separate approval boundaries.
A supervised all-deny host start is infrastructure evidence; it does not establish
Dots/Hermes identity, model isolation, billing or a real agent roundtrip.

## Prepare a dedicated release

Use a tested, merged commit with successful CI. Build/copy a dedicated release
outside the mutable working checkout, record its commit and artifact SHA-256, and
verify the artifact before starting. Supply an absolute Node executable and
absolute private config path; no secret belongs in arguments or the plist.
Verify a bundled artifact with finite start → 401/403 checks → SIGTERM stop before
installing it. The release directory may be read-only; state/config/audit paths
are separate and absolute. Do not embed live configuration in the artifact.

Prepare owner-only config/state/audit directories and 0600 private config files.
An explicitly empty `{ "version": 1, "credentials": [] }` mapping keeps the
service all-deny. Missing config, invalid keys or permissive files refuse startup.
Never substitute fixture credentials. Stop on a port collision; do not terminate
an existing listener. Review finite capacity and maintenance policy before enabling
unattended message acceptance. This runbook starts no Adapter cycle, model or API.

## Keep the delivery store with the host state

The host delivers through its own `delivery.sqlite` in the state directory and needs
no broker job. Keep the state directory on the persistent volume named by
`delivery.volume`, and back it up as one generation with the recipients' state
([delivery store](../delivery-store.md#back-up-and-restore)). When replacing a JetStream
build, unload its broker job only after draining and removing the old journal
([upgrade procedure](../delivery-store.md#upgrade-from-the-jetstream-build)).

## Install a new user job explicitly

Check that neither the selected label nor its plist belongs to an existing job.
Create a new 0600 file in the current user's `~/Library/LaunchAgents/` without
overwriting other jobs. The following is a template, not a ready-to-load config:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.hab.host</string>
  <key>ProgramArguments</key><array>
    <string>/ABSOLUTE/NODE</string>
    <string>/ABSOLUTE/RELEASE/hab-host.mjs</string>
    <string>--config</string>
    <string>/ABSOLUTE/PRIVATE/service.local.json</string>
  </array>
  <key>WorkingDirectory</key><string>/ABSOLUTE/RELEASE</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
```

This user-session job starts when loaded/login occurs. It is not a system daemon
that promises operation after logout. launchd restarts the host after any exit,
clean or not, with throttling ([ADR-024](../hab-decisions.md)): a host that stops
silently leaves mail unnoticed and lets cloud agents' event subscriptions lapse.
Stop it on purpose only with `launchctl bootout` (below), which unloads the job;
a `kill` or SIGTERM alone is followed by a restart. Lifecycle output goes
to `/dev/null`; the configured bounded private security audit remains enabled.
Check job status and use the foreground CLI for a sanitized startup failure report.
No environment dump or full process arguments are needed in a support message.

Load only the newly reviewed plist:

```sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.hab.host.plist"
```

Confirm this exact job is loaded and owns only the intended IPv4 loopback listener.
Check unauthenticated/unknown credentials return 401 and a foreign Host returns 403.
Use a client that actually sends the selected Host header; clients may normalize it.
These checks do not replace the independent process/code Inspector required before
any real Hermes execution.

Stop and unload only this job:

```sh
launchctl bootout "gui/$(id -u)/local.hab.host"
```

Confirm its owned listener closed. Keep DB/integrity keys for recovery. To restart,
bootstrap the same reviewed plist again and verify the same state/config/release.
If installation/start is refused, report that refusal; do not install an alternate
scheduler or launch route. Remove a newly prepared unloaded plist when abandoning
installation so it cannot unexpectedly start at a later login.

`launchctl kickstart -k "gui/$(id -u)/local.hab.host"` restarts it in place.

## Switch the running release

**Not yet verified on a real Mac.** This procedure was written from the source and
the sections above; neither the switch nor the recovery has been run against
launchd. Treat what `launchctl` and `lsof` print as something to read, not as a
fixed format. If it does not match what is described here, the result is
`uncertain`.

The switch keeps one label (`local.hab.host`), one user domain and one plist path.
Change only that job's plist and the release it points to. Do not work around a
refusal or a failure with another label, another scheduler or another launch
route. Do not change other services, any published route, the databases or the
keys. `kickstart -k` restarts the job that is already loaded, so it is not a way
to switch releases.

Never record secret values or a process's full arguments. That includes the output
of `ps` and the whole output of `launchctl print`, which can show arguments and
environment. Record only the items named below and whether they matched.

This procedure covers a release that reads the same config and stored state as the
current one. Before you start, compare the two releases. If the new one upgrades a
stored schema or needs a config change that the old one cannot read, going back to
the old release may not work: stop, and plan that change separately with a
[backup](../delivery-store.md#back-up-and-restore). Never edit a stored schema
version to make an old release open newer state.

### 1. Before switching

Prepare the new release as in [Prepare a dedicated release](#prepare-a-dedicated-release),
in its own directory. Leave the current release directory and config files in
place and unchanged. Copy the current plist to a private directory **outside**
`~/Library/LaunchAgents/`, and write the new plist there too, with the same label.

Read the current job:

```sh
launchctl print "gui/$(id -u)/local.hab.host"
lsof -nP -a -p PID -iTCP -sTCP:LISTEN
lsof -a -p PID -d cwd -Fn
shasum -a 256 /ABSOLUTE/RELEASE/hab-host.mjs
```

Replace `PID` with the `pid` that `launchctl print` shows. Record:

- the current release's commit and artifact SHA-256 (check the hash against the
  one recorded when the release was prepared), and the same for the new release;
- the target job: user domain, label and plist path;
- every address and port the job's process listens on (MCP, and ingress or A2A if
  enabled).

If any of these cannot be read, or does not match the earlier record, do not
start the switch.

### 2. Stop

```sh
launchctl bootout "gui/$(id -u)/local.hab.host"
```

The exit code does not show that the host stopped. Check two things separately:

1. **Registration is gone**: `launchctl print "gui/$(id -u)/local.hab.host"` fails
   and reports that the service could not be found. Any other error is unknown,
   not gone.
2. **Listeners are closed**: for each recorded port,
   `lsof -nP -iTCP:PORT -sTCP:LISTEN` prints no listener and no error. `lsof`
   without elevated rights may not show another user's process, so also check
   that `curl -s --max-time 5 http://127.0.0.1:PORT/` fails to connect
   (exit code 7).

If either is not met or cannot be told, **stop the switch** (see
[stop failed or unknown](#when-something-fails)). Do not replace the plist.

### 3. Start the new release

Only after both checks above, put the new plist at the job's path and load it:

```sh
install -m 0600 /ABSOLUTE/PRIVATE/new/local.hab.host.plist "$HOME/Library/LaunchAgents/local.hab.host.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.hab.host.plist"
```

A zero exit code from `bootstrap` is not success. All three must match:

1. **Loaded release**: in `launchctl print`, the program and `hab-host.mjs` paths
   and the working directory are the new release's. `lsof -a -p PID -d cwd -Fn`
   agrees, and `shasum -a 256` of that `hab-host.mjs` equals the recorded hash.
2. **Listeners owned by the job**: `lsof -nP -a -p PID -iTCP -sTCP:LISTEN` shows the
   recorded loopback ports, all on `127.0.0.1`, and no others.
3. **HTTP answer**, with a limited number of attempts: an unauthenticated POST to
   the MCP port returns 401.

```sh
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "http://127.0.0.1:PORT/mcp") && break
  sleep 3
done
echo "$code"
```

Then repeat the [rejection checks](#install-a-new-user-job-explicitly) (unknown
credential 401, foreign `Host` 403). `KeepAlive` restarts a host that exits, so
wait at least 60 seconds and confirm that the `pid` is unchanged and still owns
the listeners. The job's output goes to `/dev/null`; do not wait for the
`ready` line.

### 4. Recover the previous release

First stop the new release under the same conditions as [step 2](#2-stop). If
`launchctl print` already reports that the job could not be found, skip
`bootout`, but still check the listeners. If the stop cannot be confirmed, do not
start the old release.

Check the kept release's SHA-256 again, then load the kept plist at the same path
as the same job:

```sh
install -m 0600 /ABSOLUTE/PRIVATE/previous/local.hab.host.plist "$HOME/Library/LaunchAgents/local.hab.host.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.hab.host.plist"
```

Run every check in [step 3](#3-start-the-new-release) against the previous
release's paths and hash. A recovery that passes does not make the switch a
success.

### When something fails

| Situation | Check | Next action |
| --- | --- | --- |
| **Stop failed or unknown**: the job is still registered, a recorded port is still listening, or either cannot be told | Read again, without changing anything: `launchctl print` for the label, `lsof` for each port and, if a `pid` is shown, the listeners and working directory of that process | Stop the switch. Do not replace the plist, `bootstrap`, send signals to the process or stop whatever holds a port. Record what was seen and report it to the owner. A later `bootout` is a new operation, run only once the state is known |
| **Start failed**: `bootstrap` is refused or returns an error, or a check definitely does not match (wrong release, missing or extra listener, unexpected status, changing `pid`) | Whether the job is registered, what listens on each recorded port, and which release is loaded | Stop it as in step 2, then recover as in step 4. If the refusal is a permission or policy decision, record `denied` and do not try another route; if the same job is refused again during recovery, leave it stopped and report |
| **Start result unknown**: `bootstrap` gave no result, or a check cannot be read | The same readings, repeated a limited number of times | Do not run `bootstrap` again while the result is unknown. Record `uncertain`. If the readings settle, follow the matching row. If they do not, stop it as in step 2 and recover as in step 4 only if the stop is confirmed; otherwise report |

For the reason a start was refused, and only after the stop is confirmed, you may
run that release once in the foreground:

```sh
/ABSOLUTE/NODE /ABSOLUTE/RELEASE/hab-host.mjs --config /ABSOLUTE/PRIVATE/service.local.json
```

A refusal prints one `host_start_rejected reason=<code>` line, for example
`port_in_use`, `state_in_use` or `config_invalid`
([codes](../host-service.md#individual-verifier)). If it prints `ready` instead,
stop it with Ctrl-C and wait for `stopped`. This is a diagnosis, not a way to keep
serving, and not a way around a `denied` result.

### 5. Record

Add one row for each operation and check:

| Operation | Time (UTC) | Exit code | Reason | Result |
| --- | --- | --- | --- | --- |
| `bootout` (current release) | | | | |
| registration check | | | | |
| listener check | | | | |
| `bootstrap` (new release) | | | | |
| release, listener, HTTP checks | | | | |

The reason is one of these fixed phrases, or the host's `reason=` code from a
foreground run: `matched`, `did not match`, `refused by permission or policy`,
`waiting for approval`, `no readable result`. Put no free-form command output in
the table.

| Result | Meaning |
| --- | --- |
| `denied` | Permission or policy refused the operation. Do not work around it |
| `pending` | Not run yet, for example waiting for approval |
| `uncertain` | It ran or may have run, and the resulting state is not known. Do not rerun it; read the state first |
| `completed` | It ran and the resulting state was read. The reason says whether it matched |

End with two separate outcomes, so that a restored service is never read as a
successful upgrade:

- Switch to the new release: `succeeded`, `failed`, `uncertain` or `not attempted`
- Recovery to the previous release: `succeeded`, `failed`, `uncertain` or
  `not needed`

## Keep the Mac awake in a separate job

Do not wrap the host in `caffeinate`: when the host stops, the wrapper goes with it
and the Mac falls asleep, so cloud agents cannot reach the ingress and their event
subscriptions cannot be refreshed (2026-11-17). Keep the machine awake with its own
job that does not depend on the host. It needs no `sudo`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.hab.awake</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/caffeinate</string>
    <string>-i</string>
    <string>-s</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
```

`-i` prevents idle sleep and `-s` system sleep while on AC power; the display may
still sleep. Check with `pmset -g assertions | grep caffeinate`. The equivalent
system setting is `sudo pmset -a sleep 0`; `sudo pmset -a autorestart 1` also starts
the Mac again after a power failure. Both are owner decisions.
