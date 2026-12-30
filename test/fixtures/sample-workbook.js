import zlib from 'node:zlib';

function createDeflatedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(8, 10);
    cdHeader.writeUInt32LE(0, 16);
    cdHeader.writeUInt32LE(compressed.length, 20);
    cdHeader.writeUInt32LE(rawBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);

    centralParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function buildSampleProspectWorkbook() {
  const sharedStrings = [
    'Review prospects banner',
    'ID',
    'Person',
    'Previous list / outreach status',
    'LinkedIn URL',
    'Suggested LinkedIn opener',
    'Outreach status (editable)',
    'Alex Rivera',
    'Not in prior 1,000 export',
    'http://www.linkedin.com/in/alex-rivera-example',
    'Hi Alex & team, quick note.',
    'Not contacted / verify prior status',
    'Jordan Patel',
    'Matches prior 1,000 export',
    'http://www.linkedin.com/in/jordan-patel-example',
  ];

  const siXml = sharedStrings
    .map((s) => `<si><t>${s.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</t></si>`)
    .join('');

  return createDeflatedZip([
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Company review" sheetId="1" r:id="rId2"/>
    <sheet name="Prospects" sheetId="2" r:id="rId1"/>
  </sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/sharedStrings.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${siXml}</sst>`,
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="7"><c r="B7" t="inlineStr"><is><t>Company</t></is></c></row><row r="8"><c r="B8" t="inlineStr"><is><t>Acme Corp</t></is></c></row></sheetData></worksheet>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"/>
    <row r="2"><c r="B2" t="s"><v>0</v></c></row>
    <row r="7">
      <c r="B7" t="s"><v>1</v></c>
      <c r="D7" t="s"><v>2</v></c>
      <c r="K7" t="s"><v>3</v></c>
      <c r="M7" t="s"><v>4</v></c>
      <c r="O7" t="s"><v>5</v></c>
      <c r="S7" t="s"><v>6</v></c>
    </row>
    <row r="8">
      <c r="B8"><v>1234</v></c>
      <c r="D8" t="s"><v>7</v></c>
      <c r="K8" t="s"><v>8</v></c>
      <c r="M8" t="s"><v>9</v></c>
      <c r="O8" t="s"><v>10</v></c>
      <c r="S8" t="s"><v>11</v></c>
    </row>
    <row r="9">
      <c r="B9"><v>1237</v></c>
      <c r="D9" t="s"><v>12</v></c>
      <c r="K9" t="s"><v>13</v></c>
      <c r="M9" t="s"><v>14</v></c>
      <c r="O9" t="inlineStr"><is><t>Hi Jordan &amp; congrats!</t></is></c>
      <c r="S9" t="s"><v>11</v></c>
    </row>
  </sheetData>
</worksheet>`,
    },
  ]);
}

