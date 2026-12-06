# ⚙️ Configuration

All settings live in one file: **`.env`** at the root of the repository. It is created from `.env.example` by `pnpm env:init`.

**Rules**
- 🔒 Never commit `.env`. It is git-ignored.
- 🎲 Leave the secret fields empty and let `pnpm env:init` fill them.
- 🌐 Change the URLs only if you run the services on other hosts or ports.

## Main groups

| Group | Settings | What it does |
|---|---|---|
| Databases | `DATABASE_URL`, `DATABASE_MIGRATE_URL`, `REDIS_URL` | PostgreSQL and Redis connections |
| Web and API | `WEB_ORIGIN` | the address of the web app; the API only accepts requests from it |
| Web | `NEXT_PUBLIC_SITE_URL` | the public address of the web app, such as `https://contact.example.com`. It fills in search-engine links, the sitemap and social preview images. Leave it on localhost for a private install |
| Phone numbers | `NUMBER_PROVIDER`, `TELNYX_*` | number search, purchase and the SIP line ([guide](phone-numbers.md)) |
| Messaging | `MESSAGING_*`, `META_WHATSAPP_*` | SMS and WhatsApp channels |
| Softphone | `SIP_DOMAIN`, `SIP_WSS_URL`, `SIP_CREDENTIAL_TTL_SECONDS` | browser calling |
| Media | `TURN_*` | TURN relay for browsers behind strict firewalls |
| Recordings and voicemail | `GARAGE_*` | the S3-compatible file store |
| Analytics | `CLICKHOUSE_*` | call records for reports |
| Development tools | `DEV_CREDENTIALS_ENABLED`, `DEV_FIXTURE_PASSWORD` | demo accounts; never enable in production |

## WhatsApp (optional)

Set these on the server only. The web app shows which ones are still missing, by name, and never shows values.

| Setting | Value |
|---|---|
| `MESSAGING_WHATSAPP_PROVIDER` | `meta` to enable |
| `META_WHATSAPP_ACCESS_TOKEN` | a token from your Meta app |
| `META_WHATSAPP_PHONE_NUMBER_ID` | the phone number ID from Meta |
| `META_GRAPH_API_VERSION` | the Graph API version you use |

Meta business verification is done by you, with Meta.

## Production

`.env` for development is not production-ready. Before a real deployment, review every secret, use HTTPS with a valid certificate, and back up PostgreSQL. A production guide is not written yet.
