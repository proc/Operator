'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { extractText, kindOf, isDocument, unzip } = require('../src/main/documents');
const { readFile } = require('../src/main/tools/fs');
const { webFetch } = require('../src/main/tools/misc');
const attachments = require('../src/main/attachments');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));

/** A small zip writer (deflate), enough to build Office files in tests. */
function zip(files) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = zlib.deflateRawSync(raw);
    const n = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 8);
    head.writeUInt32LE(data.length, 18); head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(n.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(offset, 42);
    locals.push(head, n, data);
    central.push(cd, n);
    offset += 30 + n.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}

/** A PDF from object bodies; streams are { dict, data }. No xref table: readers that scan still work. */
function pdfFile(objects, trailer = '') {
  const parts = [Buffer.from('%PDF-1.5\n')];
  objects.forEach((o, i) => {
    if (o == null) return;
    if (typeof o === 'string') parts.push(Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1'));
    else parts.push(Buffer.from(`${i + 1} 0 obj\n<< ${o.dict} /Length ${o.data.length} >>\nstream\n`, 'latin1'), o.data, Buffer.from('\nendstream\nendobj\n'));
  });
  parts.push(Buffer.from(`trailer\n<< /Root 1 0 R ${trailer}>>\n%%EOF\n`));
  return Buffer.concat(parts);
}

test('PDF from Chrome: pages, accents, table rows, in reading order', () => {
  const { text, kind } = extractText(fixture('sample.pdf'), '.pdf');
  assert.strictEqual(kind, 'pdf');
  assert.strictEqual(text, [
    '## Page 1', '', 'Quarterly report – Q3', '',
    'Revenue grew 12% to €4.2 million. The “office” team shipped five features; efficiency improved.', '',
    'Region Sales', 'North 1,200', 'South 950', '',
    '## Page 2', '', 'Second page: naïve café résumé.', 'First item', 'Second item',
  ].join('\n'));
});

test('PDF: plain and compressed streams, kerned text, a ToUnicode font kept in an object stream', () => {
  const cmap = '/CIDInit /ProcSet findresource begin\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n2 beginbfchar\n<0001> <0048>\n<0002> <00E9>\nendbfchar\n1 beginbfrange\n<0003> <0005> <006A>\nendbfrange\nendcmap';
  const page1 = 'BT /F1 12 Tf 72 720 Td (Hello \\(big\\) world) Tj 0 -14 Td [(Sec) -20 (ond) -300 (line)] TJ T* (caf\\351 \\223q\\224) Tj ET\nBI /W 1 /H 1 ID \x00(Tj\x01 EI\nBT /F1 12 Tf 72 600 Td (After a gap) Tj ET';
  const page2 = 'BT /F2 10 Tf 1 0 0 1 72 700 Tm <00010002> Tj 30 0 Td <000300040005> Tj ET';
  const objStm = '7 0 9 60 << /Type /Font /Subtype /Type0 /ToUnicode 8 0 R >>                    << /Font << /F2 7 0 R >> >>';
  const buf = pdfFile([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 /Resources << /Font << /F1 10 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
    { dict: '', data: Buffer.from(page1, 'latin1') },
    '<< /Type /Page /Parent 2 0 R /Contents [6 0 R] /Resources 9 0 R >>',
    { dict: '/Filter /FlateDecode', data: zlib.deflateSync(Buffer.from(page2, 'latin1')) },
    null, // 7: in the object stream
    { dict: '', data: Buffer.from(cmap) },
    null, // 9: in the object stream
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    { dict: '/Type /ObjStm /N 2 /First 9 /Filter /FlateDecode', data: zlib.deflateSync(Buffer.from(objStm)) },
  ]);
  const { text } = extractText(buf, '.pdf');
  assert.strictEqual(text, '## Page 1\n\nHello (big) world\nSecond line\ncafé “q”\n\nAfter a gap\n\n## Page 2\n\nHé jkl');
});

test('PDF: encrypted, scanned and broken files explain themselves', () => {
  const page = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] >>', '<< /Type /Page /Contents 4 0 R >>', { dict: '', data: Buffer.from('q 100 0 0 100 0 0 cm /Im1 Do Q') }];
  assert.throws(() => extractText(pdfFile(page), '.pdf'), /1 page but no readable text \(it is probably scanned/);
  assert.throws(() => extractText(pdfFile(page, '/Encrypt 9 0 R '), '.pdf'), /encrypted/);
  assert.throws(() => extractText(Buffer.from('hello'), '.pdf'), /not a PDF/);
  assert.throws(() => extractText(Buffer.from('hello'), '.docx'), /not a valid Office document/);
  assert.throws(() => extractText(Buffer.from('x'), '.doc'), /Word 97-2003 \(\.doc\) files can't be read here\. Save it as \.docx/);
});

test('Word: real file, plus headings, lists, tables and notes', () => {
  assert.match(extractText(fixture('sample.docx'), '.docx').text, /^Quarterly report – Q3\n\nRevenue grew 12% to €4\.2 million\. The “office” team[\s\S]*naïve café résumé\.[\s\S]*First item/);
  const p = (text, pr = '') => `<w:p><w:pPr>${pr}</w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  const doc = `<w:document><w:body>${p('Plan', '<w:pStyle w:val="Heading2"/>')}${p('Tom &amp; Ann')}<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r></w:p>${p('one', '<w:numPr><w:ilvl w:val="0"/></w:numPr>')}<w:tbl><w:tr><w:tc>${p('Name')}</w:tc><w:tc>${p('Qty')}</w:tc></w:tr><w:tr><w:tc>${p('Bolts')}</w:tc><w:tc>${p('40')}</w:tc></w:tr></w:tbl>${p('End')}</w:body></w:document>`;
  const buf = zip({ 'word/document.xml': doc, 'word/footnotes.xml': `<w:footnotes>${p('A footnote.')}</w:footnotes>` });
  assert.strictEqual(extractText(buf, '.docx').text, '## Plan\n\nTom & Ann\n\na\tb\nc\n\n- one\n| Name | Qty |\n| Bolts | 40 |\n\nEnd\n\n## Notes\n\nA footnote.');
});

test('Excel: sheets by name, shared strings, sparse cells', () => {
  const buf = zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Costs &amp; Co" sheetId="1" r:id="rId2"/><sheet name="Empty" sheetId="2" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><r><t>Pri</t></r><r><t>ce</t></r></si><si><t>Nuts</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"/><c r="C2"><v>4.5</v></c><c r="D2" t="b"><v>1</v></c><c r="E2" t="inlineStr"><is><t>note</t></is></c></row><row r="3"/></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
  });
  assert.strictEqual(extractText(buf, '.xlsx').text, '## Sheet: Costs & Co\n\nItem\t\tPrice\nNuts\t\t4.5\tTRUE\tnote\n\n## Sheet: Empty\n\n(empty)');
});

test('PowerPoint and OpenDocument', () => {
  const slide = (...lines) => `<p:sld>${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join('')}</p:sld>`;
  const buf = zip({ 'ppt/slides/slide10.xml': slide('Last'), 'ppt/slides/slide2.xml': slide('Second', 'Point A'), 'ppt/slides/slide1.xml': slide('Title'), 'ppt/notesSlides/notesSlide2.xml': slide('Say hello', '2') });
  assert.strictEqual(extractText(buf, '.pptx').text, '## Slide 1\n\nTitle\n\n## Slide 2\n\nSecond\nPoint A\n\nNotes: Say hello\n\n## Slide 10\n\nLast');
  assert.match(extractText(fixture('sample.odt'), '.odt').text, /Quarterly report – Q3\n[\s\S]*\| Region \| Sales \|\n\| North \| 1,200 \|\n\| South \| 950 \|\nSecond page: naïve café résumé\./);
  const ods = zip({ 'content.xml': '<office:body><table:table table:name="Data"><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell/><table:table-cell><text:p>c &lt; d</text:p></table:table-cell></table:table-row></table:table></office:body>' });
  assert.strictEqual(extractText(ods, '.ods').text, '## Sheet: Data\n\na\t\tc < d');
});

test('kindOf and unzip', () => {
  assert.strictEqual(kindOf('https://x.example/a/report.PDF?dl=1', 'application/octet-stream'), '.pdf');
  assert.strictEqual(kindOf('https://x.example/get', 'application/pdf; qs=1'), '.pdf');
  assert.strictEqual(kindOf('https://x.example/f', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), '.docx');
  assert.strictEqual(kindOf('https://x.example/page.pdf', 'text/html'), null, 'an HTML page about a PDF stays HTML');
  assert.strictEqual(kindOf('notes.txt', ''), null);
  assert.ok(isDocument('/a/B.XLSX') && !isDocument('/a/b.zip'));
  assert.strictEqual(unzip(zip({ 'a.txt': 'hi' })).get('a.txt')().toString(), 'hi');
});

test('read_file, attachments and web_fetch return document text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-doc-'));
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'sample.pdf'), path.join(dir, 'report.pdf'));
  fs.writeFileSync(path.join(dir, 'old.doc'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]));
  const ctx = { cwd: dir, fileState: new Map() };
  let r = await readFile.run({ path: 'report.pdf' }, ctx);
  assert.match(r.content, /^\[Text extracted from PDF file report\.pdf; layout and images are not shown\]\n\s*1\t## Page 1\n\s*2\t\n\s*3\tQuarterly report – Q3/);
  assert.strictEqual(ctx.fileState.size, 0, 'a document is not marked as read for editing');
  r = await readFile.run({ path: 'report.pdf', offset: 7, limit: 2 }, ctx);
  assert.match(r.content, /\n7\tRegion Sales\n8\tNorth 1,200\n\n\[7 more lines; continue with offset=9\]/);
  r = await readFile.run({ path: 'old.doc' }, ctx);
  assert.ok(r.isError);
  assert.match(r.content, /Could not read old\.doc: Word 97-2003/);

  const a = await attachments.expand('summarize', [{ kind: 'file', path: path.join(dir, 'report.pdf'), name: 'report.pdf' }], { cwd: dir });
  assert.match(a.content, /<file path="report\.pdf" note="text extracted from the document">\n## Page 1\n\nQuarterly report – Q3/);
  assert.deepStrictEqual(a.readFiles, []);

  const server = http.createServer((req, res) => {
    if (req.url === '/doc') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(fixture('sample.pdf')); }
    res.writeHead(200, { 'Content-Type': 'application/pdf' }); res.end('not really');
  });
  await new Promise((s) => server.listen(0, '127.0.0.1', s));
  const base = `http://127.0.0.1:${server.address().port}`;
  r = await webFetch.run({ url: `${base}/doc` }, {});
  assert.match(r.content, /Content-Type: application\/pdf\n\n## Page 1\n\nQuarterly report – Q3/);
  r = await webFetch.run({ url: `${base}/bad` }, {});
  assert.ok(r.isError);
  assert.match(r.content, /Could not read this document: not a PDF file\./);
  server.close();
});
