<p align="center">
  <img src="./icon.svg" width="96" height="96" alt="dsh-input-polish logo" />
</p>

<h1 align="center">dsh-input-polish</h1>

<p align="center"><em>One button beside the dsh chat input: rewrite the draft into a clearer request, using the current working directory and recent conversation.</em></p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-4c1?style=flat-square" alt="MIT" />
  <img src="https://img.shields.io/badge/node-%3E%3D24.22.3-4c1?style=flat-square&logo=nodedotjs&logoColor=white" alt="node" />
  <img src="https://img.shields.io/badge/dsh-%5E0.4.0--rc.1-658EFF?style=flat-square" alt="dsh" />
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white" alt="powered by dsh" /></a>
</p>

<p align="center">
  <img src="https://skillicons.dev/icons?i=typescript,react,nodejs" alt="tech stack" />
</p>

<p align="center">
  <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-简体中文-658EFF?style=flat-square" alt="简体中文" /></a>
</p>

**A [dsh](https://github.com/deepseek-ai/deepseek-harness) web plugin: one "Polish" button right beside the chat input.** It hands your draft, a summary of the session's active working directory (top level plus key-file snippets) and a bounded window of the session's real recent turns to the model selected for that conversation (falling back to the default model; an optional plugin-level model and reasoning-effort override is available in the plugin settings card) and replaces the draft with the polished rewrite. This package is a slim fork of [`@jayyuen66/dsh-dir-prep-organize`](https://github.com/JayYuen666/dsh-dir-prep-organize) v0.1.20 (MIT), trimmed down to the single one-click draft polish flow.

## What it does

- Adds **exactly one control** to the right of the web chat input: a single "Polish" button (slot `conversation.input.right`, registration id `dsh-input-polish`, order `99`). There is no dropdown and no split caret.
  - Idle it reads "Polish"; while a request is in flight it shows "Polishing"; on failure it flashes "Failed" for 4 seconds with the reason in its tooltip.
  - The button is disabled while a request is in flight, while the input box is submitting (`phase !== "plain"`), or when the host does not provide `setDraft` write-back. The tooltip explains the disabled state.
- Adds the empty-input placeholder hint (`conversation.input.placeholder`), which points at the ✦ one-click polish in the current interface language.
- **Polish** sends one request-only user message to the conversation's model: the directory summary (file names, sizes, and key text-file snippets; capped at 64 KiB), the bounded recent **real** user/assistant turns, a fixed host draft heading, and finally your raw draft at the end of the message. It then replaces the draft with the rewrite. `context` and `model` are called first as readiness prechecks; `organize` performs the model call.
- The result is written back only while the session, the input action face, `draftRev` and the input phase stay unchanged. A failure or a stale request **never** touches the draft.
- See [docs/DETAIL.md](./docs/DETAIL.md) for the architecture and trust boundaries.

## Install

This fork is distributed only through [GitHub Releases](https://github.com/CodingRookie98/dsh-input-polish/releases), not npm.

- **Recommended**: download `dsh-input-polish-0.2.2.tgz` from Releases, extract it to a local directory, then install:

  ```sh
  dsh plugin --profile web add file:<extracted-directory>
  ```

- **Alternative**: clone this repository, build it, and install from the local path:

  ```sh
  pnpm install
  pnpm run check
  dsh plugin --profile web add file:<path-to-this-repo>
  ```

Remove it with `dsh plugin --profile web remove dsh-input-polish`.

- The bundle patch inserts `- id: dsh-plugin-shared` (`@jayyuen66/dsh-plugin-shared`) and `- id: dsh-input-polish` (`dsh-input-polish`). **Keep `dsh-plugin-shared` enabled**: disabling it removes the shared client component supply and the next page load fails with `missed the module table`.
- **Requires Node.js `>=24.22.3`.** `engines.node` is this package's uniform floor; the host's own range still decides whether the host starts.
- **Requires host `dsh` on the `0.4.0-rc.1` line or later.** The host reads `engines.dsh` (`^0.4.0-rc.1`) and decides alone, prereleases included; a refused host needs the explicit risk grant `dsh plugin --profile <p> allow-version <pkg>@<ver> --dsh-version <exact> --accept-risk`. The support window rolls with host releases.
- **What ships**: `host.js`, `client.js`, `cordis.patch.yml`, `locale/`, `docs/`, `icon.svg`, `README.zh-CN.md`, `CHANGELOG.md` and `THIRD_PARTY_NOTICES.md` (plus `package.json`, `README.md` and `LICENSE`, which npm always attaches). Only the polish runtime and docs are published.
- **Fork provenance**: based on upstream `@jayyuen66/dsh-dir-prep-organize` v0.1.20, commit `029213d13deb273210481bb7ae60ccb7bba65682` (MIT, author JayYuen). `LICENSE` keeps the upstream MIT notice; see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

### Shared version pin

The package depends on [`@jayyuen66/dsh-plugin-shared`](https://github.com/JayYuen666/dsh-plugin-shared) — a third-party MIT shared library by JayYuen (the upstream author), not a DeepSeek official package — declared through the workspace catalog as exactly `0.3.9` and resolved to `0.3.9` in the lockfile. It imports `./client` and `./tool` at runtime. If your profile pins shared lower with `overrides`, the host can fail to boot with `N entries did not activate` or `does not provide an export named ...`; do not pin the resolved copy lower. Upgrading shared requires an explicit catalog/lockfile change, then `pnpm run check` and a real-page re-check of polish and the model card. The plan for removing the runtime dependency while keeping shared as a dev/build-only dependency, including trigger timing and the implementation checklist, is in [docs/DETAIL.md](docs/DETAIL.md#shared-dependency-boundary-and-runtime-decoupling-plan).

Bundle order matters too: this package's patch inserts the `dsh-plugin-shared` row and declares the dependency, so that row loads the copy this bundle imports. When several bundles insert a row for the same package, the bundle listed first in `dsh.profile.bundles` decides which copy loads; a row with the same package name in the profile's own `cordis.patch.yml` loads the profile's copy. Keep whichever copy that row resolves at exactly the pinned `0.3.9`.

## Verify it is live

1. **One control appears** to the right of the chat input, with no dropdown or caret. If it does not, the bundle layer is not mounted: check `dsh --profile web --dump-config` for the `dsh-input-polish` layer. `--dump-config` is **not read-only** — it rewrites that profile's root assembly file — and unmatched patch targets appear only on stderr, so read stdout and stderr separately.
2. **The placeholder hint appears** on an empty input box.
3. **Polish works**: type a draft and press "Polish". On success the draft is replaced; on failure it is untouched, the button shows the error state for 4 seconds, and its tooltip carries the reason.
4. **The optional model override card is available** on the plugin detail page under Plugins: choose "Follow current session model" or a configured model and reasoning effort, then Save. Without that slot the card is absent and polish still works with its defaults; the same override can be set in `settings.yaml` or the plugin row's `config:` block (see **Settings** below).

## What it does not provide

- **No model tools.** The host half injects `settings` and never touches the tool registry. There is no `organize_text` tool.
- **No plugin HTTP routes of its own.** The data plane is the official Typert Remote namespace `inputPolish` with three methods (`context`, `model`, `organize`), reached through the host `/api` gateway. Authentication, Host/DNS-rebinding/Origin checks, the signed browser-session cookie and body limits are all the gateway's; this package keeps no CSRF token and no route table.
- **No CLI subcommand.**
- **No separate usage dashboard or settings-card section.** Observation data stays in host-process memory (a bounded ring, provider/model counters and one numeric structured log line per real call); the only surface is an info icon beside the Polish button that shows a summary on hover and expands the full observation of the last successful call on click (thinking first token, answer first token, total time and input tokens). No Remote method, session event or persistent storage was added. See [Usage and latency observation](#usage-and-latency-observation).
- **No features beyond polish and its model card.** No other controls, menus, settings pages or Remote methods are registered; the model card appears only in the bundle configuration slot.
- **No runtime plugin-manager import.** The settings card is a contribution to the `plugins.bundle.config` slot; if the plugin manager (or that slot) is not mounted, the card is simply absent and polish keeps working with inherited settings.
- **Its stylesheet is managed by the host renderer.** The build registers it through `ModuleLoader` metadata, so the client entry does not append a `<style>` element to `document.head`.
- **It reads no environment variable** and makes no outbound request of its own.

What it *does* consume: the host `settings` service (hard-injected, so the entry does not activate without it), the host `llm.stream`, `agentDefaultModel`, and the sessions / working-directory / agents / filesystem services, plus `configForms`, `slots`, `locale`, the optional `plugins.bundle.config` slot and reflective `remote.models.catalog()` reads on the client.

## The polish call

| Aspect | Fact |
|---|---|
| Transport | Host `llm.stream`: one **request-only** user text message (no `id`, no `source`) plus a `system` rule block. Every real polish call attaches `purpose: "input-polish"` and **never** passes a real `sessionId`; the host-side session id is used only to look up cwd, model and recent turns |
| Prompt layout | `system` carries only the fixed rules and the session cwd and stays byte-for-byte unchanged. The single user message is ordered: directory-summary `<data>` fence (if non-empty) → recent-turns `<data>` fence (if non-empty) → fixed host draft heading (only when at least one fence is present) → raw draft through the end of the message. Untrusted summary and turn text is fenced with embedded fence markers neutralized; the draft is not trimmed, escaped or fenced |
| Call attribution | `purpose: "input-polish"` is a typed auxiliary-call marker only, not a cache key; it adds no runtime branching or retry. Prefix byte stability is a structural condition, not a promise of provider cache hits, savings or quality gains |
| Model | `organize` resolves the model in this order: a complete plugin override (`organizeProvider` + `organizeModel`) → the live agent's current selection (`agent.model.current()`, falling back to `agent.options` on older hosts) → `agentDefaultModel.currentSelection()`. A non-empty `organizeReasoningEffort` overrides the effort; a dedicated model with an empty effort uses the model's default effort rather than inheriting the session's. A half-configured provider/model pair fails with a clear error instead of silently falling back. The `model` Remote reports a complete configured override, otherwise the default selection with any effort-only override applied, and is used by the client as a readiness check |
| Draft guard | The rewrite is written back only if the session id, input action face, `draftRev` and input phase (`plain`) are unchanged. Otherwise the button reports "The input box changed; the polished text was not applied" and leaves the draft alone |
| Finish reason | Anything other than `stop` — including a missing finish chunk — **fails** and never writes back |
| Timeout | `organizeTimeoutMs` (default 120000 ms, volatile) is the host LLM deadline. The client waits that value + 5000 ms for `organize`, clamped to `[1, 2^31-1]` ms; `context` and `model` prechecks each have a fixed 125000 ms client wait |
| Snippet caps | `maxSnippetBytes` (262144 = 256 KiB) per key file, a 2 MiB total snippet budget, and `readConcurrency` (8, clamped to `[1, 64]`) for reads. A file over the per-file cap or past the total budget is skipped whole and counted in `tooLarge` |
| Directory summary cap | Fixed `65536` UTF-8 bytes (64 KiB), shared by client and host and not configurable. The client keeps whole leading lines and appends a fixed trailing note when the cap would be exceeded (taking a UTF-8-safe prefix if a single line alone exceeds the cap; unchanged byte-for-byte under the cap); the host re-applies the same idempotent cap before prompt assembly. Existing snippet caps and the directory `truncated` hint remain. Tail files in large directories may not fit |
| Recent-turn budget | Defaults `maxRecentTurns=8` (high-water count Hm), `maxRecentTurnsBytes=32768` (32 KiB high-water hard cap H for the whole rendered block, including fixed labels), and `maxRecentTurnBytes=8192` (8 KiB cap C per normalized record). Low-water targets 16 KiB / 4 turns apply only after crossing high-water and only while enough unprotected records can be removed; protected anchors (newest real record, newest user, last assistant) are kept first, so a window left with only anchors may stay above 16 KiB but never above 32 KiB. If the anchor span itself exceeds H, a hard-cap fallback drops unprotected records between anchors (possibly leaving only the latest record and last assistant) and still returns ≤ H. Fixed omission and clipping labels count toward H and C; only recent turns are bounded—the draft is never trimmed. Setting any of these three fields to `0` disables the recent-turn block |
| Bounds, not unlimited payloads | The draft and the model's rewrite are never truncated. The directory summary is capped at 64 KiB and recent turns are bounded by the budget above; snippets stay whole-or-skip. Other prompt growth can still exceed a model's context window, in which case the model error remains the feedback; payloads above the gateway body cap are rejected by the gateway |

Every real polish call attaches `purpose: "input-polish"` and never a real `sessionId`; the purpose only attributes the auxiliary call and is not a cache key. The stable prompt layout improves the structural conditions for provider prefix caching, but no cache hit, cost saving or quality gain is guaranteed—real-route behavior remains unverified.

## Usage and latency observation

Observation data establishes a baseline and echoes the latest result in the UI; no settings-card section, Remote method, session event, token-meter/session projection or persistent storage is added, and in-memory state clears on reload or restart.

- **First-delta timing.** `drainStreamResult` starts its timer when draining begins (immediately after `llm.stream` is called) and stops at the first non-empty delta: `firstReasoningDeltaMs` for the first `reasoning-delta`, `firstTextDeltaMs` for the first answer `text-delta`. Empty-string deltas do not count; a missing delta leaves the field absent rather than `0`. Both are host-local milliseconds, like `durationMs` (which runs from observation start to settlement).
- **Response and UI readout.** A successful `organize` response conditionally adds `observation`: this call's settled `PolishUsageRecord` (same shape as the log; numeric/enum fields only, no drafted text or session id; absent when no observer supplies a record or on an older host). The client reads only `durationMs`, `firstTextDeltaMs`, `firstReasoningDeltaMs` and `promptTokens` and shows an info icon beside the Polish button (`details` / `summary`): `title` carries the full "Last polish: …" sentence for hover preview and `aria-label` names the control; clicking expands a panel headed "Last polish process" with each complete fragment (thinking first token / answer first token / total / input tokens) plus a wording note. The icon is collapsed by default and takes no horizontal room from the model selector. A new click clears the previous observation before the request starts; failures show none.
- **What is kept.** A bounded FIFO ring of the last **50** settled records, cumulative counters grouped by provider/model (actual calls, successful calls, `coveredCalls`, `ΣcacheReadTokens`, `ΣpromptTokens`, unavailable-reason and outcome counts), and one single-line structured JSON log per actual call with the fixed prefix `[dsh-input-polish] polish-usage`. The log contains only numeric/enum fields—never the draft, recent turns, directory summary, model output, error text, credentials or the session id.
- **Strict metric.** Each actual call settles exactly once in `finally` from the last `usage` snapshot before `finish` (replaced, never summed). `promptTokens` is derived only from an exact source (`totalTokens - outputTokens`, or explicit input/cache-read/cache-write buckets when the total is absent); `cacheReadTokens` must be explicitly present. Missing values stay `undefined` and are never filled with `0`: a missing read count is `missing_cache_read`, and an unavailable metric carries its reason (`no_usage`, `invalid_usage`, `missing_cache_read`, `denominator_unavailable`, `inconsistent_total`, `zero_prompt`) rather than a number.
- **Aggregation and coverage.** Only `outcome=ok` calls with an available metric are aggregated, as token-weighted `ΣcacheReadTokens / ΣpromptTokens` (not an average of percentages), with `coveredCalls`, `successfulCalls`, unavailable-reason and outcome counts disclosed by provider/model. Coverage is not a stored field; it is derived as `coveredCalls / successfulCalls`, and below 100% it describes only usable samples. Even an available ratio is the provider/adapter-reported cache-read share of prompt tokens—not a true KV-cache hit rate, saved money or net benefit. Current adapters such as pi-ai may drop zero cache fields, so usable samples suffer positive selection bias; unavailable samples are not counted as zero. Real-route cache hits, savings and quality impact are not verified.

## Settings

The plugin still registers the host page policy `configure({ auto: false })` so no auto-generated form page is shown. It contributes a small custom **model card** on the plugin detail page through the `plugins.bundle.config` slot (key `dsh-input-polish`). The card lists configured models from `remote.models.catalog()`, offers a reasoning-effort selector (the selected model's efforts, or the union of catalog efforts while inheriting), and saves the three override fields in one revision-fenced `mutate`. The model list is optional: if it cannot be loaded, the card shows a retry state and still lets you return to "Follow current session model"; if only some providers fail it keeps the available models and shows a partial-failure notice. Unsaved user edits survive external snapshot updates: edited fields stay in the draft, while untouched fields follow the new baseline. The card edits only the three override fields; the three recent-turn budget fields are non-volatile deployment values outside the card. Configuration lives in the card (for the three overrides), `settings.yaml`, or the plugin row's `config:` block. The settings namespace and entry id are both `dsh-input-polish`.

| Field | Default | Volatile | Notes |
|---|---|---|---|
| `organizeTimeoutMs` | `120000` ms | Yes | Host LLM deadline, read per request and clamped to `[1, 2^31-1]` ms; the client reads the live snapshot to derive its fetch timeout. Not editable in the card; set it in `settings.yaml` or the row config |
| `maxSnippetBytes` | `262144` (256 KiB) | No | Per-key-file snippet cap; `0` skips every snippet |
| `readConcurrency` | `8` | No | Bounded read concurrency, clamped to `[1, 64]` |
| `maxRecentTurns` | `8` | No | High-water recent-turn count Hm (protected anchors included). Not editable in the card. Setting any recent-turn budget field to `0` disables the recent-turn block; positive values are clamped to at least `2` |
| `maxRecentTurnsBytes` | `32768` (32 KiB) | No | High-water hard cap H for the rendered recent-turn block in UTF-8 bytes, including role prefixes, newlines and fixed omission/clipping labels; not tokens. Not in the card; `0` disables the block; positive values are clamped so two maximal records plus fixed labels fit |
| `maxRecentTurnBytes` | `8192` (8 KiB) | No | Hard cap C per normalized record (role prefix + text + inline fixed clipping label); over-cap records keep a deterministic UTF-8-safe head and tail around the clipping label. Not in the card; `0` disables the block; positive values are clamped to at least the room needed for the role prefix and clipping label |
| `organizeProvider` | `""` | Yes | Optional plugin-level provider override; must be paired with `organizeModel` |
| `organizeModel` | `""` | Yes | Optional plugin-level model override; empty means follow the current session model |
| `organizeReasoningEffort` | `""` | Yes | Optional effort override; empty means no override. With a dedicated model this uses the model's default effort; without one it overrides the effort on the inherited model |

Low-water targets are derived from the high-water values (`L = floor(H / 2)`, `Lm = max(2, floor(Hm / 2))`, i.e. 16 KiB / 4 turns at defaults), never configured, and are targets after crossing high-water rather than guarantees. The directory-summary cap is a shared constant, not a setting.

## Known boundaries

- **Bounded by design.** The draft and the rewrite are never truncated, but the prompt is no longer unlimited: the directory summary keeps whole leading lines up to a fixed 64 KiB (65,536 UTF-8 bytes) plus a fixed trailing note, and recent turns follow the hysteresis budget above. A hard-cap fallback may drop unprotected records between protected anchors; when only anchors remain, the recent block can exceed the 16 KiB low-water target but stays ≤ 32 KiB. Setting any recent-turn budget field to `0` disables that block. Snippets remain whole-or-skip: a file over the per-file cap or past the 2 MiB total budget is counted in `tooLarge` and left out. Set `maxSnippetBytes` deliberately: `0` skips all snippets and counts them. The 64 KiB directory cap is a separate, fixed, independently revertible tradeoff: files near the end of a large directory may not appear in the summary.
- **Only key text files get snippets.** Snippets cover code/document/config extensions (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.rs`, `.go`, `.java`, `.rb`, `.json`, `.toml`, `.md`, `.sql`, `.graphql`, `.proto`, `.css`, `.scss`, `.less`). Credential-like file names (`credentials`, `secret`, `token`, `key`, `auth`, `password`, `passwd`, `account`, `.pem`, `.p12`, `.pfx`, `id_rsa`, `.env`, etc.) never get a snippet. Other files appear by name and size only.
- **Symlinks must stay inside the session cwd.** Key-file reads re-check `fs.contains(cwd, target)`; files whose real target escapes the working directory are skipped and counted in `escaped` (never read). Unreadable files are counted in `unreadable`.
- **The write-back is whole-draft only.** Polish replaces the draft with `setDraft`; there is no caret insertion, no partial edit, and no fallback when a request goes stale. User edits, a session switch, an input facade change or entering the submitting phase during the request invalidate the result.
- **The polish path is best-effort about the model's answer.** A non-`stop` finish reason fails the call; a model that returns prose instead of a rewrite replaces your draft with that prose, unless the draft or input phase changed meanwhile and the write-back is refused.
- **Trust order.** The system prompt carries only the fixed rules and the single-line session cwd and is byte-for-byte unchanged by summary, history or draft content. Inside the single user message, untrusted data comes first in `<data>` fences—directory summary, then recent turns—with embedded fence markers neutralized. Next comes a fixed host-generated draft heading, then your raw draft (untrimmed, unescaped) through the end of the message. Recent turns include only real `user`/`model` sourced text, never framework-injected messages.
- **Call purpose and usage are diagnostic.** Every call carries `purpose: "input-polish"` and never a real `sessionId`; the purpose only attributes the auxiliary call and is not a cache key. Usage ring and counters live only in host memory and clear on restart; the numeric log line is the only durable external trace, and the readout inside the icon panel is only the latest result. Observed ratios are provider-reported cache-read shares with disclosed coverage, not a guaranteed hit rate or savings.

## FAQ

| Symptom | What happens |
|---|---|
| Nothing changed after pressing "Polish" | Failures never touch the draft; the button shows "Failed" for 4 seconds with the reason in its tooltip. Usual causes: no active working directory (`sessionId` missing or unknown and neither a live working directory nor `header.cwd`), no model selection, an empty draft, a finish reason other than `stop`, the `organizeTimeoutMs` deadline, or the draft/selection changing while the request was in flight (the result is discarded) |
| The button is disabled | The input box is submitting (`phase !== "plain"`), the host gave no `setDraft` write-back face, or a request is already in flight. The tooltip names the reason |
| An info icon appears beside the button and shows numbers on hover or click | This is the host-side observation of the last successful polish: hover shows the summary and clicking the info icon expands the "Last polish process" panel (thinking first token, answer first token, total time, input tokens and a wording note). First-token times run from draining start to the first non-empty `reasoning-delta` / `text-delta`, total time is `durationMs` (excluding prechecks and the client round-trip), and input tokens are `promptTokens`. It is collapsed by default and does not squeeze the model selector; a new click clears it immediately; it is absent on an older host, without an observer, or after a failure |
| The model reports a context overflow | The draft and rewrite are never truncated, but the directory summary is capped at 64 KiB and recent turns use the bounded budget; the rest of the prompt can still exceed a model's window, so the model error remains feedback. Shorten the draft, tune the recent-turn budgets, lower `maxSnippetBytes`, or reduce what is in the directory |
| An older turn is missing from what the model sees | Recent turns are bounded: the defaults are 8 turns / 32 KiB high-water marks, cleanup targets 16 KiB / 4 turns only when enough unprotected records can be removed, and a hard-cap fallback may drop records between protected anchors. Fixed omission/clipping labels mark the loss. Tune `maxRecentTurns`, `maxRecentTurnsBytes` and `maxRecentTurnBytes`; the draft is never trimmed |
| Files in a large directory are missing from the summary | The directory summary sent to the model is capped at a fixed 64 KiB (65,536 UTF-8 bytes) and keeps whole leading lines, so later entries may not fit. The `context` response and snippet caps (`maxSnippetBytes`, 2 MiB total) are unchanged. Narrow the working directory; the 64 KiB summary cap is fixed and not configurable |
| A key file did not show a snippet | It may not be a key extension, its name may match a credential pattern, its real path may escape the cwd via a symlink (`escaped`), it may be unreadable (`unreadable`), or it may exceed `maxSnippetBytes` or the 2 MiB total budget (`tooLarge`) |
| Polish succeeded but the draft was not replaced | The session, draft revision or input phase changed while the request was in flight; the result was intentionally discarded to protect your newer draft |

## Development

```sh
pnpm install
pnpm run build:client   # bundles src/client-entry.ts → client.js
pnpm run build          # bundles host.ts → host.js
pnpm run test           # vitest run --coverage (100% thresholds on covered sources)
pnpm run typecheck      # tsc for all four project configs
pnpm run lint           # oxlint .
pnpm run fmt:check      # oxfmt --check
pnpm run check          # check:pre → build:client → build → test → check:post
pnpm run check:ci       # same chain without check:post (what CI runs)
node scripts/gates.mjs record --live  # local assembly-smoke evidence (boots a real host)
```

- `pnpm run check` is the full local gate chain. `check:pre` runs the source-only gates (typecheck, oxlint, markdownlint, SVG validation, format, dependency cycles, secrets and friends). `check:post` checks coverage and assembly-smoke; assembly evidence needs a real host and is recorded locally with `record --live`, so CI runs `check:ci`.
- The test suite covers the host half (`test/host.test.ts`), the client half (`test/client.test.ts`), the Remote contract (`test/input-polish-remote.test.ts`), the two build artifacts (`test/build-host.test.ts`, `test/build-client.test.ts`), the docs assets (`test/docs-assets.test.ts`), the publish manifest (`test/publish-manifest.test.ts`) and an integration/e2e layer.
- `scripts/gates.mjs` declares the repository gate table (with `docsInclude: ["README.md", "README.zh-CN.md", "docs"]`); `.gates/baseline.json` holds the ratchet baseline.
- Local-only tooling directories (`.agents/`, `.agent-teams/`) are excluded from coverage/publish-surface scans; source coverage thresholds and publish assertions remain unchanged.

## Feedback

This is a local fork; report bugs or questions to this repository's maintainers. For the original upstream plugin, use [JayYuen666/dsh-dir-prep-organize](https://github.com/JayYuen666/dsh-dir-prep-organize).

If the plugin fails to boot, include the dsh host version, the profile install shape, and the browser console line. The `missed the module table` line is especially useful: it tells whether the shared client row was materialized.

## Acknowledgements

This project is a fork of [`dsh-dir-prep-organize`](https://github.com/JayYuen666/dsh-dir-prep-organize) by JayYuen and contributors, used under the MIT License. Thanks to the upstream author and contributors for the original polish flow, prompt design and host integration that this fork builds on. The upstream copyright notice is retained in [`LICENSE`](./LICENSE); dependency and upstream attribution are recorded in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

## License

MIT. Upstream source: [github.com/JayYuen666/dsh-dir-prep-organize](https://github.com/JayYuen666/dsh-dir-prep-organize). The upstream MIT copyright notice is retained in [`LICENSE`](./LICENSE); see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) for attribution and runtime dependencies.
