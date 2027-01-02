import fs from 'node:fs';
import path from 'node:path';

/**
 * Load simple `KEY=VALUE` pairs from a local `.env` file into `process.env`
 * without overriding variables already set in the environment.
 * @param {string} [filePath]
 * @returns {boolean} True when the `.env` file existed and was read.
 */
export function loadLocalEnvFile(filePath = path.resolve('.env')) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cleanLine = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = cleanLine.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleanLine.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;

    let value = cleanLine.slice(eqIdx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\n/g, '\n');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
  return true;
}

