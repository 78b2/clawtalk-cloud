# 🚀 Getting started

This guide runs ClawTalk Cloud on your own computer. It takes about 10 minutes the first time, most of it while Docker downloads its images.

## 1. Install three programs (once)

| Program | Version | Where to get it |
|---|---|---|
| 🟢 **Node.js** | 26.13.1 | [nodejs.org](https://nodejs.org) (LTS installer) |
| 📦 **pnpm** | 12.21.0 | open a terminal and run `npm install -g pnpm@12.21.0` |
| 🐳 **Docker Desktop** | recent | [docker.com](https://www.docker.com/products/docker-desktop) |

Open Docker Desktop and wait until it says **Engine running**.

Optional but recommended: **mkcert** ([github.com/FiloSottile/mkcert](https://github.com/FiloSottile/mkcert)). The browser softphone needs it. Without it, everything else still works.

## 2. Download the code

```powershell
git clone https://github.com/78b2/clawtalk-cloud.git
cd clawtalk-cloud
```

No Git? Click **Code → Download ZIP** on the GitHub page, unzip it, and open a terminal in that folder.

## 3. Run the quick start

```powershell
pnpm quickstart
```

The script checks your tools, installs the packages, creates your settings file with random passwords, starts the services in Docker, creates the database tables, and asks you to create the first administrator account.

When it asks, answer:

- **Admin email**: the address you will sign in with.
- **Company or workspace name**: for example `Acme Support`.
- **Your first and last name**.
- **Password**: at least 12 characters.

If the script stops with a message, read the line it shows, fix that one thing, and run `pnpm quickstart` again. It continues from where it stopped and never deletes your data.

## 4. Start the app

```powershell
pnpm dev
```

Leave this window open. Then open **http://localhost:3000** and sign in with the email and password you chose.

To stop the app, press `Ctrl+C` in that window. To stop the services, run `pnpm infra:down`.

---

## ✅ Check that it works

1. The sign-in page opens at http://localhost:3000/login.
2. You can sign in with the administrator account.
3. The **Setup checklist** page opens and lists what is left to do, such as connecting a phone number.
4. `pnpm test:unit` finishes with no failures.

## 🛠️ If something goes wrong

| What you see | What to do |
|---|---|
| `Node.js ... is installed, but this project needs Node.js 26` | Install Node.js 26.13.1 from nodejs.org, open a new terminal, and run `pnpm quickstart` again. |
| `pnpm is not installed` | Run `npm install -g pnpm@12.21.0`, open a new terminal, and try again. |
| `Docker is not running` | Open Docker Desktop and wait for **Engine running**. |
| `The services did not start` | Give Docker at least 4 GB of memory (Docker Desktop → Settings → Resources), close programs that use ports 3000, 4000, 5432 or 6379, then try again. |
| The sign-in page does not load | Run `pnpm dev` again and wait for "ready". Then refresh the browser. |
| You forgot the administrator password | The app has no password reset yet. Create a new administrator with `pnpm --filter @azidtalk/api admin:create` (it creates a new workspace, so use a different email address). |

More fixes are in [troubleshooting.md](troubleshooting.md).

## 📌 Good to know

- **Demo data** (optional, for development only): `pnpm --filter @azidtalk/api db:seed:dev`. It adds sample users and numbers, with the password in `DEV_FIXTURE_PASSWORD` in your `.env` file.
- **Settings** live in the `.env` file. Never share it or upload it. See [configuration.md](configuration.md).
- **Phone numbers** come from Telnyx. Connecting one is covered in [phone-numbers.md](phone-numbers.md).

## ⚠️ Not covered yet

- Production deployment (a public domain, HTTPS certificate and backups) is not documented yet. Do not expose a local install to the internet.

Next: [Connect a phone number](phone-numbers.md) · [Settings](configuration.md) · [Troubleshooting](troubleshooting.md)
