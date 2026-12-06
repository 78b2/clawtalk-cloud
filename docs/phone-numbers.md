# 📞 Phone numbers: get one and connect it

ClawTalk Cloud uses **Telnyx** for phone numbers and for the SIP line that carries calls. The steps below take you from an empty Telnyx account to a number that rings your team.

You need:
- ✅ A working ClawTalk Cloud install ([getting started](getting-started.md))
- ✅ A Telnyx account
- ✅ A payment method on the Telnyx account (numbers are billed by Telnyx)

> Telnyx may ask you to verify your identity before it sells numbers, especially for some countries. That verification is done by you with Telnyx.
>
> Telnyx changes its portal menus from time to time. The menu names below are a guide; search the portal for the same item if a name differs.

---

## Part A: Set up Telnyx (one time)

### A1. Create an API key
1. Sign in to the Telnyx portal.
2. Go to **Auth** → **API Keys** → **Create API key**.
3. Copy the key once and store it safely. You will paste it into `.env` in step C.

### A2. Create a SIP connection
This is the line that connects Telnyx to your server.
1. Go to **Voice** → **SIP Connections** → **Add SIP Connection**.
2. Choose **Credentials** as the authentication method.
3. Create a **username** and a **password** for the connection.
4. Save it, and note the **connection ID** shown on the page.

### A3. Create an outbound voice profile
This lets your team place calls to other numbers.
1. Go to **Voice** → **Outbound Voice Profiles** → **Add**.
2. Allow the countries you need. Keep it as narrow as you can.
3. Save it, and note the **profile ID**.
4. Attach it to the SIP connection from A2.

### A4. (For SMS and WhatsApp only) Create a messaging profile
1. Go to **Messaging** → **Messaging Profiles** → **Create**.
2. Note the **profile ID**.
3. Register your number for SMS under 10DLC if you send SMS to US numbers. Telnyx guides you through it. Only the account owner can complete this.

### A5. Get a number
1. Go to **Numbers** → **Search & Buy**, choose a country and type, and buy a number.
2. Assign that number to the SIP connection from A2.

---

## Part B: Point the server at Telnyx

Telnyx registration must work, or inbound calls do not arrive.

Set these in your `.env` file:

| Setting | Value |
|---|---|
| `NUMBER_PROVIDER` | `telnyx` |
| `TELNYX_API_KEY` | the key from A1 |
| `TELNYX_SIP_HOST` | `sip.telnyx.com` |
| `TELNYX_SIP_USERNAME` | the username from A2 |
| `TELNYX_SIP_PASSWORD` | the password from A2 |
| `TELNYX_CONNECTION_ID` | the connection ID from A2 |
| `TELNYX_OUTBOUND_PROFILE_ID` | the profile ID from A3 |
| `TELNYX_PUBLIC_KEY` | the public key from your Telnyx account, used to check webhooks |
| `TELNYX_MESSAGING_PROFILE_ID` | the profile ID from A4 (only for SMS) |

Then restart the services:

```powershell
pnpm infra:down
pnpm infra:up
pnpm dev
```

Check the registration. The FreeSWITCH logs should show the `telnyx` gateway as **REGED** and **UP**:

```powershell
docker compose logs freeswitch --tail 100
```

If it is not registered, see [Troubleshooting](troubleshooting.md#telnyx-gateway-is-not-registered).

---

## Part C: Add the number to ClawTalk Cloud

You can either **buy** a number in the app, or **import** a number you already own in Telnyx.

### Option 1: Buy in the app
1. Sign in as an administrator and open **Number Shop**.
2. Search by country, state or area code, and choose the number type.
3. Click **Preview price** to see the price, then **Confirm purchase**.

### Option 2: Import a number you already own
1. Open **Number Shop** and scroll to **Telnyx Account Owned Numbers**.
2. Click **Import & Connect** next to the number.

The number now shows under **Numbers of this tenant**.

### Send the number to a call flow
1. Open **Numbers & Groups**.
2. Choose a **call flow** for the number. Build one first on the **Call Flows** page if you have not yet.
3. Test it: call the number from a phone. The call should follow your flow.

---

## 🧭 Checklist

- [ ] Telnyx API key created
- [ ] SIP connection with credentials created
- [ ] Outbound voice profile attached
- [ ] Settings copied into `.env`
- [ ] FreeSWITCH shows the `telnyx` gateway as REGED / UP
- [ ] Number bought or imported
- [ ] Number linked to a call flow
- [ ] Test call rings the expected agents

## ☎️ Calling rules in this version

- Outbound calls go to North American (NANP) numbers only. Premium and high-risk area codes are blocked.
- Every outbound call is checked against the workspace spend cap before it starts.
- Inbound calls need the SIP registration above. Without it, Telnyx cannot deliver them.
