import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Parse a single CSV line respecting quoted fields and escaped double quotes (`""`).
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }

  fields.push(current);
  return fields;
}

/**
 * Parse CSV text (including quoted multi-line messages) into row objects.
 * @param {string} csvText
 * @returns {Array<Record<string, string | number>>}
 */
export function parseCsv(csvText) {
  const rows = [];
  let currentLine = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      currentLine += ch;
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && csvText[i + 1] === '\n') i += 1;
      if (currentLine.trim()) rows.push(parseCsvLine(currentLine));
      currentLine = '';
    } else {
      currentLine += ch;
    }
  }

  if (currentLine.trim()) rows.push(parseCsvLine(currentLine));
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((values, idx) => {
    const record = { rowNumber: idx + 2 };
    headers.forEach((header, colIdx) => {
      record[header] = values[colIdx] ?? '';
    });
    return record;
  });
}

/**
 * Load rows from a JSON array (or `{ rows: [...] }`) or CSV file.
 * @param {string} filePath
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function loadInputRows(filePath) {
  const resolved = path.resolve(filePath);
  const raw = await fs.readFile(resolved, 'utf8');
  const ext = path.extname(resolved).toLowerCase();

  if (ext === '.csv') {
    return parseCsv(raw);
  }

  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.rows)) return parsed.rows;
  throw new Error(`Expected an array or { rows: [...] } in ${resolved}`);
}

/**
 * Persist structured run results for Google Sheets write-back.
 * Writes both a timestamped JSONL audit trail and `runs/latest-results.json`.
 * @param {string} runsDir
 * @param {string} runId
 * @param {Array<Record<string, unknown>>} results
 * @param {Record<string, unknown>} summary
 */
export async function writeRunArtifacts(runsDir, runId, results, summary) {
  await fs.mkdir(runsDir, { recursive: true });
  const jsonlPath = path.join(runsDir, `run-${runId}.jsonl`);
  const latestPath = path.join(runsDir, 'latest-results.json');

  const lines = results.map((item) => JSON.stringify(item)).join('\n');
  await fs.writeFile(jsonlPath, lines ? `${lines}\n` : '', 'utf8');
  await fs.writeFile(
    latestPath,
    JSON.stringify({ runId, ...summary, results }, null, 2),
    'utf8',
  );

  return { jsonlPath, latestPath };
}

