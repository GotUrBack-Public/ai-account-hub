'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { normalizeWorkspacePath, toolError, formatBytes } = require('./workspace-tools');

const MAX_DOC_FILE_BYTES = 30 * 1024 * 1024; // 30 MB container cap
const MAX_ZIP_ENTRY_UNCOMPRESSED = 12 * 1024 * 1024; // 12 MB per XML entry (zip-bomb guard)

const DOCUMENT_MIME_TYPES = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf': 'application/pdf',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.html': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};

function guessMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return DOCUMENT_MIME_TYPES[ext] || 'application/octet-stream';
}

/* ============================================================================
   1. Minimal Cross-Platform Pure-Node ZIP Reader / Writer (Store + Deflate)
   ============================================================================ */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Parse Central Directory of a ZIP buffer and return a Map<entryName, Buffer|Error>.
 * Only decompresses requested entries lazily if `onlyNames` filter is provided.
 */
function readZipEntries(zipBuffer, { filter = null } = {}) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('File is not a valid ZIP/OOXML container.');
  }

  // Locate End of Central Directory (PK\x05\x06) scanning backward from end (max 64 KB comment)
  const minOffset = Math.max(0, zipBuffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (
      zipBuffer[i] === 0x50 &&
      zipBuffer[i + 1] === 0x4b &&
      zipBuffer[i + 2] === 0x05 &&
      zipBuffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP End-of-Central-Directory signature not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= zipBuffer.length) {
    throw new Error('Corrupt ZIP central directory offset.');
  }

  const entries = new Map();
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries && ptr + 46 <= eocdOffset; i++) {
    if (
      zipBuffer[ptr] !== 0x50 ||
      zipBuffer[ptr + 1] !== 0x4b ||
      zipBuffer[ptr + 2] !== 0x01 ||
      zipBuffer[ptr + 3] !== 0x02
    ) {
      break;
    }

    const compressionMethod = zipBuffer.readUInt16LE(ptr + 10);
    const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(ptr + 24);
    const fileNameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);

    const nameStart = ptr + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > zipBuffer.length) break;
    const name = zipBuffer.toString('utf8', nameStart, nameEnd).replace(/\\/g, '/');
    ptr = nameEnd + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (filter && !filter(name)) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED) continue;
    if (localHeaderOffset + 30 > zipBuffer.length) continue;

    if (
      zipBuffer[localHeaderOffset] !== 0x50 ||
      zipBuffer[localHeaderOffset + 1] !== 0x4b ||
      zipBuffer[localHeaderOffset + 2] !== 0x03 ||
      zipBuffer[localHeaderOffset + 3] !== 0x04
    ) {
      continue;
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) continue;

    const compSlice = zipBuffer.subarray(dataStart, dataEnd);
    try {
      let raw;
      if (compressionMethod === 0) {
        raw = Buffer.from(compSlice);
      } else if (compressionMethod === 8) {
        raw = zlib.inflateRawSync(compSlice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
      } else {
        continue;
      }
      entries.set(name, raw);
    } catch (_) {
      // Skip malformed entry gracefully
    }
  }

  return entries;
}

/**
 * Create a valid standard ZIP buffer from `[{ name, data: Buffer|string }]`.
 */
function buildZipBuffer(files = []) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(String(file.name).replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data || ''), 'utf8');
    const crc = crc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf);
    const useDeflate = deflated.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawBuf;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

/* ============================================================================
   2. XML Helpers & Office/PDF Text Extractors
   ============================================================================ */

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    });
}

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractInlineWordText(xmlFragment = '') {
  // Preserve tabs, line breaks, and <w:t> text nodes in document order
  const withBreaks = String(xmlFragment)
    .replace(/<w:tab\s*\/>/gi, '\t')
    .replace(/<w:(?:br|cr)(?:\s+[^>]*)?\/>/gi, '\n');
  const pieces = [];
  const tagOrTextRe = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|\n|\t/gi;
  let m;
  while ((m = tagOrTextRe.exec(withBreaks)) !== null) {
    if (m[0] === '\n' || m[0] === '\t') {
      pieces.push(m[0]);
    } else if (m[1] != null) {
      pieces.push(decodeXmlEntities(m[1]));
    }
  }
  return pieces.join('').replace(/[ \t]+\n/g, '\n').trim();
}

function extractDocxParagraphs(xmlStr = '') {
  const blocks = [];
  const stripped = String(xmlStr)
    .replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/gi, (tblXml) => {
      // Extract rows -> pipe table rows cleanly inline
      const rowMatches = tblXml.match(/<w:tr\b[\s\S]*?<\/w:tr>/gi) || [];
      const rowLines = rowMatches.map((rowXml) => {
        const cellMatches = rowXml.match(/<w:tc\b[\s\S]*?<\/w:tc>/gi) || [];
        const cells = cellMatches.map((cellXml) => {
          const ps = (cellXml.match(/<w:p\b[\s\S]*?<\/w:p>/gi) || [])
            .map((p) => extractInlineWordText(p).replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          return ps.join(' / ') || '';
        });
        return `| ${cells.join(' | ')} |`;
      });
      return `\n__TABLE_START__\n${rowLines.join('\n')}\n__TABLE_END__\n`;
    });

  // Walk paragraphs outside tables plus table markers in order
  const tokenRe = /<w:p\b[\s\S]*?<\/w:p>|__TABLE_START__[\s\S]*?__TABLE_END__/gi;
  let m;
  while ((m = tokenRe.exec(stripped)) !== null) {
    const chunk = m[0];
    if (chunk.startsWith('__TABLE_START__')) {
      const tblText = chunk
        .replace(/^__TABLE_START__\s*/, '')
        .replace(/\s*__TABLE_END__$/, '')
        .trim();
      if (tblText) blocks.push(tblText);
      continue;
    }

    const text = extractInlineWordText(chunk);
    if (!text) continue;

    const styleMatch = chunk.match(/<w:pStyle\s+w:val="([^"]+)"/i);
    const style = styleMatch ? styleMatch[1] : '';
    const headingMatch = style.match(/^(?:Heading|Title)(\d+)?$/i);
    const isList = /<w:numPr\b/i.test(chunk) || /^List/i.test(style);

    if (headingMatch) {
      const lvl = Math.min(4, Math.max(1, Number(headingMatch[1]) || 1));
      blocks.push(`${'#'.repeat(lvl)} ${text}`);
    } else if (isList) {
      blocks.push(`- ${text}`);
    } else {
      blocks.push(text);
    }
  }

  return blocks.join('\n\n');
}

function extractDocxContent(zipBuffer) {
  const entries = readZipEntries(zipBuffer, {
    filter: (name) => /^word\/(?:document|footnotes|endnotes|comments|header\d+|footer\d+)\.xml$/i.test(name)
  });

  const docXml = entries.get('word/document.xml');
  if (!docXml) {
    throw new Error('Invalid .docx archive: missing word/document.xml.');
  }

  const sections = [];
  const mainBody = extractDocxParagraphs(docXml.toString('utf8'));
  if (mainBody) sections.push(mainBody);

  for (const extraName of ['word/footnotes.xml', 'word/endnotes.xml', 'word/comments.xml']) {
    const buf = entries.get(extraName);
    if (!buf) continue;
    const text = extractDocxParagraphs(buf.toString('utf8'));
    if (text) {
      const label = path.basename(extraName, '.xml').toUpperCase();
      sections.push(`\n## [${label}]\n${text}`);
    }
  }

  return {
    format: 'docx',
    text: sections.join('\n\n').trim()
  };
}

function extractOdtContent(zipBuffer) {
  const entries = readZipEntries(zipBuffer, { filter: (name) => name === 'content.xml' });
  const contentBuf = entries.get('content.xml');
  if (!contentBuf) throw new Error('Invalid .odt archive: missing content.xml.');
  const xml = contentBuf.toString('utf8');
  const paras = (xml.match(/<text:(?:p|h)\b[\s\S]*?<\/text:(?:p|h)>/gi) || [])
    .map((node) => decodeXmlEntities(node.replace(/<[^>]+>/g, '')).trim())
    .filter(Boolean);
  return { format: 'odt', text: paras.join('\n\n') };
}

function extractXlsxContent(zipBuffer) {
  const entries = readZipEntries(zipBuffer, {
    filter: (name) => /^xl\/(?:sharedStrings\.xml|workbook\.xml|worksheets\/sheet\d+\.xml)$/i.test(name)
  });

  const sharedStrings = [];
  const ssBuf = entries.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf8');
    const siMatches = ssXml.match(/<si\b[\s\S]*?<\/si>/gi) || [];
    for (const si of siMatches) {
      const ts = (si.match(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi) || [])
        .map((t) => decodeXmlEntities(t.replace(/<[^>]+>/g, '')))
        .join('');
      sharedStrings.push(ts);
    }
  }

  const sheetNames = [];
  const wbBuf = entries.get('xl/workbook.xml');
  if (wbBuf) {
    const wbXml = wbBuf.toString('utf8');
    const sRe = /<sheet\b[^>]*name="([^"]+)"/gi;
    let m;
    while ((m = sRe.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(m[1]));
    }
  }

  const sheetKeys = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const outSheets = [];
  for (let idx = 0; idx < sheetKeys.length; idx++) {
    const xml = entries.get(sheetKeys[idx]).toString('utf8');
    const rows = [];
    const rowRe = /<row\b[\s\S]*?<\/row>/gi;
    let rm;
    while ((rm = rowRe.exec(xml)) !== null) {
      const rowCells = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
      let cm;
      while ((cm = cellRe.exec(rm[0])) !== null) {
        const attrs = cm[1] || '';
        const body = cm[2] || '';
        const typeMatch = attrs.match(/\bt="([^"]+)"/i);
        const type = typeMatch ? typeMatch[1] : '';
        let val = '';
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/i);
        const isMatch = body.match(/<is>[\s\S]*?<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>[\s\S]*?<\/is>/i);
        if (type === 's' && vMatch) {
          val = sharedStrings[Number(vMatch[1])] ?? '';
        } else if (type === 'inlineStr' && isMatch) {
          val = decodeXmlEntities(isMatch[1]);
        } else if (vMatch) {
          val = decodeXmlEntities(vMatch[1]);
        }
        rowCells.push(String(val).replace(/\s+/g, ' ').trim());
      }
      if (rowCells.some(Boolean)) {
        rows.push(`| ${rowCells.join(' | ')} |`);
      }
    }
    const label = sheetNames[idx] || `Sheet ${idx + 1}`;
    outSheets.push(`## ${label}\n${rows.join('\n')}`);
  }

  return { format: 'xlsx', text: outSheets.join('\n\n').trim() };
}

function extractPptxContent(zipBuffer) {
  const entries = readZipEntries(zipBuffer, {
    filter: (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name)
  });
  const slideKeys = [...entries.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const slides = slideKeys.map((key, idx) => {
    const xml = entries.get(key).toString('utf8');
    const paras = (xml.match(/<a:p\b[\s\S]*?<\/a:p>/gi) || [])
      .map((p) => {
        const ts = (p.match(/<a:t>([\s\S]*?)<\/a:t>/gi) || [])
          .map((t) => decodeXmlEntities(t.replace(/<[^>]+>/g, '')))
          .join('');
        return ts.trim();
      })
      .filter(Boolean);
    return `## Slide ${idx + 1}\n${paras.join('\n')}`;
  });
  return { format: 'pptx', text: slides.join('\n\n').trim() };
}

function decodePdfLiteralString(raw = '') {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'b') out += '\b';
    else if (esc === 'f') out += '\f';
    else if (esc === '(' || esc === ')' || esc === '\\') out += esc;
    else if (/[0-7]/.test(esc)) {
      const oct = raw.slice(i, i + 3).match(/^[0-7]{1,3}/)[0];
      out += String.fromCharCode(parseInt(oct, 8));
      i += oct.length - 1;
    } else if (esc === '\r' || esc === '\n') {
      // line continuation
    } else {
      out += esc;
    }
  }
  return out;
}

function extractTextFromPdfStream(contentStr = '') {
  const chunks = [];
  // Match BT ... ET text blocks or standalone Tj / TJ / ' operators
  const opRe = /\[([\s\S]*?)\]\s*TJ|\(([^()]*(?:\\.[^()]*)*)\)\s*(?:Tj|')/g;
  let m;
  while ((m = opRe.exec(contentStr)) !== null) {
    if (m[1] != null) {
      const innerRe = /\(([^()]*(?:\\.[^()]*)*)\)/g;
      let im;
      let line = '';
      while ((im = innerRe.exec(m[1])) !== null) {
        line += decodePdfLiteralString(im[1]);
      }
      if (line.trim()) chunks.push(line);
    } else if (m[2] != null) {
      const s = decodePdfLiteralString(m[2]);
      if (s.trim()) chunks.push(s);
    }
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

function extractPdfContent(pdfBuffer) {
  const rawLatin = pdfBuffer.toString('latin1');
  if (!rawLatin.startsWith('%PDF')) {
    throw new Error('File does not have a %PDF header.');
  }

  const pageMatches = rawLatin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = pageMatches ? pageMatches.length : null;
  const encrypted = /\/Encrypt\b/.test(rawLatin);

  const extractedParts = [];
  let searchIdx = 0;

  while (searchIdx < pdfBuffer.length) {
    const streamToken = pdfBuffer.indexOf('stream', searchIdx, 'latin1');
    if (streamToken < 0) break;

    let dataStart = streamToken + 6;
    if (pdfBuffer[dataStart] === 0x0d && pdfBuffer[dataStart + 1] === 0x0a) dataStart += 2;
    else if (pdfBuffer[dataStart] === 0x0a || pdfBuffer[dataStart] === 0x0d) dataStart += 1;

    const endToken = pdfBuffer.indexOf('endstream', dataStart, 'latin1');
    if (endToken < 0) break;

    const dictWindow = rawLatin.slice(Math.max(0, streamToken - 400), streamToken);
    const slice = pdfBuffer.subarray(dataStart, endToken);
    let streamText = null;

    if (/\/FlateDecode\b/.test(dictWindow)) {
      try {
        const inflated = zlib.inflateSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
        streamText = inflated.toString('latin1');
      } catch (_) {
        try {
          const inflatedRaw = zlib.inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
          streamText = inflatedRaw.toString('latin1');
        } catch (_) {}
      }
    } else if (!/\/DCTDecode\b|\/JPXDecode\b|\/CCITTFaxDecode\b/.test(dictWindow)) {
      streamText = slice.toString('latin1');
    }

    if (streamText && /BT[\s\S]{1,12000}?ET|Tj|TJ/.test(streamText)) {
      const text = extractTextFromPdfStream(streamText);
      if (text) extractedParts.push(text);
    }

    searchIdx = endToken + 9;
    if (extractedParts.join('\n').length > 400_000) break;
  }

  const combined = extractedParts.join('\n\n').trim();
  return {
    format: 'pdf',
    pageCount,
    encrypted,
    scannedOrUnreadable: combined.length < 40,
    text: combined
  };
}

/**
 * Extract readable text from `.docx`, `.xlsx`, `.pptx`, `.odt`, `.pdf`, or plain text/CSV/Markdown files,
 * returning paginated text + section/length metadata.
 */
function readDocument(targetPath, workspaceRoot, { startChar = 0, maxChars = 12_000 } = {}) {
  const norm = normalizeWorkspacePath(targetPath, workspaceRoot, { allowRoot: false });
  if (!norm.path) return { ok: false, error: norm.error, json: toolError(norm.error) };

  let stat;
  try {
    stat = fs.statSync(norm.path);
  } catch (err) {
    return { ok: false, error: err.message, json: toolError(err.message) };
  }
  if (!stat.isFile()) {
    const msg = `Not a file: ${norm.relativePath}`;
    return { ok: false, error: msg, json: toolError(msg) };
  }
  if (stat.size > MAX_DOC_FILE_BYTES) {
    const msg = `Document exceeds 30 MB read_document limit: ${norm.relativePath} (${formatBytes(stat.size)})`;
    return { ok: false, error: msg, json: toolError(msg) };
  }

  const ext = path.extname(norm.path).toLowerCase();
  const buf = fs.readFileSync(norm.path);

  let parsed;
  try {
    if (ext === '.docx') parsed = extractDocxContent(buf);
    else if (ext === '.xlsx') parsed = extractXlsxContent(buf);
    else if (ext === '.pptx') parsed = extractPptxContent(buf);
    else if (ext === '.odt') parsed = extractOdtContent(buf);
    else if (ext === '.pdf') parsed = extractPdfContent(buf);
    else {
      if (buf.subarray(0, 4096).includes(0)) {
        return {
          ok: false,
          error: `Unsupported binary format (${ext || 'unknown'}). Use attach_files to upload "${norm.relativePath}" directly into the chat if the AI supports it.`,
          json: JSON.stringify({
            error: `Unsupported binary format (${ext || 'unknown'})`,
            relative_path: norm.relativePath,
            hint: 'Call attach_files with this path to upload it directly to the active AI chat.'
          })
        };
      }
      parsed = { format: ext.slice(1) || 'text', text: buf.toString('utf8') };
    }
  } catch (err) {
    const payload = {
      error: `Failed to parse ${norm.relativePath}: ${err.message}`,
      relative_path: norm.relativePath,
      hint: 'Call attach_files with this path to let the AI webview open it directly.'
    };
    return { ok: false, error: payload.error, json: JSON.stringify(payload) };
  }

  if (parsed.scannedOrUnreadable) {
    const payload = {
      relative_path: norm.relativePath,
      format: parsed.format,
      page_count: parsed.pageCount || null,
      encrypted: Boolean(parsed.encrypted),
      scanned_or_unreadable: true,
      total_chars: parsed.text.length,
      content: parsed.text,
      hint: 'Little or no plain text could be extracted locally (likely scanned, encrypted, or custom-font PDF). Call attach_files with this path to upload it directly to the AI chat for native OCR/reading.'
    };
    return { ok: true, data: payload, contentBytes: Buffer.byteLength(parsed.text, 'utf8'), json: JSON.stringify(payload) };
  }

  const fullText = parsed.text || '';
  const safeStart = Math.max(0, Math.min(fullText.length, Number(startChar) || 0));
  const cap = Math.max(100, Math.min(28_000, Number(maxChars) || 12_000));
  const slice = fullText.slice(safeStart, safeStart + cap);
  const nextStart = safeStart + slice.length;

  const data = {
    relative_path: norm.relativePath,
    format: parsed.format,
    size: formatBytes(stat.size),
    ...(parsed.pageCount ? { page_count: parsed.pageCount } : {}),
    total_chars: fullText.length,
    start_char: safeStart,
    end_char: nextStart,
    has_more: nextStart < fullText.length,
    ...(nextStart < fullText.length ? { next_start_char: nextStart } : {}),
    content: slice
  };
  return {
    ok: true,
    data,
    contentBytes: Buffer.byteLength(slice, 'utf8'),
    json: JSON.stringify(data)
  };
}

/* ============================================================================
   3. Zero-Dependency Markdown/Text -> Valid .docx Buffer Generator
   ============================================================================ */

function renderInlineRunsXml(text = '') {
  // Parse simple **bold**, *italic*, and `code` spans cleanly into <w:r> elements
  const runs = [];
  const tokenRe = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  let lastIdx = 0;
  let m;

  const pushRun = (chunk, { bold = false, italic = false, code = false } = {}) => {
    if (!chunk) return;
    const rPrParts = [];
    if (bold) rPrParts.push('<w:b/>');
    if (italic) rPrParts.push('<w:i/>');
    if (code) rPrParts.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
    const rPr = rPrParts.length ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
    runs.push(`<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(chunk)}</w:t></w:r>`);
  };

  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      pushRun(text.slice(lastIdx, m.index));
    }
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      pushRun(tok.slice(2, -2), { bold: true });
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      pushRun(tok.slice(1, -1), { italic: true });
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      pushRun(tok.slice(1, -1), { code: true });
    }
    lastIdx = m.index + tok.length;
  }
  if (lastIdx < text.length) {
    pushRun(text.slice(lastIdx));
  }
  return runs.join('');
}

function buildParagraphXml(text, { style = null, bullet = false } = {}) {
  const pPrParts = [];
  if (style) pPrParts.push(`<w:pStyle w:val="${escapeXml(style)}"/>`);
  const pPr = pPrParts.length ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';
  const body = bullet ? `• ${text}` : text;
  return `<w:p>${pPr}${renderInlineRunsXml(body)}</w:p>`;
}

function buildTableXml(tableLines = []) {
  const rows = tableLines
    .filter((l) => !/^\|\s*[:\-| ]+\s*\|$/.test(l.trim()))
    .map((line, rIdx) => {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const cellXml = cells.map((cell) => {
        const inner = rIdx === 0 ? `**${cell.replace(/\*\*/g, '')}**` : cell;
        return `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr><w:p>${renderInlineRunsXml(inner)}</w:p></w:tc>`;
      }).join('');
      return `<w:tr>${cellXml}</w:tr>`;
    });
  if (rows.length === 0) return '';
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="DDDDDD"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="DDDDDD"/></w:tblBorders></w:tblPr>${rows.join('')}</w:tbl>`;
}

function buildDocxBufferFromText(content = '', { title = '' } = {}) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const bodyParts = [];

  if (title && !lines[0]?.trim().startsWith('# ')) {
    bodyParts.push(buildParagraphXml(title, { style: 'Heading1' }));
  }

  let tableBuf = [];
  const flushTable = () => {
    if (tableBuf.length > 0) {
      const xml = buildTableXml(tableBuf);
      if (xml) bodyParts.push(xml);
      tableBuf = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^\|.*\|$/.test(trimmed)) {
      tableBuf.push(trimmed);
      continue;
    }
    flushTable();

    if (!trimmed) continue;

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = Math.min(3, hMatch[1].length);
      bodyParts.push(buildParagraphXml(hMatch[2].trim(), { style: `Heading${lvl}` }));
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      bodyParts.push(buildParagraphXml(bulletMatch[1].trim(), { bullet: true }));
      continue;
    }

    bodyParts.push(buildParagraphXml(trimmed));
  }
  flushTable();

  if (bodyParts.length === 0) {
    bodyParts.push(buildParagraphXml(''));
  }

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr>
    <w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="34"/><w:color w:val="1F2937"/></w:rPr>
    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="374151"/></w:rPr>
    <w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="4B5563"/></w:rPr>
    <w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr>
  </w:style>
</w:styles>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyParts.join('\n    ')}
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'word/_rels/document.xml.rels', data: docRelsXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/document.xml', data: documentXml }
  ]);
}

module.exports = {
  DOCUMENT_MIME_TYPES,
  guessMimeType,
  readZipEntries,
  buildZipBuffer,
  readDocument,
  buildDocxBufferFromText
};
