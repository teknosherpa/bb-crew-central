# Crew Central roadmap and build notes

This follows Part Nine of the [master specification](SPEC.md). The spec stays the source of truth. Nothing below is dropped, only scheduled.

## Status

| Phase | Status |
|---|---|
| 1. Company Foundation | **Built** |
| 2. Administrative Infrastructure | **Built** |
| 3. Fleet & Equipment Accountability | Next |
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

## What Phase 2 includes

- **Company document library:** handbooks, SOPs, safety and training documents, and more. Upload a file or write instructions. Every new version is kept, with its SHA-256 checksum. You can assign a document to everyone, to locations, to departments or to selected people. It can require acknowledgment of the exact version, with a due date, reminders, and re-acknowledgment after a revision. Review and expiration dates, a renewal owner, and view tracking are included. ZIP downloads by category keep the original file names in labeled folders, plus an index with checksums.
- **Regulatory document library:** UTC, USDOT, insurance, registration, driver qualification, inspection, maintenance, claims, prior audits, corrective actions and other categories. Access is restricted to people with regulatory-library permission. It records the issuing organization, reference number, the location or employee it applies to, and a verification status with who verified it and when. A new version resets verification to pending.
- **Form and checklist builder:**
  - 18 question types, including yes/no, choices, photo, video and document uploads, typed-name signature, employee, location and SmartMoving job reference.
  - Required questions, "only show if" conditions, and reordering.
  - Published versions, assignment by audience, and daily, weekly or monthly repeating checklists with a missing-submission report.
  - Optional management approval.
  - Phones save answers on the device in case the signal drops, and double-taps can't create duplicates.
  - Submitted answers can't be changed. Corrections are recorded as amendments with a reason, and the original stays.
- **Requests and approval center:** employees can make requests, and forms that need approval feed into the same queue. Statuses are Submitted, Pending Review, Approved, Denied, Assigned, In Progress, Awaiting Information, Resolved and Closed. Reviewers can comment, assign, ask for more information and escalate to ownership, and every step goes into a permanent history. Managers and Crew Leads see only requests from their locations or assigned to them. Nobody can approve their own request.
- **Email notifications:** sent through the company's own email account (SMTP settings in the container). Includes quiet hours, a personal preference (everything, action items, or urgent only), automatic retries, a test button, and the option to email invitation and reset links.
- **Expiration and review reminders:** checked hourly, on each document's own schedule or the company default. They go to the renewal owner or the document managers, and each reminder is sent once.
- **Record retention settings:** Owner-only, with a required reason, and audited. Periods are blank until ownership enters them, and **nothing is ever deleted automatically**.
- **12 new reports** (PDF, Excel, CSV, print): document inventory, document acknowledgments, outstanding document acknowledgments, expiring documents and review dates, document version history, policy distribution, form submissions (one column per question), checklist completion and missing submissions, submission amendments, requests and approvals, notification and email history, and record retention summary.
- **Dashboards and navigation:**
  - Employees see what needs their attention: acknowledgments, documents, checklists due, and requests waiting on their reply.
  - The admin dashboard shows waiting requests, expired or expiring documents, outstanding document acknowledgments, and regulatory documents pending verification.

## Decisions and limitations to know about

1. **Email needs the company mailbox settings.** Email is built (Phase 2) but stays off until the SMTP settings are added to the container (see the [Unraid guide](UNRAID.md#email-notifications-optional)). Until then, everything appears in the app and invitation links are shown to text or email by hand.
2. **No official logo yet.** The app shows a plain text wordmark and a generic "CC" home-screen icon until the official logo is uploaded in Company Settings. We won't invent a logo. The home-screen icon will be regenerated from the official asset once it's provided.
3. **Birthdays are month and day only, and opt-in.** The birth year is never collected (minimizing sensitive data).
4. **Anonymous feedback (Phase 7).** True technical anonymity is hard on a self-hosted server that logs IP addresses. Plan to offer "confidential to designated management" by default, and anonymous only with the logging limits disclosed.
5. **"Do not require employees to monitor communications outside compensable time."** Email respects company quiet hours, every email says employees aren't expected to read work messages outside working hours, and each person can limit email to urgent safety alerts. Messaging (Phase 5) will follow the same rules.
6. **Regulatory content needs management verification.** UTC record requirements, retention periods, the 125% estimate threshold procedure, Washington paid sick leave rules, and driver qualification rules are **configurable, not hard-coded**, per the spec. Ownership (with legal or UTC guidance) must supply the actual values before Phases 4 and 6 go live.
7. **Integrations needing authorization (Phase 8):** SmartMoving (API access and credentials), Google Business Profile, Google Calendar, payroll and accounting. None are simulated. Until then, records are entered manually and marked as such.
8. **Hosting is self-managed.** The app runs on the company Unraid server, so availability depends on that server's power and internet. Off-server backup copies are the owner's responsibility (see the [Unraid guide](UNRAID.md)).
9. **Hours of service and ELD:** Crew Central will never present itself as a certified ELD or hours-of-service system (spec Part Four §21).
10. **Checklist completion uses today's assignment.** The missing-submission report compares each period against the people *currently* assigned to a form (starting from when the form was first published). If you change who a form is assigned to, earlier periods are judged against the new list.
11. **Vehicles aren't linked to documents yet.** Registration and inspection documents can be linked to a location or employee now. Linking to a specific vehicle arrives with the fleet module in Phase 3.
12. **Retention periods aren't filled in for you.** Ownership enters them after checking with an attorney, accountant or the UTC. The app never deletes records on its own.

## Next up (Phase 3)
Fleet and equipment accountability: vehicle profiles and QR codes, pre-trip and post-trip inspections with an out-of-service workflow, equipment inventories, maintenance requests and reminders, and complete vehicle file downloads.
