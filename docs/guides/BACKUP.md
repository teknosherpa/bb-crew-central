# Backup and restore

Crew Central keeps everything in one data folder: the database file `crew-central.db` and the `uploads` folder with every photo and document. A backup is a verified copy of both.

## What happens automatically

- Every night at 2 AM Pacific (the `BACKUP_HOUR` setting) a backup is written to the backups folder. The newest 30 are kept.
- Each backup is checked for damage right after it is made. If a nightly backup fails, Owners get an urgent notification.
- You can run one any time under **Company Settings, then Backups, then Back up now**.

## What you must do

1. **Keep a copy off the server.** A backup on the same machine will not help if that machine fails or is stolen. Copy the backups folder (on Unraid `/mnt/user/backups/crew-central`) to a USB drive you keep elsewhere or to cloud storage. The Unraid guide in the code repository lists options.
2. **Test a restore at least every 90 days.** Open **Launch readiness** and choose **Test the newest backup**. This opens the backup in a separate scratch copy with the current version of Crew Central, checks it for damage, compares record counts and re-checks a sample of uploaded files. Your live records are not touched. The result is recorded with your name.

## Testing a backup from the server command line

On Unraid, open the container's console (or use `docker exec`):

- `docker exec crew-central node scripts/restore.js --verify /backups/<backup-folder-name>`

This changes nothing. It prints the integrity result, record counts and any missing or damaged files.

## Restoring

Only restore when the live data is lost or damaged. Everyone will need to sign in again, and anything entered after the backup was made will be missing, so write down what people entered since then.

1. In Unraid, **stop** the `crew-central` container.
2. Run the restore using the same image (replace the folder name):
   - `docker run --rm -v /mnt/user/appdata/crew-central:/data -v /mnt/user/backups/crew-central:/backups ghcr.io/teknosherpa/bb-crew-central:latest node scripts/restore.js /backups/<backup-folder-name>`
3. The restore checks the backup first and stops if it is damaged. The current data is moved aside into a `pre-restore-<time>` folder inside the data folder, so nothing is thrown away.
4. **Start** the container and sign in. Check a few recent records.
5. When you are satisfied, you can delete the `pre-restore-<time>` folder.

If you prefer to restore by hand: stop the container, copy `crew-central.db` and the `uploads` folder from the backup into the data folder, delete any `crew-central.db-wal` and `crew-central.db-shm` files there, and start the container.

## Full company data export

**Company Settings, then Download full company data export** gives the Owner a ZIP with the database, every file, and every table as JSON and spreadsheet. Passwords and sign-in secrets are never included. Store it securely; it contains confidential employee information.
