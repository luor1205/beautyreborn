/* Writes a consistent snapshot of the database into data/backups/.
   Uses SQLite's online backup API, so it is safe to run while the app is up. */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import db, { dataDir } from './db.js';

const dir = join(dataDir, 'backups');
mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const target = join(dir, `beautyreborn-${stamp}.db`);

await db.backup(target);
console.log(`Backup written to ${target}`);
console.log('Copy the data/backups folder somewhere off this machine periodically.');
