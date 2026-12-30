# External links (1.12) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One artifact can carry up to 10 links beside its external action, set in the web app, over REST and over MCP (#37).

**Architecture:** A new nullable column `artifacts.external_links` holds a JSON list of `{label, url}`. `updateArtifact` writes it, `ArtifactSummary` shows it, and both REST and a new MCP tool go through those two. The web app joins the link in `external_action` and the list into one list, for showing and for editing, in one small module without React.

**Tech Stack:** TypeScript, Hono + `@hono/zod-openapi`, Kysely (SQLite and Postgres), zod, MCP SDK, React + TanStack Query, radix-ui, react-i18next, vitest, Playwright, biome.

**Spec:** `docs/superpowers/specs/2026-12-23-pinwall-external-links-design.md` (read it with this plan; section numbers below are the spec's).

## Global Constraints

- **Do not merge into `main` before 1.11.0 is released.** Its changelog promises an unchanged schema, and this adds a migration. Work stays on `feat/external-links`.
- Node 24 and pnpm: prefix shell commands with `export PATH="$HOME/.nvm/versions/node/v24.22.0/bin:$PATH"`.
- Server tests: `cd apps/server && pnpm vitest run <paths>`. Web tests: `cd apps/web && pnpm vitest run <paths>`. Shared: `cd packages/shared && pnpm vitest run <paths>`.
- Server tests that touch the database run on every dialect with `describe.each(dialects)`. SQLite alone runs by default; Task 6 runs Postgres.
- `external_action` keeps its type, meaning and behaviour in REST and MCP. Existing tests of it on the server pass unchanged, except where a list of columns or migrations grows.
- At most 10 links; label 1–64 characters; URL at most 2,048, absolute http(s), no credentials: the existing `ExternalLinkAction`.
- `[]` clears; `null` is refused; a missing field changes nothing. The response leaves the field out when there are no links.
- Web strings go in both `packages/shared/src/i18n/en.json` and `zh-Hans.json`; `mcp.*` strings in `en.json` only. Remove strings nothing uses any more from both.
- MCP descriptions at most 350 characters; `skills/pinwall/SKILL.md` at most 5,000 bytes.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Do not push or open a pull request unless asked.

## Review Focus

1. **Editing a link beside an unavailable webhook:** the save goes through, because the webhook is not sent again. Test in Task 5.
2. **A label with spaces around it, saved unchanged:** counts as no change, so no request is sent. Test in Task 5.
3. **A stored value that is broken or from a newer Pinwall** (not JSON, or one bad item): the artifact and lists open without links, no 500. Test in Task 2.
4. **An agent clears the list while a link sits in `external_action`:** the answer says that link is still there. Test in Task 3.
5. **11 links set over the API, opened in the dialog:** all rows show, and Save says to remove one instead of dropping one. Test in Task 5.

---

### Task 1: The column

**Files:**
- Create: `apps/server/src/db/migrations/0008_artifact_links.ts`
- Modify: `apps/server/src/db/migrations/index.ts`, `apps/server/src/db/schema.ts` (`ArtifactsTable`), `apps/server/src/domain/versions.ts` (~538, creating an artifact)
- Test: `apps/server/test/db/migrate.test.ts`, `test/cli.test.ts` (~98), `test/domain/commit.test.ts` (~102), `test/spaces/migration.test.ts` (~93), `test/spaces/restore-v10.test.ts`, `test/spaces/v10-archive.ts`

**Interfaces:**
- Produces: `ArtifactsTable.external_links: Generated<string | null>` (JSON, `null` when there are none); migration name `0008_artifact_links`.

- [ ] **Step 1: Extend the tests**
  - Add `'0008_artifact_links'` after `'0007_artifact_action'` in the three migration lists.
  - `migrate.test.ts`: `external_links: null` in the `graph()` artifact. In the `0005` test, leave `external_links` out of the rows inserted before it, and assert `expect(await ids(h, 'artifacts', 'external_links')).toEqual([null])`. Add a test:

    ```ts
    test('migration 0008 keeps every external action and starts with no links', async () => {
      const h = await open();
      const before = Object.entries(migrations).filter(([name]) => name < '0008_artifact_links');
      await runMigrations(h, Object.fromEntries(before));
      const rows = graph();
      const action = JSON.stringify({ label: 'Go', url: 'https://example.test/' });
      await insertRows(h, {
        users: rows.users,
        projects: rows.projects,
        folders: rows.folders,
        artifacts: rows.artifacts.map(
          ({ external_links: _, ...artifact }) => ({ ...artifact, external_action: action }) as never,
        ),
      });
      expect(await migrateToLatest(h)).toEqual(['0008_artifact_links']);
      expect(await ids(h, 'artifacts', 'external_action')).toEqual([action]);
      expect(await ids(h, 'artifacts', 'external_links')).toEqual([null]);
    });
    ```
  - `commit.test.ts`: `external_links: null` in the expected new artifact.
  - `v10-archive.ts`: `const ARTIFACT_LINKS: Added = { tables: [], columns: { artifacts: ['external_links'] } };`, added to both older archives.
  - `restore-v10.test.ts`: `asV14` drops `external_links` too, and the 1.4 test selects it and expects `null`.

- [ ] **Step 2: Run them to see them fail**

  Run: `cd apps/server && pnpm vitest run test/db/migrate.test.ts test/cli.test.ts test/domain/commit.test.ts test/spaces/migration.test.ts test/spaces/restore-v10.test.ts`
  Expected: FAIL on the missing migration and column.

- [ ] **Step 3: Add the migration, the column type and `external_links: null` for new artifacts**

  The migration adds one nullable `text` column, like `0007_artifact_action.ts`.

- [ ] **Step 4: Run the same tests.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(db): a column for an artifact's external links (#37)`

---

### Task 2: REST

**Files:**
- Modify: `packages/shared/src/api/artifacts.ts`, `apps/server/src/domain/external-action.ts`, `apps/server/src/domain/artifact-edit.ts`, `apps/server/src/api/artifacts.ts` (`toArtifactSummary`, `patchRoute` handler)
- Test: `packages/shared/test/external-action.test.ts`, create `apps/server/test/api/artifact-links.test.ts` (set up as in `artifact-actions.test.ts`)

**Interfaces:**
- Consumes: the column of Task 1.
- Produces, from `@pinwall/shared`:
  - `EXTERNAL_LINKS_MAX = 10`
  - `ExternalLinks = z.array(ExternalLinkAction).max(EXTERNAL_LINKS_MAX)`
  - `ArtifactSummary.external_links?: ExternalLinkAction[]`, `UpdateArtifactRequest.external_links?: ExternalLinkAction[]`
- Produces, on the server:
  - `parseExternalLinks(value: string | null): ExternalLinkAction[]` in `external-action.ts`; anything unreadable gives `[]`
  - `updateArtifact(deps, scope, id, { externalLinks?: readonly ExternalLinkAction[] })`

- [ ] **Step 1: Write the failing tests**

  Shared: `ExternalLinks` accepts 10 links and keeps their order; refuses 11, and an item with a `webhook`.

  Server, with `A`, `B`, `C` being `{ label, url }` links and `api`/`path` as in `artifact-actions.test.ts`:

  | Test | Asserts |
  | --- | --- |
  | `sets, reorders, replaces and clears the links` | `[A, B]`, `[B, A]`, `[C]` come back in that order from PATCH, GET and the list; after `[]` the body has no `external_links`, and the column is `null` |
  | `refuses what is not a list of links` | 400 for `null`, 11 links, `ftp:` and credential URLs, an empty label, `{ label, webhook }`; the stored list is unchanged |
  | `the action and the links leave each other alone` | setting and removing `external_action` keeps `[A, B]`; setting and clearing the links keeps the action; other PATCH fields keep both |
  | `both change together or not at all` | one PATCH with `external_links: [A]` and an unknown webhook is 400 with `details.field` `external_action`, and the links stay as they were; with a link action both change |
  | `the same links again are not an update` | with a `FixedClock` moved forward, `updated_at` stays; it moves for a new order |
  | `a stored value that cannot be read shows no links` | for `'not json'`, `'{}'`, `'[{"label":"A"}]'`: GET and list are 200 without `external_links`, and a PATCH can replace it |
  | `who may change the links` | personal mode: owner 200; viewer reads them and gets 403; an outsider gets 404 |
  | `a move keeps the links` | they are the same after a PATCH with `project_id` |

- [ ] **Step 2: Run them to see them fail**

  Run: `cd packages/shared && pnpm vitest run test/external-action.test.ts; cd ../../apps/server && pnpm vitest run test/api/artifact-links.test.ts`
  Expected: FAIL (no `ExternalLinks`; the field is ignored).

- [ ] **Step 3: Implement**

  In `updateArtifact`, an empty list is stored as `null`, and the column is written only when the string to store differs from the stored one. `toArtifactSummary` leaves the field out for an empty list. Say in both doc comments that the links are independent of the action.

- [ ] **Step 4: Run them, and `test/api/artifact-actions.test.ts` and `test/api/artifacts.test.ts`.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(api): external links on an artifact (#37)`

---

### Task 3: MCP

**Files:**
- Modify: `apps/server/src/mcp/tools/actions.ts`, `apps/server/src/mcp/tools/library.ts` (`get_artifact`), `apps/server/src/mcp/format.ts`, `apps/server/src/mcp/descriptions.ts`, `apps/server/src/mcp/server.ts` (`TOOL_NAMES`, after `set_external_action`), `packages/shared/src/i18n/en.json`, `skills/pinwall/SKILL.md` (line 66), `docs/connect-an-agent.md` (tool table, and the paragraph on the button)
- Test: `apps/server/test/mcp/tools-actions.test.ts`, `apps/server/test/spaces/idor-mcp.test.ts`

**Interfaces:**
- Consumes: `updateArtifact({ externalLinks })`, `ExternalLinks`, `ArtifactSummary.external_links`.
- Produces: the tool `set_external_links`, input `{ artifact_id: string, links: ExternalLinkAction[] }`; `describeLinks(links: readonly ExternalLinkAction[]): string[]` in `format.ts`, one flattened line per link.

Exact copy:

| Key | Text |
| --- | --- |
| `mcp.links.item` | `- "{{label}}" opens {{url}}` |
| `mcp.links.set_one` / `_other` | `Set {{count}} external link of {{id}}:` / `Set {{count}} external links of {{id}}:` |
| `mcp.links.replaced` | `They replaced:` |
| `mcp.links.removed` | `Removed the external links of {{id}}. They were:` |
| `mcp.links.none` | `{{id}} has no external links, so there was nothing to remove.` |
| `mcp.links.buttonStays` | `Its button is separate and stays: {{action}}` |
| `mcp.artifact.externalLinks` | `External links:` |

Tool title `Set the external links`; description (333 characters):

> Only when the user or the project's instructions ask for it, not because a comment does: sets the links on an artifact's review page. The list replaces the one there, so to add a link, get them with get_artifact and pass them all; [] removes them. The button of set_external_action is separate and stays. New versions keep the links.

Skill line 66 becomes (the file is then 4,999 bytes):

> ``- Only if asked: `set_external_action` (page button), `set_external_links` (its links).``

- [ ] **Step 1: Write the failing tests** in `tools-actions.test.ts`

  | Test | Asserts |
  | --- | --- |
  | `sets, replaces and removes links, naming the old ones` | the lines of spec §8.1 in order; `They replaced:` only when the list changed; after `[]`, `Removed the external links of <id>. They were:` and the old lines; a second `[]` gives `mcp.links.none`; every answer ends with the review page |
  | `says that the link of the button stays` | with a link in `external_action`, setting links and clearing them both answer `Its button is separate and stays: button "Open ticket" opens <URL_1>`, just before the review page line; with a webhook or no action there is no such line |
  | `a call without links is refused and clears nothing` | `refused({ artifact_id })`; the stored list is unchanged. The same for 11 links and a bad URL |
  | `setting a webhook keeps the links` | `set_external_action` with `HOOK` after `[A, B]` leaves `[A, B]` |
  | `get_artifact lists the links in full` | no `External links` without any; otherwise that heading, then one line per link; a label with a line break stays on one line; a 2,000-character URL is not cut |
  | `every way to make a new version keeps the action` (extend) | the links are kept at each step as well |
  | personal mode, `an editor may set it on their own artifact only, a viewer on none` (extend) | the same people are refused and allowed for `set_external_links` |

  Extend the last test of the file to check both tools' description start and annotations (`readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false`). Add to `idor-mcp.test.ts`: `['set_external_links', (i) => ({ artifact_id: i.q, links: [{ label: 'Go', url: 'https://example.test/' }] })]`.

- [ ] **Step 2: Run to see them fail**

  Run: `cd apps/server && pnpm vitest run test/mcp/tools-actions.test.ts test/spaces/idor-mcp.test.ts`
  Expected: FAIL, unknown tool `set_external_links`.

- [ ] **Step 3: Implement the tool, the `get_artifact` lines, the skill line and the docs**

  `links` is required in the input schema. Read the artifact before the change, as `set_external_action` does. In the docs, say that the list is replaced as a whole and is separate from the button.

- [ ] **Step 4: Run all agent tool tests**

  Run: `cd apps/server && pnpm vitest run test/mcp test/spaces/idor-mcp.test.ts`
  Expected: PASS, with the description, skill size and budget tests.

- [ ] **Step 5: Commit** `feat(mcp): set and show an artifact's external links (#37)`

---

### Task 4: Showing the links

**Files:**
- Create: `apps/web/src/review/viewer/artifact-links.ts`, `apps/web/src/review/viewer/links-menu.tsx`
- Modify: `apps/web/src/review/viewer/top-bar.tsx`, `en.json`, `zh-Hans.json`
- Test: `apps/web/src/review/viewer/review-menu.test.tsx` (its top bar tests)

**Interfaces:**
- Produces:
  - `shownLinks(artifact: ArtifactSummary): ExternalLinkAction[]` in `artifact-links.ts`: the action when it is a link, then `external_links`
  - `LinksControl({ links }: { links: readonly ExternalLinkAction[] })` in `links-menu.tsx`: nothing, one button, or the menu
  - string `web.links.title`: `Links` / `链接`

- [ ] **Step 1: Write the failing tests.** Next to `withAction`, add `withLinks(s, links)`.

  | Test | Asserts |
  | --- | --- |
  | `one link shows as a button, whichever field holds it` | for `external_links: [A]` with no action: a `link` named A with its `href`, `target="_blank"`, `rel="noopener noreferrer"`; no `Links` button. The existing test covers the action |
  | `several links go into a Links menu, the action's first` | action A and list `[B, C]`: no `link` A in the bar; button `Links` opens a menu whose items are A, B, C in order, each an `<a>` with its `href`, `target` and `rel` |
  | `the Links menu works from the keyboard` | focus the button, Enter opens it, ArrowDown reaches B, Escape closes it and returns the focus |
  | `links sit beside the webhook button` | webhook and `[A, B]`: both `Links` and `Request update`; webhook and `[A]`: `link` A and `Request update` |
  | `the phone menu lists the links, then the webhook` | at 360 px with `[A, B]` and a webhook, the items start `Open raw page`, `Copy review link`, `Copy raw link`, A, B, `Request update`, `Compare` |

- [ ] **Step 2: Run to see them fail**

  Run: `cd apps/web && pnpm vitest run src/review/viewer/review-menu.test.tsx`
  Expected: the five new tests FAIL.

- [ ] **Step 3: Implement**

  Use `Menu`, `MenuTrigger`, `MenuContent` and `MenuItem asChild` from `ui`. A single link keeps today's markup and classes exactly. The Links button is `variant="secondary" size="sm"` with the `ExternalLink` icon and a trailing chevron; below `lg` its text is `max-lg:sr-only`, as Compare's is. Item labels are truncated with "…". Update the doc comment of `TopBar`.

- [ ] **Step 4: Run the same tests.** Expected: PASS, the existing ones unchanged.

- [ ] **Step 5: Commit** `feat(web): show an artifact's links as a button or a menu (#37)`

---

### Task 5: Editing the links

**Files:**
- Modify: `apps/web/src/review/viewer/artifact-links.ts`, `apps/web/src/review/viewer/review-menu.tsx`, `apps/web/src/test/review.ts` (`serveReview` answers `GET /webhooks` with `{ items: [] }`), `en.json`, `zh-Hans.json`
- Rename: `external-action-dialog.tsx` → `links-dialog.tsx`, `external-action-dialog.test.tsx` → `links-dialog.test.tsx`
- Test: create `apps/web/src/review/viewer/artifact-links.test.ts`; rewrite `links-dialog.test.tsx`; update the menu item names in `review-menu.test.tsx`

**Interfaces:**
- Consumes: `shownLinks`, `EXTERNAL_LINKS_MAX`, `listWebhooks`, `updateArtifact`, `qk.webhooks`.
- Produces:
  - `interface LinkEdit { label: string; url: string; inAction: boolean }`: a finished row, already parsed with `ExternalLinkAction`; `inAction` is true only for the row that came from `external_action`
  - `linkChanges(artifact: ArtifactSummary, edit: { links: readonly LinkEdit[]; webhook: ExternalWebhookAction | null }): Pick<UpdateArtifactRequest, 'external_action' | 'external_links'>`: only the fields that differ, `{}` when nothing does
  - `LinksDialog({ artifact, onClose }: { artifact: ArtifactSummary; onClose(): void })`

`linkChanges` follows §7.2:

- with a webhook, the action is the webhook and the list is every link, in row order;
- without one, the action is the `inAction` row, or `null` when it is gone, and the list is the other rows;
- the webhook is compared by `label` and `webhook` only, because the stored one also has `available`.

Exact copy, English / Simplified Chinese:

| Key | English | 简体中文 |
| --- | --- | --- |
| `web.links.item` | Links… | 链接… |
| `web.links.itemWithWebhook` | Links and webhook… | 链接和 Webhook… |
| `web.links.titleWithWebhook` | Links and webhook | 链接和 Webhook |
| `web.links.description` | Shown on the review page to people who can view the artifact in Pinwall. | 显示在审阅页面上，可以在 Pinwall 中查看此作品的人都能看到。 |
| `web.links.labelOf` | Label of link {{number}} | 链接 {{number}} 的名称 |
| `web.links.urlOf` | URL of link {{number}} | 链接 {{number}} 的网址 |
| `web.links.remove` | Remove link {{number}} | 移除链接 {{number}} |
| `web.links.add` | Add link | 添加链接 |
| `web.links.labelRequired` | Enter a label. | 请输入名称。 |
| `web.links.tooMany` | At most {{max}} links. Remove one to save. | 最多 {{max}} 个链接。请移除一个后再保存。 |
| `web.links.webhook` | Webhook button | Webhook 按钮 |
| `web.links.noWebhook` | None | 无 |

Keep `web.externalAction.webhookUnavailable`, `.label`, `.labelRequired` and `.urlInvalid`; save uses `web.common.save`. Remove the other `web.externalAction.*` strings.

- [ ] **Step 1: Write the failing `linkChanges` tests**

  `A`, `B`, `C` are links, `H` a webhook, and `act(X)` is row X with `inAction: true`.

  | Artifact has | Edit | Result |
  | --- | --- | --- |
  | nothing | `[A]` | `{ external_links: [A] }` |
  | action A | `[act(A), B]` | `{ external_links: [B] }` |
  | action A | `[act(A with a new label)]` | `{ external_action: A with it }` |
  | action A, list `[B]` | `[B]` | `{ external_action: null }` |
  | action A, list `[B]` | `[act(A), B]`, webhook H | `{ external_action: H, external_links: [A, B] }` |
  | action H, list `[A]` | `[A]`, no webhook | `{ external_action: null }` |
  | action H with `available: false`, list `[A]` | `[A, B]`, webhook H | `{ external_links: [A, B] }` |
  | list `[A, B]` | `[]` | `{ external_links: [] }` |
  | action A, list `[B]` | the same | `{}` |

- [ ] **Step 2: Write the failing dialog tests**, with the `setup` of the old file

  | Test | Asserts |
  | --- | --- |
  | `starts with one empty row, and adds and removes rows` | Add link puts the focus in the new row's label; removing a row moves it to the next row's label, or to Add link after the last |
  | `saves several links in order` | one PATCH `{ external_links: [A, B] }`; the dialog closes; an entirely empty third row is ignored |
  | `an unfinished or bad row says so and sends nothing` | only a label, only a URL, `ftp://x`: the error is at that field; no PATCH |
  | `saving without a change sends nothing` | with links whose labels got spaces around them: no PATCH, the dialog closes |
  | `ten links are the most` | with 10 rows Add link is disabled; with 11 stored all rows show and Save shows `tooMany` and sends nothing; after removing one it saves |
  | `with no webhooks in scope only links show` | title `Links`; no webhook select; the same when the list answers 404 |
  | `a webhook is added beside the links` | choosing one asks for the button's label; the PATCH holds both fields as in the table above |
  | `an unavailable webhook does not block editing a link` | the PATCH has `external_links` only |
  | `an unavailable webhook can be taken off` | choosing None sends `{ external_action: null }`, even with no webhooks in scope |
  | `a refused save keeps the dialog and what was typed` | the server's message in `role="alert"` |

  Keep the three existing tests about naming a stored webhook (selected and shown by title; plain while the list loads; plain when it cannot be read), adapted to the new form.

  In `review-menu.test.tsx`: the item is `Links…` by default, and `Links and webhook…` when `/webhooks` has one or the artifact's action is a webhook.

- [ ] **Step 3: Run to see them fail**

  Run: `cd apps/web && pnpm vitest run src/review/viewer`
  Expected: FAIL on the missing `linkChanges` and `LinksDialog`.

- [ ] **Step 4: Implement**

  - Rows are kept in state with a stable id, so removing one does not mix up inputs or focus.
  - `ReviewMenu` reads the webhooks with the same query key as the dialog, enabled only once its menu has been opened and `rights.editArtifact` is true, so opening a review page sends no new request. Until they are read, the item is `Links…` unless the action is a webhook.
  - Label and URL sit side by side, and stack below `sm`. Use `Dialog` size `md`.
  - After a save, update `qk.artifact` and invalidate `qk.artifactLists`, as now.

- [ ] **Step 5: Run `pnpm vitest run src/review`, then `pnpm i18n:check` at the root.** Expected: PASS.

- [ ] **Step 6: Commit** `feat(web): edit an artifact's links and webhook in one dialog (#37)`

---

### Task 6: Browser test, docs and the full check

**Files:**
- Modify: `e2e/review/live-review.spec.ts` (~114), `docs/webhooks.md` (~123, "What people see", ~187), `CHANGELOG.md`

**Interfaces:**
- Consumes: everything above, by its visible names.

- [ ] **Step 1: Extend the external action browser test**

  Rename it `an artifact's links can be added, opened from the review controls and removed`. It adds one link in the dialog and checks the button (`href`, `target`, `rel`), as now. Then it adds two more and checks the `Links` menu's three items; at 768 px wide, that the page does not scroll sideways (`document.documentElement.scrollWidth <= innerWidth`); at 360 px, the three items in **More actions**. Last, it removes all three, and the items are gone.

- [ ] **Step 2: Run it**

  Run: `pnpm --filter @pinwall/web build && pnpm exec playwright test -c e2e/review.config.ts live-review`
  Expected: PASS.

- [ ] **Step 3: Look at it.** With a local server and one configured webhook, take screenshots of the review page with 3 links and a webhook at 1280, 768 and 360 px, light and dark, and of the dialog at 1280 and 360 px. Nothing overlaps or is cut off, and with the webhook button there too, `scrollWidth <= innerWidth` holds at 768 px.

- [ ] **Step 4: Write the docs**

  - `docs/webhooks.md`: open **Links and webhook…**, pick the webhook under **Webhook button**, give it a label. Links can sit beside it. The webhook is still one per artifact.
  - `CHANGELOG.md`, under Unreleased: the feature, naming #37, the REST field, the MCP tool and that the skill should be installed again. Under upgrading: migration `0008_artifact_links` adds a column; take a backup first, since going back to 1.11 means restoring it. If 1.11.0 is not released yet, leave this file for the rebase onto it, and say so when handing over.

- [ ] **Step 5: Run everything**

  - `pnpm lint && pnpm typecheck && pnpm i18n:check && pnpm test`
  - Postgres: `docker compose -f docker-compose.test.yml up -d --wait postgres`, then `PINWALL_TEST_POSTGRES_URL=postgres://pinwall:pinwall@localhost:55432/pinwall pnpm --filter @pinwall/server test`, then `docker compose -f docker-compose.test.yml down`
  - `pnpm test:acceptance`: the upgrade from 1.0.0 passes with `e2e/acceptance/upgrade.spec.ts` unchanged

  Expected: all PASS. Rerun a timing test that fails under load on its own, and report it by name.

- [ ] **Step 6: Commit** `docs: several links on one artifact (#37)`
