# Running Crew Central on your Unraid server

This guide is written for someone who runs the business, not someone who writes code. It takes about 30 minutes the first time.

## What you're setting up

- **One Docker container** called `crew-central`. That's the whole app. There's no separate database server to run.
- **One folder holds all the company records:** `/mnt/user/appdata/crew-central`. It contains the database file and every uploaded photo and document. **Protect this folder.**
- **One folder holds nightly backups:** `/mnt/user/backups/crew-central`.
- Optionally, a **Cloudflare Tunnel** so crews can reach the app from their phones anywhere, without you opening ports on your router.

---

## Step 1: Make the app image available to your server

Every time new code is pushed to `main`, GitHub automatically tests the app and builds a fresh image at `ghcr.io/teknosherpa/bb-crew-central:latest`. Because the repository is private, the image starts out private too. Pick **one** of these two options:

**Option A (simplest): make the image public.** The image contains only the program code. It never contains your employees, records, or passwords, because those live only on your server. On GitHub, open your profile, then **Packages**, then **bb-crew-central**, then **Package settings**, then **Change visibility**, and choose **Public**.

**Option B: keep it private and let Unraid sign in once.**
1. On GitHub, go to **Settings**, then **Developer settings**, then **Personal access tokens**, then **Tokens (classic)**. Create a token with only the `read:packages` box ticked.
2. On Unraid, open **Terminal** (the `>_` icon at the top right) and run:
   ```
   docker login ghcr.io -u teknosherpa
   ```
   Paste the token when it asks for a password.

## Step 2: Create the folders

In Unraid, under **Shares**, make sure you have an `appdata` share (you almost certainly do) and create a share called `backups`. Ideally put `backups` on a different disk or pool from `appdata`.

## Step 3: Add the container

Go to the **Docker** tab, then **Add Container** at the bottom, and fill in:

| Field | Value |
|---|---|
| Name | `crew-central` |
| Repository | `ghcr.io/teknosherpa/bb-crew-central:latest` |
| Network Type | `Bridge` |
| WebUI | `http://[IP]:[PORT:3000]/` |

Then use **Add another Path, Port, Variable, Label or Device** to add each of these:

| Type | Name | Container value | Host value |
|---|---|---|---|
| Port | Web | `3000` | `3000` (or any free port) |
| Path | Company data | `/data` | `/mnt/user/appdata/crew-central` |
| Path | Backups | `/backups` | `/mnt/user/backups/crew-central` |
| Variable | TRUST_PROXY | `TRUST_PROXY` | `1` |
| Variable | BACKUP_HOUR | `BACKUP_HOUR` | `2` (2 AM Pacific; `off` disables) |

Click **Apply**. Unraid downloads the image and starts it.

> Prefer Docker Compose? Install the **Docker Compose Manager** plugin, create a new stack, and paste in [`docker-compose.yml`](../docker-compose.yml) from this repository.

## Step 4: Create the first Owner account

On a computer on your home network, open `http://YOUR-UNRAID-IP:3000`. The first time, the app asks you to create the **first Owner account**. Use your own name and email and a strong password. This setup screen disappears permanently once that account exists.

Then:
1. **Company Settings:** fill in company phone, email, address, operating authority numbers and emergency contacts, and upload the **official logo** (PNG or JPG).
2. **My Profile:** turn on **two-step sign-in**. Do this for every Owner and Administrator.
3. **Employees:** add a second Owner (a trusted partner or manager) so the company can never be locked out.
4. Add your crew. Each person gets a one-time invitation link that you text or email to them.

## Step 5: Let crews reach it from their phones (recommended: Cloudflare Tunnel)

Crews in the field aren't on your home Wi-Fi. **Don't forward port 3000 on your router.** That would put the app directly on the internet without HTTPS. Use a Cloudflare Tunnel instead. It's free, gives you a proper `https://` address, and opens nothing on your router.

You'll need a domain name managed by Cloudflare (for example `backbreakersnw.com`). If your domain is somewhere else, Cloudflare walks you through moving its DNS. Your website stays where it is.

1. Sign in at **dash.cloudflare.com**, then go to **Zero Trust**, then **Networks**, then **Tunnels**, then **Create a tunnel**. Choose **Cloudflared** and give it a name like `crew-central`.
2. On the "install connector" screen, choose **Docker** and copy the long **token** (the text after `--token`).
3. On Unraid, add a second container:
   - Repository: `cloudflare/cloudflared:latest`
   - Post Arguments (advanced view): `tunnel --no-autoupdate run --token PASTE-YOUR-TOKEN`
   - Network Type: `Bridge`
4. Back in Cloudflare, add a **Public hostname**: subdomain `crew`, your domain, service type `HTTP`, URL `YOUR-UNRAID-IP:3000`.
5. Crews now go to `https://crew.yourdomain.com` and tap **Share, then Add to Home Screen** (iPhone) or **menu, then Install app** (Android). It then behaves like an app.

*Optional extra lock:* in Cloudflare Zero Trust you can add an **Access policy** so only people with company email addresses even see the sign-in page.

**Alternative: Tailscale.** This is a private network app that works well for you and your office staff. It's less practical for a whole crew, because every phone must install Tailscale and stay signed in.

## Email notifications (optional)

Crew Central can email people about things they need to act on: new documents to acknowledge, forms due, request decisions, expiring documents, and invitation links. Without email, everything still shows up inside the app.

Email goes out through your company email account. Add these variables to the `crew-central` container (**Edit**, then **Add another Path, Port, Variable…**, then **Variable**) and apply:

| Variable | Example | Notes |
|---|---|---|
| `APP_URL` | `https://crew.yourcompany.com` | The address crews use (your Cloudflare Tunnel hostname). Makes links in emails and vehicle QR labels work. Set it before printing QR labels. |
| `SMTP_HOST` | `smtp.gmail.com` | Google Workspace. For Microsoft 365 use `smtp.office365.com`. |
| `SMTP_PORT` | `587` | |
| `SMTP_USER` | `crew@yourcompany.com` | The mailbox that sends. |
| `SMTP_PASS` | (app password) | For Google Workspace, create an **app password** for that mailbox (it needs 2-Step Verification on). Don't use the normal password. |
| `SMTP_FROM` | `Crew Central <crew@yourcompany.com>` | Must be the same mailbox, or an alias it may send as. |

The password stays in the container settings only. It's never stored in the app's database, shown on screen, or included in exports. After restarting, open **Company Settings**: the **Email and reminders** box should say **Connected**. Use **Send me a test email** to check it.

Also in that box:
- **Quiet hours** (default 8 PM to 6 AM Pacific). Non-urgent email waits until morning. Urgent safety alerts go out immediately.
- **Default reminder schedule** for expiring documents (default 90, 60, 30, 14, 7, 0 days before, and 7 days after).

Each employee chooses how much email they get on their **My Profile** page: everything, only things they need to act on (the default), or urgent safety alerts only.

## SmartMoving connection (optional)

Crew Central can read upcoming jobs and crew assignments from SmartMoving. It only reads; it never changes anything in SmartMoving.

1. In SmartMoving, go to **Settings > Integrations > Integration Library > SmartMoving API Integration > Manage**, turn on the API, and copy the key from the **API** tab.
2. On the `crew-central` container, click **Edit**, then **Add another Path, Port, Variable…**, then **Variable**. Name: `SMARTMOVING_API_KEY`. Value: paste the key. Apply.
3. In Crew Central, open **Integrations, then SmartMoving** and follow the steps there.

Paste the key only into that container setting. Never put it in a message, email, text or document. If it is ever exposed, make a new key in SmartMoving and replace the variable.

## Backups: how they work and what you should do

- **Automatic:** every night at 2 AM Pacific the app saves a verified copy of the database and all uploaded files into the backups folder. The newest 30 are kept. You can see them, and run one on demand, under **Company Settings, then Backups**. If a nightly backup fails, Owners get an urgent notification.
- **Keep a copy off the server.** A backup on the same machine won't help if that machine fails, is stolen, or catches fire. Do at least one of these:
  - Install the **Appdata Backup** plugin and include `/mnt/user/appdata/crew-central`, or
  - Sync `/mnt/user/backups/crew-central` to cloud storage (for example Backblaze B2 or Google Drive with the **rclone** plugin), or to a USB drive you rotate off-site.
- **Full company data export:** **Company Settings, then Download full company data export** gives the Owner a ZIP with the database, every file, and every table as JSON. It's useful for audits and if you ever change software. Passwords and sign-in secrets are never included.

### Restoring from a backup
1. In Unraid, **stop** the `crew-central` container.
2. Open the backup folder you want (for example `/mnt/user/backups/crew-central/crew-central-2026-12-01T10-00-00-000Z`).
3. Copy `crew-central.db` and the `uploads` folder into `/mnt/user/appdata/crew-central`, replacing what's there. Delete any `crew-central.db-wal` and `crew-central.db-shm` files in that folder.
4. **Start** the container. Everyone signs in again.

Test this once before you rely on it: **Launch readiness, then Test the newest backup** does it safely without touching live data. See [the backup guide](guides/BACKUP.md) for the one-command restore script.

## Updating to a new version

When new features are pushed to GitHub, a new image is built automatically. In Unraid's **Docker** tab, click **Check for Updates**, then **apply update** on `crew-central`. Your data folder is untouched by updates.

## Things to know

- **Power and uptime:** crews can only use the app while the Unraid server and your internet connection are up. A UPS (battery backup) for the server is a good idea.
- **Email:** the app doesn't send email yet. Invitation and password-reset links are shown on screen for you to text or email. Email delivery is planned for Phase 2.
- **Time zone:** everything is shown in Pacific time.
