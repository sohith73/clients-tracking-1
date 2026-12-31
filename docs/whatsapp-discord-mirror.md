# WhatsApp group to Discord mirror

## What it does
An admin links one dedicated company WhatsApp number to the backend, the same way WhatsApp Web is linked.
Every new message in every WhatsApp group that number belongs to is copied to Discord.
Each group gets its own private text channel, and messages are posted through a per channel webhook so the sender's name shows.
Attachments are uploaded to Discord as files.

The mirror is read only.
It never sends a WhatsApp message, never marks anything as read and does not show the number as online.
Only new messages are copied: history sync and messages older than the connection are ignored.
One to one chats, statuses and newsletters are ignored.
Edits, deletions and reactions are not mirrored.

Code lives in `applications_monitor_backend/whatsappMirror/`.

## Environment variables
| Name | Required | Purpose |
| --- | --- | --- |
| `WHATSAPP_MIRROR_ENABLED` | yes | Must be exactly `true`, otherwise the feature is off and connect answers 503. |
| `WHATSAPP_AUTH_SECRET` | yes | At least 32 random characters. Encrypts the session keys and webhook tokens in MongoDB. |
| `DISCORD_BOT_TOKEN` | yes | Shared with the onboarding bot. |
| `DISCORD_GUILD_ID` | yes | Shared with the onboarding bot. |
| `DISCORD_APPLICATION_ID` | strongly advised | Gives the bot itself access to the private channels it creates. |
| `DISCORD_WHATSAPP_CATEGORY_NAME` | no | Category name, default `WhatsApp`. |
| `DISCORD_WHATSAPP_ROLE_ID` | no | Role that can read the mirrored channels. |
| `DISCORD_WHATSAPP_WATCHERS` | no | Discord usernames or user IDs added to every channel. Default `ajrocks5711,adit89917,pranjal_2001,pranav_112299`. |
| `DISCORD_WHATSAPP_REPLY_PINGS` | no | Cc'd when a client writes, after the CSM. Default `pranjal_2001`. |
| `DISCORD_WHATSAPP_MANAGERS` | no | CSM name to Discord username. Default `sonali:sonali16,subhangi:subhangisharma0966`. |
| `DISCORD_WHATSAPP_EXCLUDED_CSMS` | no | CSMs never tagged for WhatsApp, as usernames or IDs. Their clients' pings go to the reply pings. Default `sarah_ali`; `none` clears it. |
| `DISCORD_WHATSAPP_PING_COOLDOWN_MIN` | no | Minutes before an unanswered client is pinged again. Default 30. |
| `DISCORD_WHATSAPP_PING_DELAY_MIN` | no | Quiet minutes after the client's latest message before the CSM is tagged. Default 5. |
| `DISCORD_WHATSAPP_PING_MAX_DELAY_MIN` | no | A client who keeps writing is tagged at most this many minutes after their first message. Default 15. |
| `OPENAI_API_KEY` | for AI drafts | Same key as the dashboard backend. Without it the button answers that drafts are not set up. |
| `WHATSAPP_AI_DRAFT_MODEL` | no | Model for drafts. Default `OPENAI_MODEL`, else `gpt-4o-mini`. |
| `WHATSAPP_AI_DRAFT` | no | `false` hides the AI draft button. |
| `WHATSAPP_HISTORY_DAYS` | no | Days of message text kept for drafts. Default 90. |
| `WHATSAPP_SIGNALS` | no | `false` turns off client signals (roles, resume, interviews, complaints). Needs `OPENAI_API_KEY`. |
| `WHATSAPP_ROLE_COMPLAINTS` | no | Role complaints within 14 days before the AI summary is flagged. Default 2. |
| `APP_URL` | no | clients-tracking frontend for the AI Summaries link. Falls back to `FRONTEND_URL`, the first `CORS_ORIGIN`, then `https://dashboardtracking.vercel.app`. |
| `DISCORD_APPLICATION_ID` | for AI drafts | Already set for the onboarding bot; used to send the draft back. |
| `WHATSAPP_TEAM_NUMBERS` | no | Team WhatsApp numbers: never mirrored, and their messages count as a reply. The company number always counts. |
| `WHATSAPP_CLIENT_ONLY` | no | Default `true`: only client messages are mirrored. `false` mirrors everyone. |
| `WHATSAPP_TEAM_MIN_GROUPS` | no | Someone in at least this many groups counts as team. Default 3, minimum 2. |

Without `DISCORD_WHATSAPP_ROLE_ID` only server administrators can see the channels.
Without `DISCORD_APPLICATION_ID` the bot needs the Administrator permission, because the channels are hidden from everyone else.
If you change `WHATSAPP_AUTH_SECRET`, log out and link the number again.
Webhook tokens sealed with the old secret also become unreadable, so clear `webhookId` and `webhookToken` in `wa_groups`.

## Client messages only
Each client sits in their own group, while the team sits in many.
Every 30 minutes the mirror asks WhatsApp for all of the company number's groups and their participants.
Anyone in at least `WHATSAPP_TEAM_MIN_GROUPS` groups (default 3) counts as team, together with the company number and `WHATSAPP_TEAM_NUMBERS`.
Team messages are not posted to Discord; they are stored in `wa_mirrored` as `skipped` with reason `team`, and still mark the group as answered.
A client quoting a team message still shows the "replying to" line, so the context is kept.
`GET /api/whatsapp/team` lists who currently counts as team and in how many groups.
If a teammate is in fewer groups than the threshold, add their number to `WHATSAPP_TEAM_NUMBERS`.

## Which channel a group posts in
Group names carry the client number, for example "Flashfire 5972 GB PRM2708".
The mirror reads standalone numbers from the name (5972, not the 2708 in PRM2708) and looks them up in `dashboardtrackings`, then `onboardingjobs`.
If no number matches, a client's full name in the group name is the fallback.

When the client has an onboarding channel (`discord_client_threads`, made by the onboarding bot), the group's messages go there.
Otherwise a channel is made under the WhatsApp category.
A group without an onboarding channel is checked again every 30 minutes; once the channel exists, the group moves there and leaves a "now posts in" note in the old channel.
The old channel is not deleted.
The mirror never renames an onboarding channel.

## Who gets tagged
When a group is linked to a channel, the watchers and the client's CSM get access.
The intro message tags only the CSM; the watchers are tagged there only when there is no CSM to tag.
The CSM comes from the client's latest `onboardingjobs` row (`csmName`, `csmEmail`); the dashboard manager is the fallback.
The CSM's Discord account is found in this order: `discordUserId` on their `tracking_portal_users` row, then `DISCORD_WHATSAPP_MANAGERS` (Sonali to `sonali16`, Subhangi to `subhangisharma0966`), then a unique name match in the server.

Every client message is mirrored at once, but the tag waits for a quiet window: 5 minutes after the client's latest message, and never more than 15 minutes after the first one.
If the team replies on WhatsApp inside the window, no tag is sent.
Then the bot posts `@CSM please reply to this client on WhatsApp. cc @Pranjal` with a link to the first unanswered message and an **AI draft** button.
The pending tag lives in `wa_groups.pingDueAt` and a 20-second timer sends it, so a restart does not lose it.
If the CSM is not found on Discord, the ping still goes to Pranjal and names the CSM.
If the CSM is on `DISCORD_WHATSAPP_EXCLUDED_CSMS` (Sarah for now, she has no WhatsApp), the ping reads `@Pranjal please reply to this client on WhatsApp.` and she is not tagged.
More client messages in the same burst do not ping again.
A message from the company number or a `WHATSAPP_TEAM_NUMBERS` number marks the group answered.
If nobody answers, the ping repeats after the cooldown.

## Client signals
When a tag is due, one gpt-4o-mini call reads the client's messages from that burst and looks for six signals.
Each one must quote the client word for word; a quote that is not in the messages is dropped.
They are stored in `wa_signals` and add a line to the tag:

| Signal | Tag line | Button |
|---|---|---|
| Job roles are wrong | First time: a quiet note. The 2nd time in 14 days: every quote, a link to `/ai-summaries` and a suggested Notes to AI line. | **Add to Notes to AI**: appends the line to `profiles.aiNotes` and sets `summaryStale`, so the dashboard's 30 minute sweep rebuilds the summary. The count starts again. |
| Resume approved | The client's words. | **Mark resume approved**, while onboarding is before `resume_approved`. Runs the onboarding board's own status change, so the LinkedIn member is assigned and notified as usual. |
| Resume change | The request, and the resume maker tagged. | |
| Interview | Company and date as the client said them. | |
| Unhappy | The complaint. The CSM and Pranjal are both asked, with "now". | |
| Asks about applications | Applied in the last 7 days and in total, from `jobdbs`. | |

A message with refund, cancel or complaint words is tagged at once, without the quiet window, and even inside the cooldown (once per cooldown).
Only an active CSM, team lead or admin whose portal account has their Discord ID can use the buttons, and each change records who clicked.
If OpenAI fails, the plain tag goes out.

## AI draft
Clicking **AI draft** shows a reply only to the person who clicked, ready to copy into WhatsApp.
It is written by OpenAI from the stored chat and what the dashboard knows: name, number, plan, CSM, onboarding stage, whether the resume is linked, applications in the last 7 days and in total, the start of the AI summary and the Notes to AI, every client message since the team last replied (in full), and the earlier chat, merged per speaker and trimmed to about 6,000 characters, newest first.
The prompt bans em dashes, filler phrases and invented facts; missing details come back as placeholders like `[date]`.
Nothing is sent to WhatsApp.
The chat text goes to OpenAI, the same provider the dashboard backend already uses.

Usernames are resolved from the guild member list, so the Server Members Intent must be on for the bot (the onboarding bot already needs it).
Anyone not in the server is listed in `accessMissing` on `GET /api/whatsapp/groups` and retried every 30 minutes.

## Discord bot permissions
The bot needs View Channels, Send Messages, Read Message History, Manage Channels, Manage Webhooks and Manage Roles (for the permission overwrites).

## Hosting
Run one instance that stays awake all the time.
A host that sleeps when idle, such as the Render free tier, drops the WhatsApp connection, and messages can be lost.
Only one process may connect at a time, which a lease in the `wa_locks` collection enforces.
During a deploy the new instance waits until the old one releases the lease.
Messages that arrive while the server is down are not copied after a restart.

## Ban risk
This uses an unofficial WhatsApp Web client (Baileys), which WhatsApp's terms do not allow, and the number can be banned.
Use a dedicated company number that you can afford to lose.
Never use it to send messages, broadcast or add people.
Keep the phone active and charged, because WhatsApp unlinks devices when the phone stays offline for about two weeks.
Tell group members that their messages are copied to Discord.

## Limits
Attachments over the Discord upload cap (DISCORD_WHATSAPP_MAX_UPLOAD_MB, default 10 MB, the limit for a server without boosts) are replaced by a note with the file name and size.
A Discord server without boosts may refuse smaller files (around 10 MiB), and then only the text and a note are posted.
View once media is not delivered to linked devices, so only a note is posted.
A Discord server holds at most 500 channels, and a category at most 50.
When a category is full the mirror creates `WhatsApp 2`, `WhatsApp 3` and so on.
A message whose post failed is marked `failed` and is not retried automatically.

## How to log in
1. Set the environment variables and restart the backend.
2. Sign in to the portal as an admin and open the WhatsApp page.
3. Press connect.
4. On the phone open WhatsApp, then Linked devices, then Link a device, and scan the QR code.
5. Or choose pairing code, enter the number with its country code, and type the code on the phone under Link with phone number instead.

Logging out from the page removes the stored session.

## API
All routes are under `/api/whatsapp` and need an admin session.

| Route | Purpose |
| --- | --- |
| `GET /status` | State, QR code, connected account and today's counts (IST day). |
| `POST /connect` | Start connecting. |
| `POST /pairing-code` | Body `{ "phone": "..." }`, returns a pairing code. |
| `POST /logout` | Unlink and delete the stored session. |
| `GET /groups` | Mirrored groups with their Discord channel. |
| `PATCH /groups/:jid` | Body `{ "enabled": false }` pauses one group. |

## Data
`wa_auth` and `wa_auth_keys` hold the encrypted session.
`wa_groups` maps each group to its channel.
`wa_mirrored` records one row per message to prevent duplicates, without message text.
`wa_signals` keeps one row per signal found, with the client's quote and who acted on it.
`wa_history` keeps the text of every group message, client and team, for the AI draft, and expires after `WHATSAPP_HISTORY_DAYS`.
`wa_locks` holds the connection lease.
