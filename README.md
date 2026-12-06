# ☁️📞 ClawTalk Cloud

**A free, open-source, self-hosted alternative to CloudTalk and other cloud contact center software.** Phone numbers, a browser softphone, visual call flows, ring groups, voicemail, a live wallboard, outbound campaigns and messaging, all in one web app. Your team needs only a browser: no desk phones and no app installs.

![Landing page](docs/screenshots/landing.png)

> ⚠️ **Status:** works for development and testing on your own computer. Production hardening and a deployment guide are still to come. See [Status](#-status).

---

## ✨ What you get

| | Feature | What it does |
|---|---|---|
| 📞 | **Browser softphone** | Agents call and receive from the browser, over secure SIP. |
| 🧭 | **Visual call flows** | Drag and drop greetings, menus, business hours and ring groups. |
| 👥 | **Team routing** | Several agents share one number, and calls ring them in the order you set. |
| 🔢 | **Phone numbers** | Buy or import numbers through Telnyx, and send each one to a call flow. |
| 📊 | **Live wallboard** | See who is available, who is on a call, and how long callers wait. |
| 📣 | **Outbound campaigns** | Upload contacts, respect do-not-call lists, and dial from one queue. |
| 💬 | **Inbox** | SMS and WhatsApp conversations in one place. |
| 🎧 | **Supervisor tools** | Listen, whisper or join a live call. |
| 🏢 | **Isolated workspaces** | Each company's data is separated inside the database. |
| 🚫 | **No AI** | Routing and dialing are rules-based and predictable. |

---

## ❓ Common questions

- **Is it an open-source alternative to CloudTalk?** Yes. It covers many of the same core features (business numbers, browser calling, call flows, wallboard, campaigns) as software you run yourself under the MIT License. It is not made by or affiliated with CloudTalk.
- **Is it free?** The software is free with no per-seat fee. You pay your phone carrier for numbers and minutes, and your own hosting.
- **Where do phone numbers come from?** From Telnyx. See the [phone numbers guide](docs/phone-numbers.md).
- **Does it use AI?** No. Routing and dialing follow rules you set.

## 📸 Screens

| Dialer | Call flows |
|---|---|
| ![Dialer](docs/screenshots/app-phone.png) | ![Call flows](docs/screenshots/app-flows.png) |

| Wallboard | Numbers |
|---|---|
| ![Wallboard](docs/screenshots/app-wallboard.png) | ![Numbers](docs/screenshots/app-numbers.png) |

| Inbox | Team |
|---|---|
| ![Inbox](docs/screenshots/app-inbox.png) | ![Team](docs/screenshots/app-team.png) |

---

## 🚀 Start here

1. 🧰 **[Install and run it →](docs/getting-started.md)** — one command (`pnpm quickstart`), about 10 minutes the first time.
2. 📞 **[Connect a phone number →](docs/phone-numbers.md)** — how to get a number from Telnyx and make it ring your team.
3. ⚙️ **[Settings reference →](docs/configuration.md)** — what every setting in `.env` does.
4. 🛠️ **[Troubleshooting →](docs/troubleshooting.md)** — fixes for the problems people hit most.

---

## 🏗️ How it fits together

```mermaid
flowchart LR
  Browser["🌐 Browser"] -- "web + softphone" --> Web["Web app"]
  Browser -- "calls (secure SIP)" --> Edge["SIP edge"]
  Web --> API["API"]
  Edge --> Media["Call engine"]
  Media <--> API
  Media -- "SIP trunk" --> Carrier["☎️ Telnyx"]
  API --> DB[("PostgreSQL")]
  API --> Cache[("Redis")]
```

| Part | Built with |
|---|---|
| 🖥️ Web app | Next.js, React, SIP.js |
| 🧠 API | NestJS, Prisma |
| 🗄️ Data | PostgreSQL, Redis, ClickHouse |
| 📡 Calls | FreeSWITCH, Kamailio, coturn |
| 🧪 Tests | Vitest, Playwright |

---

## 🧪 Tests

```powershell
pnpm test:unit
pnpm test:int
```

---

## 🔐 Security

Read [SECURITY.md](SECURITY.md) to report a problem privately. The controls in the code are listed in the app's **Security** page.

---

## 📋 Status

**Working in development**
- ✅ Calling, call flows, ring groups, voicemail, wallboard, reports, supervisor tools
- ✅ Number search, purchase and import through Telnyx
- ✅ Messaging inbox (SMS, WhatsApp with Meta credentials)
- ✅ Setup checklist

**Still to do**
- ⏳ Production deployment guide (domain, HTTPS, backups)
- ⏳ Inbound test call on a live Telnyx number
- ⏳ Full button-by-button review of every page

---

## 📄 License

© 2026 **Jawad**. Released under the **MIT License**. See [LICENSE](LICENSE) and [NOTICE](NOTICE.md) for the owner, contact details and the rules on the name and logo.

For custom development or a new project, contact **Jawad** at jawadalsaffarini@gmail.com or +962 79 039 3972.
