# Crew Central roadmap and Phase 1 notes

This follows Part Nine of the [master specification](SPEC.md). The spec stays the source of truth. Nothing below is dropped, only scheduled.

## Status

| Phase | Status |
|---|---|
| 1. Company Foundation | **Built** |
| 2. Administrative Infrastructure | Next |
| 3. Fleet & Equipment Accountability | Planned |
| 4. Daily Moving Operations | Planned |
| 5. Training & Company Culture | Planned |
| 6. UTC Audit & Compliance Center | Planned |
| 7. Employee Experience & Launch | Planned |
| 8. External Integrations | Planned (each needs ownership authorization) |

## What Phase 1 includes

- **Sign-in and accounts:** first-Owner setup, invitations, password reset links, session management, sign out everywhere, optional two-step sign-in, login lockout.
- **Roles and permissions:** four built-in levels plus Owner-created custom levels, all enforced on the server. Owner-only powers (roles, settings, full export) can't be delegated. Nobody can change their own level or status, and the last active Owner is protected.
- **Locations and departments:** Freeland and Oak Harbor plus five departments (Admin, Manager, Team Lead, Crew Member, Office Personnel) chosen by ownership. The spec's original eight are archived and can be restored. Owners can add, edit and archive departments without code. Employees can belong to several.
- **Employees:** full admin profiles; status lifecycle (invited → active → suspended → deactivated → rehire) with required reasons; separation dates; permission-level history; confidential management notes; correction requests; manager "My team" view with limited fields; employee-facing directory showing only approved fields, with the employee choosing whether their phone and email appear.
- **Dashboards:** an employee home screen (urgent safety alerts first, acknowledgments, quick actions, celebrations shown only with consent) and an Owner/Admin dashboard (headcount by location and department, pending-actions panel, acknowledgment progress, anniversaries, recent admin activity, location filter).
- **Announcements:** all nine categories and four priority levels; drafts, publish now, scheduled publication, expiration, pinning, archiving; audience of everyone, locations, departments or selected employees; attachments; view tracking; acknowledgments tied to the exact version read; versioned edits with change notes and optional re-acknowledgment; reminders.
- **Audit trail:** hash-chained and append-only, with an integrity verification button.
- **Reports & Downloads:** 18 reports (rosters, former employees, status history, qualifications, locations, departments, announcement history, acknowledgments, outstanding acknowledgments, version history, user permissions, role history, audit log, export activity, company summary, required actions by employee), each in PDF, Excel and CSV with print. There are also individual employee file ZIP packages (choose categories, state the purpose, SHA-256 checksums) and a full company data export.
- **Phones:** installable PWA, bottom navigation, large touch targets, light and dark mode, and an offline page showing "Call 911".
- **Operations:** a Docker image, an Unraid guide, nightly verified backups, and a health check.

## Decisions and limitations to know about

1. **Email isn't connected yet.** Invitations, resets and reminders appear in the app, and links are shown to the administrator to text or email. Email delivery is a Phase 2 item, and it needs a sending service (for example Google Workspace SMTP or Postmark) chosen by ownership.
2. **No official logo yet.** The app shows a plain text wordmark and a generic "CC" home-screen icon until the official logo is uploaded in Company Settings. We won't invent a logo. The home-screen icon will be regenerated from the official asset once it's provided.
3. **Birthdays are month and day only, and opt-in.** The birth year is never collected (minimizing sensitive data).
4. **Anonymous feedback (Phase 7).** True technical anonymity is hard on a self-hosted server that logs IP addresses. Plan to offer "confidential to designated management" by default, and anonymous only with the logging limits disclosed.
5. **"Do not require employees to monitor communications outside compensable time" (Phase 5).** Messaging will need quiet hours and clear policy text. No push notifications exist yet, so there's nothing to configure today.
6. **Regulatory content needs management verification.** UTC record requirements, retention periods, the 125% estimate threshold procedure, Washington paid sick leave rules, and driver qualification rules are **configurable, not hard-coded**, per the spec. Ownership (with legal or UTC guidance) must supply the actual values before Phases 4 and 6 go live.
7. **Integrations needing authorization (Phase 8):** SmartMoving (API access and credentials), Google Business Profile, Google Calendar, payroll and accounting. None are simulated. Until then, records are entered manually and marked as such.
8. **Hosting is self-managed.** The app runs on the company Unraid server, so availability depends on that server's power and internet. Off-server backup copies are the owner's responsibility (see the [Unraid guide](UNRAID.md)).
9. **Hours of service and ELD:** Crew Central will never present itself as a certified ELD or hours-of-service system (spec Part Four §21).

## Next up (Phase 2)
Custom form and checklist builder, company document library with versions and acknowledgments, notification and approval center, email notifications, record retention settings, and the regulatory document library.
