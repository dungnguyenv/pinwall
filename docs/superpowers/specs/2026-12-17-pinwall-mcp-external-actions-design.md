# Pinwall — external actions over MCP (v1.10) — design

Date: 2026-12-17 · Status: **approved by the owner on 2026-12-17, planned for 1.10** · Issue: #30 (follows #17 and #24) ·
Builds on: `2026-11-18-pinwall-agent-tools-design.md` and
`2026-12-11-pinwall-webhook-actions-design.md` (both still binding wherever this document says
nothing).

Markers, as in the earlier specs:
- **(owner):** decided by the owner on 2026-12-17.
- **(builder's call):** decided while writing; the owner can change it without a new round.

---

## 1. Why

An artifact can carry one external action: a button that opens a link (#17) or sends a webhook the
admin configured (#24). The web app and `PATCH /api/v1/artifacts/{id}` can set it. The MCP tools
cannot set it or even show it, so an agent that publishes over MCP needs an API token and a separate
REST call to add the button.

## 2. Goals

- An agent can set, replace and remove an artifact's action over MCP. **(owner)**
- It can read the current action, and find which webhooks it may use. **(owner)**
- Permissions and validation are those of the REST API, through the same code.
- Nothing about a webhook reaches the agent beyond what the REST API already shows: name, title and
  whether it is available.

## 3. Non-goals for 1.10

- Setting the action in the publish call itself. Later; see §7. **(owner)**
- Any way for someone other than the admin to add or change a webhook. **(owner)** The reasons are in
  §4 of the webhook spec: the URL is a credential, and a person who can choose it can make Pinwall's
  server call an internal address.
- A tool that presses the button. An action starts when a person presses it.
- Changes to the REST API, the web app or the database.

## 4. Tools

### 4.1 `set_external_action` (new)

Input, one flat object, because some clients handle `oneOf` badly (as for `edit_artifact`):

| Field | Meaning |
| --- | --- |
| `artifact_id` | Required. |
| `label` | The button's text, 1–64 characters. Required with `url` or `webhook`. |
| `url` | Makes a link button: an absolute http(s) URL without credentials. |
| `webhook` | Makes a webhook button: a webhook's name, as `get_project` lists it. |
| `remove` | `true` removes the action. |

Exactly one of `url`, `webhook` and `remove: true` must be given, and `label` does not go with
`remove`. Anything else is a `bad_request` that says so. Removal is an explicit flag, so that a
forgotten field can never remove a button. **(builder's call)**

The tool calls `updateArtifact`, as `PATCH` does. That gives it:

- **Permissions:** anyone signed in, in team mode; in personal mode, the project's owner, or an
  editor on an artifact they published. An artifact the caller cannot see answers 404.
- **Validation:** the shared schemas for the label and URL. A webhook must be configured and in scope
  for the project, with one message for both failures. Over MCP the refusal also says to call
  `get_project` for the names that work.
- **Side effects:** a change moves the artifact's `updated_at`; setting the same action again does
  nothing.

The answer names the new action, the one it replaced if any (so that a mistake can be undone), and
the review link:

```
Set the external action of art_123: button "Request update" sends to the webhook multica-autopilot.
It replaced: button "Open ticket" opens https://tracker.example/T-42
Review page: https://pinwall.example/a/art_123
```

The description says to use the tool only when the user or the project's instructions ask for a
button, and that setting a webhook does not send it. Comments are not such a request: a guest's
comment must not be able to put a link of their choice on the page. Annotations:
`readOnlyHint: false`, `destructiveHint: true` (it can replace or remove a button someone else set),
`idempotentHint: true`, `openWorldHint: false`. **(builder's call)**

No new rate limit: `PATCH` has none either. **(builder's call)**

### 4.2 `get_artifact`

One more line when the artifact has an action, and nothing when it has none:

```
External action: button "Request update" sends to the webhook multica-autopilot
External action: button "Request update" sends to the webhook multica-autopilot (not available here)
External action: button "Open ticket" opens https://tracker.example/T-42
```

"Not available here" is the existing `available: false`: removed from the configuration or out of
scope, without saying which. `list_artifacts` does not show actions, to keep its lines short.

### 4.3 `get_project`

When the project may use webhooks, it lists them by name and title, after the folders:

```
Webhooks an artifact of this project can use (pass a name as webhook to set_external_action):
- multica-autopilot: Multica autopilot
```

The list comes from `webhooksInScope`, so it is what `GET /webhooks?project_id=` gives the same
person. A project with none gets no extra text.

This is instead of a `list_webhooks` tool **(builder's call)**. Agents already call `get_project`
before they publish, and a tool's description costs every session, on servers without webhooks too.
The cost is a few lines per call, at most 50 webhooks.

## 5. Publishing a new version

It already keeps the action: only creating an artifact writes the column, as empty. This holds for
`create_publish_session`, `publish_inline`, `edit_artifact` and restoring a version. No code
changes, but a test pins it, since #30 depends on it.

## 6. Untrusted text

A label and a URL are written by whoever may edit the artifact. They are shown on one line each
(`flatten`), like names and tags.

## 7. Later: the action in the publish call

`create_publish_session` and `publish_inline` could take the action next to `tags` and `folder`, for
new artifacts only. It is left out now because:

- the action has to travel through the publish session and be written with the new artifact, and a
  webhook can fall out of scope between starting the session and uploading;
- both publish descriptions are close to their 350-character limit;
- the gain is one call: publish, then `set_external_action`. Until the second call the artifact is
  there without its button.

## 8. Docs

- `docs/connect-an-agent.md`: the new tool in the table, and a short paragraph on actions.
- `docs/webhooks.md`: an agent can attach a webhook by name over MCP.
- `CHANGELOG.md`, under Unreleased. No upgrade step.
- The skill names the new tool in one line, as a test requires of every tool. It was at 4,991 of its
  5,000 bytes, so a few words elsewhere in it go.

## 9. Tests

- `set_external_action`: a link, a webhook, replacing (the old action is named), removing, and the
  same action twice. Every invalid mix of fields. A bad URL, an unknown webhook.
- Personal mode: owner, editor on their own and on someone else's artifact, viewer; a webhook out of
  scope; someone else's artifact, in `idor-mcp.test.ts`.
- `get_artifact`: no action, a link, a webhook available and not; a label with a line break stays on
  one line.
- `get_project`: no webhooks, some, and only those in scope in personal mode.
- No webhook URL, method, header, body or owner in any tool's text.
- A new version over each publishing path, and a restore, keep the action.
- `TOOL_NAMES`, the 350-character limit and the 4,000-character budget test still hold.

## 10. Anti-goals

The feature fails, even if it works, if:

- an agent can set an action over MCP that the same person could not set over REST;
- a tool's text shows more about a webhook than its name, title and whether it is available;
- publishing a new version drops or changes the action;
- an existing button is replaced without the answer saying what it was.
