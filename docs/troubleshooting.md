# 🛠️ Troubleshooting

## Docker services will not start
- Open Docker Desktop and wait until it says it is running.
- Run `pnpm infra:down`, then `pnpm infra:up` again.

## `migrate deploy` says the datasource URL is missing
Run it from `apps/api` so the env file loads:

```powershell
cd apps/api
node --env-file=../../.env node_modules/prisma/build/index.js migrate deploy
cd ../..
```

## The page shows old behaviour after an update
Stop the running servers (Ctrl+C in the `pnpm dev` window), then start again with `pnpm dev`. A stale API process can keep serving old code on port 4000.

## Port 3000 or 4000 is already in use
Another process holds the port. Find it and stop it:

```powershell
Get-NetTCPConnection -LocalPort 4000 -State Listen | Select-Object OwningProcess
```

Then stop that process with `Stop-Process -Id <number>`.

## Telnyx gateway is not registered
Check, in order:
1. The `TELNYX_SIP_*` values in `.env` match the SIP connection in the Telnyx portal.
2. The FreeSWITCH container was restarted after you changed `.env`.
3. The FreeSWITCH log shows a TLS certificate error: rebuild the FreeSWITCH image, which copies the system CA bundle (`docker compose build freeswitch`).

## Inbound calls never arrive
Inbound calls need the SIP registration to be REGED. Check the number is linked to a call flow on **Numbers & Groups**, and the number's `enabled` flag is on.

## A call fails with "UNALLOCATED_NUMBER"
The number is not in the workspace, or it is disabled. Re-import it or enable it on **Numbers & Groups**.

## Outbound call is refused
- The destination is outside North America, or it is a premium or high-risk area code (see the calling rules in [phone numbers](phone-numbers.md)).
- The workspace spend cap is reached.
- The outbound rate limit is reached for the hour.

## Sign-in fails for a demo account
Demo accounts exist only after `pnpm --filter @azidtalk/api db:seed:dev`. Use the password in `DEV_FIXTURE_PASSWORD`.
