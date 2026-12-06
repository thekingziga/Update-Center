// Builds update-center-agent_<version>_all.deb into the output directory (default: dist/).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

process.env.DB_PATH ||= ':memory:';
const { getAgentDeb } = await import('../server/deb.js');
const { closeDb } = await import('../server/db.js');

const outDir = resolve(process.argv[2] || 'dist');
mkdirSync(outDir, { recursive: true });
const { filename, buffer } = getAgentDeb();
const outPath = join(outDir, filename);
writeFileSync(outPath, buffer);
closeDb();
console.log(`Built ${outPath} (${buffer.length} bytes)`);
