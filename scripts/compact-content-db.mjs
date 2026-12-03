import { resolve } from 'node:path';
import { compactContentDatabase } from '../dist/src/content/compact-db.js';

const dbPath = resolve(process.argv[2] ?? 'C:/Data/ShopeeSniper/state/content.sqlite');
const summary = compactContentDatabase(dbPath);
console.log(JSON.stringify(summary, null, 2));
