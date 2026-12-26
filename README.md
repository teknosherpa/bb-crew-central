# BackBreakersNW Crew Central

*We break our backs so you don't have to.*

Crew Central is the internal employee operations, accountability and compliance-records app for BackBreakersNW Moving & Junk Removal (Freeland and Oak Harbor, WA). It **complements SmartMoving**. SmartMoving stays the system for customers, estimates, scheduling and invoices.

The full master specification is in [`docs/SPEC.md`](docs/SPEC.md). Build status by phase is in [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Running it

- **On the company Unraid server:** see [`docs/UNRAID.md`](docs/UNRAID.md). This is the plain-language guide.
- **On a computer for development:**
  ```bash
  npm install
  npm run seed     # optional: clearly-labeled DEMO accounts for testing each permission level
  npm start        # http://localhost:3000
  npm test         # automated permission, record-integrity and report tests
  ```
  Demo sign-ins (after `npm run seed`, password `demo-password-123`): `owner@`, `admin@`, `lead@`, `crew@`, `junk@demo.crewcentral.test`.
  **Never run the demo seed against the live company database.**

## How it's built

| Concern | Approach |
|---|---|
| App | Node.js 22 + Express, server-rendered pages (fast on weak phone signal, works without JavaScript) |
| Database | SQLite in one file in the data folder (`DATA_DIR`), WAL mode. Simple to back up and plenty for a company this size. |
| Sign-in | Individual accounts, bcrypt passwords, server-side sessions (14-day max, 12-hour idle), lockout after 5 failures, authenticator-app two-step sign-in (required for Owners and Admins; a device can be remembered for 90 days), one-time invitation and reset links |
| Permissions | Owner / Administrator / Manager & Crew Lead / Crew Member plus Owner-defined custom levels. **Checked on the server for every page and action.** Administrators can't raise their own access, manage Owners, or hold Owner-only permissions. |
| Audit trail | Append-only, hash-chained `audit_log`. The database itself rejects edits and deletes, and there's an integrity check in the UI. |
| Record integrity | Employees are never deleted (deactivated instead, with history). Announcement versions and acknowledgments, inspections, vehicle status history, equipment movements, time-off decisions, job change history, submitted incident reports, scope change history, published course versions, training completions and verifications, messages, and the rewards points ledger are immutable at the database level. Corrections go through documented requests. |
| Reporting | One shared report engine (`src/reports/`). Every report: on-screen view, print, PDF, Excel, CSV; report ID, period, filters, who/when, page numbers, confidentiality notice; every run logged |
| Files | Private storage outside the web root, random names, SHA-256 checksum on upload, every request authorized |
| Phones | Mobile-first layout, bottom navigation, installable to the home screen (PWA). Offline page always shows "Call 911". Employee records are never cached on the device. |
| Backups | Verified nightly backups, manual "Back up now", and an Owner-only full data export (secrets excluded) |

## Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Web port |
| `DATA_DIR` | `./data` (`/data` in Docker) | Database and uploaded files |
| `BACKUP_DIR` | `$DATA_DIR/backups` (`/backups` in Docker) | Nightly backups |
| `BACKUP_HOUR` | `2` | Hour (Pacific) for the nightly backup; `off` disables |
| `BACKUP_KEEP` | `30` | Number of backups kept |
| `TRUST_PROXY` | unset | Set to `1` behind Cloudflare Tunnel or another HTTPS proxy |
| `APP_URL` | unset | Public address (e.g. `https://crew.example.com`), used for links in emails |
| `SMTP_HOST` | unset | Outgoing mail server. Email is off until this and `SMTP_FROM` are set |
| `SMTP_PORT` | `587` | `465` for implicit TLS |
| `SMTP_SECURE` | auto | `true` for port 465, otherwise STARTTLS |
| `SMTP_USER` / `SMTP_PASS` | unset | Mail account login (an app password for Google Workspace) |
| `SMTP_FROM` | unset | Sender, e.g. `Crew Central <crew@backbreakersnw.com>` |
