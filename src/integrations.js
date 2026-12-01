'use strict';
// Outside connections (spec Part Two §15 and Phase 8). Nothing here simulates another system: a connection is only
// listed as "live" when Crew Central really exchanges data with it. Every connection starts switched off and needs an
// Owner's recorded authorization and security review before it can be turned on. Credentials are read from container
// environment variables only, and their values are never shown or stored in the database.
const crypto = require('crypto');
const { nowIso } = require('./util');

// Document types that may come from SmartMoving or another system and are referenced on jobs.
const DOC_TYPES = ['Original estimate', 'Revised estimate', 'Bill of lading', 'Inventory', 'Customer authorization', 'Job completion record', 'Invoice reference', 'Other transportation document'];
// Job file labels (uploads) that also satisfy a document type.
const FILE_LABEL_SATISFIES = { 'Bill of lading or inventory': ['Bill of lading', 'Inventory'], 'Transportation document': ['Other transportation document'] };
const SYSTEMS = ['SmartMoving', 'Google', 'Payroll provider', 'Accounting software', 'Cloud storage', 'Paper original', 'Other'];

const SECURITY_CHECKS = [
  ['least_access', 'The connection only gets the access it needs (read-only where possible).'],
  ['data_reviewed', 'I reviewed exactly what information is shared and it is acceptable.'],
  ['vendor_terms', 'The other company\'s terms and privacy policy were reviewed.'],
  ['credentials', 'Any password or key is kept only in the container settings, never in a message, email or document.'],
  ['tested', 'It was tried first with DEMO or test information.'],
  ['shutoff', 'We know how to turn it off here and how to cancel access on the other system.'],
];

// live: Crew Central really exchanges data in the way described. manual: what works today without a connection.
const INTEGRATIONS = {
  smartmoving: {
    name: 'SmartMoving', live: true, env: ['SMARTMOVING_API_KEY'],
    purpose: 'Bring upcoming jobs, crew assignments, job numbers, arrival windows, completion and SmartMoving document names into the Crew Central schedule.',
    manual: ['Import jobs from a SmartMoving export (Schedule, then Import jobs). Every import is recorded here.', 'Reference SmartMoving estimates, bills of lading and customer authorizations on each job, with an optional copy.', 'Enter verified customer feedback by hand with its SmartMoving reference (Crew Rewards).'],
    needs: 'Read-only connection to SmartMoving\'s published External API (v1). It needs the SmartMoving API turned on in SmartMoving (Settings > Integrations > Integration Library > SmartMoving API Integration) and the key placed in the SMARTMOVING_API_KEY container setting. SmartMoving\'s API does not provide truck assignments or crew lead/driver roles, so those stay manual in Crew Central.',
    shares: 'Read from SmartMoving: crew member names and email addresses (for matching), job numbers, dates, job types, estimated hours, arrival windows, assigned crew, branch, completion and cancellation, and document names. Customer names and job addresses only if you turn that on. Nothing is ever written back to SmartMoving.',
  },
  google_calendar: {
    name: 'Google Calendar (calendar feed)', live: true, env: [],
    purpose: 'Lets each employee see their own Crew Central assignments in Google Calendar, Apple Calendar or Outlook.',
    manual: ['Employees can always see their schedule in Crew Central.'],
    needs: 'Works without a Google account connection: each employee gets a private, read-only calendar link they add to their own calendar app. Turn it on below once authorized.',
    shares: 'Sent to the employee\'s own calendar app: job date, report time, job type, reporting location, crew role and job number, and (if they choose) their approved time off. Customer names, addresses, phone numbers and notes are never included. Owners and Administrators can also create a company job calendar link showing every job with its crew and truck; customer names and addresses are added to that one only if the person creating it chooses to.',
  },
  google_business: {
    name: 'Google Business Profile', live: false, env: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    purpose: 'Bring in customer reviews that mention crew members, for verification and recognition.',
    manual: ['Enter verified reviews by hand with the link to the original (Crew Rewards, then Customer feedback). They only count after management verifies them.'],
    needs: 'Google must approve API access for the company\'s Business Profile, and a Google Cloud sign-in client must be created by the account owner. Reviews would only be read, never written, edited or invented.',
    shares: 'Read from Google: review text, star rating, date and review link. Nothing is posted to Google.',
  },
  payroll: {
    name: 'Payroll', live: false, env: [],
    purpose: 'Give payroll the approved time off and leave hours for each pay period.',
    manual: ['Download the Payroll Time-Off Export for a pay period (CSV or Excel) and give it to your payroll provider. Crew Rewards are never included.'],
    needs: 'A direct connection depends on which payroll provider BackBreakersNW uses and whether it offers a supported import or API. Tell us the provider to evaluate it.',
    shares: 'Employee number, name, leave category, dates and hours of approved time off.',
  },
  accounting: {
    name: 'Accounting', live: false, env: [],
    purpose: 'Give the bookkeeper maintenance and reward costs recorded in Crew Central.',
    manual: ['Download the Accounting Cost Export (CSV or Excel): maintenance parts and labor, and reward fulfillment costs.'],
    needs: 'A direct connection (for example QuickBooks) depends on the software used and needs the account owner to authorize it.',
    shares: 'Dates, vendor, vehicle or item, cost amounts and record numbers. No employee personal information.',
  },
  cloud_storage: {
    name: 'Cloud document storage', live: false, env: [],
    purpose: 'Keep an off-site copy of backups and documents.',
    manual: ['Copy the nightly backups folder to cloud storage or a USB drive using Unraid (see the Backup and restore guide).'],
    needs: 'Handled on the Unraid server rather than inside Crew Central, so the storage password never has to be given to the app.',
    shares: 'Full backups, including confidential records. Choose encrypted storage.',
  },
  fleet_software: {
    name: 'Fleet management software', live: false, env: [],
    purpose: 'Mileage, telematics or maintenance data from another fleet system.',
    manual: ['Enter odometer readings, maintenance and inspections in Crew Central.'],
    needs: 'Tell us the system to evaluate. Crew Central does not track vehicle or employee location and is not an electronic logging device.',
    shares: 'To be decided with ownership.',
  },
};
const KEYS = Object.keys(INTEGRATIONS);
const STATUS = { not_connected: ['Not connected', 'muted'], authorized: ['Authorized, not turned on', 'info'], active: ['On', 'ok'], paused: ['Paused', 'important'], revoked: ['Authorization withdrawn', 'critical'] };

const row = (db, key) => db.prepare('SELECT * FROM integrations WHERE key = ?').get(key);
const isActive = (db, key) => { const r = row(db, key); return !!r && r.status === 'active'; };
const envState = (def) => def.env.map((k) => [k, !!process.env[k]]);
const securityState = (r) => { let s = {}; try { s = JSON.parse(r.security_json || '{}'); } catch { s = {}; } return s; };
const securityComplete = (r) => { const s = securityState(r); return SECURITY_CHECKS.every(([k]) => s[k]); };

// Records one entry in the permanent integration history and updates the connection's last-activity summary.
function logEvent(db, key, { kind, direction = null, status = 'ok', records = 0, problems = 0, message = null, detail = null, user = null, label = null }) {
  const at = nowIso();
  const id = Number(db.prepare(`INSERT INTO integration_events (integration_key, kind, direction, status, records, problems, message, detail, actor_id, actor_label, at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(key, kind, direction, status, records, problems, message, detail ? String(detail).slice(0, 4000) : null, user ? user.id : null, label, at).lastInsertRowid);
  if (['import', 'export', 'feed', 'sync', 'error'].includes(kind)) {
    db.prepare('UPDATE integrations SET last_activity_at = ?, last_status = ?, last_error = CASE WHEN ? = \'ok\' THEN last_error ELSE ? END, updated_at = ? WHERE key = ?')
      .run(at, status, status, status === 'ok' ? null : (message || 'Error'), at, key);
  }
  return id;
}
function recordImported(db, eventId, key, entityType, entityId, externalRef, userId) {
  db.prepare('INSERT INTO imported_records (event_id, integration_key, entity_type, entity_id, external_ref, imported_by, imported_at) VALUES (?,?,?,?,?,?,?)')
    .run(eventId, key, entityType, entityId, externalRef || null, userId || null, nowIso());
}

// Private calendar feed links: only a hash of the link's secret is stored.
const feedHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const newFeedToken = () => crypto.randomBytes(24).toString('base64url');

module.exports = { INTEGRATIONS, KEYS, STATUS, DOC_TYPES, FILE_LABEL_SATISFIES, SYSTEMS, SECURITY_CHECKS, row, isActive, envState, securityState, securityComplete, logEvent, recordImported, feedHash, newFeedToken };
