# Crew Central roadmap and build notes

This follows Part Nine of the [master specification](SPEC.md). The spec stays the source of truth. Nothing below is dropped, only scheduled.

## Status

| Phase | Status |
|---|---|
| 1. Company Foundation | **Built** |
| 2. Administrative Infrastructure | **Built** |
| 3. Fleet & Equipment Accountability | **Built** |
| 4. Daily Moving Operations | **Built** |
| 5. Training & Company Culture | **Built** |
| 6. UTC Audit & Compliance Center | **Built** |
| 7. Employee Experience & Launch | **Built** |
| 8. External Integrations | **Built** (framework, calendar feed, imports and exports, read-only SmartMoving sync; Google Business Profile, payroll and accounting links wait on API access and ownership authorization) |

## What Phase 1 includes

- **Sign-in and accounts:** first-Owner setup, invitations, password reset links, session management, sign out everywhere, optional two-step sign-in, login lockout.
- **Roles and permissions:** four built-in levels plus Owner-created custom levels, all enforced on the server. Owner-only powers (roles, settings, full export) can't be delegated. Nobody can change their own level or status, and the last active Owner is protected.
- **Locations and departments:** Freeland and Oak Harbor plus five departments (Admin, Manager, Team Lead / Driver, Crew Member, Office Personnel) chosen by ownership. The spec's original eight are archived and can be restored. Owners can add, edit and archive departments without code. Employees can belong to several.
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
11. **Vehicle documents.** Registration, insurance, inspection and other vehicle papers are uploaded in the Document Library with "Applies to vehicle" set, so they get the same versions, verification and expiration reminders as every other document.
12. **Retention periods aren't filled in for you.** Ownership enters them after checking with an attorney, accountant or the UTC. The app never deletes records on its own.

13. **Inspection checklists need ownership review.** The pre-trip and post-trip checklists start from the spec's list. Items marked critical (brakes, tires, steering, lights and similar) put a vehicle out of service automatically when a defect is reported. Ownership should confirm which items are critical, and can edit the lists under Inspections → Checklists (each change is a new version; old inspections keep the version they used).
14. **Out-of-service vehicles can't be dispatched.** An out-of-service vehicle shows a red banner to drivers, can't be assigned to a driver or put on a job, and can only be cleared by someone with the return-to-service permission.
15. **Which days need inspections.** By default Monday to Saturday (Company Settings, `default_inspection_days`), overridable per vehicle. The missing-inspection report compares these days against the records and the vehicle's status history; out-of-service and retired days are skipped. It reports gaps, and never creates or fills in inspections.
16. **Equipment checklists don't charge employees.** Missing or damaged equipment creates a discrepancy for management and, for consumables, a restocking request. Nothing assigns cost or responsibility to an employee.
17. **QR labels need APP_URL.** Labels encode `APP_URL/v/<code>`. Set `APP_URL` to the Cloudflare Tunnel address before printing labels; scanning always requires sign-in. A label can be reissued from the vehicle page if one is lost.
18. **SmartMoving sync is read-only and needs the API key.** Until it is set up and turned on, jobs are typed in or pasted from a SmartMoving export under Schedule → Import. Trucks, report times and crew lead/driver roles are always set in Crew Central.
19. **Scope change thresholds need ownership confirmation.** The 125% authorization threshold, the 110% early warning, and the 8-step crew instructions are in Company Settings → Operations policies. They are starting values only; confirm them against UTC rules and company policy before relying on them.
20. **Injury and medical details are Owner-only by default.** The `incidents.medical` permission controls who sees injury descriptions and medical treatment. Grant it to other roles only after deciding who has a need to know.
21. **Leave balances are entered manually.** Until payroll is connected (Phase 8), managers enter balances by hand. The app never auto-denies protected leave (sick leave by default, configurable); denying a protected category needs an explicit confirmation and reason.
22. **Incidents never assign fault.** Incident reports and investigations record facts, root causes and corrective actions. Nothing in the app assigns fault, discipline or financial responsibility to an employee.
23. **Crew never set prices.** Scope change reports describe changed circumstances only. Revised estimates, prices and customer authorization are recorded by management.
24. **Customer details are limited.** Crew see customer contact details only for jobs they are assigned to, and only from the job's day until a configurable number of days afterward (default 7).
25. **Training content is yours to write.** The six starter courses (orientation, moving, safety, regulatory, junk removal, crew lead) are outlines only, with placeholders that block publishing until replaced. Regulatory courses can only be published by someone with the regulatory training approval permission (Owner by default), and the approval is recorded on the version.
26. **Training is not a qualification.** Completing a course, quiz or skill check in Crew Central never qualifies anyone for a regulated activity that needs separate certification, licensing or a practical evaluation. Certifications are entered and verified by management.
27. **Private messages stay private.** Moderators can't open direct messages in the app. Message exports (Owner only by default, `messages.export`) need a stated purpose and a policy confirmation and are logged. Messages are never deleted; removed messages are hidden but kept. The messaging policy text is in Company Settings (`messaging_policy`).
28. **Crew Rewards values need ownership input.** Points per category, the rewards catalog and costs are starting values or empty. Rewards are tracked separately from payroll; some rewards (e.g. gift cards) may be taxable, so check with the accountant.
29. **Customer feedback is entered by hand** with a link or reference until Google Business Profile and SmartMoving are connected (Phase 8), and it is labelled "Manually entered". It only counts on the leaderboard after management verifies it.

## What Phase 3 includes
- Vehicle profiles (VIN, plate, classification, registration and annual inspection dates, photo, instructions), statuses with a permanent history, mileage history that can't go backwards, and expenses.
- QR codes per vehicle and printable label sheets.
- Pre-trip and post-trip inspections with photos per item, defects, critical defects that put the vehicle out of service, management review, PDF copies, and a return-to-service authorization.
- Maintenance requests from anyone, a maintenance queue with status, priority, vendor, cost, estimates and invoices, service records, and preventative maintenance schedules by date and mileage with reminders.
- Equipment catalogue (starting from the spec's list), standard lists by vehicle type, inventories for vehicles and locations, equipment checklists, discrepancies, transfers and restocking.
- 19 fleet reports and a one-click "Download Complete Vehicle File" ZIP.

## What Phase 4 includes
- Time-off requests with categories, partial days, private manager notes, requests for more information, approval and denial history, a names-only team calendar, a management calendar and manual leave balances.
- Crew scheduling: jobs with crew, lead and driver assignments, vehicles, a weekly board that flags conflicts (double-booking, approved time off, out-of-service vehicles), change history, crew notification and assignment acknowledgments, and crew "concern" reports.
- Incident, damage and injury reporting with private drafts, people involved, photos and documents, corrections that keep the original, investigations with root cause and corrective actions, and restricted medical details.
- Scope change reporting with the crew instructions, projected percentage against the original estimate, warning and threshold alerts, revised estimate tracking and customer authorization records.
- 21 operations reports and one-click ZIP downloads of the complete incident file, scope change file and job file.

## What Phase 5 includes
- Training Academy: courses with sections, photos, videos and PDFs, quizzes, acknowledgments, supervisor skill verification, refresher periods, and immutable published versions (optionally requiring everyone to retake). Assign by employee, permission level, department or location, with due dates. In-person training can be recorded.
- New employee onboarding checklists (employee and manager items, linked courses), started automatically for new employees.
- Certifications with copies, verification, renewal history and expiration reminders.
- Company messaging: company, location, department, crew lead, topic and job chats, direct messages, photos and documents, replies, @mentions, search, pins, unread counts, notification preferences, urgent messages, moderation, and purpose-logged exports.
- Crew Rewards: recognition with points, crew awards, nominations, badges, a rewards catalog with redemption approval, and an immutable points ledger.
- Customer service leaderboard with verified feedback, fair per-job comparison, countdown, past winners and competitions with locked results.
- 26 training, rewards and feedback reports and a one-click employee training file ZIP.

## What Phase 6 includes
- UTC Audit & Compliance Center dashboard with record status counts (Current, Expiring Soon, Expired, Missing, Incomplete, Pending Verification, Verified, Not Applicable), deadlines and open audit cases. It always states that it is an internal documentation tool, never that the company is legally compliant.
- Configurable compliance requirements. Internal checks start switched on; regulatory ones (permit, USDOT, insurance, tariff, medical certificate, MVR, annual inspection, etc.) start switched off as suggestions until ownership confirms they apply and records the basis.
- Compliance gap reports: what is missing, expired, incomplete or unverified, why, who is responsible and the corrective action needed. Documented exceptions and "kept in another system" notes are recorded and revocable, never used to hide a gap. Gap snapshots are saved permanently.
- Driver qualification files: qualification records with copies, verification, supersession on renewal, and authorization decisions (open concerns must be reviewed explicitly). Existing employees with vehicle classifications get a file awaiting review; nobody is authorized automatically.
- Renewal calendar across documents, vehicles, driver records, certifications, refresher training and custom items, with responsible people, reminders and renewal history.
- Corrective actions from identification to verification by a different person and closure.
- Regulatory audit cases with requested records, correspondence, deadlines and submission records; practice (simulated) audits are permanently labeled and can never be marked submitted.
- One-click UTC audit packages: preview, untick with a recorded reason, then a ZIP with folders 00 to 18, cover page, master index (PDF, Excel, CSV), original uploads with checksums, missing-documentation folder, exclusions and any export failures. Generated packages are locked; corrections become a new version. Medical details, confidential notes and private messages are never included automatically. Nothing is sent to a regulator by the app.
- Preservation holds (Owner only) that block disposal authorizations until released with a recorded reason; archived record inventory.
- 21 compliance, driver, renewal, corrective action, audit and retention reports.

Limitations: the app does not know which regulations apply to BackBreakersNW. Ownership must confirm each suggested requirement against current UTC/FMCSA rules. It is not an ELD and does not replace official records kept elsewhere.

## What Phase 7 includes
- **Help Us Get Better:** employees send ideas and concerns with their name, confidentially (name visible only to designated management) or anonymously (no name stored; a one-time receipt code lets them check replies and answer questions). Anonymity limits are disclosed honestly. A separate serious-concern pathway (harassment, retaliation, threats and similar) is visible only to people with the sensitive-feedback permission. Management tracks status, assignment, shared replies and internal notes, implementation and recognition, and can open a corrective action. Submissions and their history cannot be deleted or rewritten, and feedback is never used for automated discipline.
- **Emergency Center:** company emergency contacts with one-touch calling, management-written procedure guides with approval, versions and employee acknowledgments, a 911-first banner, an offline copy saved on phones, and safety check-ins (Safe / Need help / Not affected) with an urgent alert on "need help", answers recorded on someone's behalf with a note, and drills. Twelve procedure titles are provided but no instructions: management must write and approve each one. No location tracking.
- **Disciplinary records** (added at ownership's request): drafted by a manager, issued deliberately, then locked. Employees acknowledge receipt (not agreement) or a refusal is recorded with a witness, and they can add their own written statement. Corrections and follow-ups are addenda. Records appear under the employee's file, are included in an employee file ZIP only when chosen, and are excluded from audit packages unless deliberately selected. Never created automatically.
- **Final employee dashboard:** My Workday, the spec's quick actions, needs-attention items, My Work page, My achievements, My employee records, Contact Management, an install page for iPhone and Android, and in-app Employee, Administrator and Backup guides.
- **Launch readiness page:** automatic checks (DEMO accounts, logo, web address, email, two Owners, two-step sign-in, emergency contacts and procedures, retention periods, suggested requirements, driver decisions, starter courses, recent backup, restore test) plus administrator-confirmed items such as final testing and phone testing.
- **Backup restore testing:** a one-click restore test that opens the newest backup with the current version, checks integrity, compares record counts and re-checks uploaded file fingerprints without touching live data, and a `scripts/restore.js` command that verifies first and keeps the previous data aside.
- **Security and performance:** automated tests that every page requires sign-in, crew cannot open any management page or restricted report, CSRF and cross-origin posts are rejected, headers and cookie flags are set, text is escaped and hostile search input is harmless. Dependency audit is clean. Pages were timed against 250 employees, 15,000 jobs and 60,000 notifications.
- 15 new reports: feedback (suggestions, safety, compliance, responses, implementation, restricted serious concerns), emergency (manual, version history, acknowledgments, contacts, response records, safety status, training) and personnel (confidential disciplinary register and the consolidated employee activity report).

Ownership must still: write and approve the emergency procedures, enter emergency contacts, decide who holds the sensitive-feedback and disciplinary permissions, and work through the Launch readiness page before real employee information is entered.

## What Phase 8 includes
- **Integrations center** (Admin, then Integrations): every outside connection (SmartMoving, Google Calendar, Google Business Profile, payroll, accounting, cloud storage, fleet software) with its purpose, exactly what it shares, whether a live link exists, which container settings it needs (shown as set or not set, never the value), and a permanent history. Each connection starts off. An Owner must record an authorization (reason and the information it may use) and a six-point security review before it can be turned on; it can be paused, and withdrawing authorization turns it off at once. Integration history cannot be edited or deleted.
- **Google Calendar (and Apple Calendar, Outlook) feed:** once an Owner turns it on, each employee can create a private, read-only calendar link for their own assignments and approved time off. Only job date, report time, job type, reporting location, role and job number are sent. Customer names, addresses and notes are never included. Links are stored only as a hash, can be replaced or turned off by the employee, and all stop working if the connection is paused or withdrawn.
- **SmartMoving, without a live link yet:** job imports now record where the rows came from, what was created and every problem, and each imported job shows its source. Jobs can reference SmartMoving estimates, revised estimates, bills of lading, inventories, customer authorizations and other transportation documents by number and https link, with an optional copy. References are never deleted; removal needs a reason. Management can choose which documents every completed job should have.
- **Payroll and accounting exports:** a Payroll Time-Off Export (approved leave by pay period, Crew Rewards never included) and an Accounting Cost Export (maintenance parts and labor, reward fulfillment costs). Each download is recorded in the integration history.
- 9 new reports: integration status, integration activity, synchronization history, synchronization errors, imported record history, external document references, missing external documentation, and the two exports.
- Fixed: the missing-inspection and missing-checklist reports used the UTC date for when a vehicle or checklist started, so in the evening (Pacific) a vehicle added that day was briefly left out.

- **SmartMoving live sync (read-only):** uses SmartMoving's published External API v1 with a key kept only in the SMARTMOVING_API_KEY container setting. Brings in upcoming jobs (2 days back to 14 days ahead), job numbers, dates, job types, estimated hours, arrival windows, assigned crew, completion, cancellation and document names. Crew members are matched by identical email or by hand, and people not yet in Crew Central can be added as invited employees by someone who manages employees. Customer names and addresses only if turned on. Trucks, report times and crew lead/driver roles stay in Crew Central. Hourly from 6 AM to 8 PM plus Sync now, with a monthly request limit (default 15,000, under the free plan's 20,000). Every run is recorded in the integration history and sync reports. Nothing is written to SmartMoving.

Not built, on purpose: Google Business Profile needs Google's API approval and a sign-in client created by the account owner; direct payroll and accounting links depend on which providers the company uses. Nothing is simulated in the meantime.
