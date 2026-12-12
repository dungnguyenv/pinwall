# Pinwall — external actions that send a webhook (v1.9) — design

Date: 2026-12-11 · Status: **approved by the owner on 2026-12-11, planned for 1.9** · Issue: #24 (follows #17) ·
Builds on: `2026-11-10-pinwall-design.md` and `2026-11-13-pinwall-personal-spaces-design.md` (both
still binding wherever this document says nothing).

Markers, as in the earlier specs:
- **(owner):** decided by the owner on 2026-12-11.
- **(builder's call):** decided while writing; the owner can change it without a new round.

---

## 1. Why

Since 1.8 (#17), someone who may change an artifact can give it one external action: a button in
the review viewer with a label and an http(s) URL, which opens in a new tab. #24 wants the button to
start a workflow instead. Their case is a Multica autopilot: a reviewer presses "Request update" on
an artifact, the autopilot receives the artifact's context, reads its comments over MCP, makes the
changes and publishes a new version. Multica's webhook needs `POST` with a JSON body.

Two facts from #24 rule out doing this in the browser:

- The webhook URL is itself a credential. Anyone who can see it can start the workflow.
- The endpoint does not answer the browser's CORS preflight, so a page cannot `fetch` it anyway.

The request therefore has to leave from Pinwall's server, and the URL must never reach a browser.

The issue also asks for Grafana-style configuration (method, query, headers, body, context
placeholders), a confirmation before sending, feedback on the result, and an `Idempotency-Key` so a
retry does not start the workflow twice.

## 2. Goals

- A reviewer can press an artifact's button and have Pinwall send a configured HTTP request, with
  the artifact, the version being viewed and the person pressing it filled in.
- The URL, headers and any secret in them stay on the server: never in an API response, the web app,
  a log line or a backup.
- Only the instance admin decides where Pinwall's server may send requests to. **(owner)**
- In `personal` mode, a webhook belongs to the people the admin names: nobody else sees it, attaches
  it or starts it, so personal spaces stay as separate as the personal-spaces spec promises.
  **(owner, §5.2)**
- The existing link button keeps working exactly as it does.

## 3. Non-goals for 1.9

- Requests sent from the browser, or any change to the artifact sandbox.
- A web UI for admins to add or edit webhooks. The admin page lists them, read-only, like every
  other setting. **(owner: approach A, see §4)**
- Retries, queues or delivery history. One press sends one request, once.
- Showing the response body to the person who pressed the button.
- Webhooks triggered by events (publish, comment). Only a person pressing the button sends one.
- Calling MCP tools from artifacts (#23). That comes later and may reuse the request and secret
  handling built here.

## 4. Approaches

| | A. Webhooks in a config file (**chosen, owner**) | B. Webhooks edited in the admin UI, encrypted in the database |
| --- | --- | --- |
| Where they live | `PINWALL_WEBHOOKS` (or `PINWALL_WEBHOOKS_FILE`), JSON | A new table, URL and headers encrypted with `PINWALL_SECRET_KEY` |
| Changing one | Edit the secret, restart | Admin page, no restart |
| Secrets in backups | Never: not in the database | Must be left out of, or re-encrypted in, every backup and space archive |
| Work | Config parsing, admin list, API, viewer | All of A plus migration, CRUD UI, encryption, backup rules |
| Fits today's model | Yes: every setting is an environment variable, secrets may come from `_FILE`, and the catalog promises secrets never reach a backup | No: the first secret stored in the database |

A third option, letting the artifact's editor type the webhook URL as today's link URL, was dropped:
in team mode anyone signed in may edit any artifact's action, so anyone could make Pinwall's server
call an internal address (SSRF) or point a colleague's button at their own endpoint.

B can be added later without breaking A: artifacts refer to a webhook by name either way.

## 5. Configuration

### 5.1 The setting

One new variable, `PINWALL_WEBHOOKS`, marked **secret** in the catalog, so `PINWALL_WEBHOOKS_FILE`
works and the admin page never shows its value. Unset means no webhooks, and the action dialog
offers only links, as in 1.8. Section: a new `actions` section, or `general` if a section for one
variable looks odd. **(builder's call)**

Its value is JSON:

```json
{
  "webhooks": [
    {
      "name": "multica-autopilot",
      "title": "Multica autopilot",
      "owners": ["lead@example.com"],
      "method": "POST",
      "url": "https://multica.example/api/autopilot/webhooks/7f3c…?source=pinwall",
      "headers": { "Authorization": "Bearer ..." },
      "body": {
        "artifact_id": "{{artifact.id}}",
        "artifact_name": "{{artifact.name}}",
        "review_url": "{{review_url}}",
        "version": "{{version.number}}",
        "requested_by": "{{user.email}}"
      }
    }
  ]
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `name` | yes | `^[a-z0-9][a-z0-9-]{0,39}$`, unique. What artifacts store. Never change it once artifacts use it. |
| `title` | no | 1–64 characters, shown to editors when they pick a webhook. Defaults to `name`. |
| `owners` | `personal` mode: yes. `team` mode: refused | Non-empty list of email addresses. See §5.2. |
| `method` | no | `POST` (default), `PUT`, `PATCH` or `GET`. |
| `url` | yes | Absolute `https:` URL, no user or password part. `http:` only with `PINWALL_WEBHOOKS_ALLOW_HTTP=true`, warned about at start, like `PINWALL_OIDC_ALLOW_HTTP_ISSUER`. **(builder's call)** |
| `headers` | no | Object of string values. Static: no placeholders (§5.3). A name is an HTTP token; a value is printable ASCII, space and tab only (no line break, nothing above U+007E), because `fetch` cannot send other characters. `Host`, `Content-Length`, `Connection`, `Transfer-Encoding` and `Idempotency-Key` are refused. |
| `body` | no | Any JSON value. Sent as `application/json` (a `Content-Type` in `headers` wins). Not allowed with `GET`. |

Pinwall refuses to start when the JSON does not parse or a webhook breaks a rule, naming the webhook
and the field, as for every other setting. At most 50 webhooks; the value at most 64 KiB.
**(builder's call)**

### 5.2 Who may use a webhook **(owner: option 2, 2026-12-11)**

In `team` mode every webhook serves the whole instance, as everyone already sees every project.
`owners` is refused there, so a config does not look scoped when it is not.

In `personal` mode `owners` is required: Pinwall refuses to start when a webhook lacks it, so a
webhook is never open to the whole instance by mistake. A webhook is **in scope** for an artifact
when the owner of the artifact's project is one of its `owners`. Emails match ignoring case, and
only when the owner's email is verified, as `PINWALL_ADMIN_EMAILS` does. A project without an owner
is in no webhook's scope.

- **Seeing it:** `GET /webhooks?project_id=` lists only the webhooks in scope for that project
  (§7.1).
- **Attaching it:** setting a webhook action needs the webhook to be in scope for the artifact, on
  top of today's right to change the action.
- **Starting it:** anyone who may open an artifact in the review viewer may press its button, as
  long as the webhook is still in scope. This includes people the project is shared with and, for
  a project its owner made visible to everyone (`0004_everyone`), everyone who signs in: the owner
  chose to show the artifact and its button. **(builder's call)**
- **Out of scope later:** artifacts cannot move between owners' projects in `personal` mode, but an
  admin can transfer a project to another owner, and an owner's email can change or be dropped from
  `owners`. The artifact then keeps the webhook's name and the button shows as unavailable, exactly
  like a removed webhook (§8.2); it works again once the scope is restored.
- A project owned by an account without a verified email (a local password account) is in no
  webhook's scope.

The admin page lists each webhook's `owners` next to its name (§7.4); emails are not secret to the
admin.

### 5.3 Placeholders

Placeholders are `{{name}}`, filled in when the button is pressed:

| Placeholder | Value |
| --- | --- |
| `{{artifact.id}}` | The artifact's id |
| `{{artifact.name}}` | Its name |
| `{{project.id}}` | Its project's id |
| `{{review_url}}` | Its review link, `…/a/<id>` (what `links.review` gives) |
| `{{version.id}}` | The id of the version the person is viewing |
| `{{version.number}}` | Its number, as a string |
| `{{user.id}}` | The id of the person who pressed |
| `{{user.email}}` | Their email address, or an empty string |
| `{{user.name}}` | Their display name, or an empty string |

Where they may appear **(builder's call)**:

- **In `url`**: only in the query string, each value percent-encoded. Not in the scheme, host or path,
  so a value can never change where the request goes.
- **In `body`**: only inside JSON string values, and only as a whole value or as part of one. The
  body is filled in as a parsed JSON tree and serialized afterwards, so a value with quotes or
  braces cannot break out of its string. A string that is exactly one placeholder stays a string
  (`"{{version.number}}"` sends `"3"`).
- **Not in `headers`**: headers carry secrets and must not be shaped by artifact data.

An unknown placeholder is a startup error. Text that is not a placeholder passes through unchanged.

There is deliberately no placeholder for the comments: the receiver reads them through Pinwall's MCP
or API with its own token, which also keeps the request small.

## 6. What an artifact stores

The existing `artifacts.external_action` column (JSON text, migration 0007) holds one of two shapes:

```ts
{ label: string, url: string }       // a link, as in 1.8
{ label: string, webhook: string }   // a webhook, by name
```

No migration. The shared `ExternalAction` schema becomes a union of the two. A Pinwall older than 1.9
reading a webhook action does not recognize it and shows no button (`readExternalAction` drops what
does not parse), so downgrading is safe.

Setting a webhook action checks that the name exists in the current configuration and, in
`personal` mode, is in scope for the artifact (§5.2). Reading one does not: when a webhook is later
removed from the config or falls out of scope, the artifact keeps the name, and the button shows as
unavailable (§8.2) until the admin restores it or an editor changes the action. Space
archives copy the column as it is, and a restore on another instance behaves the same way.

Who may set or remove an action is unchanged: anyone signed in in team mode; in personal mode, the
project's owner or the editor who published the artifact.

## 7. Server

### 7.1 Routes

`GET /api/v1/webhooks?project_id=` → `{ items: [{ name, title }] }`
- Any signed-in person who may see the project (404 otherwise). Only names and titles, never URLs,
  methods, headers, bodies or owners.
- `team` mode: every webhook. `personal` mode: only those in scope for the project (§5.2).
- Sorted as in the config.

`POST /api/v1/artifacts/{id}/action` → run the artifact's webhook action
- Body: `{ version_id: string, idempotency_key: string }`. The key is a UUID the web app makes when
  the confirmation opens (§8.2).
- Who: any signed-in person who may open the artifact in the review viewer. Share-link readers and
  API tokens without a person behind them cannot. **(builder's call:** an agent with a person's
  token may, as that person.)
- Checks, in order: the artifact exists and the person may see it (404 otherwise, as for `GET`); its
  action is a webhook (409 `not_a_webhook`); the webhook is configured and, in `personal` mode, in
  scope for the artifact (409 `webhook_missing` for both, so the answer does not reveal which);
  `version_id` is a version of this artifact (404); the rate limit (429, `Retry-After`).
- Answer: `200 { result: 'sent', status: <receiver's HTTP status> }` when the receiver answered
  2xx. Failures are the usual `ErrorBody` with a `details.outcome`: `502 bad_gateway` with
  `details.outcome: 'refused'` and `details.status` for any other status, or with
  `details.outcome: 'unreachable'` when the connection failed (or the request could not be built);
  `504 gateway_timeout` with `details.outcome: 'timeout'`. The receiver's body is never passed on.
- The web app treats any of these as retryable with the same key, and also a bare 502, 503 or 504
  without `details.outcome` (a proxy timing out, a pod restarting), since those say nothing about
  whether the request got through. Other failures (404, 409, 429) are not retried.

`PATCH /api/v1/artifacts/{id}` accepts the webhook shape in `external_action` and answers 400 when
the name is not configured or, in `personal` mode, not in scope (one message for both). Its description, which agents read, says so.

### 7.2 Sending

- `fetch` from the server with the method, URL, headers and body of §5, plus `Idempotency-Key:
  <idempotency_key>` and a `User-Agent` of `Pinwall/<version>`.
- Redirects are not followed (`redirect: 'manual'`): a 3xx counts as refused. **(builder's call)**
- Timeout 10 seconds for the whole request; the response body is read and dropped, at most 64 KiB.
- No retry. The same idempotency key may be sent again by the web app if the person retries from the
  same dialog, so a receiver that honours the key runs once.
- Rate limit with the existing `RateLimiter`: 10 sends per person per artifact per minute.
  **(builder's call)**

### 7.3 Logging

One info line per send: person id, artifact id, version id, webhook name, outcome and status. Never
the URL, headers or body: they may hold secrets or personal data.

### 7.4 Admin page

The configuration page shows `PINWALL_WEBHOOKS` like other secrets (set or not), and below it the
configured webhooks by name, title, method and `owners`, plus the URL's host only. **(builder's call:** the
host lets an admin see where each one goes without showing the secret path or query.)

## 8. Web app

### 8.1 Setting the action

The external action dialog (`external-action-dialog.tsx`) gets a choice between **Open a link**, as
today, and **Send to a webhook**, which shows a list of the titles of the webhooks in scope for the
artifact's project instead of the URL field. With no webhook in scope, the dialog is as in 1.8. An action whose webhook is
missing opens with the name shown as unavailable, so the editor can pick another or remove it.

### 8.2 Pressing the button

Same place as today: in the top bar on wide screens, in the menu on phones.

- A link action opens its URL, as today.
- A webhook action opens a small confirmation: "Send *Request update* for version 3 of *Artifact
  name*?" with Send and Cancel. The web app makes the idempotency key when the confirmation opens.
- While sending, the Send button shows it is busy and the dialog cannot be closed by accident.
- Sent: the dialog closes and a toast says it was sent.
- Refused, timeout, unreachable or a bare 502, 503 or 504: the dialog stays open with the reason in plain words and a
  **Try again** button that sends the same key.
- Webhook missing or out of scope: the button is shown disabled, with a tooltip that this webhook is
  not available here. **(builder's call)**

Share pages (`review/share`) do not use the top bar and show no action, as today.

## 9. Docs, translations, release

- `docs/configuration.md` regenerated from the catalog; a "Webhook actions" section in the authoring
  or install docs with the JSON format, the placeholders and the Multica example **(builder's call
  which file)**.
- Every new string in `en.json` and `zh-Hans.json`.
- `CHANGELOG.md` under Unreleased; released as 1.9.0. Schema unchanged.
- Reply on #24 when it ships, short, with the docs link.

## 10. Tests

- Config: valid file, `_FILE`, every refusal in §5.1, unknown placeholder, http without the opt-in,
  `owners` missing in `personal` mode, `owners` given in `team` mode.
- Scope (`personal` mode): listing, attaching and pressing for the owner, for someone the project is
  shared with, for an everyone project, and refused for a stranger; unverified owner email; project
  transferred to another owner and back; owner removed from `owners`.
- Placeholders: query encoding, JSON escaping of hostile values, numbers kept as strings, nothing
  substituted in headers or in scheme, host or path.
- Route: each check and answer in §7.1, against a local HTTP receiver that records what it got
  (method, headers including `Idempotency-Key`, body); timeout; redirect counted as refused; rate
  limit; no secret in the response or the log lines.
- `GET /webhooks`: no URL, header, body or owner in the answer; filtered by scope.
- PATCH: webhook shape accepted, unknown name refused, link shape unchanged.
- Web: dialog choice, confirmation, success toast, retry with the same key, missing webhook shown
  disabled, phone menu.

## 11. Anti-goals

The feature fails, even if it works, if:

- a webhook URL or header value can be read by anyone but the admin, anywhere;
- anyone other than the admin can make Pinwall's server send a request to an address of their choice;
- in `personal` mode, someone outside a webhook's `owners` can learn it exists, attach it, or start it
  from an artifact outside its owners' projects;
- a double click or a retry starts the receiver's workflow twice when the receiver honours
  `Idempotency-Key`;
- an artifact's data can change where a request goes or which headers it carries.
