# ☁️📞 AZID TALK — clawtalk-cloud

**An open-source, web-based cloud contact center.** Business phone numbers, a browser softphone, visual call flows, ring groups, voicemail, a live wallboard, outbound campaigns, SMS and WhatsApp in one multi-tenant web app. No desk phones, no installed apps.

![Stack](https://img.shields.io/badge/NestJS-API-E0234E) ![Next.js](https://img.shields.io/badge/Next.js-Web-000000) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-RLS-336791) ![FreeSWITCH](https://img.shields.io/badge/FreeSWITCH-media-2B8DD6) ![Kamailio](https://img.shields.io/badge/Kamailio-SIP%20over%20WSS-4C8C2B) ![AI](https://img.shields.io/badge/AI-none-success)

> ⚠️ **Status:** the platform is built and tested locally, but it is **not yet launched**. See [Status](#-status) for what is still missing.

---

## 📸 Screenshots

### 🌐 Public website

| Landing | Pricing |
|---|---|
| ![Landing page](docs/screenshots/landing.png) | ![Pricing](docs/screenshots/pricing.png) |

| Security | Sign-up |
|---|---|
| ![Security page](docs/screenshots/security.png) | ![Sign-up](docs/screenshots/signup.png) |

| Request a quote | About |
|---|---|
| ![Contact form](docs/screenshots/contact.png) | ![About](docs/screenshots/about.png) |

### 🖥️ Workspace app (signed in)

| 📞 Dialer & phone | 📊 Wallboard |
|---|---|
| ![Dialer](docs/screenshots/app-phone.png) | ![Wallboard](docs/screenshots/app-wallboard.png) |

| 🧭 Call flows (visual IVR) | 🔢 Number shop |
|---|---|
| ![Call flows](docs/screenshots/app-flows.png) | ![Numbers](docs/screenshots/app-numbers.png) |

| 💬 Inbox | 👥 Users & roles |
|---|---|
| ![Inbox](docs/screenshots/app-inbox.png) | ![Team](docs/screenshots/app-team.png) |

| 💳 Billing & plan | ✅ Setup checklist |
|---|---|
| ![Billing](docs/screenshots/app-billing.png) | ![Onboarding](docs/screenshots/app-onboarding.png) |

---

## ✨ Features

- 📞 **Browser softphone (WebRTC, SIP.js)** — agents call and receive from the browser, HD audio over SIP-over-WSS.
- 🧭 **Visual call flows** — drag-and-drop greetings, menus, business hours, ring groups and voicemail, with versions and restore.
- 👥 **Team routing** — several agents share one number; ring groups ring in the order you set.
- 🔢 **Phone numbers** — search, order, import and release numbers; each number is assigned to one workspace.
- 📊 **Live wallboard and reports** — who is available, who is on a call, queue waits, agent and peak-hour reports.
- 📣 **Outbound campaigns** — contact lists, do-not-call lists, a power dialer, dispositions and callbacks.
- 💬 **Inbox** — SMS and WhatsApp conversations (Telnyx, Vonage, and Meta WhatsApp Cloud API adapters).
- 🎧 **Supervisor tools** — listen, whisper and barge on live calls.
- 🏢 **Multi-tenant by design** — every tenant table uses PostgreSQL **row-level security (FORCE RLS)**.
- 💳 **Plans and limits** — Starter and Business plans with seat and number limits; trial-expiry suspension.
- 🔐 **Security** — rate limits, hashed IP addresses on public forms, audit log, role-based access, short-lived SIP credentials.
- 🚫 **Zero AI** — every routing and dialing decision is deterministic and rules-based.

---

## 🏗️ Architecture

```mermaid
flowchart LR
  Browser["🌐 Browser<br/>Next.js + SIP.js"] -- "HTTPS / WSS" --> Edge
  subgraph Edge["Edge"]
    Kamailio["Kamailio<br/>SIP over WSS 7443"]
    Coturn["coturn<br/>TURN"]
  end
  Kamailio --> FreeSWITCH["FreeSWITCH<br/>media + ESL"]
  Coturn --- Browser
  FreeSWITCH <-- "ESL" --> API["NestJS API"]
  Browser -- "REST" --> API
  API --> PG[("PostgreSQL<br/>FORCE RLS")]
  API --> Redis[("Redis<br/>rate limits, queues")]
  API --> CH[("ClickHouse<br/>call records")]
  API --> S3[("Garage S3<br/>recordings, voicemail")]
  FreeSWITCH -- "SIP trunk" --> Telnyx["☎️ Telnyx SIP trunk"]
```

| Layer | Tech |
|---|---|
| 🧠 API | NestJS 12, Prisma 7, zod, argon2id |
| 🗄️ Data | PostgreSQL 18 (RLS), Redis, ClickHouse, Garage (S3) |
| 🖥️ Web | Next.js 16 (App Router), React 19, Tailwind 4, SIP.js 0.21, React Flow |
| 📡 Telephony | FreeSWITCH 1.11, Kamailio 6, rtpengine, coturn |
| 🧪 Tests | Vitest (unit, integration, smoke), Playwright (end-to-end) |

---

## 🚀 Quick start (development)

> These steps come from the repo's scripts. A full run from a clean machine has not been verified end to end yet.

**You need:** Node 26.13.1 (see `.nvmrc`), pnpm 12, Docker Desktop, and `mkcert` for the local TLS certificate.

```powershell
pnpm install
```

```powershell
pnpm env:init
```

```powershell
pnpm certs:dev
```

```powershell
pnpm infra:up
```

Create the database schema (run from `apps/api`, so the env file loads):

```powershell
cd apps/api
node --env-file=../../.env node_modules/prisma/build/index.js migrate deploy
cd ../..
```

Start everything:

```powershell
pnpm dev
```

Then open **http://localhost:3000**. The API listens on **http://localhost:4000**.

---

## 🧪 Tests

```powershell
pnpm test:unit
```

```powershell
pnpm test:int
```

```powershell
pnpm test:smoke
```

Integration tests run against a separate `azidtalk_test` database as the runtime role, so they also check the grants and RLS policies.

---

## 🔐 Security notes

- 🔑 Secrets live only in `.env` (git-ignored). `.env.example` contains placeholders only; `pnpm env:init` generates the random secrets.
- 🧱 Tenant isolation is enforced in PostgreSQL, not only in application code.
- 🧾 Administrative actions are written to an audit log.
- 🛡️ Report vulnerabilities privately before public disclosure (a security contact is still to be set up).

---

## 📋 Status

**Built and tested locally**
- ✅ Core platform (sprints 1–12): API, web app, telephony, billing ledger, reports, supervisor, automations
- ✅ Public website, RFQ form, self-serve signup with a 14-day trial
- ✅ Plan seat and number limits, trial-expiry suspension
- ✅ Setup checklist and WhatsApp channel status

**Not done yet**
- ⏳ Payment gateway (needs a provider account and keys)
- ⏳ WhatsApp Business verification and 10DLC SMS registration in the US (done by the account owner)
- ⏳ Inbound call test with a live Telnyx number
- ⏳ Legal pages (Terms, Privacy, Call Recording Notice) are drafts and need lawyer review
- ⏳ Full button-by-button audit of the workspace app

---

## 📚 Documentation


---

## 📄 License

🚧 **Not chosen yet.** This repository has no license file, so the code is not yet open source for reuse. A license will be added before the public launch.
