# Claude connector for the social publisher

Lets a client's Claude seat schedule, list and delete that client's
Instagram, Facebook and LinkedIn posts (and LinkedIn ads) by talking to this app directly, the way it
would use any other connector. Each seat signs in as one client and can only
ever see that client's accounts and posts.

## Why it works this way

- **No shared database access.** Seats never get the Supabase connector for
  this project: its key can read every client's Meta tokens.
- **OAuth, not a fixed key.** All client seats live in one Claude
  organisation, and Claude's fixed-header option sends one key for the whole
  organisation. OAuth gives every seat its own sign-in, tied to one client.
- **Approval is part of the tool.** `schedule_post` and `delete_live_post`
  refuse to run without an `approval_ref`, and their descriptions tell
  Claude to use them only for content the owner approved.

## Tools

| Tool | What it does |
| --- | --- |
| `get_status` | Accounts, last connection check, quota, counts of scheduled and problem posts |
| `list_posts` | Queue and history, filter by status and time |
| `schedule_post` | Queue an approved image, carousel, story, reel or text post on Instagram, Facebook or both |
| `reschedule_post` | Move a scheduled, failed or cancelled post to a new time |
| `cancel_post` | Take a post out of the queue before it goes out |
| `delete_live_post` | Delete a live post (ours, or one from `list_recent_media`) |
| `list_recent_media` | Latest live posts on each account |
| `refresh_status` | Run the connection check now |
| `process_queue_now` | Publish what is already due without waiting for the 5-minute run |
| `resolve_needs_check` | Record what a person found for a post whose outcome was unknown |
| `linkedin_*` | Connect LinkedIn, choose Pages and ad accounts, Page and post statistics, comments, and LinkedIn ads: see [linkedin.md](linkedin.md) |

## Set up (once)

1. Run `supabase/social-connector.sql` in the Supabase SQL editor.

## Add a client

1. In the Supabase SQL editor run
   `select connector_new_code('<client-slug>', '<Business name>');`
   and copy the code it returns. It is shown once; only a hash is stored.
   The slug must match the client's rows in `social_accounts`.
2. In that client's Claude seat: Settings > Connectors > Add custom
   connector. URL: `https://<vercel-url>/api/mcp`. Leave the OAuth fields
   empty.
3. Click Connect. On the sign-in page enter the business short name (the
   slug) and the access code.

## Remove or reset access

- New code (old code stops working for new sign-ins):
  `select connector_new_code('<client-slug>');`
- Sign every seat out of a client: `select connector_sign_out_all('<client-slug>');`
- Lock a client completely: `update connector_clients set active = false where client_slug = '<client-slug>';`

## Endpoints

- `POST /api/mcp`: MCP over Streamable HTTP (stateless, JSON responses)
- `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`: discovery
- `/api/oauth/register` (dynamic client registration; only Claude's callback and loopback redirects are accepted), `/api/oauth/authorize`, `/api/oauth/token`

Access tokens last 1 hour; refresh tokens 30 days and are replaced on every
use. Only SHA-256 hashes of codes and tokens are stored.
