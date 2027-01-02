# Claude connector for WhatsApp and the client database

The backend serves a remote MCP server at `/mcp`.
Added to Claude as a custom connector, it lets anyone on the team ask Claude things like "which clients are waiting for a reply", "show me the chat with 6118 Jigisha" or "how many Executive clients joined in December", and send a WhatsApp message to a client group after they approve the exact text.

Production URL:

https://applications-monitor-api.flashfirejobs.com/mcp

## What Claude can do

| Tool | What it does | Writes? |
|---|---|---|
| `whatsapp_status` | Connection state, linked number, groups waiting for a reply | no |
| `list_groups` | Client groups, searchable by group, client or CSM name, or only those waiting for a reply | no |
| `read_messages` | One group's conversation from `wa_history`, oldest to newest, pages back with `before` | no |
| `search_messages` | Text search across all groups or one group, last 1 to 90 days | no |
| `client_overview` | Plan, onboarding stage, resume, AI summary, Notes to AI, application counts, interviews, open signals | no |
| `list_signals` | Role complaints, unhappy clients, resume approvals and so on, with the client's quote | no |
| `send_whatsapp_message` | Sends text from the Flashfire number into one client group | yes |
| `db_collections` | Readable collections, counts and field names | no |
| `db_find`, `db_count`, `db_aggregate` | Read-only MongoDB queries on allowlisted collections | no |

Message text only exists from the day the mirror started storing history (PR #230), and is kept for 90 days.
Media shows up as `[Image]`, `[Document]` and so on; files are not sent to Claude.

## Safety rails

Sending:

- Only groups already in `wa_groups` (the Flashfire number is a member and the mirror knows them). There is no way to message an arbitrary phone number.
- A group with mirroring turned off in the portal is refused.
- A name that matches more than one group is refused; Claude has to use the group id.
- The same text to the same group within 10 minutes is refused, so a retry never sends twice. A unique index stops two identical sends racing each other.
- At most `WHATSAPP_MCP_SENDS_PER_HOUR` (default 30) messages per hour in total.
- Em and en dashes, curly quotes and wrapping quotes are cleaned out with the same `cleanDraft` the AI draft uses. The tool returns the final text it sent.
- The tool description tells Claude to show the group and exact text and wait for a yes.
- `WHATSAPP_MCP_SEND=false` turns sending off and leaves everything else working.
- Every send is stored in `mcp_sends` (text, group, message id, status), and the sent text goes into `wa_history` as a team message, which also counts as the team reply for the CSM tag.

Database:

- Read only. There is no insert, update or delete tool.
- Only allowlisted collections (`DEFAULT_COLLECTIONS` in `mcp/guard.js`, or `MCP_DB_COLLECTIONS`). WhatsApp auth keys, session keys, Gmail app passwords, Stripe pending registrations and chat logs are not readable.
- Any field whose name looks like a secret (`password`, `token`, `secret`, `hash`, `apiKey`, `otp` and so on) comes back as `[hidden]` at any depth. Queries cannot filter, sort, project, group or join on those fields either, so a value cannot be guessed one character at a time.
- `$where`, `$function`, `$accumulator`, `$expr`, `$out`, `$merge`, `$unionWith`, `$graphLookup`, `$objectToArray` and `$getField` are refused. Aggregations may only use a fixed list of stages, and `$lookup` only into readable collections.
- Queries time out after 15 to 20 seconds and return at most 100 documents (find) or 200 rows (aggregate). Large results are cut at 60,000 characters with a note.

Access:

- One shared API key in `WHATSAPP_MCP_TOKEN`, at least 32 characters, compared in constant time.
- Without a valid key the endpoint answers 401. With no key configured it answers 503 and exposes nothing.
- 20 wrong keys from one IP in 10 minutes gets 429. All callers together get 120 requests a minute.
- Every tool call lands in `mcp_audit` (tool, arguments, ok or error, duration), kept for 180 days.
- Because the key is shared, the audit shows that the connector did something, not which team member asked. If per-person attribution matters later, the next step is OAuth sign-in with portal accounts.

## Server setup

Add to the backend environment on the server:

```bash
WHATSAPP_MCP_TOKEN=<a random key, 32+ characters>
# optional
WHATSAPP_MCP_SEND=true
WHATSAPP_MCP_SENDS_PER_HOUR=30
```

Make a key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Restart the backend, then check it answers (401 means it is up and wants the key):

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://applications-monitor-api.flashfirejobs.com/mcp
```

To rotate the key, set `WHATSAPP_MCP_TOKEN=<new>,<old>`, update the connector in Claude, then remove the old one.

WhatsApp sends go through the live Baileys socket, so they work on the instance that holds the WhatsApp lease. If more than one instance ever runs, a request that lands on the other one gets "WhatsApp is connected on another server instance".

## Adding it to the team's Claude

The step-by-step guide for the team is `docs/claude-whatsapp-connector-setup.pdf`.
In short, an Owner goes to Organization settings, Connectors, Add, Custom, Web, pastes the URL, picks "API key" as the sign-in method, sends it as "Authorization: Bearer" and pastes the key.
Members then open Customize, Connectors and press Connect.

For Claude Code:

```bash
claude mcp add --transport http flashfire-whatsapp https://applications-monitor-api.flashfirejobs.com/mcp \
  --header "Authorization: Bearer $WHATSAPP_MCP_TOKEN"
```

## Code

- `mcp/router.js`: auth, rate limits, audit, one stateless `McpServer` per request over Streamable HTTP with JSON responses. Mounted in `index.js` before CORS, because Claude calls from its own servers and the bearer key is what protects the route.
- `mcp/tools.js`: the tools and the send rails.
- `mcp/guard.js`: collection allowlist, secret field rules, operator and stage checks, redaction.
- `whatsappMirror/session.js` `sendText` and `whatsappMirror/index.js` `whatsappBridge`: the only way the connector touches the socket.
- Tests: `tests/mcp.test.mjs` runs a real MCP client against the router with an in-memory MongoDB and a fake socket.
