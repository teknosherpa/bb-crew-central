'use strict';
// Manual backup:  node scripts/backup.js   (inside Docker: docker exec crew-central node scripts/backup.js)
const path = require('path');
const { runBackup } = require('../src/backup');
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
runBackup({ dataDir, backupDir: process.env.BACKUP_DIR || path.join(dataDir, 'backups'), keep: Number(process.env.BACKUP_KEEP) || 30 })
  .then((r) => { console.log(`Backup written to ${r.dest} (integrity: ${r.integrity}, employee records: ${r.users})`); if (r.integrity !== 'ok') process.exit(1); })
  .catch((e) => { console.error('Backup FAILED:', e); process.exit(1); });
