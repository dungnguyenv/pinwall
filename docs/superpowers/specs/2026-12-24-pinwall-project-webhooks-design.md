# Pinwall — webhooks a project owner adds (v1.12) — design

Date: 2026-12-24 · Status: **approach and rules approved by the owner on 2026-12-24, planned for 1.12** · Issue: #43 (follows #24 and #37) ·
Builds on: `2026-12-11-pinwall-webhook-actions-design.md` and
`2026-12-23-pinwall-external-links-design.md` (both still binding wherever this document says
nothing).

Markers, as in the earlier specs:
- **(owner):** approved by the owner on 2026-12-24.
- **(builder's call):** decided while writing; the owner can change it without a new round.

---

## 1. Why

A webhook can only be defined in `PINWALL_WEBHOOKS`. When a project owner wants the review button to
reach their own agent or MCP server, the admin has to add an entry with that person's URL and token,
and restart Pinwall. #43 asks that the project's owner can add such a webhook in the app.

The 1.9 spec kept webhooks with the admin for three reasons: a webhook URL and its headers are
credentials, Pinwall's server must not be sent to arbitrary addresses, and secrets stayed out of the
database. This design answers each one instead of dropping it.

## 2. Goals

- The owner of a project can add, change and remove webhooks for that project, without the admin and
  without a restart.
- The admin decides whether this is possible at all, and for which hosts. **(owner)**
- The URL, headers and body never leave the server once saved, not even to the owner. **(owner)**
- Webhooks in `PINWALL_WEBHOOKS` keep working exactly as they do. **(owner)**

## 3. Non-goals

- Team mode. Everyone there has an owner's rights in every project, so turning this on would let
  everyone define webhooks. **(owner)**
- Reaching internal services. Those stay in `PINWALL_WEBHOOKS`. **(owner)**
- Creating or changing webhooks over MCP. An agent can attach one that exists. **(owner)**
- One webhook shared by all of a person's projects.
- An admin screen for owners' webhooks, a "send a test" button, or delivery history.

## 4. Approaches

| | A. The owner adds it, the admin limits the hosts (**chosen, owner**) | B. The owner asks, the admin approves each | C. The webhook belongs to a person |
| --- | --- | --- | --- |
| Admin's work | Once | For every webhook: what #43 wants to end | Once |
| Safety | Host list, plus a block on internal addresses | Strictest | As A |
| Who may use it | People in the project, as today | As A | Unclear once projects are shared |
| Cost | Secrets in the database, encrypted | A, plus a review queue | A, plus rules for sharing |

## 5. Turning it on

`PINWALL_PROJECT_WEBHOOK_HOSTS`, a comma-separated list. Unset (the default) means off. An entry is:

- a host name, `agent.example.com`, which allows exactly that host;
- `*.example.com`, which allows every host below `example.com`, at any depth, but not
  `example.com` itself;
- `*`, which allows every public host.

Any port is allowed. Letter case is ignored. Pinwall refuses to start when an entry is none of these
(an address, a URL, a port), and when the variable is set with `PINWALL_VISIBILITY=team`.

The list is checked when a webhook is saved and again when it is used. Narrowing it therefore makes
the webhooks it no longer covers unavailable at once, and widening it brings them back.

The public configuration says `project_webhooks: true` when this is on, so the web app can show the
entry. It does not say which hosts.

## 6. Data

Migration `0009_project_webhooks` adds one table:

| Column | |
| --- | --- |
| `name` | Primary key. Made by Pinwall: `wh-` and 20 random characters. What artifacts store. |
| `project_id` | The project; deleting it deletes the webhook |
| `title` | 1–64 characters, shown to people |
| `method`, `host` | In the clear: what the owner's list shows, and what the host list is checked against |
| `sealed_request` | `{ url, headers, body? }` as JSON, encrypted |
| `created_by`, `created_at`, `updated_at` | |

**The name is generated (builder's call).** An artifact stores a webhook's name, and the names in
`PINWALL_WEBHOOKS` are the admin's. A generated name cannot be mistaken for one of those, needs no
"name taken" error, and lets the owner change the title freely.

**Encryption** uses `encryptString` (AES-256-GCM) with a key derived from the instance's secret key
for the purpose `project-webhook:<project id>:<name>`, so a sealed value copied to another row does
not open. A value that cannot be opened makes the webhook unavailable, never an error page.

**Backups** carry the table; the key is never in a backup. Restoring onto another secret key drops
the rows and warns with their number, because nothing could read them. The artifacts keep their
buttons, shown as unavailable. **(owner)**

**Transfer:** `pinwall transfer` deletes the webhooks of the projects it moves, so that the new owner
cannot use the previous owner's tokens. **(owner)** It says how many.

## 7. REST API

All under `/api/v1/projects/{id}/webhooks`, personal mode only (404 in team mode, like the member
routes), and only for the project's owner: 403 for a member, 404 for anyone else.

| Route | |
| --- | --- |
| `GET` | `{ items: [{ name, title, method, host, available, created_at, updated_at }] }`, oldest first |
| `POST` | `{ title, request }` → 201 with the item |
| `PATCH …/{name}` | `{ title?, request? }` → 200 with the item |
| `DELETE …/{name}` | 204 |

`request` is `{ method?, url, headers?, body? }`, with the fields, defaults and placeholders of
`PINWALL_WEBHOOKS`. It is replaced as a whole. That is what makes a new URL need its headers again:
nobody can point a stored token at another address. **(owner)**

- The checks of the 1.9 spec apply, with the same code. On top of them: `https:` only, whatever
  `PINWALL_WEBHOOKS_ALLOW_HTTP` says; the host must be a name, not an address; and the list of §5
  must allow it. A refusal is 400 with `details.field` (`url`, `headers`, `body`), and never repeats
  the URL, a header value or the body.
- At most 10 webhooks per project **(owner)**; one more is 409 with `details.reason`
  `too_many_webhooks`.
- The URL is at most 2,048 characters, there are at most 20 headers, and the whole request is at most
  16 KiB as JSON. **(builder's call)**
- With the setting off, `POST` and `PATCH` answer 400. `GET` and `DELETE` keep working, so an owner
  can still remove a stored secret. **(builder's call)**
- One log line for each change, with the person, project, webhook name and host.

`GET /webhooks?project_id=` and `get_project` over MCP list these webhooks after the admin's, by name
and title. `set_external_action`, `PATCH /artifacts/{id}` and `POST /artifacts/{id}/action` take them
as they take the admin's, with the same rights and limits. An artifact moved to another project
shows its button as unavailable, since the webhook belongs to the first one.

## 8. Sending

A webhook from a project is sent only to a public address:

- Pinwall resolves the host itself and connects to an address it has checked. The check is part of
  the connection, so a name that changes between a check and the request gains nothing.
- If any address of the host is not public, nothing is sent. Not public: private, loopback,
  link-local (cloud metadata), shared (100.64.0.0/10), multicast, documentation, benchmark and
  reserved ranges; in IPv6 everything outside 2000::/3, and inside it the 6to4, Teredo and
  documentation ranges.
- Redirects are not followed and proxy variables are not used.
- The person sees "could not be reached", as for a host that is down. The log line says
  `blocked: true`.

The admin's webhooks are sent as before and may reach internal addresses.

`{{user.email}}` is filled in only when the project's owner sees that email in Pinwall: for the
owner and the members they added. For someone who sees the project because everyone may, it is empty,
or a button would tell the owner what the members list does not.

What this does not stop: a service on a public address that trusts requests from Pinwall's own
address. An admin with such services lists hosts instead of using `*`. The docs say so.

## 9. Web app

The project's menu gets **Webhooks…** for its owner, when the public configuration says so. It opens
a dialog:

```text
Webhooks of Design reviews                                   ×
  My agent                                   [Edit] [Remove]
  POST · agent.example.com
                                             [Add webhook]
```

- **Add** shows a form in the same dialog: title, method, URL, headers as rows of name and value, and
  the body as JSON. The body starts with the artifact's id, name, review link and version, which most
  receivers want. `GET` has no body field.
- **Edit** shows the title, with **Replace the request** switched off. Switched on, it shows the
  empty request form, and says that the saved one cannot be shown and will be replaced.
- **Remove** asks first, and says that buttons using it stop working.
- A webhook whose host is no longer allowed says so in the list.

## 10. Tests

- Config: each kind of entry, refusals, team mode.
- Host matching, including `evil-example.com` and `example.com` against `*.example.com`.
- Address check: one address from each range above, IPv4-mapped IPv6, and ordinary public ones.
- Sending: a name resolving to loopback is never connected to; one public and one private address is
  blocked; an address literal is blocked; redirect, timeout and the 64 KiB limit as for the admin's.
- Routes: every check of §7; owner, editor, viewer, stranger, team mode, setting off; the URL, header
  values and body in no answer and no log line.
- Scope: listed, attached and run by an editor; unavailable after the host list narrows, after
  deletion, after a move, after a transfer, with an unreadable sealed value.
- Backup and restore with the same key and with another; an archive from before the table.
- Web: list, add, edit with and without the request, remove, refusals shown at their field, no entry
  when off or when not the owner.

## 11. Anti-goals

The feature fails, even if it works, if:

- a saved URL, header value or body can be read back by anyone, anywhere;
- an owner can make Pinwall's server connect to an address inside the admin's network;
- a stored token can be sent to a host other than the one it was saved for;
- an instance that does not set the variable behaves differently from 1.11.
