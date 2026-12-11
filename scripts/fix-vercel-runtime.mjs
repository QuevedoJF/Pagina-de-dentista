import fs from 'node:fs';
import path from 'node:path';

const TARGET_RUNTIME = 'nodejs24.x';
const FUNCTIONS_DIR = path.resolve('.vercel', 'output', 'functions');

function patchDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      patchDir(full);
    } else if (entry.name === '.vc-config.json') {
      const config = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (config.runtime && config.runtime !== TARGET_RUNTIME) {
        config.runtime = TARGET_RUNTIME;
        fs.writeFileSync(full, `${JSON.stringify(config, null, '\t')}\n`, 'utf8');
        console.log(`[vercel-runtime] ${path.relative(process.cwd(), full)} -> ${TARGET_RUNTIME}`);
      }
    }
  }
}

patchDir(FUNCTIONS_DIR);
