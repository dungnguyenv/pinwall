# Pinwall — pages that call MCP tools — design

Date: 2026-12-29 · Status: **draft, proposed for review, not approved** · Issue: #23 (builds on #24) ·
Builds on: `2026-11-10-pinwall-design.md`, `2026-11-13-pinwall-personal-spaces-design.md` and
`2026-12-11-pinwall-webhook-actions-design.md` (all still binding wherever this document says
nothing).

Markers: **(agreed)** with the owner in #23 · **(proposal)** for the owner to accept or change.

---

## 1. Why

People build dashboards in Claude Desktop that fetch live data through MCP connectors, for example
their open Linear issues, and want to share them on Pinwall. Each colleague should see live data
with **their own** permissions in the outside system, not the publisher's.

Claude Desktop gives such pages `window.cowork.callMcpTool(name, args)`. The sample in #23 calls
`mcp__Linear__list_issues` that way and falls back to static data without `window.cowork`. In
Pinwall it always falls back today.

#23 settled who does the two hard parts:

- **Per-viewer sign-in to each MCP server (OAuth):** an outside MCP runtime, for example AWS
  AgentCore Gateway. Pinwall does not rebuild it. **(agreed)**
- **Telling the runtime who the viewer is:** Pinwall signs a short-lived JWT for the signed-in
  viewer, with the runtime as audience, and publishes its keys. **(agreed)**

The runtime side of this design was checked end to end on AgentCore Gateway before writing code:
tokens, per-tool policy, connecting an account, forwarded connect links (Appendix A).

## 2. Goals and non-goals

Goals:

- A page that calls `window.cowork.callMcpTool` works in the review viewer after adding one meta tag.
  New pages can use the neutral `window.pinwall.mcp.callTool` (§9).
- Each call runs as the viewer, through a runtime the admin configured.
- A page calls only tools it declares, the admin allows and the viewer approved. **(agreed)**
- Read-only tools only. **(agreed)**
- Runtime-agnostic: Pinwall speaks MCP and signs a standard JWT. No vendor SDK, no new dependency.
- Off by default.

Not in scope: tools that change data, now or as a planned follow-up (the feature is read-only by
design); storing anyone's outside tokens in Pinwall; calls from share-link visitors, the share
page, the standalone view or agents; streaming or calls over 30 seconds; MCP resources, prompts,
sampling or form elicitation; sending the viewer's email; an admin UI for editing the
configuration.

## 3. Approach **(agreed)**

Pinwall's server calls the runtime, not the browser. The page asks the viewer, the viewer asks
Pinwall's server, and the server checks everything, mints the token and makes the MCP call. The
token never reaches a browser, so neither the page nor a script injected into the app can replay it,
and every check runs in the one place that cannot be bypassed. The cost is a held connection per
call, bounded by a 30-second timeout and rate limits. It reuses what #24 built: server-side requests,
configuration as a secret, rate limits. The MCP client is `@modelcontextprotocol/sdk`, already a
dependency.

## 4. The viewer token

### 4.1 Claims **(proposal)**

An ES256 JWT, minted for each call, sent as `Authorization: Bearer` on that call's requests only.

| Claim | Value |
| --- | --- |
| `iss` | `<PINWALL_PUBLIC_ORIGIN>/viewer-tokens` |
| `sub` | The viewer's Pinwall user id |
| `aud` | The runtime's `audience` (§6.1) |
| `iat`, `exp` | Now, now + 120 seconds |
| `jti` | Random; a log correlation id, not replay protection (one token covers all requests of a call) |
| `client_id` | `pinwall` (AgentCore's `allowedClients` checks it) |
| `pinwall_artifact`, `pinwall_version` | The page making the call |
| `pinwall_tool` | The runtime's name of the one tool this token is for, e.g. `linear___list_issues` |

- **120 seconds:** AgentCore refuses tokens with less than about 61 seconds left, and checks every
  request of a call that lasts up to 30 seconds. A leaked token can be replayed for the same tool and
  viewer within that window; that is the accepted remainder.
- **One tool per token**, so a token leaked from a runtime's logs does not open the viewer's other
  tools, provided the runtime enforces it (§4.3).
- **Only `sub`** identifies the viewer; no email or name is sent. No scopes or roles: the runtime
  decides what the viewer may do outside.
- **The runtime is trusted.** It holds every viewer's outside sign-in; the docs say so.

### 4.2 Key and discovery **(proposal)**

- The key is derived from `PINWALL_SECRET_KEY` (`deriveKey(secret, 'viewer-token-signing')` as a
  P-256 scalar) and signed with `node:crypto`. No key file, no table, no JOSE library; replicas
  already share the secret. `kid` is the RFC 7638 thumbprint.
- Rotating `PINWALL_SECRET_KEY` rotates this key, and calls fail until the runtime refetches the
  keys. The docs list that among the effects of rotation. Side-by-side keys can come later.
- Served only while the feature is on, public, cached for an hour:
  - `GET /viewer-tokens/jwks.json`
  - `GET /viewer-tokens/.well-known/openid-configuration` with only `issuer`, `jwks_uri` and the
    required algorithm, subject and response type fields. Pinwall advertises no login flow it does
    not have.
- The issuer has its own path, apart from Pinwall's OAuth server for `/mcp` (the bare origin), so a
  token for one never verifies as the other.

### 4.3 What a runtime must do **(proposal)**

Pinwall cannot see what the runtime enforces, so this is a documented contract. A runtime used with
Pinwall must:

- verify `iss`, the signature (with the algorithm fixed in its configuration), `aud` and `exp`;
- refuse a call unless `pinwall_tool` equals the tool called;
- keep viewers' outside sign-ins apart by `sub`;
- bind a finished outside sign-in only to the viewer whose token started it (§8).

On AgentCore the tool rule is a Cedar policy, one per allowed tool, mirroring the admin's mapping:

```cedar
permit(
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"linear___list_issues",
  resource == AgentCore::Gateway::"<gateway ARN>"
) when {
  principal.hasTag("pinwall_tool") && principal.getTag("pinwall_tool") == "linear___list_issues"
};
```

A runtime that cannot enforce `pinwall_tool` can still be used; the docs call that a weaker setup,
for read-only targets only.

## 5. How a page declares its tools **(proposal)**

One element in the entry page's `<head>`:

```html
<meta name="pinwall:mcp-tools" content="mcp__Linear__list_issues mcp__Linear__get_issue">
```

- Names are `mcp__<server>__<tool>`, as in Claude Desktop; at most 32. `<server>` matches a
  configured server's `name`.
- Read once at publish with the existing `htmlparser2` scan and kept in the version's `meta` JSON as
  `mcpTools`. No migration. Invalid names are dropped with a publish warning.
- Only the entry page is read. A version never changes, so neither does what it declares.
- #46 can declare its own need the same way (`<meta name="pinwall:storage">`), approved
  separately. **(agreed)**

## 6. Server

### 6.1 Configuration **(proposal)**

One new setting, `PINWALL_MCP_SERVERS`, marked secret (so `_FILE` works and the admin page hides
the value). Unset means off.

```json
{
  "servers": [
    {
      "name": "Linear",
      "title": "Linear",
      "url": "https://gateway.example/mcp",
      "audience": "https://gateway.example",
      "tools": { "list_issues": "linear___list_issues", "get_issue": "linear___get_issue" },
      "connect_origins": ["https://bedrock-agentcore.<region>.amazonaws.com"],
      "connect_complete_url": "https://connect.gateway.example/complete"
    }
  ]
}
```

- `url`: `https:` only (`http:` with `PINWALL_MCP_ALLOW_HTTP`, for local development). `audience`
  defaults to `url`, so separate runtimes get separate audiences.
- `tools` is the allowlist: page tool name → the runtime's name for it. Written out, since gateways
  name tools their own way. Only tools that read; nothing else checks that, and Pinwall does not
  trust `readOnlyHint`, a server's own claim.
- `connect_origins` and `connect_complete_url` are optional; without them Pinwall shows no Connect
  button and keeps nothing (§8).
- A bad value stops Pinwall at startup, naming the server and field.
- Open to the whole instance in personal mode too: unlike a webhook it carries no secret of the
  admin's, only the viewer's own sign-in.

### 6.2 Route

`POST /api/v1/artifacts/{id}/mcp-call` with `{ version_id, tool, arguments }`, for a signed-in
person who may open the artifact in the review viewer. Not for share-link visitors, API tokens or MCP
sessions. Normal CSRF checks apply.

Nothing leaves the server, and no token is made, until all checks pass, in this order:

1. The person may see the artifact and the version belongs to it (else 404).
2. The body is valid and at most 64 KiB (else 400).
3. The feature is on, the version declares the tool, and the admin allows it (else 409
   `tool_unavailable`).
4. Rate limits: 60 calls per person per artifact per minute, 300 per person; 4 in flight per person,
   32 per instance (else 429).
5. The person has a matching grant (§7), else 403 `not_approved` with what the dialog should show.

Answers: the tool's `CallToolResult` (including `isError: true`, which is the tool's own answer);
`403 auth_required` for MCP `-32042` (§8); `502` for any refusal by the runtime, which means a
setup problem, not the viewer's, and is logged with what to check; `502`/`504` for unreachable,
timeout or results over 1 MiB. The runtime's own error text is not passed on.

### 6.3 Calling the runtime

- One MCP session per call (`initialize`, `tools/call`, close), all under one token, at most 30
  seconds and 1 MiB in total. Aborting the viewer's request aborts the call. No retry.
- Protocol `2025-11-25`, the newest the installed SDK speaks and the one with URL elicitation. The
  client offers only `elicitation: { url: {} }` and answers any other request from the runtime with
  "method not found".
- The transport gets Pinwall's own `fetch`: requests only to the server's `url` origin, no
  redirects, bytes counted before the SDK parses. The SDK's OAuth discovery stays off.
- Logs: one line per call with ids, server, tool, outcome, duration and `jti`; never arguments,
  results, tokens or emails. One Prometheus counter.
- Admin page: each server by name, host, audience, tool mapping and connect settings, plus the
  issuer, discovery URL and return URL (§8) to paste into the runtime.

## 7. Viewer approval

### 7.1 When **(agreed)**

Per artifact, as the owner proposed for #46. The viewer is asked the first time a page calls a tool;
again when someone other than the approved publisher publishes a newer version; and again for a
tool they have not approved. The same publisher's next version with the same tools asks nobody, so
an agent publishing often does not cause a stream of dialogs.

### 7.2 The dialog

A page decides when it calls a tool, so it could make a dialog appear just as the viewer clicks and
get an accidental **Allow**. The call therefore first shows a bar in Pinwall's UI, like the connect
bar (§8.2): "This page wants to use your accounts" with **Review**. The dialog opens only when the
viewer presses it, in Pinwall's UI, never inside the page:

> **This page wants to use your accounts**
> *Artifact name*, published by *Publisher name*, wants to call these tools as you:
> - Linear: `list_issues`, `get_issue`
>
> The page can read what these tools return and could send it elsewhere. Allowing also trusts
> later versions from the same publisher, and stays in place if your administrator changes how
> these tools are set up.
> **Allow** · **Not now**

That sentence is the feature's residual risk, said plainly: a page the viewer allowed can read data
as them and send it out, with no token leaking. The admin docs say to allow only tools whose results
may be shown to page scripts.

- The publisher by name, never email. **Allow** grants all declared, allowed tools at once.
- Calls wait while the bar or dialog is open (at most 8) and then go through every check again.
- `POST /api/v1/artifacts/{id}/grants` with `{ version_id, offer }`. The server works out the
  tools itself; `offer` is a hash of what the dialog showed, and a mismatch answers 409
  `offer_changed` so nobody grants what they did not see.

### 7.3 Storing and revoking **(proposal)**

A migration with the next free number, table `artifact_grants`: `user_id`, `artifact_id` (both
cascade), `capability` (`mcp:<server>/<tool>`), `publisher_id`, `created_at`; primary key
`(user_id, artifact_id, capability, publisher_id)`, so a viewer who allowed two publishers taking
turns is not asked again at each turn.

- A grant covers a call when the capability matches and `publisher_id` is the calling version's
  `created_by`. A deleted publisher never matches.
- Admin changes to a tool's configuration keep existing grants: the admin is trusted, and the dialog
  tells the viewer so (§7.2). **(agreed)**
- Older versions call tools under the same rule, since comparing versions is part of review.
  **(proposal;** latest-only is simpler**)**
- #46 can store its grants in the same table.
- **Connected pages** in Settings lists the person's grants and revokes one or all
  (`GET /api/v1/me/grants`, `DELETE /api/v1/me/grants/{artifact_id}`). An artifact they can no
  longer open is listed without its name. Revoking does not sign them out of the outside system; the
  page says so.

## 8. Connecting an outside account

The first time a viewer uses a server, the runtime has no sign-in for them and answers with MCP
`-32042`, a URL elicitation. AgentCore does (Appendix A).

**The risk:** a connect link can be forwarded. If B finishes A's link and the sign-in is bound to A,
A reads B's data. What matters is who *finished*, not who started.

**Who can prove it:** AgentCore binds a finished sign-in only with the exact token that started the
flow, not a new token or the user id (Appendix A). Only Pinwall's server has that token, and Pinwall
already knows who is in the browser. So the way back goes through Pinwall.

### 8.1 Finishing the connection **(agreed)**

Only for a server with `connect_complete_url`:

1. On `-32042`, Pinwall keeps the token it just sent, for that viewer and server, encrypted with a
   key derived from `PINWALL_SECRET_KEY`, for 10 minutes (the runtime's connect window), in a small
   table `mcp_pending_connects` so any replica can finish. A newer one replaces it. The table is
   left out of backups.
2. The runtime's return URL is Pinwall's `GET /viewer-tokens/return/{server}`.
3. There, Pinwall requires its normal sign-in, takes **that person's** kept token for the server,
   and deletes it.
4. It sends `POST <connect_complete_url>` with `{ token, query }` (the return URL's query as it
   arrived), with the same outbound rules as calls, and shows "connected" or "start again".
5. The runtime side finishes. On AgentCore that is a few stateless lines:
   `CompleteResourceTokenAuth(sessionUri = query.session_id, userIdentifier = { userToken: token })`.

A forwarded link fails: B comes back signed in as B, Pinwall sends B's token or nothing, and AgentCore
refuses it (Appendix A). The kept token has expired by then, so it can bind but not call.

Without `connect_complete_url`, the runtime finishes on its own (its portal, or a callback that
authenticates the person itself).

### 8.2 What the viewer sees

- The connect URL is shown only when its origin is in `connect_origins`. The page never gets it.
- The viewer shows "Connect *Linear* to see live data on this page" with **Connect**, which opens a
  new tab only when pressed. The page's call fails with `auth_required`; back on the tab, the viewer
  offers **Reload page**.

## 9. Web app

- **Shim.** The annotator script, already in each HTML page's `<head>`, defines
  `window.cowork.callMcpTool`, for pages made in Claude Desktop, and the same function as
  `window.pinwall.mcp.callTool`, for pages written for Pinwall, when the feature is on and the version declares tools, before the
  page's scripts run. It leaves an existing `window.cowork` alone. It resolves to the
  `CallToolResult` and rejects with `code` `not_approved`, `auth_required`, `tool_unavailable`,
  `rate_limited` or `failed`.
- **One `MessagePort` per document.** The frame's window survives navigation, so neither
  `event.source` nor the `load` event says which document asked. Each document makes its own port
  and hands it to the viewer (`mcp-port`, accepted only from the top content frame of a version that
  declares tools). Calls and results travel only on that port, so a result reaches only the document
  that asked, and is lost if it is gone. Ports close when the viewer changes version.
- New messages in `packages/shared/src/protocol.ts`; `PROTOCOL_VERSION` stays 1.
- Only in the review viewer of a signed-in person.

## 10. Off, undo, docs

- Unsetting `PINWALL_MCP_SERVERS`: discovery 404, no shim, calls refused, pages fall back. Grants
  stay until revoked. Kept connect tokens expire in 10
  minutes. Removing the feature: drop the two tables.
- Docs: a new `docs/mcp-tools.md` (what a page adds; AgentCore setup: discovery URL, audience,
  `allowedClients: ["pinwall"]`, the Cedar policies, MCP `2025-11-25`, the return URL and
  completion function, what to check when every token is refused; read-only tools and scopes; the
  residual risk). The meta tag in `docs/authoring.md` and the agent skill. Strings in `en.json` and
  `zh-Hans.json`. `CHANGELOG.md`.
- Delivery: two pull requests. First, calls and approval (§4 to §7, §9, and §8.2 without a
  completion URL); then connecting accounts (§8.1).

## 11. Tests

Beyond the usual coverage of configuration, routes and UI:

- The token never appears in a response, a page, the web app or a log.
- Checks run in order, and nothing reaches the runtime before all pass.
- The token's claims and lifetime, verified with a standard verifier against the published keys.
- A refused runtime answer and a policy refusal are reported as setup problems.
- Grants: same publisher's next version passes, another publisher's asks again, publishers taking turns are asked once each, the dialog opens only from the bar, a stale `offer` is refused, revoke stops calls.
- Connecting: the way back sends only the signed-in person's own token, once, within 10 minutes;
  a person without one gets "start again" and nothing is sent.
- In a real browser: a result reaches only the document that asked, including when the frame
  navigates during a call; ports from nested frames are ignored.

## 12. Anti-goals

The feature fails, even if it works, if:

- a viewer token can be read in any browser, or lives longer than a call needs;
- a token for one tool works for another on a runtime that enforces `pinwall_tool`;
- a page calls a tool it did not declare, the admin did not allow or the viewer did not approve;
- a result reaches another document than the one that asked;
- a forwarded connect link binds one person's outside sign-in to another viewer;
- Pinwall sends a request anywhere but a runtime the admin configured, or before the viewer approved;
- a page or a runtime outside `connect_origins` chooses the connect URL;
- a viewer's email reaches a runtime;
- a tool that changes data is ever offered as part of this feature's design.

## Appendix A. Verified on AgentCore Gateway (2026-12-29)

A throwaway script signed tokens exactly as §4 describes, a Lambda served the discovery document and
keys, and `@modelcontextprotocol/sdk` 1.32.2 made the calls. No Pinwall code involved.

| Claim | Result |
| --- | --- |
| ES256 key derived from a secret; minimal discovery document; issuer under a path | Accepted |
| Wrong `aud`, wrong `iss`, expired, bad signature, no `client_id` | Refused (`403`, the same answer for every reason) |
| `pinwall_tool` keeps a token to one tool (Cedar policy, enforce mode) | Another tool, or no claim, refused (`200` with JSON-RPC `-32002`); `tools/list` shows only that tool |
| A 60-second lifetime | **Refused**: AgentCore needs about 61 seconds left. Hence 120 (§4.1) |
| Protocol | `2025-03-26` by default; `2025-11-25` once the gateway lists it |
| A viewer with no connection (GitHub target, per-user OAuth) | `-32042` with a URL on `bedrock-agentcore.<region>.amazonaws.com` |
| Binding with the exact token that made the call | Works, also after it expired; the next call returns that viewer's GitHub account |
| Binding with a new token for the same viewer, or their id | Refused |
| Binding with another viewer's token or id (forwarded link) | Refused; the right token afterwards still works |
| Other viewers while one is connected | Each gets their own `-32042` |

Not yet run: two different outside accounts seeing different data (bindings are already shown to be
per viewer), and anything inside Pinwall, which needs the code. Setup notes for §10: the gateway role
needs `bedrock-agentcore:AuthorizeAction` on the gateway as well as the policy engine.
