# Changelog

Every release of Pinwall, newest first. See the [release version policy](CONTRIBUTING.md#release-versions).

## Unreleased

### Upgrading from 1.10

- Pinwall applies `0008_personal_storage` on startup. It adds the `artifact_storage_grants` and
  `artifact_storage_entries` tables for per-user personal storage on HTML artifacts. Take a backup
  before upgrading; backups made before `0008_personal_storage` restore into newer installations
  with empty personal storage tables. To return to 1.10, restore a pre-upgrade backup into an empty
  1.10 installation.

### Added

- **Library item action menu and per-artifact default open mode.** Every artifact card and row in
  All artifacts, projects, folders, and search results now offers a compact three-dot menu with up
  to five actions based on your permissions: **Open standalone** (new tab for current HTML
  artifacts), **Copy review link**, **Move…**, **Edit tags…**, and **Delete artifact…** (with
  confirmation, staying on the current list and filters). On the review page of a current HTML
  artifact, **More actions → Default open mode…** lets each signed-in user choose per artifact in
  that browser whether clicking it in the library opens **Review** (default) or **Standalone**
  (`/a/:artifactId/run`), swapping the library menu's first item to **Open in review**.
- **Historical version cleanup in the web app and over MCP.** Open **Manage versions…** from the
  review page's version menu to select and delete one or more older versions directly without
  opening them first, with a confirmation preview showing the exact versions, storage impact,
  open comments and active pinned share links. Over MCP, `preview_version_cleanup` provides a
  read-only preview (by explicit `versions` or `keep_recent`, paginated by surviving versions) and
  `prune_versions` executes the confirmed batch atomically, refusing if anything changed since the
  preview. Current versions and follow-latest share links are never deleted.
- **Standalone view for HTML artifacts (`/a/:artifactId/run`).** Choose **Open standalone** from the
  review menu on the current version of any HTML artifact to run it in a new tab at a stable,
  bookmarkable address with no Pinwall header, sidebar, comments, pins, or review chrome. It keeps
  the same sandbox, CSP, and login requirement as the review viewer, follows the current version,
  and shares the same per-user personal storage (`window.pinwall.storage`) and per-version consent
  state. Raw links (`/raw`), share links, historical versions, and comparisons remain unchanged.
- **Opt-in personal storage for interactive HTML artifacts.** HTML artifacts that declare
  `<meta name="pinwall-storage" content="1">` can use the asynchronous `window.pinwall.storage` JSON
  KV SDK (`get`, `set`, `delete`, `keys`, with optimistic revisions and quotas) when opened by a
  signed-in user on the current version, in either the review viewer or standalone view. Access is
  isolated per user and artifact over a grant-bound `MessagePort`, off by default, and re-prompts on
  every new version. Manage usage, revoke access and clear your own data per artifact in the review
  menu or under **Settings → Personal storage**. Personal storage is included in `pinwall backup`
  and `pinwall restore`. The Pinwall skill and the MCP tools `get_project` and `whoami` explain how
  to save progress with consent.
- **Move artifacts to another project**, with their links, versions, comments and tags kept. The
  review page's **Move to folder…** is now **Move…** and also offers your other projects. Over MCP,
  the new `move_artifacts` tool moves up to 50 artifacts at once to a project or one of its folders,
  so an agent no longer publishes them again. Who may move what is as it was in the REST API.
  Install the [skill](docs/connect-an-agent.md#installing-the-skill) again to have it name the tool.
- **Who published each version** ([#39](https://github.com/dungnguyenv/pinwall/issues/39)) shows by
  name in the version menu and on the compare page. The REST API gives each version a `publisher`
  with an `id` and a `name`, `get_artifact` says it over MCP, and webhooks can use
  `{{version.publisher.id}}` and `{{version.publisher.name}}`. It is the account, never its email: an
  agent shows as the person it is connected for.

### Changed

- **All artifacts and search name the project of each artifact**
  ([#38](https://github.com/dungnguyenv/pinwall/issues/38)), and its folder when it is in one, on a
  line above the name. The cards did not show it before, and the list view had it in front of the
  version. A project filtered by a tag shows it the same way.

## 1.10.0

### Upgrading from 1.9

- The database schema is unchanged.

### Added

- **`PINWALL_LIVE_STREAMS_PER_ADDRESS`** ([#28](https://github.com/dungnguyenv/pinwall/issues/28))
  sets how many live-update streams one visitor address may hold open, 20 by default as before.
  Raise it when many people reach Pinwall from one address, such as through a VPN or a corporate
  proxy, so that their pages keep their live updates.
- **External actions over MCP** ([#30](https://github.com/dungnguyenv/pinwall/issues/30)). An agent
  can set, replace or remove an artifact's button, a link or a webhook, with the new
  `set_external_action` tool, under the same permissions and checks as the REST API. `get_artifact`
  shows the action, and `get_project` lists the webhooks the project can use, by name and title.
  Install the [skill](docs/connect-an-agent.md#installing-the-skill) again to have it name the tool.

### Changed

- **The return-to-review hint hides after 3 seconds**
  ([#31](https://github.com/dungnguyenv/pinwall/issues/31)), so it no longer keeps covering the
  corner of the artifact. It shows again each time focus enters the artifact.

## 1.9.0

### Upgrading from 1.8

- The database schema is unchanged.

### Added

- **Webhook actions** ([#24](https://github.com/dungnguyenv/pinwall/issues/24)). An admin defines
  webhooks in `PINWALL_WEBHOOKS` (or `PINWALL_WEBHOOKS_FILE`), and an artifact's external action can
  send to one instead of opening a link. Pressing the button asks for confirmation, then the Pinwall
  server sends the request, so a URL or token never reaches the browser. The request carries an
  `Idempotency-Key`, and **Try again** reuses it. With `PINWALL_VISIBILITY=personal`, each webhook
  lists the owners whose projects may use it. See [docs/webhooks.md](docs/webhooks.md).

### Fixed

- **Sign-in with Google works.** Google answered `invalid_client` to the form-encoded client id
  and secret that Pinwall sent in the `Authorization` header. The new setting
  `PINWALL_OIDC_TOKEN_AUTH_METHOD=client_secret_post` sends them in the request body instead, and
  the Google recipes in [docs/sign-in.md](docs/sign-in.md#google) now set it. The default,
  `client_secret_basic`, keeps other identity providers as they were.

## 1.8.1

### Upgrading from 1.8.0

- The database schema is unchanged.

### Fixed

- **PDFs are easier to identify as view-only.** A version whose main file is a PDF shows
  **PDF · View only** in library cards and rows and in the review header, so readers can tell
  that it supports viewing only before looking for pins or comments. On phones, the badge sits
  below the review controls. HTML and Markdown versions also show their format.

## 1.8.0

### Upgrading from 1.7

- Pinwall applies `0006_saved_shares` and `0007_artifact_action` on startup. They add the
  saved-share table and optional action fields for artifacts. Take a backup before upgrading.
  To return to 1.7.0, restore the pre-upgrade backup into an empty 1.7.0 installation.

### Added

- **Simplified Chinese translation** ([#6](https://github.com/dungnguyenv/pinwall/issues/6)).
  The web app can show its pages in Simplified Chinese (`zh-Hans`), following the browser's language
  or the choice under Settings → Profile → Language. Strings not translated yet fall back to English.
- **Saved share links** ([#18](https://github.com/dungnguyenv/pinwall/issues/18)). Sign in from a share
  link, save it to your account, or open the version on screen in the internal review if you have access.
- **External actions** ([#17](https://github.com/dungnguyenv/pinwall/issues/17)). Artifact editors
  can add a labeled button that opens an HTTP or HTTPS URL from the review controls.

### Fixed

- **Keyboard focus in review** ([#19](https://github.com/dungnguyenv/pinwall/issues/19)). Press
  Alt+Shift+R from an artifact that supports the shortcut to return to Pinwall's review controls.

## 1.7.0

### Upgrading from 1.6

- The database schema is compatible with 1.6.0.

### Added

- **Install Pinwall as an app.** The browser can install Pinwall and open it in its own window.
  Opening an app page without a connection shows a page with a retry link.

## 1.6.0

### Upgrading from 1.5

- **No migration.** Tags have been stored since 1.0; the database stays as 1.5.0 left it, so going
  back to 1.5.0 is only a matter of running the older image.

### Added

- **Tags in the web app** ([#13](https://github.com/dungnguyenv/pinwall/issues/13)). Cards and list
  rows show an artifact's first three tags, then how many more. The review page shows a tag icon
  with the count beside the version: whoever may change the artifact opens **Edit tags…** with it,
  or from the menu beside **Move to folder…**, where the tags are chips to remove and a field adds
  more on Enter or a comma, as they will be stored (lower case, blanks collapsed), with the
  project's tags suggested as one types; anyone else sees the list. The project page, a folder's
  page and All artifacts filter by one tag at a time from a row of the tags of what they list, the
  most used first with their counts. The tag is in the address (`?tag=`), so a filtered view can be
  linked, and on the project page a tag gathers every artifact that carries it, whatever folder it
  is in. In the REST API, `GET /api/v1/tags` counts the tags of what `GET /api/v1/artifacts` lists
  with the same `project_id` and `folder_id`, at most 100, the most used first.

### Changed

- **Closing the comment panel hides the pins** ([#12](https://github.com/dungnguyenv/pinwall/issues/12)).
  On a computer, the pins on the page follow the comment panel, on the review page and on a share
  link: with the panel closed the page is clean, and opening it brings back the pins of the chosen
  filter. Comment mode shows them too, and a comment being written keeps its pin. Full screen keeps
  them as the panel's setting says. On a phone, where comments open as a sheet over the page, the
  pins stay as before.

## 1.5.0

### Upgrading from 1.4

- **One migration, `0005_folders`,** which adds the table `folders` and the column
  `artifacts.folder_id` (null for every artifact, so each one stays at the top of its project).
  Pinwall runs it when it starts; there is nothing to do. 1.4 refuses a database that has it, so
  take a backup first: going back to 1.4.0 means restoring that backup. A backup made by 1.4
  restores into this version, with every artifact at the top of its project.

### Added

- **Folders inside a project** ([#8](https://github.com/dungnguyenv/pinwall/issues/8)). A project
  can hold folders, one level deep, and an artifact sits in one folder or at the top of the
  project. The project page lists its folders first, and each folder has a page of its own with a
  breadcrumb, its artifacts and an upload that publishes into it. **New folder** on the project
  page makes one, **Rename** and **Delete folder** on the folder's page change it, and **Move to
  folder…** in the review page's menu moves an artifact. Deleting a folder deletes no artifact:
  those in it move to the top of the project. Folders follow the project's access: everyone who
  sees the project sees them, and its owner and editors (everyone in `team` mode) make, rename and
  delete them, not viewers; an artifact moves into a folder for whoever may change it. A name is
  once per project whatever its case and cannot contain `/`, and a project holds at most 200
  folders. The review page and the artifact lists show "Project / Folder". In the REST API, `GET`
  and `POST /api/v1/projects/{id}/folders`, `PATCH` and `DELETE /api/v1/folders/{id}`, `folder_id`
  in `PATCH /api/v1/artifacts/{id}` and as a filter of `GET /api/v1/artifacts` (`none` for the top),
  `folder` on every artifact, and `folder` (a name) or `folder_id` in a new artifact's publish target. Agents publish into
  a folder with the `folder` argument of `create_publish_session` and `publish_inline`, by name
  (made when the project has none of that name); `get_project` lists the folders and
  `list_artifacts` filters by one.

## 1.4.0

### Upgrading from 1.3

- **No migration.** The database stays as 1.3.0 left it, so going back to 1.3.0 is only a matter of
  running the older image.
- **The image carries the PDF viewer**, about 4.3 MB in `/app/pdf-viewer` beside the server. Nothing
  to configure: the viewer and everything it needs are served by Pinwall, never from another site.

### Added

- **PDFs in the review viewer** ([#9](https://github.com/dungnguyenv/pinwall/issues/9)). A PDF
  published as a file, or framed by a page with `<iframe>`, now shows in the review frame in
  Pinwall's own viewer, built on PDF.js, inside the same sandbox as every other page. Pages scroll
  and fit the frame's width, with zoom and the page number in a small bar; their text can be
  selected and their links open in a new tab, and Chinese, Japanese and Korean text reads correctly
  even when the PDF does not embed its font. A PDF is view-only: comment mode is off while it shows
  and the comment panel says so, while the version's other threads still list. Nothing in a PDF
  runs (no scripts, forms or XFA), and **Open raw page** still gives the file itself.
- **Groundwork for translations** ([#6](https://github.com/dungnguyenv/pinwall/issues/6)). The web
  app can show its pages in other languages: a translation is one file,
  `packages/shared/src/i18n/<tag>.json` beside `en.json`. The app starts in the language the
  browser asks for, or the one chosen under **Settings → Profile → Language**, which this browser
  keeps for the sign-in page and share links too. Dates, sizes and numbers follow the language, and
  a string a translation does not have yet shows in English, so a translation stays usable as
  Pinwall gains strings. `pnpm i18n:check`, run in CI, checks each translation's keys, plural forms
  and placeholders against English, and CONTRIBUTING.md explains how to add a language. No
  translation ships yet, so nothing changes on screen until one does; the API, the MCP tools and
  the documentation stay English.

## 1.3.0

### Upgrading from 1.2

- **One migration, `0004_everyone`,** which adds the column `projects.visible_to_everyone`
  (0 for every project). Pinwall runs it when it starts. 1.2 refuses a database that has it, so
  take a backup first: going back to 1.2.1 means restoring that backup, or dropping the column and
  the migration's row in `kysely_migration` by hand.
- **Nothing changes until you turn it on.** `PINWALL_EVERYONE_PROJECTS` is off by default, so
  every project stays as private as it was.

### Added

- **Projects for everyone** ([#2](https://github.com/dungnguyenv/pinwall/issues/2)). In
  `personal` mode with `PINWALL_EVERYONE_PROJECTS=true`, an owner can make a project visible to
  everyone who signs in, from the project's **Members**: everyone else views it and comments as a
  viewer, with nobody to add, and finds it under **Shared with everyone**. Members keep their roles.
  A default project cannot be. With `PINWALL_SHARE_LINKS=approved` only admins and approved people
  can turn it on. A project stays visible to everyone only while its owner can still use Pinwall,
  as their share links do (not blocked, disabled or removed at the identity provider), and, with
  `approved`, is still approved. Turning it off, or the setting, takes effect at once, and `pinwall
  transfer` moves projects private. In the REST API, `PATCH
  /api/v1/projects/{id}` takes `visible_to_everyone`, a project carries `everyone_can_view` (and,
  for its owner, `visible_to_everyone`), and `GET /api/v1/config/public` says
  `everyone_projects: true`. The MCP project tools say "visible to everyone who signs in".
- **Links in comments** ([#4](https://github.com/dungnguyenv/pinwall/issues/4)). A bare `http://`
  or `https://` URL in a comment or a reply is a link that opens in a new tab, on the review page
  and on share links. Other schemes stay text, and the punctuation that ends a sentence stays out
  of the link. Comments are still plain text: the API and the MCP tools return them as written.
- **Comments on the compare page** ([#5](https://github.com/dungnguyenv/pinwall/issues/5)). The
  compare page lists the comments of the two versions with the review page's Open / Resolved / All
  filter: the older version's threads, then those written after it, numbered as each version's
  review page numbers them. A thread resolved in the newer version, or in one between the two, is
  marked, so you can see which comments the change answered. Choosing a thread opens its version's
  review page with the thread selected and its pin shown. On a phone the list opens in a sheet.
  Pins on the compared pages themselves may come later.

## 1.2.1

### Upgrading from 1.2.0

- **No migration.** The database schema, the web app and the MCP tools stay as they are in 1.2.0.

### Changed

- **Adding project members counts only the lookups that could show the owner someone new**
  ([#2](https://github.com/dungnguyenv/pinwall/issues/2)). The `member-lookup` limit, 30 an hour,
  counted every `POST /api/v1/projects/{id}/members`, so an owner bringing 7 people into 26
  projects waited about 6 hours. Now an add is not counted when every account that uses the email
  (or the one picked with `user_id`) is already a member of one of the owner's projects, nor when
  an admin adds someone, since user
  management shows admins every email anyway. Emails the owner has not seen in their projects still
  count, refused ones included, so the limit still holds back probing for accounts. Attempts that
  never look an email up, by someone who is not the project's owner or with a malformed body, no
  longer count either.
- **Choosing a mode.** The open-instance guide compares `team` and `personal` mode for a small
  team, and the members guide says how to bring a team into several projects.

## 1.2.0

### Upgrading from 1.1

- **No migration.** The database schema, the REST API and the web app stay as they are in 1.1.
- **The MCP tool list changed, with no aliases for the old names.** `search_artifacts` is now
  `list_artifacts` with `query`, and `resolve_comment` is now `resolve_comments`, which takes a
  list of threads. An agent with an older copy of the Pinwall skill calls tools that no longer
  exist: copy
  [`skills/pinwall/SKILL.md`](https://github.com/dungnguyenv/pinwall/blob/v1.2.0/skills/pinwall/SKILL.md)
  again, or download it from the **Connect an agent** page.
- **MCP results are text now.** Every tool answers with one text block, with no
  `structuredContent` and no output schema. A script that read the JSON of a tool result has to
  read the text instead.

### MCP tools

- **Text-only results.** Claude Code showed the model a tool's JSON rather than its text, so the
  next steps and the notice that comments are not instructions never reached it there. Every
  client now gets the same text, about half the size of the JSON.
- **`read_file`** reads one file of any version the agent can see, with line numbers: a range of
  up to 2,000 lines, or each line that contains the text of `find`, with 3 lines around it. A
  viewer may read.
- **`edit_artifact`** makes the next version on the server from 1 to 100 operations: `replace`
  text, `write` a text file or `delete` one. Files it does not touch are carried over without
  being sent again. If one operation fails, nothing is stored, and the error names it, with the
  lines where its text would match once whitespace is ignored. It passes the same checks as any
  publish: roles, the `publish` rate limit, the quota and the size limits.
- **`create_download_session`** returns a one-time shell command that downloads a version as a
  tar.gz from the new route `GET /download/:token` and unpacks it into a folder. The URL works
  once, lives as long as an upload URL (`PINWALL_UPLOAD_SESSION_TTL`), and **Revoke now** ends it.
- **Refusals carry the diff to merge.** A `version_conflict` from `create_publish_session`,
  `publish_inline` or `edit_artifact`, and an `edited_on_server` refusal, end with a unified diff
  of what changed, at most 4,000 characters, so the agent can merge without another call. The
  REST API's error bodies are unchanged.
- **A stale copy cannot undo server edits.** A version made with `edit_artifact` records the files
  it changed. A full publish over it through `create_publish_session` or `publish_inline`, or an
  `edit_artifact` `write` that replaces one of those files whole, is refused as `conflict` with
  `details.reason` `edited_on_server`, naming those files, unless the call sets
  `replace_server_edits` to true. An agent sets it once it has merged those files'
  changes into its copy, or when the user asks to discard them. `get_artifact` and
  `list_artifacts` mark such versions "edited on server".
- **`list_comments` shows where each thread sits in the source:** the file and lines in the
  current version, with up to 3 of those lines, for text and element comments on HTML and Markdown
  pages. An element on a page that runs scripts is marked unverified.
- **`resolve_comments` replaces `resolve_comment`.** It resolves 1 to 50 threads in one call, each
  with an optional reply posted first, and answers one line per thread, so one bad id does not
  undo the others.
- **`list_artifacts` takes `query`,** which replaces `search_artifacts`, and each line shows the
  current version id. `get_artifact` lists 3 versions by default, without links for each, plus the
  current version's files (up to 50). `get_project` gives the authoring notes and the inline
  limit, so publishing needs no `whoami` call first. `whoami` shows the account's email.
- **A new rate limit, `mcp-read`:** 600 calls an hour per person, shared by `read_file`,
  `create_download_session` and `list_comments`.
- **Large reads at once are bounded.** `read_file`, `list_comments` when it locates threads, and
  the diff a refusal carries read whole files: a person may run 2 of them at once, and the
  instance 4 (an admin is held to their own 2). Past that, the call is refused with 429
  `rate_limited` and `details.retry_after_seconds`; a refusal that would carry a diff goes out
  without it. `edit_artifact` reads its files only once it holds a publish place, so it counts
  toward the publishes one may run at once.
- **Smaller fixed costs.** Each tool description is at most 350 characters, and the agent skill
  is under 5,000 bytes, from 9.7 KB. The skill gains a section on editing and says what to do on
  `edited_on_server`.

### Fixed

- A Markdown page with many repeated headings took time quadratic in their number to render: a
  200 KB file could hold the server for about a minute on each review page view. Heading ids are
  now made in linear time, and stay the same.

### Known limitations

- Publishes through the REST API and the web app are not checked for server edits, so a script or
  a person who uploads an old copy can still undo an edit made with `edit_artifact`.
- A large first file can use the whole 4,000 characters of a merge diff; the files after it are
  then only counted ("and 3 more changed files"). `read_file` shows them.
- `read_file` and `edit_artifact` take text files only, and an element comment's source lines are
  only a guess on a page whose scripts add or remove elements.

## 1.1.0

### Upgrading from 1.0

- **Nothing changes for your members until you set `PINWALL_VISIBILITY=personal`.** `team` stays
  the default: every member still sees every project, as in 1.0. The other new settings default
  to the 1.0 behavior too: `PINWALL_SHARE_LINKS=members`, no quotas, no abuse contact.
- **A migration, `0003_spaces`, runs when the server starts.** It gives every project an owner: the
  person who created it, or for a project whose creator is unknown the owner account, else the
  earliest active admin, else the earliest user. Take a backup first. A 1.0 backup restores into
  1.1, but 1.0 refuses a 1.1 backup.
- **The per-person rate limits apply in both modes.** See Changed below for the numbers.
- **A very slow upload now fails, in both modes.** One publish may run for at most 10 minutes, or
  for the time `PINWALL_MAX_UPLOAD_BYTES` takes at 64 KiB/s when that is longer, so an upload of
  the largest size that averages under 64 KiB/s ends with 408. See Changed below.
- **Before you set `PINWALL_SHARE_LINKS=approved`, approve the people who publish,** not only those
  who make links. A page opens outside Pinwall's viewer only when the person who published it, or
  in `personal` mode its project's owner, is approved, so the links to other pages stop until then.
- **To switch to personal spaces,** set `PINWALL_VISIBILITY=personal`, restart, and move whole
  spaces with `pinwall transfer --from <user> --to <user>`. Ownership follows the project, so what
  members published into someone else's project stays with that project's owner.
- **Going back to `team` after `personal` is refused** while more than one person owns a project,
  because every member would then see all of their projects. Run
  `pinwall visibility team --confirm` once, then start again.
- New settings: `PINWALL_VISIBILITY`, `PINWALL_SHARE_LINKS`, `PINWALL_QUOTA_BYTES`,
  `PINWALL_QUOTA_ARTIFACTS`, `PINWALL_QUOTA_FILES`, `PINWALL_ABUSE_CONTACT`, `PINWALL_TERMS_URL`
  and `PINWALL_PRIVACY_URL`. On an instance open to the public, also lower
  `PINWALL_MAX_UPLOAD_BYTES` to `50MB`; see Known limitations.
- Read [Spaces, projects and members](https://github.com/dungnguyenv/pinwall/blob/v1.1.0/docs/spaces.md)
  for the people who use a Pinwall, and
  [Running an open instance](https://github.com/dungnguyenv/pinwall/blob/v1.1.0/docs/open-instance.md)
  for the order to change an instance that already holds work.

### Added

- **Personal spaces.** With `PINWALL_VISIBILITY=personal`, each person sees only the projects they
  own and the ones they were added to, and gets a default project of their own. Admins manage
  accounts but do not browse anyone's work. The operator, who can read the database, still can.
- **Project members.** A project's owner adds people by email as editors, who also publish, or as
  viewers, who read and comment. The owner changes a role or removes someone, and everyone but the
  owner can leave. The project appears under **Shared with me**, and an agent connected with the
  person's account sees it too. Removal takes effect at once: the person's open pages and live
  updates stop, and the share links they made in the project are revoked.
- **Approval to share outside Pinwall.** With `PINWALL_SHARE_LINKS=approved`, only admins and the
  people an admin approved can make share links, open raw links or have their pages open as a page
  of their own. Everyone else still reviews inside Pinwall's viewer. Who published a version counts
  too: a version opens outside the viewer only when its publisher, or in `personal` mode its
  project's owner, is approved or an admin, whoever opens it, so adding an approved person or an
  admin to a stranger's project exposes nothing. Taking approval away revokes that person's links.
- **Quotas.** `PINWALL_QUOTA_BYTES`, `PINWALL_QUOTA_ARTIFACTS` and `PINWALL_QUOTA_FILES` cap what
  one person stores, how many artifacts they have and how many files all their versions hold, in
  both modes. A publish that does not fit is refused as `quota_exceeded`, HTTP 413, and leaves
  nothing behind. It is refused before anything is stored when its size is known up front (an
  inline publish, a restore, or an upload whose `Content-Length` alone is too large), and an
  upload stops as soon as its files go over what is left. Admins have no limit, and an admin can
  set other storage and artifact limits for one person. **Settings, Usage** shows a person where
  they stand.
- **Admin tools for an open instance.** **Admin, Users** shows each person's usage and has the
  approval switch, **Set limits…** and **Delete all content** (in `personal` mode). **Share links**
  lists every link that is neither revoked nor expired. **Look up a link** takes a reported share
  link, `/a/…` link or content address and names the artifact, project, owner and version without
  showing the page. From there an admin revokes the link, ends a version's open pages, or deletes
  the version or the artifact. Each of these actions writes one `moderation` line to the log.
- **Delete all my content.** In `personal` mode a person can delete every project they own, with
  its artifacts, comments and share links, after typing their email. Projects others shared with
  them, and their account, stay.
- **Abuse contact, terms and privacy.** `PINWALL_ABUSE_CONTACT` is shown on share pages, on the
  pages for links that are gone or not found, and on the sign-in page, where
  `PINWALL_TERMS_URL` and `PINWALL_PRIVACY_URL` are linked too.
- **For agents.** `whoami` reports the space's usage and quota and whether the account may create
  share links, where those apply. In `personal` mode the project tools show the person's role in
  each project.
- **Two commands.** `pinwall transfer --from <user> --to <user>` moves every project one person
  owns to another, by email or id, in one transaction. `pinwall visibility team --confirm` allows
  `team` mode after `personal` mode.
- **Guides.** Spaces, projects and members; running an open instance; open sign-up with Zitadel and
  Google, or with Google directly; and restoring a 1.0 backup into 1.1.

### Changed

- The publish limit, 60 per 10 minutes for each person, now counts every way to publish: upload
  URLs, inline publishes, web uploads and restoring a version. 1.0 counted only upload URLs.
- New per-person limits: 600 content grants an hour (review, raw links and previews), 30 share
  links an hour, 30 projects an hour, 30 member look-ups an hour, and 60 comment writes per 10
  minutes (new threads, replies, edits, resolves and reopens, over REST and MCP). They count by
  account, across browsers, tokens and addresses, in memory, so a restart clears them.
- At most 2 publishes per person, and 4 on the instance, run at once, restores included. Another
  answers 429 `rate_limited` with `Retry-After: 10`. Admins are exempt from the instance's 4, so
  they can still publish and restore when others hold every place, but each is held to 2 at once.
- One publish may hold its place for at most 10 minutes, or for the time
  `PINWALL_MAX_UPLOAD_BYTES` takes at 64 KiB/s when that is longer: about 24 minutes at the default
  95 MB. Past that deadline it ends with 408 `request_timeout` (`details.reason`
  `publish_deadline`), keeps nothing and gives its place back. This holds in every mode, `team`
  included: an upload of the largest size that averages under 64 KiB/s, which 1.0 took however
  long it ran, now fails with 408.
- A web upload whose body sends nothing for 60 seconds now ends with 408 `request_timeout`, as an
  upload URL's already did.
- Uploaded files go to storage as they arrive, instead of being held whole in memory.
- Review pages carry the annotator only up to 5 MB of HTML, and with at most 50 MB of such pages
  held in memory at once; see Known limitations.
- A `team` instance with an identity provider and no member rule logs a startup warning: anyone the
  provider signs in becomes a member and sees every project.
- The "no roles claim" warning appears only when a member group rule is set. Without one, a
  sign-in token that carries no roles claim is normal.
- Expired content grants are kept for 30 days, where 1.0 removed them when they expired, so that
  **Look up a link** can still name the owner of an address that is reported late.
- The MCP tool descriptions and the agent skill speak of your projects and your default project,
  and say what to do when a publish is refused for quota, for a viewer's role or for missing
  approval.

### Fixed

- A dialog opened while the next page was still loading, such as search opened right after a
  click, lost what had been typed when the page arrived: the page's heading took focus, and the
  dialog took it back with its text selected. The heading now leaves focus in an open dialog.

### Known limitations

- Until an admin approves a person (`PINWALL_SHARE_LINKS=approved`), the nested frames of their
  pages do not display in the review viewer, in either isolation mode. The viewer's sandbox never
  matches the frame policy those pages are served with. Approved people are not affected.
- A share link without comments redirects to the raw page, so that page shows no abuse contact.
  With `PINWALL_SHARE_LINKS=approved`, only approved people can make such links.
- Other JSON routes answer 500, without a crash, when a chunked request body breaks off. Sending it
  again works. An inline publish answers 400.
- **Delete all my content** (`/me/purge`) writes its `moderation` log line before it runs, so the
  line carries no outcome.
- SQLite search ranking (FTS5) uses statistics of the whole index, so text in other spaces can
  change the order, never the membership, of a person's results. PostgreSQL is unaffected.
- A zip upload is still read into memory whole before it is unpacked, up to
  `PINWALL_MAX_UPLOAD_BYTES` (95 MB by default). With four publishes running at once (plus two
  per admin), set
  `PINWALL_MAX_UPLOAD_BYTES=50MB` on an open instance to keep that near 200 MB. Tar and tar.gz
  uploads stream.
- Several accounts can keep the instance's 4 publish places busy, cycle after cycle, each upload
  until its deadline, and everyone but admins gets 429 `server_busy` meanwhile. Blocking an account
  does not stop the uploads it is already running. Block the accounts: their places come back
  within the deadline.
- A review page larger than 5 MB of HTML, or one asked for while 50 MB of review pages are already
  held in memory, is served as it is stored, without the annotator: it takes point comments only,
  not comments on a selected text or element. That second case is never cached, so the next load
  gets the annotator again.
- Restoring a version makes whoever restores it its publisher. When an approved person restores a
  version that someone who is not approved published, the copy can be shared and opened outside
  Pinwall.
- With `approved`, only pages are held inside the viewer, not files. The content addresses
  Pinwall hands to someone who is not approved still serve their files to an image, script,
  stylesheet or `fetch` on any site until they expire (`PINWALL_PREVIEW_TTL`).
- A content address that a share link handed out keeps working until it expires even when the link
  is suspended because of its maker: one who was not approved when the instance switched to
  `approved`, or whom the identity provider no longer admits. The link itself stops at once.
- Content that was revoked or deleted, including by **Delete all my content**, answers 410 and can
  no longer be traced to its owner by **Look up a link**.
- Adding someone to a project needs no consent from them: any owner can add any account with a
  verified email, admins included, and add it again after it leaves.
- `PINWALL_QUOTA_FILES` has no per-person value. An upload checked by its `Content-Length` counts
  an archive's or a form's own bytes, so near the bytes limit it can be refused although its files
  would fit. Comments, projects and kept content grants are bounded by the rate limits, not by a
  quota.

## 1.0.0

### Added

- **Publishing.** An agent asks Pinwall for a one-time upload URL that expires within minutes and
  runs the command it gets back, so no CLI is installed and no long-lived secret sits in the shell.
  An agent without a shell publishes text files inline. A REST API, described by an OpenAPI
  document, serves scripts and CI, and the web app takes a file, a folder or an archive dropped onto
  it. A publish can be a single file or a tar, tar.gz or zip archive, and it is refused with a clear
  reason when it breaks a limit, uses an unsafe path or looks like an archive bomb. A new version
  names the version it replaces, so publishing on top of a newer one is refused.
- **Pages and Markdown.** HTML pages and multi-page sites keep their relative links, nested frames
  and `#anchor` links, in review as on the raw link. Markdown renders as a clean page with a table
  of contents and code highlighting. A publish warns about links that start at the server root.
- **Versions.** Every publish is an immutable, numbered version. Older versions can be restored as a
  new one, and links that follow the current version stay stable. Two versions compare side by side,
  with an overlay slider, as a source diff and as a rendered Markdown diff. Files are stored by
  their SHA-256 and shared between versions. An admin or a publisher can delete an artifact, a
  version or a comment for good, and its links answer "gone" at once.
- **Review.** A review viewer shows the page at desktop, tablet, phone and custom widths, in full
  screen if you like, and switches to a newly published version by itself.
- **Comments.** People pin comments on a text selection, an element or a point. Threads take
  replies and can be resolved and reopened. Anchors find their place again on a new version, and a
  resolved thread shows the version that fixed it. Agents read, answer and resolve the same threads
  over MCP.
- **Sharing.** A share link follows an artifact's current version or shows one version. It can carry
  a password, an expiry and permission to comment, and each link can be revoked alone.
- **Projects and search.** Projects group artifacts and carry instructions that agents read before
  they publish. Artifacts take tags, and full-text search over names, tags and page text ignores
  accents, so "chup anh" finds "chụp ảnh".
- **Agent connection.** An MCP server at `/mcp` with tools for identity and limits, projects,
  artifacts, publishing, comments and share links. Pinwall is the OAuth 2.1 server for its own MCP
  endpoint, with dynamic client registration, PKCE and resource indicators, so a provider never has
  to issue tokens for Pinwall. API tokens serve clients without OAuth. An agent skill for Claude
  Code and setup instructions for Claude Code, Cursor and Codex come with it.
- **Sign-in and access.** A built-in owner account, created with a one-time setup link and a
  passkey or a password, needs no identity provider. Any OpenID Connect provider can be added, with
  roles mapped from a claim such as `groups`, or from lists of verified emails and domains for
  providers like Google that send no groups. Pinwall checks with the provider again at least every
  24 hours, and an admin can end a person's sessions, tokens and share links at once.
- **Content isolation.** Two modes keep artifacts away from the app's session: a sandbox on the app's
  own host, and a separate content domain with one origin per version. The mode is an environment
  variable, and switching it leaves every artifact and share link working.
- **Operations.** One multi-arch (amd64 and arm64) container image that runs as a non-root user on a
  read-only root filesystem, with SQLite and local files by default, or PostgreSQL and S3-compatible
  storage. `pinwall backup` and `pinwall restore` move a whole installation between machines and
  between storage setups. Health and readiness probes, Prometheus metrics on a separate port and JSON
  logs are built in, and nothing is sent to any third party.
- **Configuration.** Infrastructure settings come from environment variables only, and a secret can
  be given as a file too. The admin page shows what the server runs with, and a generated reference
  lists every setting.
- **Deployment and release.** A hardened Helm chart that refers to the image by digest, and Docker
  Compose examples for SQLite and for PostgreSQL with S3. Release images and charts are signed and
  come with provenance attestations. The image also has an SBOM attestation for each platform,
  linux/amd64 and linux/arm64, and ships a list of its third-party licenses.

### Known limitations

- On identity providers that ignore `prompt=select_account`, such as Keycloak, "Not you?" on the
  agent consent page signs the same account back in. Sign out at the provider first.
- The version pickers of the compare screen list the newest 50 versions. To compare an older one,
  put its number in the address (`?from=<n>&to=<n>`).
- The rendered Markdown diff does not show the artifact's own images, since it runs in a sandbox
  with no address to load them from. The side-by-side view shows them.
- The compare screen does not follow live updates: reload it to see a version published since it
  opened.
- The review page shows the first 1000 comment threads of an artifact, the oldest first. The API
  and the MCP tools list them all.
- Search finds the words in the first 5 MB of each HTML page and the first 200 KB of each Markdown
  file, at most 20 MB per version, and up to 200,000 characters of text per version. Words past
  that are in the page but not in search.
- A page in a nested frame whose own Content-Security-Policy blocks the annotator cannot be
  commented on. The page the viewer opens still takes point comments when its policy blocks the
  annotator.
- After **Revoke now**, a live-update stream the person already has open is checked again within
  25 seconds, and can bring them new comments until then.
