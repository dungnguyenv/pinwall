# Webhook external actions (1.9) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An artifact's external action can send an admin-configured webhook from Pinwall's server, with the artifact, version and person filled in, scoped to project owners in personal mode (#24).

**Architecture:** Webhooks are parsed and validated at startup from `PINWALL_WEBHOOKS` into `config.webhooks`. A small `apps/server/src/webhooks/` module renders a webhook into a request, decides scope, and sends it. The existing `external_action` column stores `{label, webhook}`; two new routes list webhooks and run an artifact's action; the web app gets a webhook choice in the action dialog and a confirmation when the button is pressed.

**Tech Stack:** TypeScript, Hono + `@hono/zod-openapi`, Kysely (SQLite and Postgres), zod, React + TanStack Query, react-i18next, vitest, biome.

**Spec:** `docs/superpowers/specs/2026-12-11-pinwall-webhook-actions-design.md` (read it with this plan; section numbers below are the spec's).

## Global Constraints

- Node 24 and pnpm: prefix shell commands with `export PATH="$HOME/.nvm/versions/node/v24.22.0/bin:$PATH"`.
- Server tests: `cd apps/server && pnpm vitest run <paths>`. Web tests: `cd apps/web && pnpm vitest run <paths>`. Whole repo before the last commit: `pnpm lint && pnpm typecheck && pnpm i18n:check && pnpm test`. Move `.claude/worktrees` out of the repo before `pnpm lint` if it exists.
- Server tests that touch the database run on every dialect with `describe.each(dialects)` (see `apps/server/test/api/artifact-actions.test.ts`).
- The URL, headers and body of a webhook never appear in an API response, a log line, the web app, the admin page (host only) or a backup.
- Every user-facing string goes in both `packages/shared/src/i18n/en.json` and `zh-Hans.json`.
- Webhook name pattern `^[a-z0-9][a-z0-9-]{0,39}$`; title 1–64 chars; at most 50 webhooks; value at most 64 KiB; methods `POST` (default), `PUT`, `PATCH`, `GET`; refused headers `Host`, `Content-Length`, `Connection`, `Transfer-Encoding`, `Idempotency-Key` (case-insensitive).
- Send: timeout 10 s, `redirect: 'manual'` (3xx = refused), response body read and dropped up to 64 KiB, header `Idempotency-Key`, `User-Agent: Pinwall/<version>`, no retry. Rate limit 10 per person per artifact per 60 s.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A hostile placeholder value** (artifact name `"}],"x":{"` or `a&b=c#d`) must stay inside its JSON string or query value. Test in Task 2.
2. **A local password account owns the project** in personal mode (email `null`): no webhook is in scope, the list is empty, PATCH refuses, and nothing crashes. Test in Task 3.
3. **The receiver hangs or answers with a huge body**: the run ends at 10 s with `timeout` and memory stays bounded. Test in Task 5.
4. **Two presses of Send in the same dialog** (double click, or Try again after a timeout) send the same `Idempotency-Key`. Test in Task 7.
5. **An artifact whose stored action is a webhook, read by a Pinwall without that webhook** (config edited, restored archive): the summary shows `available: false`, no 500, and the editor can replace or remove it. Test in Task 4.

---

### Task 1: Shared schemas

**Files:**
- Modify: `packages/shared/src/api/artifacts.ts` (around `ExternalAction`, lines 42–64, and `ArtifactSummary.external_action`, `UpdateArtifactRequest.external_action`)
- Modify: `packages/shared/src/api/admin-config.ts`
- Create: `packages/shared/src/api/webhooks.ts`, exported from `packages/shared/src/api/index.ts` like the other api files
- Test: `packages/shared/test/external-action.test.ts` (create; follow `packages/shared/test/smoke.test.ts`)

**Interfaces:**
- Produces:
  - `WEBHOOK_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/`, `WebhookName` (zod string with that regex)
  - `ExternalLinkAction = z.strictObject({ label, url: ExternalActionUrl })`
  - `ExternalWebhookAction = z.strictObject({ label, webhook: WebhookName })`
  - `ExternalAction = z.union([ExternalLinkAction, ExternalWebhookAction])`: what PATCH accepts and the column stores
  - `ExternalActionView = z.union([ExternalLinkAction, ExternalWebhookAction.extend({ available: z.boolean() })])`: what `ArtifactSummary.external_action` holds
  - `isWebhookAction(a): a is { label; webhook; ... }` (`'webhook' in a`)
  - `WebhookList = z.object({ items: z.array(z.object({ name: WebhookName, title: z.string() })) })`
  - `RunArtifactActionRequest = z.object({ version_id: z.string(), idempotency_key: z.string().uuid() })`
  - `RunArtifactActionResult = z.object({ result: z.literal('sent'), status: z.number().int() })`
  - `ConfigSection` gains `'actions'` (after `'spaces'`); `AdminConfig` gains `webhooks: z.array(z.object({ name, title, method: z.enum(['POST','PUT','PATCH','GET']), host: z.string(), owners: z.array(z.string()) }))`

- [ ] **Step 1: Write failing tests** `ExternalAction accepts a link or a webhook, not both`: `{label:'Go', url:'https://x.test'}` and `{label:'Go', webhook:'multica-autopilot'}` parse; `{label:'Go', url:'https://x.test', webhook:'a'}`, `{label:'Go', webhook:'Bad_Name'}` and `{label:'Go', webhook:'-a'}` fail. `ExternalActionView` keeps `available`. `RunArtifactActionRequest` refuses a non-UUID key.
- [ ] **Step 2: Run** `cd packages/shared && pnpm vitest run test/external-action.test.ts` → FAIL (no exports).
- [ ] **Step 3: Implement** the schemas above. Keep `ExternalAction.shape`-style uses compiling: export `ExternalLinkAction` and point `external-action-dialog.tsx`'s `ExternalAction.shape.label` at `ExternalLinkAction.shape.label` (only that line changes in the web for now).
- [ ] **Step 4: Run** the shared tests → PASS, then `pnpm typecheck` from the root. Expect type errors only where code reads `external_action.url` (`top-bar.tsx`, `review-menu.tsx`, `external-action-dialog.tsx`, `api/artifacts.ts`). Narrow each with `isWebhookAction` and keep today's link behavior. A webhook action renders nothing yet (Tasks 6 and 7 add it). Re-run typecheck → clean.
- [ ] **Step 5: Commit** `feat(shared): schemas for webhook external actions`

### Task 2: Config, placeholders and the admin page

**Files:**
- Create: `apps/server/src/webhooks/template.ts`, `apps/server/src/config/webhooks.ts`
- Modify: `apps/server/src/config/types.ts`, `load.ts`, `catalog.ts` (section title and intro for `actions`, two variables), `apps/server/src/api/admin-config.ts`, `docs/configuration.md` (regenerate with `pnpm --filter @pinwall/server docs:config`), i18n `web.config.section.actions` and `web.config.help.PINWALL_WEBHOOKS*`
- Modify: `apps/web/src/pages/admin/config-page.tsx` (webhooks table under the `actions` section)
- Test: `apps/server/test/webhooks/template.test.ts`, `apps/server/test/config/load.test.ts`, `apps/server/test/config/catalog.test.ts`, `apps/server/test/api/admin-config.test.ts`, `apps/web/src/pages/admin/config.test.tsx`

**Interfaces:**
- Produces in `config/types.ts`:
  ```ts
  export interface WebhookConfig {
    name: string; title: string; method: 'POST' | 'PUT' | 'PATCH' | 'GET';
    url: string; headers: Record<string, string>; body?: unknown;
    /** Lowercased; empty in team mode. */
    owners: string[];
  }
  // Config gains:
  webhooks: WebhookConfig[];          // [] when unset
  webhooksAllowHttp: boolean;
  ```
- Produces in `webhooks/template.ts`:
  - `PLACEHOLDERS = ['artifact.id','artifact.name','project.id','review_url','version.id','version.number','user.id','user.email','user.name'] as const`, `type Placeholder`, `type PlaceholderValues = Record<Placeholder, string>`
  - `templateProblems(w: Pick<WebhookConfig,'url'|'headers'|'body'>): string[]`: unknown placeholders anywhere, and any `{{` in the URL's scheme, host or path, or in headers
  - `renderRequest(w: WebhookConfig, v: PlaceholderValues): { method; url: string; headers: Record<string,string>; body?: string }`: query values filled after splitting the URL, each with `encodeURIComponent`; body filled by walking the parsed JSON tree and replacing inside string values only, then `JSON.stringify`; `content-type: application/json` added when a body exists and no `Content-Type` header was given
- Produces in `config/webhooks.ts`: `parseWebhooks(raw: string, o: { visibility: Visibility; allowHttp: boolean }): { webhooks: WebhookConfig[]; problems: string[] }`. Each problem reads `webhook "<name>": <field> <message>` (or `webhooks[<i>]` before a name is known). `load.ts` reads `r.secret('PINWALL_WEBHOOKS')` and `r.read('PINWALL_WEBHOOKS_ALLOW_HTTP', stringBoolean)`, reports each problem with `r.fail('PINWALL_WEBHOOKS', problem)`, and pushes one warning when `allowHttp` is set and some URL is `http:`, worded like the `PINWALL_OIDC_ALLOW_HTTP_ISSUER` warning.
- Produces in admin config: `describeConfig(config).webhooks` (Task 1 shape, `host = new URL(url).host`).

- [ ] **Step 1: Write failing template tests** in `template.test.ts`:
  - `fills query values percent-encoded`: url `https://h.test/p?a={{artifact.name}}&v={{version.number}}` with name `a&b=c#d` and number `3` gives `https://h.test/p?a=a%26b%3Dc%23d&v=3`.
  - `keeps hostile values inside JSON strings`: body `{"n":"{{artifact.name}}","list":["x {{user.email}} y"],"k":1}` with name `"}],"x":{"` gives a body where `JSON.parse(body).n === '"}],"x":{"'`, `list[0] === 'x e@x.test y'` and `k === 1`.
  - `a whole-string placeholder stays a string`: `{"v":"{{version.number}}"}` gives `{"v":"3"}`.
  - `templateProblems` flags `{{nope}}`, `https://{{user.id}}.h.test/`, `https://h.test/{{artifact.id}}` and a header `X: {{user.id}}`, and accepts the spec's §5.1 example.
- [ ] **Step 2: Write failing config tests** in `load.test.ts` (`describe('webhooks')`). The spec example in personal mode, given as `PINWALL_WEBHOOKS` and as `PINWALL_WEBHOOKS_FILE`, loads with `method: 'POST'`, owners lowercased and `title` defaulting to `name`. One test per refusal, each asserting `issuesOf(...)` equals `[expect.stringMatching(/^PINWALL_WEBHOOKS: webhook "w": <field>/)]`:
  - bad JSON;
  - bad name;
  - duplicate name;
  - 51 webhooks;
  - a value over 64 KiB;
  - a method outside the list;
  - a URL with userinfo;
  - an `http:` URL without `PINWALL_WEBHOOKS_ALLOW_HTTP`;
  - a body with `GET`;
  - each refused header;
  - an unknown placeholder;
  - `owners` missing or empty in personal mode;
  - `owners` given in team mode.

  `http:` with `PINWALL_WEBHOOKS_ALLOW_HTTP=true` loads and adds one warning. Unset gives `webhooks: []`.
- [ ] **Step 3: Write failing admin tests**:
  - `admin-config.test.ts`: `PINWALL_WEBHOOKS` is a secret entry (`value: null`, `set: true`); `describeConfig(c).webhooks` equals `[{ name, title, method, host: 'multica.example', owners: ['lead@example.com'] }]`; `JSON.stringify(describeConfig(c))` contains neither the URL path nor the header value.
  - `config.test.tsx`: the page lists the webhook's name, title, method, host and owners.
- [ ] **Step 4: Run** the four server test files and the web test → FAIL.
- [ ] **Step 5: Implement** `template.ts`, `config/webhooks.ts` (zod for shape, then `templateProblems`), the `load.ts` wiring, the catalog entries:
  - `PINWALL_WEBHOOKS`: secret, default `null`, `defaultNote: 'none'`.
  - `PINWALL_WEBHOOKS_ALLOW_HTTP`: default `false`.
  - Both in section `actions`, titled "Webhook actions".

  Then the admin-config getter, the admin table, both i18n files, and the regenerated `docs/configuration.md`.
- [ ] **Step 6: Run** the same tests → PASS; also `pnpm vitest run test/config` (catalog test keeps doc, catalog and loader in step).
- [ ] **Step 7: Commit** `feat(server): read webhook actions from PINWALL_WEBHOOKS`

### Task 3: Scope and `GET /api/v1/webhooks`

**Files:**
- Create: `apps/server/src/webhooks/scope.ts`, `apps/server/src/api/webhooks.ts` (register it in `api/router.ts` next to `registerTagRoutes`)
- Test: `apps/server/test/webhooks/scope.test.ts`, `apps/server/test/api/webhooks.test.ts`

**Interfaces:**
- Consumes: `config.webhooks` (Task 2), `WebhookList` (Task 1), `scopeOf`, `whereVisible`/`roleIn` from `domain/spaces.ts`, a case-insensitive email match like the private `includesIgnoringCase` in `auth/oidc/policy.ts` (owners are already lowercased by Task 2, so `owners.includes(email.toLowerCase())` is enough).
- Produces:
  - `webhooksInScope(deps: AppDeps, db: Db, projectId: string): Promise<WebhookConfig[]>`. In team mode it returns all webhooks. In personal mode it reads the project's `owner_id` and that user's `email`/`email_verified`, then keeps the webhooks whose `owners` include the email, ignoring case. It returns `[]` when there is no owner, no email, or the email is unverified.
  - `findWebhookInScope(deps, db, projectId, name): Promise<WebhookConfig | undefined>`.
  - Route `GET /webhooks?project_id=` (required). Needs `requireAuth`. Answers 404 `not_found` when the project is not visible to the caller, as other project routes do, and otherwise `{ items: [{ name, title }] }` in config order.

- [ ] **Step 1: Write failing tests** (personal mode unless noted; set `PINWALL_WEBHOOKS` with owners `[<oidc user email>]` in the test context env, and `PINWALL_WEBHOOKS_ALLOW_HTTP=true` only where a receiver is used later):
  - `lists only webhooks whose owners include the project owner`: owner (oidc, verified) sees `[{name,title}]`. A project member (role `viewer`, inserted into `project_members` as `artifact-actions.test.ts` does) sees the same. A stranger gets 404. A second owner's project gets `[]`.
  - `no webhook for a project owned by an account without a verified email`: `createSignedInUser(ctx)` (kind `owner`, email `null`) gets `[]`. The same holds after setting `email_verified = 0` on an oidc owner.
  - `owner emails match ignoring case`.
  - `team mode lists every webhook` (env `PINWALL_VISIBILITY` unset, no owners in config).
  - `the answer holds no URL, header, body or owner`: `JSON.stringify(body)` contains neither the URL path, the header value nor the owner's email.
- [ ] **Step 2: Run** `pnpm vitest run test/webhooks/scope.test.ts test/api/webhooks.test.ts` → FAIL.
- [ ] **Step 3: Implement** `scope.ts` and the route. Its OpenAPI description names the personal-mode filter.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): list the webhooks in scope for a project`

### Task 4: Webhook actions on PATCH and in the summary

**Files:**
- Modify: `apps/server/src/domain/artifact-edit.ts` (the `externalAction` branch), `apps/server/src/api/artifacts.ts` (`readExternalAction`, `toArtifactSummary`, `patchRoute` description and 400 text)
- Test: `apps/server/test/api/artifact-actions.test.ts`

**Interfaces:**
- Consumes: `ExternalAction`, `ExternalActionView`, `isWebhookAction` (Task 1); `webhooksInScope` (Task 3).
- Produces:
  - PATCH with `{ external_action: { label, webhook } }` is stored as given. It answers 400 `bad_request` with `details.field: 'external_action'` when the name is not configured or not in scope, with one message for both.
  - `toArtifactSummary` gives a webhook action as `{ label, webhook, available }`, where `available` means configured and in scope for the artifact's project now. Compute it once per distinct project in the page, not per row.

- [ ] **Step 1: Write failing tests**:
  - `the owner can set and remove a webhook action`: PATCH gives 200 and `external_action: { label, webhook: 'multica-autopilot', available: true }`. `null` removes it.
  - `an unknown or out-of-scope webhook is refused alike`: an unknown name and a name whose owners exclude this owner both answer 400 with the same `error.message`.
  - `a project viewer cannot set it` (403, as today for links).
  - `a webhook removed from the config reads as unavailable`: set the action, close the context, then open a new context on the same database without that webhook (use the helper's way of reusing a db, or write `external_action` directly with Kysely). GET gives `available: false`. PATCH can replace it with a link, and `null` removes it.
  - `a transferred project makes the action unavailable`: use `transferContent` from `domain/transfer.ts` as `test/moderation/transfer.test.ts` does, giving the project to an owner outside `owners`. GET gives `available: false`.
  - Existing link tests stay unchanged and pass.
- [ ] **Step 2: Run** `pnpm vitest run test/api/artifact-actions.test.ts` → FAIL.
- [ ] **Step 3: Implement.** The scope check goes inside `updateArtifact`'s transaction, after `assertCan`. Use the artifact's current project (artifacts cannot change owner on the same PATCH in personal mode; in team mode there is no scope). `readExternalAction` parses `ExternalAction`, and the summary adds `available`.
- [ ] **Step 4: Run** → PASS, plus `pnpm vitest run test/spaces test/domain/commit.test.ts` (archives and commits read the column).
- [ ] **Step 5: Commit** `feat(server): store webhook actions on artifacts`

### Task 5: Sending — `POST /api/v1/artifacts/{id}/action`

**Files:**
- Create: `apps/server/src/webhooks/send.ts`; the route goes in `apps/server/src/api/webhooks.ts`
- Modify: `apps/server/src/lib/errors.ts` (`ErrorCode` gains `'bad_gateway'`, `'gateway_timeout'`; helpers `badGateway(message, details)` → 502, `gatewayTimeout(message, details)` → 504)
- Test: `apps/server/test/webhooks/send.test.ts`, `apps/server/test/api/artifact-action-run.test.ts`

**Interfaces:**
- Consumes: `renderRequest` (Task 2), `findWebhookInScope` (Task 3), `deps.rateLimiter`, `deps.logger`, `publicUrl`, `PINWALL_VERSION` from `apps/server/src/version.ts`.
- Produces:
  - `sendWebhook(req: ReturnType<typeof renderRequest>, idempotencyKey: string, o?: { timeoutMs?: number }): Promise<{ outcome: 'sent' | 'refused'; status: number } | { outcome: 'timeout' | 'unreachable' }>`. The default timeout is 10 000 ms, applied to the whole exchange body included. Uses `redirect: 'manual'`. Reads the body in chunks and stops after 64 KiB.
  - The route, in the order of spec §7.1:
    - `requireAuth`, and the caller must be a person (session or that person's token).
    - 404 when the artifact is not visible.
    - 409 `conflict` with `details.reason: 'not_a_webhook'` when the action is a link.
    - 409 `conflict` with `details.reason: 'webhook_missing'` when the webhook is not configured or out of scope.
    - 404 with `details.field: 'version_id'` when the version is not one of this artifact's.
    - 429 from `rateLimiter.consume(\`webhook:${user.id}:${artifact.id}\`, 10, 60_000)`.
    - Then send. `sent` answers 200 `RunArtifactActionResult`. `refused` answers 502 `bad_gateway` with `details: { outcome: 'refused', status }`. `unreachable` answers 502 with `details: { outcome: 'unreachable' }`. `timeout` answers 504 `gateway_timeout` with `details: { outcome: 'timeout' }`. (Builder's call: the spec's statuses, carried in the usual `ErrorBody`, so the web client's error path handles them.)
  - One `logger.info({ userId, artifactId, versionId, webhook, outcome, status }, 'webhook action sent')` per send, and nothing else about the request.

- [ ] **Step 1: Write failing `send.test.ts`** against a `node:http` server on `127.0.0.1:0` that records each request:
  - `sends method, headers, idempotency key and body`: the receiver sees `POST`, the configured header, `idempotency-key`, `user-agent` starting with `Pinwall/`, `content-type: application/json` and the rendered body.
  - `a 3xx is refused and not followed`: the receiver answers 302 to `/elsewhere`, and `/elsewhere` gets no request.
  - `a 500 is refused with its status`.
  - `a receiver that never answers times out`: `timeoutMs: 200` gives `timeout` within 1 s.
  - `a receiver that streams forever` (headers sent, then endless body chunks) ends at the timeout without growing memory: assert the outcome and that the call ends.
  - `a closed port is unreachable`.
- [ ] **Step 2: Write failing route tests** in `artifact-action-run.test.ts` (personal mode, `PINWALL_WEBHOOKS_ALLOW_HTTP=true`, receiver as above):
  - `the owner and a project viewer can run it; the receiver gets the filled-in body`: assert `artifact_id`, `review_url` (= `<public origin>/a/<id>`), `version` (= the shown version's number, as a string) and `requested_by`.
  - `a stranger gets 404; share-link access cannot run it`.
  - `a link action is 409 not_a_webhook; a missing or out-of-scope webhook is 409 webhook_missing`.
  - `a version of another artifact is 404`.
  - `the 11th run within a minute is 429 with Retry-After`.
  - `the receiver's 500 is 502 with details.status 500; its body is not in the answer`.
  - `no URL path, header value or body text in the response or the log lines`: capture logs as `apps/server/test/auth/oidc/client.test.ts`'s `captureLogs` does.
- [ ] **Step 3: Run** both files → FAIL.
- [ ] **Step 4: Implement** `send.ts`, the error helpers, the route and its OpenAPI description, which agents read and should say what each status means.
- [ ] **Step 5: Run** → PASS.
- [ ] **Step 6: Commit** `feat(server): run an artifact's webhook action`

### Task 6: Web — choosing a webhook in the action dialog

**Files:**
- Modify: `apps/web/src/api/library.ts` (add `listWebhooks(projectId: string): Promise<WebhookList>` → `GET /webhooks?project_id=`, and `qk.webhooks(projectId)` in `api/keys.ts`)
- Modify: `apps/web/src/review/viewer/external-action-dialog.tsx`
- i18n: `web.externalAction.kindLink` ("Open a link"), `web.externalAction.kindWebhook` ("Send to a webhook"), `web.externalAction.webhook` ("Webhook"), `web.externalAction.webhookUnavailable` ("{{name}} is not available here"), and update `web.externalAction.description` to cover both
- Test: `apps/web/src/review/viewer/external-action-dialog.test.tsx` (create; follow `review-menu.test.tsx` for rendering with a query client and mocked fetch)

**Interfaces:**
- Consumes: `WebhookList`, `ExternalWebhookAction`, `isWebhookAction` (Task 1); the routes of Tasks 3–4.
- Produces: the dialog saves `{ label, url }` or `{ label, webhook }` through `updateArtifact`.

- [ ] **Step 1: Write failing tests**:
  - `with no webhooks in scope the dialog is as in 1.8`: there is no kind choice, and the URL field shows.
  - `choosing a webhook saves its name`: the list returns two webhooks. Choose "Send to a webhook", pick the second title, and save. The PATCH body is `{ external_action: { label, webhook: '<second name>' } }`.
  - `an unavailable webhook opens selected and named as unavailable`: the artifact has `{ label, webhook: 'gone', available: false }`. The dialog shows the unavailable text, and switching to a link or removing works.
- [ ] **Step 2: Run** `cd apps/web && pnpm vitest run src/review/viewer/external-action-dialog.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** Use a radio group for the kind and the existing `ui` select or radio components for the webhook. Query the list only while the dialog is open.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(web): pick a webhook for an artifact's action`

### Task 7: Web — pressing a webhook button

**Files:**
- Create: `apps/web/src/review/viewer/webhook-run-dialog.tsx`
- Modify: `apps/web/src/api/library.ts` (add `runArtifactAction(id: string, body: RunArtifactActionRequest): Promise<RunArtifactActionResult>`), `apps/web/src/review/viewer/top-bar.tsx` (the button near line 166), `apps/web/src/review/viewer/review-menu.tsx` (phone menu item near line 140)
- i18n:
  - `web.webhookRun.title` ("Send {{label}}?")
  - `web.webhookRun.body` ("Sends {{label}} for version {{version}} of {{artifact}}.")
  - `web.webhookRun.send`, `web.webhookRun.sent`, `web.webhookRun.retry`
  - `web.webhookRun.refused` ("The webhook answered {{status}}.")
  - `web.webhookRun.timeout`, `web.webhookRun.unreachable`
  - `web.webhookRun.unavailable` (tooltip)
- Test: `apps/web/src/review/viewer/webhook-run-dialog.test.tsx`, additions to `review-page.test.tsx` or `review-menu.test.tsx`

**Interfaces:**
- Consumes: `runArtifactAction`, `ExternalActionView` (Task 1); `toast` from `apps/web/src/ui/index.ts`; `ApiError.details` from `api/client.ts`.
- Produces: `WebhookRunDialog({ artifact, version, onClose })`. It makes `crypto.randomUUID()` once when mounted and sends it on every Send and Try again.

- [ ] **Step 1: Write failing tests**:
  - `sends the shown version with one key across retries`: the first POST answers 504 `gateway_timeout`. The dialog shows the timeout text and Try again. The second POST answers 200 and a toast shows "sent". Both request bodies carry the same `idempotency_key` and the shown `version_id`.
  - `a double click sends once`: Send is disabled while pending.
  - `refused shows the status`: 502 with `details.status 500` shows "The webhook answered 500."
  - `the top bar shows a link action as a link and a webhook action as a button`. `available: false` gives a disabled button with the tooltip.
  - `the phone menu offers the webhook action`.
- [ ] **Step 2: Run** the new and changed web tests → FAIL.
- [ ] **Step 3: Implement.** The dialog cannot be dismissed while a send is pending (as `ExternalActionDialog` does with `save.isPending`).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(web): confirm and send an artifact's webhook action`

### Task 8: Docs, changelog, full check

**Files:**
- Modify: `docs/authoring.md` (or `docs/install.md` if that is where settings recipes live; the builder decides): a "Webhook actions" section with the JSON format, the placeholder table, the scope rule in personal mode, and the Multica example from spec §5.1
- Modify: `CHANGELOG.md` (Unreleased → Added: webhook actions; note schema unchanged)

- [ ] **Step 1: Write the docs and changelog.** Keep the wording plain, like the OIDC changelog entry.
- [ ] **Step 2: Run** `pnpm lint && pnpm typecheck && pnpm i18n:check && pnpm test` from the root. All pass, except the known flaky suites in the toolchain memory, which pass when rerun alone.
- [ ] **Step 3: Commit** `docs: webhook actions`
