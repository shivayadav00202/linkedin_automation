import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { extractTableRows } from './sheets-io.js';

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;

function decodeXmlEntities(text) {
  if (!text || (!text.includes('&') && !text.includes('_x'))) {
    return text || '';
  }

  const withExcelEscapes = text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) =>
    String.fromCodePoint(parseInt(hex, 16)),
  );

  return withExcelEscapes.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, entity) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          return String.fromCodePoint(parseInt(entity.slice(2), 16));
        }
        if (entity.startsWith('#')) {
          return String.fromCodePoint(parseInt(entity.slice(1), 10));
        }
        return m;
    }
  });
}

function parseAttributes(attrText) {
  const attrs = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = attrRegex.exec(attrText)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2]);
  }
  return attrs;
}

/**
 * Convert Excel column letters (e.g. "A", "M", "AA") to 0-based column index.
 * @param {string} colLetters
 * @returns {number}
 */
export function columnLettersToIndex(colLetters) {
  let col = 0;
  const upper = colLetters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    col = col * 26 + (upper.charCodeAt(i) - 64);
  }
  return col - 1;
}

/**
 * Extract named entries from an uncompressed or deflate-compressed ZIP archive Buffer.
 * Reads via the Central Directory so data-descriptor entries work reliably.
 * @param {Buffer} zipBuffer
 * @returns {Map<string, Buffer>}
 */
export function readZipEntries(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid .xlsx file: buffer is too small to be a ZIP archive.');
  }

  const minOffset = Math.max(0, zipBuffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new Error('Invalid .xlsx file: ZIP End of Central Directory record not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let cursor = cdOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new Error('Corrupt .xlsx ZIP Central Directory.');
    }

    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const fileNameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const fileName = zipBuffer.subarray(cursor + 46, cursor + 46 + fileNameLen).toString('utf8');
    cursor += 46 + fileNameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;
    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE
    ) {
      throw new Error(`Corrupt local header for "${fileName}" inside .xlsx archive.`);
    }

    const lfhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    if (compressionMethod === 0) {
      entries.set(fileName, Buffer.from(compressedData));
    } else if (compressionMethod === 8) {
      entries.set(fileName, zlib.inflateRawSync(compressedData));
    } else {
      throw new Error(
        `Unsupported ZIP compression method (${compressionMethod}) for "${fileName}" in .xlsx archive.`,
      );
    }
  }

  return entries;
}

function getZipEntry(entries, targetPath) {
  if (entries.has(targetPath)) return entries.get(targetPath);
  const lowerTarget = targetPath.toLowerCase();
  for (const [name, buf] of entries.entries()) {
    if (name.toLowerCase() === lowerTarget) return buf;
  }
  return undefined;
}

function parseSharedStrings(xmlText) {
  if (!xmlText) return [];
  const strings = [];
  const siRegex = /<si(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/si>)/g;
  const tRegex = /<t(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/t>)/g;
  let siMatch;

  while ((siMatch = siRegex.exec(xmlText)) !== null) {
    const body = siMatch[1] || '';
    let combined = '';
    tRegex.lastIndex = 0;
    let tMatch;
    while ((tMatch = tRegex.exec(body)) !== null) {
      if (tMatch[1]) combined += decodeXmlEntities(tMatch[1]);
    }
    strings.push(combined);
  }

  return strings;
}

function resolveWorkbookSheets(entries) {
  const workbookBuf = getZipEntry(entries, 'xl/workbook.xml');
  if (!workbookBuf) {
    throw new Error('Invalid .xlsx file: missing xl/workbook.xml.');
  }

  const workbookXml = workbookBuf.toString('utf8');
  const relsXml = getZipEntry(entries, 'xl/_rels/workbook.xml.rels')?.toString('utf8') || '';

  const relTargets = new Map();
  const relRegex = /<Relationship\b([^>]*?)\/?>/g;
  let relMatch;
  while ((relMatch = relRegex.exec(relsXml)) !== null) {
    const attrs = parseAttributes(relMatch[1]);
    if (attrs.Id && attrs.Target) {
      const normalizedTarget = attrs.Target
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/^\.\//, '');
      const fullPath = normalizedTarget.startsWith('xl/') ? normalizedTarget : `xl/${normalizedTarget}`;
      relTargets.set(attrs.Id, fullPath);
    }
  }

  const sheets = [];
  const sheetRegex = /<sheet\b([^>]*?)\/?>/g;
  let sheetMatch;
  while ((sheetMatch = sheetRegex.exec(workbookXml)) !== null) {
    const attrs = parseAttributes(sheetMatch[1]);
    const relId = attrs['r:id'] || attrs.id;
    const entryPath = relTargets.get(relId) || `xl/worksheets/sheet${sheets.length + 1}.xml`;
    sheets.push({
      name: attrs.name || `Sheet${sheets.length + 1}`,
      entryPath,
    });
  }

  if (sheets.length === 0) {
    throw new Error('No worksheets found inside .xlsx workbook.');
  }

  return sheets;
}

function extractInlineText(cellBody) {
  const tRegex = /<t(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/t>)/g;
  let text = '';
  let match;
  while ((match = tRegex.exec(cellBody)) !== null) {
    if (match[1]) text += decodeXmlEntities(match[1]);
  }
  return text;
}

function parseWorksheetRows(sheetXml, sharedStrings) {
  const numberedRows = [];
  const rowRegex = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let rowMatch;
  let fallbackRowNum = 0;

  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowAttrs = parseAttributes(rowMatch[1]);
    fallbackRowNum += 1;
    const rowNumber = rowAttrs.r ? Number.parseInt(rowAttrs.r, 10) : fallbackRowNum;
    if (Number.isInteger(rowNumber) && rowNumber > fallbackRowNum) {
      fallbackRowNum = rowNumber;
    }
    const rowBody = rowMatch[2];
    if (!rowBody) {
      numberedRows.push({ rowNumber, cells: [] });
      continue;
    }

    const cells = [];

    cellRegex.lastIndex = 0;
    let cellMatch;
    let fallbackColIdx = 0;
    while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
      const cellAttrs = parseAttributes(cellMatch[1]);
      const cellBody = cellMatch[2] || '';
      const refMatch = String(cellAttrs.r || '').match(/^([A-Za-z]+)[0-9]+$/);
      const colIdx = refMatch ? columnLettersToIndex(refMatch[1]) : fallbackColIdx;
      fallbackColIdx = colIdx + 1;

      const cellType = cellAttrs.t || '';
      let value = '';

      if (cellType === 'inlineStr') {
        value = extractInlineText(cellBody);
      } else {
        const vMatch = cellBody.match(/<v(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/v>)/);
        const rawV = vMatch && vMatch[1] ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const strIdx = Number.parseInt(rawV, 10);
          value = Number.isInteger(strIdx) && strIdx >= 0 && strIdx < sharedStrings.length
            ? sharedStrings[strIdx]
            : '';
        } else if (cellType === 'b') {
          value = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV;
        } else {
          value = rawV;
        }
      }

      if (value !== '') {
        cells[colIdx] = value;
      }
    }

    for (let i = 0; i < cells.length; i += 1) {
      if (cells[i] === undefined) cells[i] = '';
    }

    numberedRows.push({ rowNumber, cells });
  }

  return numberedRows;
}

/**
 * Select the target worksheet from an `.xlsx` workbook buffer and extract normalized table rows.
 * Automatically prefers a `Prospects` tab when `sheetName` is not explicitly specified,
 * ignoring secondary summary tabs such as `Company review`.
 *
 * @param {Buffer} zipBuffer
 * @param {{ sheetName?: string }} [options]
 */
export function parseXlsxBuffer(zipBuffer, options = {}) {
  const entries = readZipEntries(zipBuffer);
  const sheets = resolveWorkbookSheets(entries);

  let targetSheet = null;
  if (options.sheetName) {
    const wanted = String(options.sheetName).trim().toLowerCase();
    targetSheet = sheets.find((s) => s.name.trim().toLowerCase() === wanted);
    if (!targetSheet) {
      throw new Error(
        `Worksheet "${options.sheetName}" not found. Available sheets: ${sheets.map((s) => s.name).join(', ')}`,
      );
    }
  } else {
    targetSheet =
      sheets.find((s) => s.name.trim().toLowerCase() === 'prospects') || sheets[0];
  }

  const sheetBuf = getZipEntry(entries, targetSheet.entryPath);
  if (!sheetBuf) {
    throw new Error(`Worksheet XML "${targetSheet.entryPath}" missing inside .xlsx archive.`);
  }

  const sharedStringsXml = getZipEntry(entries, 'xl/sharedStrings.xml')?.toString('utf8') || '';
  const sharedStrings = parseSharedStrings(sharedStringsXml);
  const numberedRows = parseWorksheetRows(sheetBuf.toString('utf8'), sharedStrings);
  const extracted = extractTableRows(numberedRows);

  return {
    sheetTitle: targetSheet.name,
    availableSheets: sheets.map((s) => s.name),
    headerRowNumber: extracted.headerRowNumber,
    headers: extracted.headers,
    rows: extracted.rows,
  };
}

/**
 * Read a local `.xlsx` file read-only without modifying the file on disk.
 * @param {string} filePath
 * @param {{ sheetName?: string }} [options]
 */
export async function loadXlsxFile(filePath, options = {}) {
  const buffer = await fs.readFile(filePath);
  return parseXlsxBuffer(buffer, options);
}

