# Crew Central: administrator guide

This guide is for owners and administrators. It explains the daily routine, where things live and the rules Crew Central follows. Before entering real employee information, finish the [Launch readiness checklist](/admin/launch).

## Daily routine (about 10 minutes)

1. Open the **Admin Dashboard**. Red items need action today: failed inspections, trucks out of service, overdue training, open incidents, time-off requests and expiring documents.
2. Check **Needs your attention** on your home screen for approvals assigned to you.
3. Review new items in **Suggestions & Concerns**. Acknowledge each one, even if only to say it is under review.
4. Glance at the **Schedule** for tomorrow so crews, trucks and leads are assigned.

## Weekly

- Review the **Compliance Center** gaps and the renewal calendar.
- Approve or deny time-off requests. Protected sick leave is never denied automatically; denying a protected category needs your reason.
- Verify customer compliments and award recognition. Rewards are separate from payroll.

## Employees

- **Add an employee:** Employees, then Add employee. Crew Central creates an invitation link. If email is not set up, copy the link and send it yourself.
- **Roles:** each person has one role (Owner, Administrator, Crew Lead, Crew Member, Junk Removal Crew, or a custom role). Change what each role can do under Roles & Permissions. Owners always have every permission.
- **Confidential notes** and **disciplinary records** are only visible to people with those permissions.
- **Deactivate, never delete.** Former employees keep their full history.

## Disciplinary records

Disciplinary records are written by a person, never created automatically.

1. Open the employee, choose **Disciplinary records**, then **New record**. Choose the type (documented coaching through termination), describe the facts, the policy or expectation involved, prior steps, what must change and any follow-up date. Attach supporting documents if needed.
2. The record stays a **draft** until you choose **Issue**. Drafts can be edited or withdrawn.
3. Once issued, the record cannot be changed or deleted. Corrections are added as **addenda**, and follow-ups are recorded as entries.
4. The employee is asked to acknowledge receipt (acknowledging is not agreeing). If they refuse, record the refusal with a witness. The employee can add a written statement at any time and it stays with the record.
5. Never base discipline on someone raising a concern, reporting an injury, or using protected leave. Talk to your HR or legal advisor before suspensions or terminations.

## Help Us Get Better (suggestions and concerns)

- Standard submissions are visible to people with the feedback permission. **Serious workplace concerns** go only to people with the sensitive-feedback permission.
- Confidential submitters' names are only shown to sensitive-feedback holders. Anonymous submissions never have a name.
- Move each item through its statuses and send responses. Choose **Share with submitter** when the employee should see your reply.
- Mark implemented suggestions and recognize the employee when appropriate. Create a corrective action if follow-up work is needed.
- Feedback is never used for automated discipline, and retaliation is not allowed.

## Emergency Center

- **Contacts:** enter company emergency contacts. Employees see them with one-touch calling and they are saved on phones for offline use.
- **Procedures:** Crew Central starts with 12 procedure titles but **no instructions**. Management must write each one. A procedure can only be published by someone with emergency approval permission, after confirming it was reviewed and approved. Employees are asked to acknowledge each new version.
- **Safety check-ins:** start one during an emergency or as a drill. Affected employees get an urgent notice and report Safe, Need help or Not affected. Watch the status board and record answers for people who call in. End the check-in with a note. Crew Central never tracks location.

## Truck equipment

- **Admin → Equipment → Equipment catalogue** lists every item, grouped by category. Drag the ⠿ handle next to an item to change its order within its category (on a phone, press and drag; on a keyboard, focus the handle and use the up and down arrows). The order saves on its own.
- Only Owners and Admins can create, change, rename or delete **Standard equipment lists**. Everyone else can view them (from a truck's page) and tap **Suggest an edit**, which opens a prefilled Help Us Get Better suggestion. You can also drag items on the standard lists; it is the same shared order. Truck equipment checklists, standard lists and inventories show items in that order, so put them in the order your crews load and count them.
- Set required quantities for each type of truck under **Standard equipment lists**, then choose the list on each vehicle's record.

## Integrations

**Admin, then Integrations** lists every outside system. Each one starts off. To turn one on, an Owner records why the company wants it and what information it may use, then ticks all six security review items. Only connections that really exist can be turned on; the others say "Manual for now" and explain what is needed.

- **Calendar feed:** when it is on, employees open **My schedule, then Add my schedule to Google Calendar or my phone**. Customer details are never sent.
- **Deleting people:** an Owner can delete an invitation that was never accepted (employee record, then **Delete invitation**). While **Testing phase > Let Owners permanently delete employees** is on in Company Settings, an Owner can also permanently delete any other employee from their record by typing their full legal name and a reason. Their personal details, sign-in, history and files are removed, and company records show them as "Deleted employee". The audit log keeps its entries. Turn the switch off before real employees start; Launch readiness reminds you. People who leave should be deactivated instead.
- **Company job calendar:** with the Google Calendar connection on, Owners and Administrators can open **Schedule, then Company job calendar** (or My calendar) to create a private link that shows every job, with its job numbers, status, report time or arrival window, truck and crew with roles, in Google Calendar, Apple Calendar or Outlook. Customer names and addresses are included only if you tick that box. The link stops working if the person loses the permission or is deactivated, or if the calendar connection is paused.
- **SmartMoving (live, read-only):** once the SMARTMOVING_API_KEY container setting is added (see the Unraid setup guide), an Owner authorizes the connection, completes the security review, and presses **Test connection**. Then open **Match crew members**: people whose SmartMoving email matches their Crew Central email are matched automatically; match the rest by hand. Unmatched people are never added to jobs. People who aren't in Crew Central yet can be added from the bottom of that page: tick them, choose each person's permission level, and they get an invitation (by email if email is connected, otherwise create the link from their record). Name, email, mobile, branch and SmartMoving role are copied in; check their full legal name, hire date and emergency contact afterwards. Nobody is added automatically. If SmartMoving branch names don't match your Crew Central locations, choose a default location. Turn the connection on and press **Sync now**; after that it checks hourly from 6 AM to 8 PM.
  - What comes in: job numbers, dates, job types, estimated hours, arrival windows, assigned crew, completion, cancellation and the names of SmartMoving documents. Customer names and addresses come in only if you turn that on.
  - What stays in Crew Central: report times, trucks and crew lead or driver roles (SmartMoving's API doesn't provide them). Crew you add by hand are never removed by the sync. Crew are notified when SmartMoving changes their job.
  - The free SmartMoving plan allows 20,000 requests a month. Crew Central stops at your monthly limit (15,000 by default) and shows how many it has used.
  - You can still import jobs from a SmartMoving export (Schedule, then Import jobs) and reference estimates, bills of lading and customer authorizations on each job. Choose which documents every completed job should have on the Integrations page.
- **Payroll and accounting:** download the Payroll Time-Off Export and the Accounting Cost Export from Reports. Crew Rewards are never part of payroll.
- Passwords and keys for outside systems go only in the container settings on the server, never in Crew Central, email or messages.

## Reports

Every report can be viewed on screen or downloaded as PDF, spreadsheet or CSV. Phase 7 adds employee feedback reports, emergency reports, the confidential disciplinary register and the **Consolidated Employee Activity Report** (one employee's whole history in date order). Downloads are logged.

## Employee files and audit packages

- **Download employee file** on an employee's page builds a ZIP with only the categories you choose. Disciplinary records are included only when you tick that box and have the permission.
- **Audit packages** in the Compliance Center gather records for an audit. Confidential personnel records are excluded unless deliberately chosen.

## Backups

Backups run every night. Test a restore from the Launch readiness page at least every 90 days and keep a copy of the backups off the server. See the [Backup and restore guide](/help/backup).

## Rules Crew Central always follows

- No fault, discipline or financial responsibility is ever assigned automatically.
- Crews cannot set or change prices.
- Protected leave is never denied automatically.
- No continuous location tracking.
- Crew Central is not an electronic logging device (ELD) and does not certify regulatory compliance. Confirm legal requirements with your advisors.
- Reviews and compliments are never invented; demo data is always labeled DEMO.

## Driving Log

Drivers open **Driving Log** (in the menu, or the **Log Driving** tile on Home) and tap **Start driving**. The truck and job are filled in from their job today; they can change them, or pick No job for a yard move or fuel run. They tap **Stop driving** when they park (there's also a Stop button on Home while they're driving). Odometer readings are optional. If someone forgets, they can add a missed drive later; it is marked "Added later".

Management sees everything under **Management → Fleet & Equipment → Driving Log**: who is driving now, daily totals per driver, and every entry with truck and job. Entries are never deleted. Corrections and voids need a reason and keep the original values. The **Driver Hours (Driving Log)** report downloads the same data.

**Limit Warnings** are blank until you set them. Hours-of-service rules count on-duty time as well as driving and have exceptions (such as short-haul), so confirm with the UTC which limits and records apply to BackBreakersNW before relying on them. Warnings never stop anyone from driving and are not used for discipline. Crew Central is not an electronic logging device (ELD).

## Driver's Road Test Examination and Certificate

On the driver's file, tap **Road Test Examination** to rate each part of the road test (WA UTC form, page 75), sign it and save it to the driver file. It is filed whether or not the driver passed. If they passed, you go straight to the certificate with the date and truck filled in.

For the certificate on its own, open the driver's file (Management → Company Only → Audit & Compliance → Driver qualification → the driver) and tap **Road Test Certificate**. The form follows the WA UTC "Certificate of Driver's Road Test" (49 CFR 391.31). Fill it in only when the driver passed, sign with your finger or mouse, and tap **Sign and save to driver file**. Crew Central makes a PDF, files it as a "Road test or driving evaluation" record, and sends the driver a copy. Only the last 4 digits of the Social Security Number are kept. A new certificate replaces the old one as "superseded"; nothing is deleted.

## Two-step sign-in (required for Owners and Admins)

- Every Owner and Admin must turn on two-step sign-in under **My Profile** before they can use the rest of Crew Central. They need a free authenticator app such as Google Authenticator or Microsoft Authenticator. The Emergency page always stays reachable.
- Lost or replaced phone: another Owner opens the person's employee record and clicks **Reset two-step sign-in**. They set it up again at their next sign-in.
- If the only Owner is locked out, run this in the Unraid container console: `node scripts/reset-mfa.js owner@example.com` (use the Owner's email). It is recorded in the audit log.
