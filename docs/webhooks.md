# Webhook actions

How to let an artifact's button send one HTTP request to a service you run, such as an agent that
picks the artifact up when a reviewer asks for an update. You, the operator, define the webhooks, and
you may let project owners [add their own](#webhooks-project-owners-add); editors only pick one.

- [How it works](#how-it-works)
- [Define webhooks](#define-webhooks)
- [Placeholders](#placeholders)
- [Who can use a webhook](#who-can-use-a-webhook)
- [Webhooks project owners add](#webhooks-project-owners-add)
- [What people see](#what-people-see)
- [Limits](#limits)
- [Example: a Multica autopilot](#example-a-multica-autopilot)
- [Writing the receiver](#writing-the-receiver)

## How it works

An artifact can have one action: a labeled button in the review controls. In 1.8 it could only open
a link. Now an editor can also choose **Send to a webhook**, and pick one of the webhooks you
defined. When someone presses the button and confirms, the Pinwall server sends the request, not the
browser. The URL, headers and body, which may hold a token, stay on the server and are never sent to
the browser. The editor sees only each webhook's title.

Your webhooks live in the `PINWALL_WEBHOOKS` setting. With none set, and none
[added by the project's owner](#webhooks-project-owners-add), the action dialog offers only links,
as before. The artifact stores the webhook's `name`, so do not rename a webhook that artifacts use.

## Define webhooks

`PINWALL_WEBHOOKS` is JSON with one key, `webhooks`, a list of at most 50 webhooks and at most
64 KiB in all. The value may hold tokens, so it is a secret setting: you can give it as
`PINWALL_WEBHOOKS_FILE`, the path of a file that holds the JSON, and the admin page never shows it.
Under **Admin, Configuration** it lists each webhook by name, title, method, owners and the host of
its URL only. Changing it takes a restart. With the Helm chart, name it under `secretFiles` like the other secret
settings.

```json
{
  "webhooks": [
    {
      "name": "request-update",
      "title": "Request update",
      "method": "POST",
      "url": "https://agent.example/hooks/pinwall?source=pinwall&artifact={{artifact.id}}",
      "headers": { "Authorization": "Bearer ..." },
      "body": {
        "artifact_name": "{{artifact.name}}",
        "review_url": "{{review_url}}"
      }
    }
  ]
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `name` | yes | 1 to 40 lowercase letters, digits and dashes, starting with a letter or digit. Unique. Artifacts store it, so do not change it once artifacts use it. |
| `title` | no | 1 to 64 characters, shown to editors when they pick a webhook. Defaults to `name`. |
| `owners` | personal mode: yes. Team mode: refused | A list of email addresses. See [who can use a webhook](#who-can-use-a-webhook). |
| `method` | no | `POST` (the default), `PUT`, `PATCH` or `GET`. |
| `url` | yes | An absolute `https://` URL with no user name or password: put credentials in a header. `http://` only with `PINWALL_WEBHOOKS_ALLOW_HTTP=true`, for a service on a trusted network, and Pinwall warns at start while one is used. |
| `headers` | no | An object of text values, sent as written. No placeholders. A name must be a valid HTTP header name (letters, digits and ``!#$%&'*+-.^_`|~``). A value must not contain a line break, and may hold only printable ASCII characters, spaces and tabs: a typographic character such as `…` or an accented letter is refused at start. A `User-Agent` you configure is replaced by `Pinwall/<version>`. `Host`, `Content-Length`, `Connection`, `Transfer-Encoding` and `Idempotency-Key` are set by Pinwall or the HTTP client and are refused. |
| `body` | no | Any JSON value, sent as `application/json` unless `headers` sets its own `Content-Type`. Not allowed with `GET`. |

Pinwall refuses to start when the JSON does not parse or a webhook breaks a rule. The message names
the webhook and the field, and never repeats a URL, header or body.

## Placeholders

A placeholder is `{{name}}`, filled in with the artifact and the person when the button is pressed.

| Placeholder | Value |
| --- | --- |
| `{{artifact.id}}` | The artifact's id |
| `{{artifact.name}}` | The artifact's name |
| `{{project.id}}` | The id of its project |
| `{{review_url}}` | Its review link, `https://<your Pinwall>/a/<artifact id>` |
| `{{version.id}}` | The id of the version the person was viewing |
| `{{version.number}}` | That version's number |
| `{{version.publisher.id}}` | The id of the person whose account published that version, or an empty string once the account is gone |
| `{{version.publisher.name}}` | Their display name, or an empty string |
| `{{user.id}}` | The id of the person who pressed the button |
| `{{user.email}}` | Their email address, or an empty string |
| `{{user.name}}` | Their display name, or an empty string |

They may appear in two places only:

- **The values of the URL's query string**, such as `?artifact={{artifact.id}}`. Each value is
  percent-encoded. They may not appear in the scheme, host, path, parameter names or fragment, so
  what an artifact contains can never change where the request goes.
- **String values in `body`**, whole or as part of a string. Pinwall fills them in inside the parsed
  JSON and serializes afterwards, so a name with quotes or braces cannot break the JSON.
  `"{{version.number}}"` is sent as the string `"3"`.

They may not appear in `headers`, because headers carry secrets. An unknown placeholder stops
Pinwall at start. Other text is sent unchanged.

There is no placeholder for the comments. The receiver reads them itself, as described in
[writing the receiver](#writing-the-receiver), which also keeps the request small.

## Who can use a webhook

This section is about the webhooks in `PINWALL_WEBHOOKS`. Those a project's owner adds belong to that
project only, whatever the owner's email: see
[Webhooks project owners add](#webhooks-project-owners-add).

In **team** mode (`PINWALL_VISIBILITY=team`, the default) every member already sees every project,
so every webhook is open to every member, and `owners` is refused.

In **personal** mode every webhook needs `owners`, so that none is open to the whole instance by
mistake. A webhook may be used on an artifact when the owner of the artifact's project is in the
webhook's `owners`. Emails match without regard to case, and only when the owner's email is
verified, as with `PINWALL_ADMIN_EMAILS`. A project owned by a local account without a verified
email, or by nobody, gets no webhook. In particular, the built-in instance owner account, which is
created at setup and has no verified email, never gets webhooks for its projects: sign in with an
account whose verified email is listed in `owners` and use that account's projects.

- Editors see only the webhooks that match their project in the picker, and can attach only those.
- Anyone who may open the artifact in the review viewer may press its button while the webhook still
  matches, including people the project is shared with and, for a project its owner made visible to
  everyone, everyone who signs in. Share-link readers do not get the button.
- If a project moves to another owner, or an owner's email changes or leaves `owners`, the artifact
  keeps the webhook's name and its button turns unavailable. It works again once the webhook
  matches again. The same happens when you remove a webhook from the setting.

Who may set or remove an artifact's action is the same as for a link. An agent connected over MCP
can do it as that person, with `set_external_action` and the webhook's name.

## Webhooks project owners add

In **personal** mode you can let the owner of a project add webhooks to it, without asking you and
without a restart. It is off until you say which hosts they may send to:

```sh
PINWALL_PROJECT_WEBHOOK_HOSTS=agent.example.com,*.hooks.example.com
```

`*.hooks.example.com` stands for every name below `hooks.example.com`, not for that name itself. `*`
alone stands for every public host.

The owner then finds **Webhooks…** in the project's menu and fills in a title, the method, URL,
headers and body, with the same rules and [placeholders](#placeholders) as yours, and with these
differences:

- **`https://` only,** whatever `PINWALL_WEBHOOKS_ALLOW_HTTP` says, and a host name, not an address.
- **Never to an internal address.** Pinwall looks the host up for each request and connects only
  when all its addresses are public. Private, loopback, link-local and other reserved ranges, cloud
  metadata among them, are refused also when they are on your list. People read "could not be
  reached"; the log line has `"blocked":true`.
- **Write-only.** The URL, headers and body are stored encrypted with a key made from
  `PINWALL_SECRET_KEY`. Nobody sees them again, the owner included: the list shows the title, method
  and host, and changing a URL means entering its headers again too.
- **`{{user.email}}` is empty** when the person who pressed the button is neither the owner nor a
  member the owner added, but sees the project because everyone may. The owner does not see their
  email in Pinwall either.
- **At most 10** for each project, and 16 KiB for each request.

Editors find them in the picker after yours. Everything else, who may press the button, the
confirmation and the [limits](#limits), is the same.

A button turns unavailable when its webhook is removed or its host is no longer on your list. It
works again when the host is back. Moving the project to another account deletes its webhooks, as
does restoring a [backup](backup.md) with another secret key. Pinwall logs a line when one is added,
changed or removed, with the person, project, webhook and host.

**Before you use `*`:** a service on a public address that trusts whatever comes from Pinwall's own
address, by an allowlist in a firewall for example, can then be reached by every project owner. List
the hosts instead when you have one.

## What people see

The button sits in the top bar on wide screens and in the menu on phones, after the artifact's links
when it has any. An artifact has at most one webhook button, and up to 10 links beside it.
Pressing it opens a confirmation, "Sends *label* for version *n* of *artifact*", with **Send** and
**Cancel**.

- Sent: the dialog closes and a message says so. Pinwall counts any 2xx answer as sent.
- Anything else, a non-2xx answer (a redirect included), no answer in time, or no connection: the
  dialog stays open and says which, with the status when there is one, and offers **Try again**.
  Try again sends the same `Idempotency-Key` as the first press. A new press of the button makes a
  new key.
- A webhook that is not configured or not available for the project: the button is disabled and
  says so.

## Limits

- The request goes out once, with no retry by Pinwall.
- It must be `https://`, unless you set `PINWALL_WEBHOOKS_ALLOW_HTTP=true`.
- It gives up after 10 seconds for the whole exchange. Redirects are not followed: a 3xx counts as
  refused.
- Pinwall reads at most 64 KiB of the answer and drops it. The answer's body is never shown to
  anyone, so a receiver should not rely on it to tell the person anything.
- One person may send 10 times per artifact per minute. More gets a "try again later" answer.
- Pinwall logs one line for each send with the person, artifact, version, webhook name and outcome.
  It never logs the URL, headers or body, which may hold secrets or personal data.

Pinwall adds an `Idempotency-Key` header with a UUID and a `User-Agent` of `Pinwall/<version>`.

## Example: a Multica autopilot

A Multica autopilot starts when something sends `POST` with a JSON body to its webhook URL. This is
the setting in team mode. The URL and token are in a mounted file, so they are not in the
container's environment:

```sh
PINWALL_WEBHOOKS_FILE=/run/secrets/pinwall-webhooks
```

```json
{
  "webhooks": [
    {
      "name": "multica-autopilot",
      "title": "Multica autopilot",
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

In personal mode, add `"owners": ["lead@example.com"]` to the webhook: it is then available on the
projects that person owns.

An editor then opens **Links and webhook…** in the artifact's review menu, picks
**Multica autopilot** under **Webhook button** and gives the button a label such as
"Request update". The autopilot's agent gets the review link and does the rest.

## Writing the receiver

- **Honour `Idempotency-Key`.** Pinwall sends the same key when a person presses **Try again** after
  an error or a timeout, and the first request may have worked even though Pinwall did not hear back.
  Run the work once per key.
- **Answer quickly** with a 2xx, then work in the background. Pinwall waits 10 seconds at most.
- **Read the comments yourself.** The request carries the artifact id and review link, not the
  comments. A receiver that is an agent reads them through Pinwall's MCP server or API with its own
  token, see [connect-an-agent.md](connect-an-agent.md). It can then reply and resolve them.
- Check the `Authorization` header or whatever secret you put in `headers`. Anyone who knows the
  URL can otherwise call it.
