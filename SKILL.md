# routstrd CLI Reference

Routstr daemon — a Bun-based CLI tool that runs a background HTTP server for the
Routstr protocol. It carries an in-process Cashu wallet (coco) for payments and
routes LLM requests to available providers.

## Quick Start

```sh
routstrd onboard          # Initialize (creates config, sets up the wallet)
routstrd receive 2100     # Top up over Lightning
routstrd start            # Start the daemon
routstrd stop             # Stop the daemon
```

After onboarding, the daemon listens at `http://localhost:8008` and exposes an
OpenAI-compatible API.

## Commands

### `routstrd onboard`

Initialize routstrd for the first time:
- Creates `~/.routstrd/` (mode 0700) and `~/.routstrd/config.json` (mode 0600)
  with defaults (port 8008, host 127.0.0.1, apikeys mode)
- Generates a Nostr identity (`nsec`) for NIP-98 authentication
- Migrates a legacy `~/.cocod` wallet to `~/.routstrd/wallet` if one is present,
  stopping any running external `cocod` first
- Initializes the in-process Cashu wallet
- Starts the daemon and configures a client integration

| Option | Description |
|--------|-------------|
| `--opencode` | Set up OpenCode integration (non-interactive) |
| `--openclaw` | Set up OpenClaw integration (non-interactive) |
| `--pi-agent` | Set up Pi Agent integration (non-interactive) |
| `--claude-code` | Set up Claude Code integration (non-interactive) |
| `--hermes` | Set up Hermes integration (non-interactive) |
| `--skip-integration` | Skip integration setup |

Use at most one integration flag. For several clients, run `routstrd clients add`
afterwards. `--skip-integration` cannot be combined with an integration flag.

### `routstrd start`

Start the background daemon process.

| Option | Description |
|--------|-------------|
| `--port <port>` | Port to listen on (default: 8008) |
| `--host <host>` | Bind address (default: 127.0.0.1) |
| `-p, --provider <provider>` | Pin all requests to this provider (no cross-provider failover) |

### `routstrd daemon`

Run the daemon in the foreground (same options as `start`). Useful for debugging
and for process supervisors that expect a non-forking process.

### `routstrd stop`

Stop the background daemon.

### `routstrd restart`

Restart the daemon (stops if running, then starts). Same options as `start`.

### `routstrd status`

Check daemon and wallet status. Returns JSON with current state.

### `routstrd ping`

Test connectivity to the daemon.

### `routstrd balance`

Get wallet and API key balances. Shows per-mint wallet balances, per-key API
balances, and a grand total (all in sats).

| Option | Description |
|--------|-------------|
| `--api-keys` | List all stored API keys (baseUrl + key + balance) |
| `--delete-api-keys <baseUrl>` | Delete the API key stored for a provider base URL (refunds its balance first) |
| `--mint-url <url>` | Mint to refund the deleted API key balance to (defaults to the active wallet mint) |

### `routstrd refund`

Refund pending tokens and API keys to a mint.

| Option | Default | Description |
|--------|---------|-------------|
| `-m, --mint-url <mintUrl>` | active wallet mint | Mint URL to refund to |
| `-y, --yes` | false | Skip confirmation prompt |
| `--xcashu` | false | Refund xcashu tokens only |

### `routstrd models`

List available routstr21 models (discovered via Nostr). `--all` broadens the
listing to every model the enabled providers serve.

| Option | Description |
|--------|-------------|
| `-r, --refresh` | Force refresh models from Nostr (with `--paths`, also drop the SDK's cached model-path payloads) |
| `-m, --model <id>` | Show the providers serving a specific model |
| `-p, --paths` | With `--model`: list eligible automatic paths in SDK candidate order; `--all` shows inventory |
| `-a, --all` | List every model the providers serve, not just the routstr21 list; with `--model`, include disabled providers; with `--paths`, show the full advertised route inventory |

With no `--model`, the command lists the curated routstr21 model ids. `--all`
replaces that list with the whole catalog the enabled providers advertise — the
same most-complete-metadata aggregation (cheapest among equally described
nodes), so a model that appears in both lists has the same name, context length
and id in either. Models outside the routstr21
list are not guaranteed routable: the curated list is the set requests are
meant to use, and the extra rows are what the nodes publish. Both views come
from the daemon's model cache, so `--all` costs no extra network I/O; a cold
cache populates through the same single refresh pass. Disabled providers stay
excluded, exactly as in the curated list.

`--model` prints one table of the nodes serving that model, in the order the
router ranks them — cheapest sats for one warm request first, the basket
`getProviderPriceRankingForModel` prices routing on — one row per node: its
base URL, the prompt price, the completion price, the cache read and cache
write prices, and `✓`/`✗` for enabled/disabled. Prices are sats per million tokens;
a `-` cache cell means the node advertises no cache rate, so cache tokens bill
at the prompt rate. A very long node URL is elided in the middle rather than
widening the table. The per-request fee and max cost are not shown: they size
the deposit, they are not billed.

Disabled nodes are hidden by default, in both tables: routing excludes them, so
their price is not one a request can get. When nodes were hidden the table says
so (`9 disabled nodes hidden — pass --all to show them`), and `--all` lists them
instead, `✗` in the provider table and tagged `[disabled]` in the inventory. A
model served only by disabled nodes still resolves: it prints
`No enabled node serves this model (N disabled; pass --all to show them)` rather
than failing as unknown.

`--paths` shows only the current automatic-policy candidates, in the SDK's
route-major selection / route-scoped failover order. Nodes can recur because
candidates from different nodes interleave by cost. It reads the normal signed
kind-38427 policy cache; `--refresh` refreshes the policy and path caches through
the SDK. Wallet mint eligibility, failure scope and changing cooldowns can skip
candidates; exhausted automatic routes may fall back to plain unpinned routing.
When automatic selection is off, no policy applies, or no eligible route remains,
the command says so explicitly. The provider catalog-price table is separate,
not the automatic-path order.

`--paths --all` opts into the full advertised inventory, including non-policy
routes and disabled nodes. `[pin]` marks a node's best automatic candidate, not
a forced-provider pin. Full inventory is not a predicted request sequence.

```sh
routstrd models                                             # curated routstr21 list
routstrd models --all                                       # every model the providers serve
routstrd models --all --refresh                             # same, after a live refresh
routstrd models -m deepseek-v4.1-flash                       # enabled nodes only
routstrd models -m deepseek-v4.1-flash --all                 # + disabled nodes, marked
routstrd models -m deepseek-v4.1-flash -p
routstrd models -m deepseek-v4.1-flash -p --all              # disabled nodes in both tables
routstrd models -m deepseek-v4.1-flash -p --refresh          # live, ignores the 10 min path cache
```

### `routstrd models auto-model-path [on|off|toggle]`

Show or change `autoModelPath` (SDK automatic model-path selection for
`deepseek-v4.1-flash`, enabled by default). With no argument it prints the
setting currently in effect. When no daemon is running it prints the value from
`config.json` and says so instead of starting one.

| Argument | Description |
|----------|-------------|
| _(none)_ / `status` | Print the current setting |
| `on` / `enable` / `true` | Enable automatic model-path selection |
| `off` / `disable` / `false` | Disable automatic model-path selection |
| `toggle` | Flip the persisted setting |

No restart is needed: the daemon applies the new value to the next routed
request. A hand-edited `config.json` still needs `routstrd restart`, and the
status output points that out when the file and the running daemon disagree.

Works the same against a remote node: the daemon that owns the `config.json` is
the one that persists the change, and it applies it without a restart.

### `routstrd image <prompt...>`

Generate an image with an image model (Kling, Seedream, Recraft, Qwen-Image, …)
through the daemon, and write the bytes to disk. `routstrd image --list` shows
what is available.

Image models are not chat models. They are served by the provider nodes'
`POST /v1/images/generations`, and a chat request to one is answered
`400 Model '<id>' requires the images API`. They are also absent from the
daemon's `/v1/models` list (the curated routstr21 set) even though they route,
so the catalogue here is `GET /models?all=true` — the same provider inventory
`routstrd models --all` prints.

The same response carries the curated `imageCuration` recommendation list
(kind 38423, `d = routstr-image-models`). It ranks the catalogue: `--list`
prints recommended models first, in the curation's order with their group
label, then the rest by price, and a bare prompt calls the first recommended
text-to-image model that is served (cheapest when no curation is available).
It never restricts anything — every image model in the inventory stays
callable with `--model`.

| Option | Default | Description |
|--------|---------|-------------|
| `-m, --model <id>` | first recommended prompt-only model, else cheapest | Image model to call |
| `-n, --count <number>` | 1 | Images to generate (max 10; `n` is sent only above 1) |
| `-s, --size <spec>` | model default | `1024x1024` (pixels) or `1K`/`2K`/`4K` (tier); always sent as `size` |
| `-r, --ratio <ratio>` | model default | Aspect ratio such as `16:9`, sent as `aspect_ratio` |
| `-o, --output <path>` | `rout-image-<timestamp>.png` | File, directory, or `-` for the raw bytes on stdout |
| `--format <format>` | from `--output`, else `png` | `png`, `jpeg`, or `webp`; sent as `output_format` only when given |
| `--client <name-or-key>` | none | Attribute usage to a client (id, name, or `sk-` key) |
| `--provider <url>` | auto | Pin one provider node for this request |
| `--list` | false | List image models with sats per image, then exit |
| `--json` | false | Print a JSON summary (including the body actually sent) instead of text |

The default model is the cheapest `text->image` entry in the catalogue. Edit
models (`text+image->image`) are never the default — a prompt alone cannot drive
them — and chat models that merely emit images (`gpt-5.4-image-2`) are excluded
from `--list` entirely, because the images API is not where they live.

#### What an upstream actually accepts

Size, ratio and format are *requests*, not guarantees, and the reason is worth
knowing before blaming the flag. Provider nodes forward these bodies to their own
upstream, and most of the catalogue is Venice, whose images API is strict: `size`
must be one of `auto`, `256x256`, `512x512`, `1024x1024`, `1536x1024`,
`1024x1536`, `1792x1024`, `1024x1792`; `aspect_ratio` and `resolution` are
rejected outright (`Unrecognized key(s) in object`); `output_format` is accepted.
Kling, which advertises 2K/4K tiers, ignores `size` and renders at its 2K default.
For models the node reaches through OpenRouter (Riverflow, Seedream), a `size`
tier *is* honoured — routstr-core rewrites it into that endpoint's `resolution`.

So the command sends what was asked for and, if the provider answers 400/422 and
the body carried decorations, retries once without them (`aspect_ratio`,
`output_format`, a resolution tier) and says so on stderr:

```
The provider rejected aspect_ratio (Upstream returned HTTP 400); retrying without it.
```

A rejected request is never billed, so the retry costs a round trip rather than
sats — and a prompt-only request is never retried, because nothing was striped
from it. A pixel `size` is not stripped either: the caller named exact
dimensions, and silently returning a different shape would be worse than the
error.

No API key is attached unless `--client` asks for one: the daemon pays the
provider node from its own provider key, and a client key would move the charge
onto that client's balance instead. Use `routstrd balance --api-keys` to see
those balances. The client key travels as `x-api-key`, not as
`Authorization: Bearer` — a remote daemon's NIP-98 signature owns that header,
and a Bearer token written there would be replaced silently, leaving the charge
on the daemon wallet instead of the client you named.

An image the provider returns as a URL is fetched over http(s) only and capped
at 64 MB (read in chunks, so an endless stream is cut off rather than buffered);
loopback and private addresses are allowed, because a provider node you run
yourself answers with its own local URL. Inline `b64_json` images share the same
64 MB ceiling and are refused before decoding.

A prompt of `-` reads stdin, so a long prompt can survive shell quoting:

```sh
routstrd image "$(cat prompt.txt)"
routstrd image - < prompt.txt
routstrd image "a red apple on a white background" -o apple.png
routstrd image "a wide scene" -m kling-v4-text-to-image -s 1536x1024
routstrd image "a simple blue circle" --json | jq -r '.images[0].path'
routstrd image "a small dot" -o - > dot.png   # bytes on stdout, summary on stderr
routstrd image --list
```

Output naming follows the bytes: providers may ignore `output_format` (Recraft
returns WebP for a plain prompt), so the container is sniffed from the magic
number and the extension matches what was actually written. A name that
disagrees with the content is corrected rather than left lying — `-o cat.png`
holding WebP is written as `cat.webp` with a note on stderr, since the caller
typed the old name. A corrected name that already exists is numbered
(`cat-1.webp`) instead of overwriting the unrelated file; an explicit name still
overwrites what it names. Several images get `-1`, `-2`, … before the extension rather
than overwriting one file, a directory target (`-o out/`) receives
`rout-image-<timestamp>-<n>.<ext>`, and a path with no extension gets one.

After writing, the command reports the billed cost by looking the request up in
`/usage` (model plus start time, polled for a couple of seconds because the row
settles after the response body). If the row never arrives it prints the
catalogue price and points at `routstrd usage`. Every request is a real charge
at the node's per-image price — `routstrd image --list` shows it per model,
which is 13–900 sats in the current catalogue — and image generation is slow
enough (a Kling 2K render measured ~50s) that the CLI gives `/v1/images/generations`
the 10-minute request bound instead of the default two minutes.

### `routstrd usage`

Show recent usage logs and total sats cost.

| Option | Default | Description |
|--------|---------|-------------|
| `-n, --limit <number>` | 10 | Number of recent entries (max 1000) |

Shows timestamp, model, provider, sats cost, token counts, and request ID for
each entry.

### `routstrd history`

Show wallet transaction history.

| Option | Default | Description |
|--------|---------|-------------|
| `-n, --limit <number>` | 50 | Number of entries to show |
| `--offset <number>` | 0 | Number of entries to skip |
| `-t, --type <type...>` | all | Filter by transaction type (`send`, `receive`, `mint`, `melt`). Repeatable or comma-separated |
| `-i, --id <id>` | | Show a single transaction by its ID (prints one summary line; add `--verbose` for full details) |
| `-v, --verbose` | false | Show full details including encoded Cashu tokens |
| `--json` | false | Output raw JSON with token objects (no encoding) |

### `routstrd providers`

List and manage providers (subcommand required).

#### `routstrd providers list`

List discovered providers with their enabled/disabled status. Shows the number
to pass to `providers enable|disable|nostr-sync`, the status, and the base URL.

Nostr discovery (kind 38421) announces every node that exists, not every node
that answers, so dead nodes would otherwise sit in this list for months. A node
counts as reachable when its `GET /v1/models` fetch succeeded within the last
two refresh passes (~42 min); unreachable nodes are hidden by default.

Reachable nodes are listed first and unreachable ones last, and the numbers
count straight down the ordered list from `1`. They are positions in that
list, not positions in the discovered set, so a hidden node no longer leaves a
hole in the numbering. `providers list` and `providers list --all` use the same
numbers for the nodes they both show, and `providers reviews` numbers them the
same way. A node that is down but manually enabled keeps its place at the end
of the list, so its number can sit below the ones above it — that is the one
case where a gap still shows, and it marks a node you forced on that is not
answering. A number the daemon cannot resolve (`0`, or past the end) is
reported as ignored instead of acting on a neighbour.

| Option | Description |
|--------|-------------|
| `--refresh` | Force re-fetch all Nostr events and refresh models from every enabled provider |
| `--all` | Also list unreachable nodes (down, or never answered), marked with when they were last seen |

```
Providers (28 reachable of 60 discovered, 2 disabled):

  [ 1] enabled                     https://provider1.example.com
  [ 2] enabled (manual override)   https://provider2.example.com
  [ 3] DISABLED (nostr review)     https://provider3.example.com

  32 unreachable nodes hidden — pass --all to list them.
```

With `--all` every discovered node is listed, reachable ones first, and
unreachable ones say why:

```
  [29] UNREACHABLE (never fetched)     https://provider42.example.com
  [30] UNREACHABLE (last seen 8d ago)  https://provider43.example.com
```

#### `routstrd providers disable <targets...>`

Disable providers by number, by review label, or a mix of both.

Numeric targets are the numbers `providers list` prints. Any non-numeric target
is treated as a kind-38425 Nostr review label: the label is removed from the
daemon's enabled label set, so providers carrying it fall back to their review
verdict.

```sh
routstrd providers disable 1 3 6
routstrd providers disable sandbox
```

#### `routstrd providers enable <targets...>`

Enable providers by number, by review label, or a mix of both.

Numeric targets are the numbers `providers list` prints and record a
per-provider manual override. Any non-numeric target is a kind-38425 Nostr
review label and opts that label
into the daemon's review label policy: every provider whose latest review
carries it is kept enabled — including providers discovered later — until the
label is removed with `providers disable <label>`. Default-enabled labels are
`lgtm`, `lgtm2`, `trusted` and `verified`; experimental labels such as `sandbox`
are disabled until a user opts them in this way.

```sh
routstrd providers enable 1 3 6
routstrd providers enable sandbox
```

Use `routstrd providers reviews` to see the labels attached to each provider.
Labels that match no provider are reported back.

#### `routstrd providers reviews`

Show all known providers with their stored review events and event IDs,
numbered the way `providers list --all` numbers them (reachable first).

### `routstrd cooldowns`

List every provider and model the router is currently skipping because of a
cooldown. Cooldowns are scoped: a provider-wide entry blocks every model on
that provider, a model-scoped entry blocks only that model. Entries lift
automatically once the cooldown window (210s) elapses — nothing needs to be
cleared by hand.

| Option | Default | Description |
|--------|---------|-------------|
| `--json` | false | Print the raw daemon response (timestamps and remaining ms per entry) |
| `--reset` | false | Clear all active cooldowns and failure strikes so every provider is retried now |

```
Cooldowns (210s window)

  2 active across 2 providers:

  PROVIDER  https://api.nonkycai.com/  expires in 3m 20s
  MODEL     https://ai.redsh1ft.com/   deepseek-v4.1-flash  expires in 2m 30s
```

`--reset` posts to `POST /cooldowns/reset`, which clears every active cooldown
as well as the failure strikes (`lastFailed`) and failed-provider set that
would otherwise cool a provider down again on its next failure. It prints the
number of cooldowns cleared and the affected providers; combine with `--json`
for the raw response.

Reads `GET /cooldowns` (and posts to `/cooldowns/reset` for `--reset`) from the
daemon; a daemon built before these endpoints existed must be restarted on a
newer build.

### `routstrd clients`

List and manage API clients (subcommand required).

| Option | Description |
|--------|-------------|
| `--manual-refresh` | Refresh routstr21 models and all client integrations now |
| `--disable-automatic-refresh` | Disable the daemon's scheduled refresh job |
| `--enable-automatic-refresh` | Re-enable the daemon's scheduled refresh job |

The daemon refreshes models and client integrations on a schedule (every 21
minutes by default). Use `--manual-refresh` to do it on demand, and
`--disable-automatic-refresh` to stop the scheduled job — the setting is stored
in the daemon's `config.json` (`autoRefresh.enabled`) and takes effect without a
restart.

```sh
routstrd clients --manual-refresh              # refresh models + integrations now
routstrd clients --disable-automatic-refresh   # no scheduled refresh
routstrd clients --enable-automatic-refresh    # scheduled refresh back on
```

#### `routstrd clients list`

List all registered clients with their ID, name, API key, and creation date.

#### `routstrd clients add`

Add a new client or set up a client integration.

| Option | Description |
|--------|-------------|
| `-n, --name <name>` | Client name (required when not using integration flags) |
| `--opencode` | Set up OpenCode integration |
| `--openclaw` | Set up OpenClaw integration |
| `--pi-agent` | Set up Pi Agent integration |
| `--claude-code` | Set up Claude Code integration |
| `--hermes` | Set up Hermes integration |

```sh
routstrd clients add --opencode --pi-agent --claude-code  # multiple integrations
routstrd clients add -n "My App"                          # generic client
```

Returns the client ID and API key for use with the OpenAI-compatible API.

#### `routstrd clients delete <id>`

Delete a registered client by its ID.

### `routstrd npubs`

Manage registered npubs and their roles/names (subcommand required). Management
commands route through the auth proxy (`--auth-url`) and use NIP-98 auth.

A display name is **required** whenever an npub is created: pass `--name` or the
command prompts for one on a terminal (non-interactive invocations must pass
`--name`). Names cannot be removed afterwards, only replaced, and only npubs
bootstrapped from the daemon's environment (`ROUTSTRD_AUTH_ADMIN_*`) or migrated
from the legacy admin table can appear as `(unnamed)`.

| Command | Description |
|---------|-------------|
| `routstrd npubs whoami` | Print your own npub from the local config; works with no remote node and needs no auth proxy |
| `routstrd npubs list` | List registered npubs with role, display name, monthly cap and current-month spend |
| `routstrd npubs register --name <name> [--bootstrap-token <token>]` | Register yourself as the first admin (bootstrap only); `--name` is required |
| `routstrd npubs add <npub> --name <name> [--role <role>] [--limit-sats <sats>]` | Add an npub (accepts hex or npub1...); defaults to the `user` role |
| `routstrd npubs update <npub> [--role <role>] [--name <name>] [--limit-sats <sats>] [--clear-limit]` | Update role, name and/or monthly spend cap (admin only); a name cannot be cleared |
| `routstrd npubs delete <npub>` | Delete an npub |

First-admin registration on a hardened auth proxy requires its one-time bootstrap
token (printed in the proxy startup log, or configured by the operator). Pass
`--bootstrap-token <token>` or set `ROUTSTRD_AUTH_BOOTSTRAP_TOKEN` in the CLI's
environment; the flag takes precedence. Prefer the environment variable to avoid
putting the token in shell history/process arguments. The CLI does not save or
print it and sends it only with the registration POST, not health probes or other
management requests. Registration does not list npubs first: the proxy denies
listing to an unregistered identity, and POST enforces the bootstrap gate.
After bootstrap, ask an existing admin to use `npubs add` instead. A NIP-98
signature alone does not replace the bootstrap token.

Every other `npubs` subcommand needs a remote node, because the npub list lives
on the auth proxy. Without one they exit 1 and print your own npub so you can
hand it to an admin rather than go looking for the key. A bare `routstrd npubs`
prints the same line above its usage block.

`--limit-sats` sets a **soft** calendar-month spend cap for the npub, enforced
by the auth proxy. `--limit-sats 0` blocks every paid request and
`--clear-limit` restores unlimited access.

`npubs list` reports the cap in one of three states, because the auth proxy
does not always answer with one:

| Reported | Meaning |
|----------|---------|
| `limit: 5000 sats/month (1200 used)` | Cap set; `used` is current-month spend |
| `limit: unlimited` | No cap (`monthlyLimitSats: null`) |
| `limit: unknown (auth proxy does not report spend limits)` | The response omitted the field — most likely an older auth proxy. Not the same as unlimited |

What the cap does and does not guarantee:

- It is a threshold, not a reservation: the request that crosses the cap is
  allowed to finish, and requests already in flight can overshoot it. Treat it
  as a spending guard, not a hard budget. The month follows the proxy server's
  local timezone.
- Once the cap is reached, paid requests fail with HTTP 402
  (`code: "monthly_quota_exceeded"`) plus `X-Routstr-Quota-*` and `Retry-After`
  headers. Management routes keep working, so an admin can still raise the cap.
- **Paid NIP-98 requests from a capped npub are rejected with HTTP 403
  (`code: "capped_npub_requires_api_key"`) even at zero spend**, because the
  proxy cannot attribute that spend. Use an API-key client instead; its spend
  remains subject to the monthly cap. Capping your own npub therefore blocks NIP-98 inference
  made as that npub; `routstrd` management commands still work.
- If the proxy cannot read monthly accounting it fails closed with HTTP 503
  (`code: "quota_accounting_unavailable"`) for capped npubs instead of assuming
  zero spend; unlimited npubs keep working.

Rollout: these flags need an auth proxy that supports monthly limits. Older
proxies may ignore `monthlyLimitSats` or reject limit-only updates. When a
successful response omits the field, the CLI reports `limit: unknown`; when a
requested cap is missing or differs from the response, it warns instead of
pretending the limit was applied. Release the auth proxy before relying on the
flags, and bump the Cloudron image pin accordingly.

`routstrd monitor` shows your own remaining monthly budget in the Overview tab
when the proxy reports a cap for your npub.

### `routstrd remote [url]`

With no URL, print the configured remote daemon. Pass a URL to configure one — a
Nostr identity (nsec/npub) is generated automatically for NIP-98 authentication.

Before saving, the URL is probed for a routstrd-shaped answer. A URL that only
serves a web page — a reverse proxy's dashboard, an SPA that returns
`index.html` for every path, a captive portal — is refused, because such a URL
would otherwise make every later command die with a JSON parse error from deep
inside an unrelated operation. The probe tries `/health`, then `/version` and
`/status`, so an ingress that intercepts `/health` itself (answering `OK` as
text, a common convention) does not make a working daemon look broken.

An HTTP error carrying a JSON body is accepted: that is a routstrd node or its
auth proxy rejecting this particular key, which is normal for a freshly
generated, still unregistered npub.

When no remote node is configured, the command reports your own npub along with
the setup hint, so the identity you would register is visible before there is
anywhere to register it.

| Option | Description |
|--------|-------------|
| `--auth-url <authUrl>` | URL of the auth proxy used by management commands (`npubs`, `clients`, `usage`) |
| `--force` | Skip the probe and save the URL regardless |

```sh
routstrd remote                                  # show current remote
routstrd remote https://your-remote-daemon.com   # configure one
routstrd remote https://behind-a-vpn.internal --force   # skip the probe
```

`--force` skips the probe entirely rather than ignoring its result, so an
unreachable host is saved immediately instead of after the probe timeout.

### `routstrd local`

Switch back to local daemon mode (clears the configured remote daemon URL).

### `routstrd refresh`

Refresh routstr21 models from Nostr and re-run integrations for all registered
clients. Equivalent to `routstrd clients --manual-refresh`.

### `routstrd update`

Update routstrd to the latest version. Standalone-binary installs update
in place; npm/bun installs are updated through the package manager.

`routstrd start` and `routstrd restart` also check for a newer version first and
prompt `Update now? [Y/n]` (yes is the default) before bringing the daemon up.
The check runs only on an interactive terminal, so scripts, CI and PM2 are
unaffected; set `"updateCheck": false` in `config.json` to skip it entirely.

The running daemon also checks for updates on its own, slowly (every 6 hours;
first pass ~30s after startup) and caches the answer in
`~/.routstrd/update-state.json`. `GET /version` exposes that cache, the TUI reads
it for its update banner, and after any other command (e.g. `balance`, `send`,
`receive`) the CLI prints a one-line notice to stderr:

```
A new routstrd version is available (v0.4.14 → v0.5.0). Run 'routstrd update' to update.
```

The notice is read from disk (no network call) and is skipped for commands that
manage updates themselves or own the terminal (`update`, `start`, `restart`,
`stop`, `daemon`, `monitor`, `top`, `service ...`). Set `"updateCheck": false`
in the existing `config.json` to disable automatic checks, startup prompts,
CLI notices, and the TUI banner together. This Boolean defaults to true;
`routstrd update` still works explicitly. Failed lookups preserve the last
successful cache. Notices require a matching running version and expire after
24 hours.

### `routstrd mode`

Interactive prompt to set the client mode:
1. **lazyrefund/apikeys** (default) — Pseudonymous accounts kept with Routstr
   nodes, refunded after 5 mins if unused.
2. **xcashu** (coming soon) — Balances never kept with nodes, all refunded in
   response.

Changing mode restarts the daemon automatically.

### `routstrd monitor` / `routstrd top`

Open an interactive TUI (htop-like) for usage monitoring. `top` is an alias.

Press `W` to cycle the stats time window (`All` → `24h` → `7d` → `30d`). The
window applies to the **Overview**, **History**, **Models**, **Providers**,
**Clients** and **Npubs** tabs. On **Overview** the selector is
drawn inside the tab, directly under the Balance box, and scopes the totals and
the model and client breakdowns. On **History** it chooses the chart's bucket —
hours for `24h` and `7d`, days for `30d`, and ISO weeks for `All` — where spend
and tokens are drawn as grouped bars against left (sats) and right (tokens)
axes. **Recent** keeps its own all-time view and hides the selector.

When the auth proxy reports a monthly spend cap for your own npub, **Overview**
adds a `Monthly Remaining` line to the **System Status** box: remaining sats out
of the cap, or `unknown` when current-month spend cannot be read. It is a
calendar-month figure and ignores the `W` window. The `~` marks the remainder as
approximate — the proxy reports floored current-month spend, so it can overstate
the true budget by under a sat. The line is hidden when your npub is uncapped,
when the proxy does not report caps (an older proxy), and in local mode.

### `routstrd logs`

Show one persistent summary per inference request, read from the daemon's
lifecycle database, including retries, failovers and failures. Each line starts
with the request's start time in UTC, as time of day only — the dated log file
already names the day:

```text
15:57:03  alice - deepseek-v4.1-flash - 400 - 402 - 200 - 11111111-2222-4333-8444-555555555555
```

| Option | Default | Description |
|--------|---------|-------------|
| `-f, --follow` | false | Follow; print an updated summary when a request changes |
| `-v, --verbose` | false | Chronological lifecycle events, attempts and correlated diagnostics |
| `--raw` | false | Legacy flat daemon logs (may contain sensitive diagnostics) |
| `--before <ms>` | | Only requests started before this epoch-millisecond time |
| `--after <ms>` | | Only requests started after this epoch-millisecond time |
| `--outcome <outcome>` | | Filter by lifecycle outcome (`succeeded`, `failed`, `aborted`, ...) |
| `--model-id <id>` | | Filter by requested canonical model |
| `--base-url <url>` | | Filter by provider URL |
| `--client-id <id>` | | Filter by client ID |
| `-c, --coco` | false | Show Cashu wallet-engine (coco) logs instead of daemon logs |
| `-n, --lines <number>` | 7 | Number of requests (or lines with `--raw`); lifecycle queries cap at 1000 |
| `-r, --recent` | false | List recent requests with their model (`--raw` only) |
| `-i, --request-id <id>` | | Only this lifecycle UUID (log lines with `--raw`) |

`-v` interleaves safe diagnostics and never opens the raw request/response sink;
`--raw` is the explicit escape hatch for payload-bearing logs. The lifecycle
view needs the local daemon — it is unavailable when `daemonUrl` points at a
remote host.

Log files are stored at `~/.routstrd/logs/YYYY-MM-DD.log`. Wallet-engine
(Cashu/coco) diagnostics go to a separate `~/.routstrd/coco-logs/YYYY-MM-DD.log`
so they don't pollute the main daemon logs. A plain `logs` tails today's dated
file only, adding yesterday's for the first hour after local midnight; `-r` and
`-i` always search both days, since the request under investigation may have
started before midnight.

### `routstrd service`

Manage routstrd as a system service using PM2, so it survives reboots.

| Command | Description |
|---------|-------------|
| `routstrd service install` | Install and start routstrd under PM2 |
| `routstrd service uninstall` | Stop and remove routstrd from PM2 |
| `routstrd service logs` | View PM2 logs for routstrd |

## Wallet Commands

New wallets trust two mints out of the box: `https://mint.minibits.cash/Bitcoin`
and `https://mint.cubabitcoin.org`. `https://mint.minibits.cash/Bitcoin` is the
default mint, and the default is used when a wallet command does not include
`--mint-url`. An existing wallet keeps whatever default it already has; the
shipped mints are only added as trusted, never as the default. Use
`routstrd wallet mints add <url>` to trust another mint. Receiving a Cashu
token automatically trusts its HTTPS mint unless the URL contains credentials,
a local hostname or a private or reserved IP address, or the hostname resolves
to a private or reserved address. The DNS check is best-effort (no pinning) and
redirects are not inspected. A failed mint fetch leaves the token retryable; a
mint that answers with an HTTP error or invalid data is refused instead. If
receive preparation fails, the wallet rolls back new trust.

### `routstrd send <target>` / `routstrd receive <value>`

Shortcuts for the common wallet operations:

| Command | Behaviour |
|---------|-----------|
| `routstrd send 2100` | Numeric target → create a Cashu token for that many sats |
| `routstrd send 2100 --offline` | Create a token from the closest available proof set, without a swap |
| `routstrd send 2100 --offline --overpay-cap 3` | As above, but fall back to an online send when the token would exceed 3× the amount |
| `routstrd send lnbc1...` | Non-numeric target → pay that Lightning invoice |
| `routstrd receive 2100` | Numeric value → create a Lightning invoice for that many sats and wait for payment |
| `routstrd receive cashuB...` | Non-numeric value → receive that Cashu token |

Both accept `--mint-url <url>`. `--offline` applies only to numeric Cashu sends.

### `routstrd wallet status`

Check wallet status.

### `routstrd wallet doctor`

Diagnose conflicting wallets — the current routstrd wallet versus a legacy
`cocod` wallet.

### `routstrd wallet unlock <passphrase>`

Unlock the wallet with a passphrase.

### `routstrd wallet balance`

Get wallet balance.

### `routstrd wallet cleanup`

Clear stuck pending/in-flight wallet operations.

| Option | Default | Description |
|--------|---------|-------------|
| `--mint-url <url>` | all mints | Only clean up operations for this mint URL |
| `--min-age <hours>` | 168 | Minimum age for reclaiming sends and cancelling melts (expired mint quotes are always failed) |
| `--dry-run` | false | Report what would be cleaned without applying changes |
| `-y, --yes` | false | Skip confirmation prompt |

### `routstrd wallet receive cashu <token>`

Receive funds via a Cashu token. Eligible mints are trusted automatically.

### `routstrd wallet receive bolt11 <amount>`

Create a Lightning invoice to receive funds. Displays a QR code.

| Option | Description |
|--------|-------------|
| `--mint-url <url>` | Mint URL to use |

### `routstrd wallet send cashu <amount>`

Create a Cashu token to send.

| Option | Description |
|--------|-------------|
| `--mint-url <url>` | Mint URL to use |
| `--offline` | Use the closest available proof set with total ≥ amount, without a swap or automatic mint proof-state checks |
| `--overpay-cap [factor]` | With `--offline`, allow a token worth at most `factor` × amount (bare flag = 3); exceeding it falls back to an online send |

Offline sends may overpay because the selected proofs leave the wallet whole.
The response includes `operationId`, `requestedAmount`, `actualAmount`, and
`overpayment`, plus `mode`: `offline` for a no-swap send, or `online` when
`--overpay-cap` forced a normal swap instead. Once the recipient has claimed a
`mode: "offline"` token, finalize it locally:

```sh
routstrd wallet send mark-spent <operation-id>
```

This command does not ask the mint whether the proofs are spent; it is the
operator's explicit assertion that the token was claimed. Online fallbacks and
normal online sends
keep their automatic proof-state finalization.

### `routstrd wallet send bolt11 <invoice>`

Pay a Lightning invoice.

| Option | Description |
|--------|-------------|
| `--mint-url <url>` | Mint URL to use |

### `routstrd wallet mints list`

List configured wallet mints. Includes the mints trusted by default (`https://mint.minibits.cash/Bitcoin`, `https://mint.cubabitcoin.org`) plus any added manually.

### `routstrd wallet mints add <url>`

Add a new mint by URL.

### `routstrd wallet mints set-default <url>`

Set the persistent default mint. If necessary, the mint is added as trusted first.

### `routstrd wallet mints info <url>`

Get info about a specific mint.

### `routstrd wallet npc`

NPC (npubx.cash) Lightning address operations.

| Command | Description |
|---------|-------------|
| `routstrd wallet npc address` | Show this wallet's NPC Lightning address |
| `routstrd wallet npc username <name> [--confirm]` | Claim an NPC username; `--confirm` pays the claim fee |
| `routstrd wallet npc sync` | Manually sync paid NPC quotes into the wallet |

## NWC (Nostr Wallet Connect)

Connect an external Lightning wallet and let it fund the Cashu wallet.

| Command | Description |
|---------|-------------|
| `routstrd nwc connect [connection-string]` | Connect via `nostr+walletconnect://...` (prompts if omitted) |
| `routstrd nwc disconnect` | Disconnect from the NWC wallet |
| `routstrd nwc status` | Show connection status and wallet info |
| `routstrd nwc fund <amount>` | Manually fund the Cashu wallet from the connected NWC wallet |

### `routstrd nwc auto-refill on`

Enable automatic wallet refill from NWC.

| Option | Default | Description |
|--------|---------|-------------|
| `--threshold <sats>` | 500 | Refill when the Cashu balance drops below this |
| `--amount <sats>` | 1000 | Refill this many sats at a time |
| `--cooldown <seconds>` | 300 | Minimum time between refills |

### `routstrd nwc auto-refill off`

Disable auto-refill.

## Daemon API

The daemon exposes an OpenAI-compatible HTTP API at `http://localhost:8008`:

### `GET /health`

Health check endpoint.

### `GET /version`

Version of the running daemon plus the cached result of its last background
update check:

```json
{
  "output": {
    "version": "0.4.14",
    "current": "0.4.14",
    "latest": "0.5.0",
    "hasUpdate": true,
    "checkedAt": "2026-01-02T03:04:05.000Z"
  }
}
```

Read-only and cheap — the daemon refreshes the cache on its own schedule, so
clients read the cache. For older daemons without this endpoint, the TUI
fallback checks npm/GitHub at most every 210 minutes (cached endpoint reads
remain every 5 minutes).

### `GET /v1/models`

List available models (OpenAI-compatible).

### `GET /models`

The model catalog, as rendered by `routstrd models`. Returns
`{ output: { models, catalog } }`.

`?all=true` (the CLI's `--all`) returns every model the enabled providers
advertise instead of only the curated routstr21 ids.
The `catalog` field identifies the returned list (`routstr21` or `available`).
Both catalogs use the same cached, most-complete-metadata aggregation (cheapest
among equally described nodes), so a model present in both is described
identically in each. `?refresh=true` forces a
live refresh first and combines with `all`.

### `GET /models/:id/providers`

The nodes serving one model, as rendered by `routstrd models -m <id>`: one
entry per node with its per-token pricing (prompt, completion, request,
`max_cost`, and the cache read/write rates plus whether the node advertised
them), ordered cheapest sats for one warm request first.

`?includeDisabled=true` (the CLI's `--all`) also reports the nodes routing
currently excludes, with `disabled: true`; without it they are omitted and
counted in `hiddenProviders`. A model whose only nodes are disabled returns
200 with `providers: []` and the count populated — it exists, it is just not
routable — so `404` means no node serves the model at all.

### `GET /models/:id/paths`

The default HTTP response remains the advertised inventory for compatibility.
`?view=candidates` opts into the CLI's default automatic-candidate response:
`candidates` is a flat ordered array of `{baseUrl, route}` and `candidateStatus`
is `ranked`, `off`, `no-policy`, or `no-eligible-routes`; `nodes` is empty. Supplied unsupported `view` values (including empty) return 400;
omit `view` for legacy inventory.
`?refresh=true&view=candidates` refreshes signed policy and path caches. No
request-specific wallet or explicit-header overrides are represented.


The legacy model-path inventory of one model, as rendered by
`routstrd models -m <id> --paths --all`: per node, advertised upstream routes
(model-path selectors) with per-route pricing. Automatic candidate nodes lead
in SDK order; remaining rows are inventory, not a routing prediction. `?refresh=true` drops the SDK's cached path payloads first,
so the inventory is live. `?includeDisabled=true` (the CLI's `--all`) also
lists the nodes routing currently excludes, flagged `disabled: true` and
ranked like any other node; by default they are skipped without being probed.
Returns 404 when no node serves the model; nodes the inventory could not cover
are reported in `skipped`.

### `POST /v1/chat/completions`

Route a chat completion request.

```json
{
  "model": "model-id",
  "messages": [{ "role": "user", "content": "Hello" }],
  "stream": false
}
```

The incoming request path is forwarded to the provider, so the Anthropic
Messages API (`POST /v1/messages`) and the OpenAI Responses API
(`POST /v1/responses`) are proxied in their own formats as well.

### `GET`/`POST /settings/auto-model-path`

Persist the SDK automatic model-path setting (`autoModelPath`, enabled by
default).

```json
{ "enabled": true }
```

`enabled` must be a boolean (`400` otherwise). The write is persisted and applied
to routing immediately, so no restart is required. Both verbs return the live
value (`autoModelPath`) and the value on disk (`configured`); a mismatch means
`config.json` was edited by hand and needs a restart.

#### Provider pinning

A provider can be pinned with any of:

- request header `x-routstr-provider: <provider-url>`
- query parameter `?provider=<provider-url>` (takes precedence over the header)
- config `provider` / `routstrd start --provider <provider-url>`

All three are **strict pins**: the request is routed only to that provider. If
it answers with an error (including a 400/422 upstream rejection), the request
is **not** failed over to another node — the error is returned to the client.
Retries against the same provider (top-up, mint fallback) still happen. Without
a pin, the router falls over to the next-cheapest eligible provider as usual.

## Configuration

Config file: `~/.routstrd/config.json`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `port` | number | 8008 | Daemon HTTP port |
| `host` | string | `"127.0.0.1"` | Bind address |
| `provider` | string\|null | null | Pinned provider URL; all requests go only to this node (no cross-provider failover) |
| `mode` | string | `"apikeys"` | Client mode (`apikeys` or `xcashu`) |
| `autoModelPath` | boolean | true | SDK automatic model-path selection for `deepseek-v4.1-flash`; toggled with `routstrd models auto-model-path`, applied to the next routed request |
| `maxTokens` | number | 64000 | Completion budget applied when a client sets no output-token limit |
| `daemonUrl` | string | — | Remote daemon URL (set by `routstrd remote`) |
| `authUrl` | string | — | Auth proxy URL for management commands |
| `nsec` | string | — | Nostr secret key for NIP-98 auth |
| `relays` | string[] | — | Nostr relays to use for discovery |
| `routstrPubkey` | string | — | Override the Routstr announcement pubkey |
| `routstrModelsPubkey` | string | — | Override the routstr21 models pubkey |
| `routstrImageModelsPubkey` | string | — | Override the curated image-model list pubkey (kind 38423, `routstr-image-models`) |
| `nwc` | object | — | NWC settings (`mode`, `connectionString`, `autoRefill`) |
| `autoRefresh` | object | `{ enabled: true }` | Scheduled refresh job settings (`enabled`, `intervalMs`) |
| `requestResponseLogging` | object | — | Request/response log sink settings |

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ROUTSTRD_DIR` | `~/.routstrd` | Config directory |
| `ROUTSTRD_SOCKET` | `~/.routstrd/routstrd.sock` | IPC socket path |
| `ROUTSTRD_PID` | `~/.routstrd/routstrd.pid` | PID file path |
| `ROUTSTRD_WALLET_DIR` | `~/.routstrd/wallet` | In-process Cashu wallet data directory |
| `ROUTSTRD_WALLET_PID` | `<wallet>/wallet.pid` | In-process wallet lock path |
| `COCOD_DIR` | `~/.cocod` | Legacy external cocod compatibility directory |

## Remote Mode

When `daemonUrl` is configured, commands connect to a remote daemon instead of a
local one:
- Client names are suffixed with the last 7 chars of your npub
- All requests are automatically NIP-98 signed using your local nsec
- Local-only commands (`onboard`, `start`, `restart`, `mode`, `logs`, `service`)
  are disabled

Run `routstrd local` to switch back.

## Pi Integration

When `routstrd onboard` runs, it automatically configures a `routstr` provider in
`pi`'s `models.json` with an OpenAI-compatible base URL and API key. This allows
pi (the AI coding agent) to use Routstr providers seamlessly.

## File Locations

| Path | Description |
|------|-------------|
| `~/.routstrd/config.json` | Configuration |
| `~/.routstrd/routstr.db` | SQLite database |
| `~/.routstrd/routstrd.sock` | IPC socket |
| `~/.routstrd/routstrd.pid` | PID file |
| `~/.routstrd/wallet/` | In-process Cashu wallet data (`config.json`, `coco.db`, `wallet.pid`) |
| `~/.routstrd/logs/YYYY-MM-DD.log` | Daily daemon log files |
| `~/.routstrd/coco-logs/YYYY-MM-DD.log` | Daily Cashu wallet-engine (coco) log files |

## Development

```sh
bun install
bun run lint     # tsc --noEmit
bun test
bun run build    # bundles dist/index.js and dist/daemon/index.js
```

End-to-end smoke test against a running daemon (needs a funded client API key):

```sh
ROUTSTRD_API_KEY=<api-key> bun run smoke <model-id> [model-id ...]
```
