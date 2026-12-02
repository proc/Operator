'use strict';
// Text from documents the model can't read as bytes: PDF, Word, Excel, PowerPoint and
// OpenDocument files. No dependencies: Office files are zipped XML, and PDF text is pulled
// from page content streams (enough for text PDFs; scanned pages have no text to find).
const zlib = require('zlib');
const path = require('path');

const DOC_EXT = new Set(['.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm', '.odt', '.ods', '.odp']);
const LEGACY = { '.doc': 'Word 97-2003 (.doc)', '.xls': 'Excel 97-2003 (.xls)', '.ppt': 'PowerPoint 97-2003 (.ppt)' };
const MAX_DOC_BYTES = 60 * 1024 * 1024;
const MAX_ENTRY = 80 * 1024 * 1024; // one unzipped part
const MAX_TEXT = 4 * 1024 * 1024;

const isDocument = (file) => DOC_EXT.has(path.extname(String(file)).toLowerCase());

/** The document kind for a file name and/or content type, or null. */
function kindOf(file, contentType = '') {
  const ext = path.extname(String(file || '').split(/[?#]/)[0]).toLowerCase();
  const t = String(contentType).toLowerCase();
  if (t.includes('application/pdf')) return '.pdf';
  if (t.includes('wordprocessingml')) return '.docx';
  if (t.includes('spreadsheetml')) return '.xlsx';
  if (t.includes('presentationml')) return '.pptx';
  if (t.includes('opendocument.text')) return '.odt';
  if (t.includes('opendocument.spreadsheet')) return '.ods';
  if (t.includes('opendocument.presentation')) return '.odp';
  // A generic type (octet-stream) says nothing: go by the name.
  if (DOC_EXT.has(ext) && (!t || /octet-stream|application\/zip|binary/.test(t))) return ext;
  return null;
}

// ---------------------------------------------------------------- zip

/** Entries of a zip archive: Map of name → () => Buffer. */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    out.set(name, () => {
      if (usize > MAX_ENTRY) throw new Error(`${name} is too large to read`);
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY });
      throw new Error(`unsupported zip compression (${method})`);
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const xmlText = (s) => String(s)
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const part = (zip, name) => { const f = zip.get(name); return f ? f().toString('utf8') : ''; };
const tidy = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// ---------------------------------------------------------------- Office

/** Paragraph text of WordprocessingML or DrawingML: runs, tabs and line breaks. */
function runs(xml, ns) {
  let out = '';
  const re = new RegExp(`<${ns}:t(?:\\s[^>]*)?>([\\s\\S]*?)</${ns}:t>|<${ns}:tab\\b[^>]*/>|<${ns}:(?:br|cr)\\b[^>]*/>`, 'g');
  for (let m; (m = re.exec(xml));) out += m[1] != null ? xmlText(m[1]) : m[0].startsWith(`<${ns}:tab`) ? '\t' : '\n';
  return out;
}

function docxBody(xml) {
  const lines = [];
  // Tables become one line per row; everything else one line per paragraph.
  const re = /<w:tbl>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:p\b[^>]*\/>/g;
  for (let m; (m = re.exec(xml));) {
    if (m[0].startsWith('<w:tbl>')) {
      for (const row of m[0].match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || []) {
        const cells = (row.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || []).map((c) => (c.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) || []).map((p) => runs(p, 'w')).join(' ').replace(/\s+/g, ' ').trim());
        lines.push(`| ${cells.join(' | ')} |`);
      }
      lines.push('');
      continue;
    }
    const text = runs(m[0], 'w');
    const style = (m[0].match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || '';
    const h = style.match(/^(?:Heading|heading|Titre|berschrift)\s?(\d)$/) || (/^Title$/i.test(style) ? [0, 1] : null);
    if (h && text.trim()) lines.push('', `${'#'.repeat(Math.min(+h[1], 6))} ${text.trim()}`, '');
    else if (/<w:numPr>/.test(m[0]) && text.trim()) lines.push(`- ${text}`);
    else lines.push(text, '');
  }
  return lines.join('\n');
}

function docx(zip) {
  const body = docxBody(part(zip, 'word/document.xml'));
  const notes = ['word/footnotes.xml', 'word/endnotes.xml'].map((n) => docxBody(part(zip, n)).trim()).filter(Boolean);
  return tidy(body + (notes.length ? `\n\n## Notes\n\n${notes.join('\n\n')}` : ''));
}

const colIndex = (ref) => { let n = 0; for (const c of ref.replace(/\d+/g, '')) n = n * 26 + (c.charCodeAt(0) - 64); return n - 1; };

function xlsx(zip) {
  const shared = (part(zip, 'xl/sharedStrings.xml').match(/<si\b[^>]*>[\s\S]*?<\/si>|<si\/>/g) || []).map((si) => bare(si.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')));
  const rels = new Map([...part(zip, 'xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map((m) => [(m[0].match(/\bId="([^"]+)"/) || [])[1], (m[0].match(/\bTarget="([^"]+)"/) || [])[1]]));
  const sheets = [...part(zip, 'xl/workbook.xml').matchAll(/<sheet\b[^>]*>/g)].map((m, i) => {
    const target = rels.get((m[0].match(/\br:id="([^"]+)"/) || [])[1]) || `worksheets/sheet${i + 1}.xml`;
    return { name: xmlText((m[0].match(/\bname="([^"]*)"/) || [])[1] || `Sheet ${i + 1}`), file: target.startsWith('/') ? target.slice(1) : `xl/${target}` };
  });
  const out = [];
  for (const s of sheets) {
    const xml = part(zip, s.file);
    const rows = [];
    for (const row of xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || []) {
      const cells = [];
      let next = 0;
      for (const c of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = (c[1].match(/\br="([A-Z]+)\d+"/) || [])[1];
        const col = ref ? colIndex(ref) : next;
        next = col + 1;
        const type = (c[1].match(/\bt="([^"]+)"/) || [])[1];
        const v = ((c[2] || '').match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let text = '';
        if (type === 's') text = shared[+v] ?? '';
        else if (type === 'inlineStr') text = bare(c[2] || '');
        else if (type === 'b') text = v === '1' ? 'TRUE' : 'FALSE';
        else if (v != null) text = xmlText(v);
        cells[col] = String(text).replace(/\s*\n\s*/g, ' ');
      }
      if (cells.some((x) => x)) rows.push(Array.from(cells, (x) => x || '').join('\t').replace(/\t+$/, ''));
    }
    out.push(`## Sheet: ${s.name}\n\n${rows.length ? rows.join('\n') : '(empty)'}`);
  }
  return tidy(out.join('\n\n'));
}
// Shared and inline strings use bare <t> tags.
const bare = (xml) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlText(m[1])).join('');

function pptx(zip) {
  const num = (n) => +(n.match(/(\d+)\.xml$/) || [0, 0])[1];
  const slides = [...zip.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b));
  const paras = (xml) => (xml.match(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g) || []).map((p) => runs(p, 'a').trim()).filter(Boolean);
  return tidy(slides.map((n) => {
    const lines = paras(part(zip, n));
    const notes = paras(part(zip, `ppt/notesSlides/notesSlide${num(n)}.xml`)).filter((l) => !/^\d+$/.test(l));
    return `## Slide ${num(n)}\n\n${lines.join('\n') || '(no text)'}${notes.length ? `\n\nNotes: ${notes.join(' ')}` : ''}`;
  }).join('\n\n'));
}

function opendocument(zip, sheets) {
  const strip = (x) => xmlText(x.replace(/<[^>]+>/g, ''));
  let xml = part(zip, 'content.xml');
  xml = xml.replace(/<text:tab\b[^>]*\/>/g, '\t').replace(/<text:line-break\b[^>]*\/>/g, '\n').replace(/<text:s\b[^>]*\/>/g, ' ')
    // A table row becomes one line: tab-separated in spreadsheets, | cells | in text documents.
    .replace(/<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/g, (_, row) => {
      const cells = [...row.matchAll(/<table:table-cell\b[^>]*?(?:\/>|>([\s\S]*?)<\/table:table-cell>)/g)].map((c) => strip(c[1] || '').replace(/\s+/g, ' ').trim());
      if (!cells.some(Boolean)) return '';
      return `<text:p>${(sheets ? cells.join('\t').replace(/\t+$/, '') : `| ${cells.join(' | ')} |`).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text:p>`;
    })
    .replace(/<text:h\b[^>]*outline-level="(\d)"[^>]*>/g, (_, n) => `\n${'#'.repeat(+n)} `)
    .replace(/<\/(?:text:p|text:h)>/g, '\n')
    .replace(/<table:table\b[^>]*table:name="([^"]*)"[^>]*>/g, (_, n) => (sheets ? `\n## Sheet: ${n}\n\n` : '\n'))
    .replace(/<draw:page\b[^>]*draw:name="([^"]*)"[^>]*>/g, (_, n) => `\n## ${n}\n\n`);
  return tidy(strip(xml));
}

// ---------------------------------------------------------------- PDF

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = '()<>[]{}/%';
class Ref { constructor(n) { this.n = n; } }
class Op { constructor(name) { this.name = name; } }
class Str { constructor(s) { this.s = s; } } // bytes, one char per byte

/** Reads one PDF value (dict → Map, array, "/Name", number, Str, Ref, Op) from a latin1 string. */
function pdfValue(s, pos) {
  for (;;) {
    while (pos < s.length && WS.has(s.charCodeAt(pos))) pos++;
    if (s[pos] !== '%') break;
    while (pos < s.length && s[pos] !== '\n' && s[pos] !== '\r') pos++;
  }
  if (pos >= s.length) return [undefined, pos];
  const c = s[pos];
  if (c === '<' && s[pos + 1] === '<') {
    const d = new Map();
    pos += 2;
    for (;;) {
      let k;
      [k, pos] = pdfValue(s, pos);
      if (k === undefined || (k instanceof Op && k.name === '>>')) break;
      let v;
      [v, pos] = pdfValue(s, pos);
      if (v instanceof Op && v.name === '>>') break;
      if (typeof k === 'string') d.set(k, v);
    }
    return [d, pos];
  }
  if (c === '>' && s[pos + 1] === '>') return [new Op('>>'), pos + 2];
  if (c === '[') {
    const a = [];
    pos++;
    for (;;) {
      let v;
      [v, pos] = pdfValue(s, pos);
      if (v === undefined || (v instanceof Op && v.name === ']')) break;
      a.push(v);
    }
    return [a, pos];
  }
  if (c === ']') return [new Op(']'), pos + 1];
  if (c === '(') {
    let out = '', depth = 1;
    pos++;
    while (pos < s.length) {
      const ch = s[pos++];
      if (ch === '\\') {
        const e = s[pos++];
        if (e >= '0' && e <= '7') {
          let oct = e;
          while (oct.length < 3 && s[pos] >= '0' && s[pos] <= '7') oct += s[pos++];
          out += String.fromCharCode(parseInt(oct, 8) & 255);
        } else if (e === '\r') { if (s[pos] === '\n') pos++; } else if (e === '\n') { /* line continuation */ } else out += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' })[e] ?? e;
      } else if (ch === '(') { depth++; out += ch; } else if (ch === ')') { if (--depth === 0) break; out += ch; } else out += ch;
    }
    return [new Str(out), pos];
  }
  if (c === '<') {
    const end = s.indexOf('>', pos);
    let hex = s.slice(pos + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, '');
    if (hex.length % 2) hex += '0';
    let out = '';
    for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
    return [new Str(out), end < 0 ? s.length : end + 1];
  }
  if (c === '/') {
    let e = pos + 1;
    while (e < s.length && !WS.has(s.charCodeAt(e)) && !DELIM.includes(s[e])) e++;
    return [`/${s.slice(pos + 1, e).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))}`, e];
  }
  let e = pos;
  while (e < s.length && !WS.has(s.charCodeAt(e)) && !DELIM.includes(s[e])) e++;
  if (e === pos) return [new Op(c), pos + 1]; // stray delimiter
  const tok = s.slice(pos, e);
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) {
    if (/^\d+$/.test(tok)) { const m = /^\s+\d+\s+R(?![A-Za-z0-9])/.exec(s.slice(e, e + 24)); if (m) return [new Ref(+tok), e + m[0].length]; }
    return [parseFloat(tok), e];
  }
  return [new Op(tok), e];
}

function ascii85(data) {
  const s = data.toString('latin1').replace(/\s/g, '').replace(/^<~/, '').replace(/~>[\s\S]*$/, '');
  const out = [];
  for (let i = 0; i < s.length;) {
    if (s[i] === 'z') { out.push(0, 0, 0, 0); i++; continue; }
    const chunk = s.slice(i, i + 5);
    i += 5;
    let n = 0;
    for (let k = 0; k < 5; k++) n = n * 85 + ((k < chunk.length ? chunk.charCodeAt(k) : 117) - 33);
    const bytes = [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    out.push(...bytes.slice(0, chunk.length - 1));
  }
  return Buffer.from(out);
}

function unpredict(data, parms) {
  const pred = parms?.get?.('/Predictor') || 1;
  if (pred < 10) return data;
  const cols = parms.get('/Columns') || 1;
  const bpp = Math.max(1, Math.ceil(((parms.get('/Colors') || 1) * (parms.get('/BitsPerComponent') || 8)) / 8));
  const row = Math.ceil((cols * (parms.get('/Colors') || 1) * (parms.get('/BitsPerComponent') || 8)) / 8);
  const out = Buffer.alloc(Math.floor(data.length / (row + 1)) * row);
  for (let r = 0, i = 0; i + row < data.length && r * row < out.length; r++, i += row + 1) {
    const t = data[i];
    for (let x = 0; x < row; x++) {
      const a = x >= bpp ? out[r * row + x - bpp] : 0;
      const b = r ? out[(r - 1) * row + x] : 0;
      const c = r && x >= bpp ? out[(r - 1) * row + x - bpp] : 0;
      let p = 0;
      if (t === 1) p = a; else if (t === 2) p = b; else if (t === 3) p = (a + b) >> 1;
      else if (t === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[r * row + x] = (data[i + 1 + x] + p) & 255;
    }
  }
  return out;
}

const GLYPHS = { space: ' ', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', quoteright: '’', quoteleft: '‘', quotedblleft: '“', quotedblright: '”', endash: '–', emdash: '—', bullet: '•', hyphen: '-', period: '.', comma: ',', colon: ':', semicolon: ';', ellipsis: '…', quotesingle: "'", quotedbl: '"', parenleft: '(', parenright: ')', slash: '/', percent: '%', ampersand: '&', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', minus: '−', plus: '+', equal: '=', underscore: '_', at: '@', dollar: '$', numbersign: '#', asterisk: '*', question: '?', exclam: '!', bracketleft: '[', bracketright: ']', less: '<', greater: '>', bar: '|', degree: '°', copyright: '©', registered: '®', trademark: '™', section: '§', eacute: 'é', egrave: 'è', agrave: 'à', aacute: 'á', oacute: 'ó', uacute: 'ú', iacute: 'í', ntilde: 'ñ', ccedilla: 'ç', adieresis: 'ä', odieresis: 'ö', udieresis: 'ü', germandbls: 'ß', Adieresis: 'Ä', Odieresis: 'Ö', Udieresis: 'Ü', Eacute: 'É', euro: '€', Euro: '€', sterling: '£' };
const cp1252 = new TextDecoder('windows-1252');
const macRoman = new TextDecoder('macintosh');

class Pdf {
  constructor(buf) {
    this.buf = buf;
    this.objs = new Map(); // n → { src, at } | { value } ; streams add { data: [start, end] }
    this.scan(buf.toString('latin1'));
  }

  scan(s) {
    const magic = s.indexOf('%PDF');
    if (magic < 0 || magic > 1024) throw new Error('not a PDF file');
    const re = /(\d+)\s+\d+\s+obj(?![A-Za-z0-9])/g;
    for (let m; (m = re.exec(s));) {
      const n = +m[1];
      let value, pos;
      try { [value, pos] = pdfValue(s, re.lastIndex); } catch { continue; }
      const o = { value, fromFile: true };
      const sm = /^\s*stream(\r\n|\n|\r)/.exec(s.slice(pos, pos + 16));
      if (sm && value instanceof Map) {
        const start = pos + sm[0].length;
        const len = value.get('/Length');
        let end = typeof len === 'number' && /^\s*endstream/.test(s.slice(start + len, start + len + 12)) ? start + len : s.indexOf('endstream', start);
        if (end < 0) end = s.length;
        o.data = [start, end];
        re.lastIndex = end;
      } else re.lastIndex = Math.max(pos, re.lastIndex);
      this.objs.set(n, o);
    }
    this.encrypted = /\/Encrypt\s+\d+\s+\d+\s+R|\/Encrypt\s*<</.test(s.slice(-4096)) || [...this.objs.values()].some((o) => o.value instanceof Map && o.value.get('/Type') === '/XRef' && o.value.has('/Encrypt'));
    // Objects packed into object streams (PDF 1.5+).
    for (const [, o] of [...this.objs]) {
      if (!(o.value instanceof Map) || o.value.get('/Type') !== '/ObjStm' || !o.data) continue;
      let text;
      try { text = this.stream(o).toString('latin1'); } catch { continue; }
      const first = this.get(o.value.get('/First')) || 0;
      const head = text.slice(0, first).trim().split(/\s+/).map(Number);
      for (let i = 0; i + 1 < head.length; i += 2) {
        if (this.objs.has(head[i]) && this.objs.get(head[i]).fromFile) continue;
        try { this.objs.set(head[i], { value: pdfValue(text, first + head[i + 1])[0] }); } catch {}
      }
    }
  }

  /** Follows references. */
  get(v) { for (let i = 0; v instanceof Ref && i < 20; i++) v = this.objs.get(v.n)?.value; return v; }
  obj(v) { return v instanceof Ref ? this.objs.get(v.n) : null; }

  stream(o) {
    let data = this.buf.subarray(o.data[0], o.data[1]);
    const list = (v) => { v = this.get(v); return v == null ? [] : Array.isArray(v) ? v.map((x) => this.get(x)) : [v]; };
    const filters = list(o.value.get('/Filter'));
    const parms = list(o.value.get('/DecodeParms') ?? o.value.get('/DP'));
    filters.forEach((f, i) => {
      if (f === '/FlateDecode' || f === '/Fl') {
        try { data = zlib.inflateSync(data, { maxOutputLength: MAX_ENTRY }); } catch {
          // Cut-off or slightly damaged streams still give most of their text.
          data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: MAX_ENTRY });
        }
        data = unpredict(data, parms[i]);
      } else if (f === '/ASCII85Decode' || f === '/A85') data = ascii85(data);
      else if (f === '/ASCIIHexDecode' || f === '/AHx') data = Buffer.from(data.toString('latin1').replace(/[^0-9a-fA-F]/g, ''), 'hex');
      else throw new Error(`unsupported stream filter ${f}`);
    });
    return data;
  }

  pages() {
    const out = [];
    const root = [...this.objs.values()].map((o) => o.value).find((v) => v instanceof Map && v.get('/Type') === '/Catalog');
    const seen = new Set();
    const walk = (node, inherited) => {
      const d = this.get(node);
      if (!(d instanceof Map) || seen.has(d) || out.length > 5000) return;
      seen.add(d);
      const res = d.get('/Resources') ?? inherited;
      const kids = this.get(d.get('/Kids'));
      if (Array.isArray(kids)) for (const k of kids) walk(k, res);
      else if (d.has('/Contents') || d.get('/Type') === '/Page') out.push({ dict: d, resources: res });
    };
    if (root) walk(root.get('/Pages'));
    // A damaged page tree: fall back to every page object, in file order.
    if (!out.length) for (const o of this.objs.values()) if (o.value instanceof Map && o.value.get('/Type') === '/Page') out.push({ dict: o.value, resources: o.value.get('/Resources') });
    return out;
  }

  font(ref) {
    this.fonts ||= new Map();
    const key = ref instanceof Ref ? ref.n : ref;
    if (this.fonts.has(key)) return this.fonts.get(key);
    const d = this.get(ref);
    const f = { map: null, bytes: 1, type0: false, diffs: null, dec: cp1252 };
    if (d instanceof Map) {
      f.type0 = d.get('/Subtype') === '/Type0';
      if (f.type0) f.bytes = 2;
      const tu = this.obj(d.get('/ToUnicode'));
      if (tu?.data) { try { Object.assign(f, parseCMap(this.stream(tu).toString('latin1'), f.bytes)); } catch {} }
      if (!f.type0) f.bytes = 1; // some writers declare a two-byte code space for one-byte fonts
      const enc = this.get(d.get('/Encoding'));
      const diffs = enc instanceof Map ? this.get(enc.get('/Differences')) : null;
      if ((enc instanceof Map ? this.get(enc.get('/BaseEncoding')) : enc) === '/MacRomanEncoding') f.dec = macRoman;
      if (Array.isArray(diffs)) {
        f.diffs = new Map();
        let code = 0;
        for (const x of diffs) {
          if (typeof x === 'number') code = x;
          else if (typeof x === 'string') { const g = x.slice(1); const ch = GLYPHS[g] ?? (g.length === 1 ? g : /^uni[0-9A-Fa-f]{4}$/.test(g) ? String.fromCharCode(parseInt(g.slice(3), 16)) : null); if (ch != null) f.diffs.set(code, ch); code++; }
        }
      }
    }
    this.fonts.set(key, f);
    return f;
  }

  decode(str, f) {
    const s = str.s;
    if (f?.map) {
      let out = '';
      for (let i = 0; i < s.length; i += f.bytes) {
        let code = 0;
        for (let k = 0; k < f.bytes; k++) code = code * 256 + (s.charCodeAt(i + k) || 0);
        out += f.map.get(code) ?? (f.bytes === 1 ? f.diffs?.get(code) ?? f.dec.decode(Uint8Array.of(code)) : '');
      }
      return out;
    }
    if (f?.type0) return ''; // glyph ids with no table back to text
    let out = '';
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); out += f?.diffs?.get(c) ?? (c < 128 ? s[i] : (f?.dec || cp1252).decode(Uint8Array.of(c))); }
    return out;
  }

  /** Text of one content stream (and the forms it draws), laid out by rough position. */
  content(text, resources, depth, st) {
    const res = this.get(resources);
    const fonts = res instanceof Map ? this.get(res.get('/Font')) : null;
    const xobjs = res instanceof Map ? this.get(res.get('/XObject')) : null;
    let font = null, size = 12, scale = 1, lineX = 0, lineY = 0, leading = 0;
    let args = [];
    const moveTo = (x, y) => {
      const h = Math.max(1, size * scale);
      if (st.started) {
        const dy = Math.abs(y - st.y);
        if (dy > h * 0.5) st.out += dy > h * 2.2 ? '\n\n' : '\n';
        else if (x - st.x > h * 0.18 || x < st.x - h * 2) { if (!/\s$/.test(st.out)) st.out += x < st.x - h * 2 ? '\n' : ' '; }
      }
      st.x = x; st.y = y;
    };
    const show = (str) => {
      const t = this.decode(str, font);
      if (!t) return;
      st.out += t;
      st.started = true;
      st.x += (str.s.length / (font?.bytes || 1)) * size * scale * 0.5;
    };
    for (let pos = 0, guard = 0; pos < text.length && guard < 5e6; guard++) {
      let v;
      [v, pos] = pdfValue(text, pos);
      if (v === undefined) break;
      if (!(v instanceof Op)) { args.push(v); if (args.length > 64) args.shift(); continue; }
      const a = args;
      args = [];
      const num = (i) => (typeof a[i] === 'number' ? a[i] : 0);
      switch (v.name) {
        case 'BT': lineX = 0; lineY = 0; scale = 1; break;
        case 'Tf': font = fonts instanceof Map && typeof a[0] === 'string' ? this.font(fonts.get(a[0])) : null; size = Math.abs(num(1)) || 12; break;
        case 'TL': leading = num(0); break;
        case 'Td': lineX += num(0) * scale; lineY += num(1) * scale; moveTo(lineX, lineY); break;
        case 'TD': leading = -num(1); lineX += num(0) * scale; lineY += num(1) * scale; moveTo(lineX, lineY); break;
        case 'Tm': scale = Math.hypot(num(0), num(1)) || 1; lineX = num(4); lineY = num(5); moveTo(lineX, lineY); break;
        case 'T*': lineY -= (leading || size) * scale; moveTo(lineX, lineY); break;
        case 'Tj': if (a[0] instanceof Str) show(a[0]); break;
        case "'": lineY -= (leading || size) * scale; moveTo(lineX, lineY); if (a[0] instanceof Str) show(a[0]); break;
        case '"': lineY -= (leading || size) * scale; moveTo(lineX, lineY); if (a[2] instanceof Str) show(a[2]); break;
        case 'TJ':
          for (const x of Array.isArray(a[0]) ? a[0] : []) {
            if (x instanceof Str) show(x);
            else if (typeof x === 'number') { if (x < -180 && !/\s$/.test(st.out)) st.out += ' '; st.x -= (x / 1000) * size * scale; }
          }
          break;
        case 'Do': {
          const o = xobjs instanceof Map && typeof a[0] === 'string' ? this.obj(xobjs.get(a[0])) : null;
          if (o?.data && o.value.get('/Subtype') === '/Form' && depth < 4) {
            try { this.content(this.stream(o).toString('latin1'), o.value.get('/Resources') ?? resources, depth + 1, st); } catch {}
          }
          break;
        }
        case 'BI': { const m = /\sEI(?=\s|$)/.exec(text.slice(pos)); pos = m ? pos + m.index + m[0].length : text.length; break; }
        default:
      }
      if (st.out.length > MAX_TEXT) break;
    }
  }

  text() {
    if (this.encrypted) throw new Error('this PDF is encrypted (password-protected), so its text cannot be read');
    const pages = this.pages();
    const out = [];
    let total = 0;
    pages.forEach((p, i) => {
      if (total > MAX_TEXT) return;
      const st = { out: '', x: 0, y: 0, started: false };
      const c = this.get(p.dict.get('/Contents'));
      const refs = Array.isArray(c) ? c : [p.dict.get('/Contents')];
      let body = '';
      for (const r of refs) { const o = this.obj(r); if (o?.data) { try { body += this.stream(o).toString('latin1') + '\n'; } catch {} } }
      try { this.content(body, p.resources, 0, st); } catch {}
      const text = tidy(st.out.replace(/ {2,}/g, ' ').replace(/[ﬀ-ﬄ]/g, (ch) => ['ff', 'fi', 'fl', 'ffi', 'ffl'][ch.charCodeAt(0) - 0xFB00]).replace(/\u0000/g, ''));
      total += text.length;
      out.push({ n: i + 1, text });
    });
    return { pages: out, withText: out.filter((p) => p.text).length };
  }
}

function parseCMap(text, bytes) {
  const map = new Map();
  const hex = (h) => parseInt(h, 16);
  const uni = (h) => { let s = ''; for (let i = 0; i + 3 < h.length; i += 4) s += String.fromCharCode(hex(h.substr(i, 4))); return h.length < 4 ? String.fromCharCode(hex(h)) : s; };
  const space = /begincodespacerange\s*<([0-9a-fA-F]+)>/.exec(text);
  if (space) bytes = Math.max(1, Math.min(2, space[1].length / 2));
  for (const sec of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of sec[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(hex(m[1]), uni(m[2]));
  }
  for (const sec of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of sec[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]*)>|\[([^\]]*)\])/g)) {
      const lo = hex(m[1]), hi = Math.min(hex(m[2]), lo + 65535);
      if (m[3] != null) {
        const base = uni(m[3]);
        for (let c = lo; c <= hi; c++) map.set(c, base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + (c - lo)));
      } else {
        const list = [...m[4].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => uni(x[1]));
        for (let c = lo; c <= hi && c - lo < list.length; c++) map.set(c, list[c - lo]);
      }
    }
  }
  return map.size ? { map, bytes } : {};
}

function pdf(buf) {
  const { pages, withText } = new Pdf(buf).text();
  if (!pages.length) throw new Error('no pages were found in this PDF');
  if (!withText) throw new Error(`this PDF has ${pages.length} page${pages.length === 1 ? '' : 's'} but no readable text (it is probably scanned images, or uses fonts without a text table)`);
  return pages.map((p) => `## Page ${p.n}\n\n${p.text || '(no text on this page)'}`).join('\n\n');
}

// ---------------------------------------------------------------- entry

/**
 * Text of a document.
 * @param {Buffer} buf
 * @param {string} kind  extension such as ".pdf" (see kindOf)
 * @returns {{ text: string, kind: string }}  throws with a message meant for the model
 */
function extractText(buf, kind) {
  const ext = String(kind || '').toLowerCase();
  if (LEGACY[ext]) throw new Error(`${LEGACY[ext]} files can't be read here. Save it as ${ext}x (or PDF) and try again.`);
  if (buf.length > MAX_DOC_BYTES) throw new Error(`the document is ${(buf.length / 1e6).toFixed(0)}MB, too large to read`);
  let text;
  if (ext === '.pdf') text = pdf(buf);
  else {
    let zip;
    try { zip = unzip(buf); } catch { throw new Error(`this ${ext} file is not a valid Office document (it may be password-protected or damaged)`); }
    if (ext === '.docx' || ext === '.docm') text = docx(zip);
    else if (ext === '.xlsx' || ext === '.xlsm') text = xlsx(zip);
    else if (ext === '.pptx' || ext === '.pptm') text = pptx(zip);
    else if (ext === '.odt' || ext === '.ods' || ext === '.odp') text = opendocument(zip, ext === '.ods');
    else throw new Error(`unsupported document type ${ext}`);
    if (!text) throw new Error(`this ${ext} file has no text`);
  }
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n…[the rest of the document was cut off]`;
  return { text, kind: ext.slice(1) };
}

module.exports = { extractText, isDocument, kindOf, unzip, DOC_EXT, LEGACY };
