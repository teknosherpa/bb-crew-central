'use strict';
// Driving Log reports: every stretch of driving with driver, truck and job, and daily totals per driver.
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, displayName } = require('../util');

const VIEW = ['fleet.view', 'fleet.manage', 'drivers.view', 'drivers.manage'];
const D = () => require('../routes/driving');
function logs(db, f) {
  const w = ["l.status = 'active'"]; const p = [];
  if (f.from) { w.push('l.started_at >= ?'); p.push(pacificDayStartUtc(f.from)); }
  if (f.to) { w.push('l.started_at < ?'); p.push(pacificDayEndUtc(f.to)); }
  if (f.employee) { w.push('l.user_id = ?'); p.push(f.employee); }
  if (f.vehicle) { w.push('l.vehicle_id = ?'); p.push(f.vehicle); }
  return db.prepare(`${D().LOG_SELECT} WHERE ${w.join(' AND ')} ORDER BY l.started_at, l.id`).all(...p);
}
const name = (l) => displayName({ legal_name: l.legal_name, preferred_name: l.preferred_name });

const REPORTS = [
  {
    key: 'driver-hours', group: 'Fleet', title: 'Driver Hours (Driving Log)', perm: VIEW, period: 'start of driving',
    description: 'Every entry in the Driving Log: driver, truck, job, start and stop, time driven and miles, plus daily totals per driver. Voided entries are left out.',
    filters: ['employee', 'vehicle', 'from', 'to'],
    run({ db, f, svc }) {
      const { durMs, hrs, dailySummary } = D(); const rows = logs(db, f);
      const total = rows.reduce((s, l) => s + durMs(l), 0);
      const days = dailySummary(db, svc.settings, rows);
      return {
        columns: [{ key: 'number', label: 'Entry', w: 0.6 }, { key: 'driver', label: 'Driver', w: 1.1 }, { key: 'unit', label: 'Truck', w: 0.6 }, { key: 'job', label: 'Job', w: 0.7 },
          { key: 'start', label: 'Start', w: 1 }, { key: 'stop', label: 'Stop', w: 1 }, { key: 'hours', label: 'Hours', w: 0.5 }, { key: 'miles', label: 'Miles', w: 0.5 },
          { key: 'entry', label: 'Entered', w: 0.6 }, { key: 'day_total', label: 'Driver day total', w: 0.7 }, { key: 'warnings', label: 'Warnings', w: 1.3 }],
        rows: rows.map((l) => {
          const d = days.find((x) => x.user_id === l.user_id && x.day === require('../util').pacificToday(new Date(l.started_at)));
          return { number: l.number, driver: name(l), unit: `Unit ${l.unit_number}`, job: l.job_number || '', start: fmtDateTime(l.started_at), stop: l.ended_at ? fmtDateTime(l.ended_at) : 'Still driving',
            hours: hrs(durMs(l)).toFixed(2), miles: l.start_odometer != null && l.end_odometer != null ? l.end_odometer - l.start_odometer : '', entry: l.entry === 'late' ? 'Added later' : 'Live',
            day_total: d ? `${fmtDate(d.day)}: ${d.hours.toFixed(2)} h` : '', warnings: d ? d.warnings.join('. ') : '' };
        }),
        summary: [['Entries', rows.length], ['Drivers', new Set(rows.map((l) => l.user_id)).size], ['Total hours', hrs(total).toFixed(2)], ['Days with a warning', days.filter((d) => d.warnings.length).length]],
      };
    },
  },
];
module.exports = { REPORTS, FILTERS: {} };
