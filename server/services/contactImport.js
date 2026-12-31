const zlib = require('node:zlib');
const { isValidE164 } = require('./telephonyService');

function normalizePhone(raw, defaultCountryCode = '+91') {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  let cleaned = trimmed.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  }
  if (!cleaned.startsWith('+')) {
    const digits = cleaned.replace(/\D/g, '');
    if (!digits) return null;
    const cc = String(defaultCountryCode || '+91').trim();
    const ccDigits = cc.replace(/\D/g, '');
    if (digits.length === 10 && ccDigits) {
      cleaned = `+${ccDigits}${digits}`;
    } else if (digits.startsWith('0') && digits.length === 11 && ccDigits) {
      cleaned = `+${ccDigits}${digits.slice(1)}`;
    } else if (ccDigits && digits.startsWith(ccDigits) && digits.length >= ccDigits.length + 7) {
      cleaned = `+${digits}`;
    } else {
      cleaned = `+${digits}`;
    }
  } else {
    cleaned = '+' + cleaned.slice(1).replace(/\D/g, '');
  }

  return isValidE164(cleaned) ? cleaned : null;
}

function parseCsvText(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((c) => String(c || '').trim() !== ''));
  if (nonEmpty.length === 0) return { headers: [], rows: [] };
  const headers = nonEmpty[0].map((h) => String(h || '').trim());
  return { headers, rows: nonEmpty.slice(1) };
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractZipEntries(buffer) {
  const entries = new Map();
  let offset = 0;
  // Walk local file headers; fallback to central directory for data descriptors
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid XLSX archive (missing ZIP directory)');
  }
  const cdEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  offset = cdOffset;

  for (let i = 0; i < cdEntries && offset + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const compressionMethod = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buffer.length) continue;
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    if (compressionMethod === 0) {
      entries.set(name, compressed);
    } else if (compressionMethod === 8) {
      entries.set(name, zlib.inflateRawSync(compressed));
    }
  }
  return entries;
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseXlsxBuffer(buffer) {
  const entries = extractZipEntries(buffer);
  const sharedStrings = [];
  const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8');
  if (ssXml) {
    const siMatches = ssXml.matchAll(/<si[^>]*>([\s\S]*?)<\/si>/g);
    for (const m of siMatches) {
      const parts = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1]));
      sharedStrings.push(parts.join(''));
    }
  }

  const sheetKey =
    entries.has('xl/worksheets/sheet1.xml')
      ? 'xl/worksheets/sheet1.xml'
      : [...entries.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
  if (!sheetKey) {
    throw new Error('XLSX workbook has no worksheet');
  }
  const sheetXml = entries.get(sheetKey).toString('utf8');
  const rows = [];
  const rowMatches = sheetXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g);
  for (const rm of rowMatches) {
    const rowArr = [];
    const cellMatches = rm[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g);
    for (const cm of cellMatches) {
      const attrs = cm[1];
      const inner = cm[2];
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/);
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : rowArr.length;
      const cellType = typeMatch ? typeMatch[1] : '';
      let val = '';
      if (cellType === 'inlineStr') {
        val = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1])).join('');
      } else {
        const vMatch = inner.match(/<v[^>]*>([\s\S]*?)<\/v>/);
        if (vMatch) {
          val = cellType === 's' ? (sharedStrings[Number(vMatch[1])] ?? '') : decodeXmlEntities(vMatch[1]);
        }
      }
      rowArr[colIdx] = val;
    }
    if (rowArr.some((c) => String(c || '').trim() !== '')) {
      rows.push(rowArr.map((c) => (c == null ? '' : String(c))));
    }
  }

  if (rows.length === 0) return { headers: [], rows: [] };
  const headers = rows[0].map((h) => String(h || '').trim());
  return { headers, rows: rows.slice(1) };
}

function autoMapColumns(headers) {
  const mapping = {
    name: null,
    phone: null,
    email: null,
    company: null,
    tags: null,
    consentStatus: null,
    variableColumns: [],
  };
  for (const h of headers) {
    const low = h.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!mapping.name && ['name', 'fullname', 'contactname', 'customername', 'leadname'].includes(low)) {
      mapping.name = h;
    } else if (!mapping.phone && ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'telephone', 'tel', 'whatsapp'].includes(low)) {
      mapping.phone = h;
    } else if (!mapping.email && ['email', 'emailaddress', 'mail'].includes(low)) {
      mapping.email = h;
    } else if (!mapping.company && ['company', 'organization', 'org', 'business'].includes(low)) {
      mapping.company = h;
    } else if (!mapping.tags && ['tags', 'tag', 'group', 'groups', 'segment'].includes(low)) {
      mapping.tags = h;
    } else if (!mapping.consentStatus && ['consent', 'consentstatus', 'optin'].includes(low)) {
      mapping.consentStatus = h;
    } else if (h) {
      mapping.variableColumns.push(h);
    }
  }
  return mapping;
}

function buildImportPreview({
  format = 'csv',
  content = '',
  mapping = null,
  defaultCountryCode = '+91',
  defaultConsentStatus = 'pending',
  defaultTags = [],
  existingPhones = new Set(),
}) {
  let parsed;
  if (format === 'xlsx') {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content || ''), 'base64');
    if (buf.length > 5 * 1024 * 1024) {
      throw Object.assign(new Error('Import file exceeds 5 MB limit'), { status: 400, code: 'import_too_large' });
    }
    parsed = parseXlsxBuffer(buf);
  } else {
    if (String(content || '').length > 5 * 1024 * 1024) {
      throw Object.assign(new Error('Import content exceeds 5 MB limit'), { status: 400, code: 'import_too_large' });
    }
    parsed = parseCsvText(content);
  }

  const headers = parsed.headers;
  const resolvedMapping = {
    ...autoMapColumns(headers),
    ...(mapping && typeof mapping === 'object' ? mapping : {}),
  };

  const idxOf = (colName) => (colName ? headers.indexOf(colName) : -1);
  const nameIdx = idxOf(resolvedMapping.name);
  const phoneIdx = idxOf(resolvedMapping.phone);
  const emailIdx = idxOf(resolvedMapping.email);
  const companyIdx = idxOf(resolvedMapping.company);
  const tagsIdx = idxOf(resolvedMapping.tags);
  const consentIdx = idxOf(resolvedMapping.consentStatus);
  const varCols = Array.isArray(resolvedMapping.variableColumns)
    ? resolvedMapping.variableColumns.filter((c) => headers.includes(c))
    : [];

  const seenInFile = new Set();
  const validRows = [];
  const invalidRows = [];
  const duplicateRows = [];
  const extraTags = Array.isArray(defaultTags)
    ? defaultTags.map((t) => String(t).trim()).filter(Boolean)
    : [];

  parsed.rows.slice(0, 5000).forEach((cells, i) => {
    const rowNumber = i + 2;
    const rawName = nameIdx >= 0 ? String(cells[nameIdx] || '').trim() : '';
    const rawPhone = phoneIdx >= 0 ? String(cells[phoneIdx] || '').trim() : '';
    const normalizedPhone = normalizePhone(rawPhone, defaultCountryCode);
    const email = emailIdx >= 0 ? String(cells[emailIdx] || '').trim() || null : null;
    const company = companyIdx >= 0 ? String(cells[companyIdx] || '').trim() || null : null;
    const rowTags = tagsIdx >= 0
      ? String(cells[tagsIdx] || '')
          .split(/[;|,]/)
          .map((t) => t.trim())
          .filter(Boolean)
      : [];
    const rawConsent = consentIdx >= 0 ? String(cells[consentIdx] || '').trim().toLowerCase() : '';
    const consentStatus = ['granted', 'yes', 'true', '1', 'opted_in'].includes(rawConsent)
      ? 'granted'
      : ['revoked', 'no', 'false', '0', 'opted_out'].includes(rawConsent)
        ? 'revoked'
        : defaultConsentStatus;

    const variables = {};
    for (const vc of varCols) {
      const vi = headers.indexOf(vc);
      if (vi >= 0 && cells[vi] != null && String(cells[vi]).trim() !== '') {
        variables[vc] = String(cells[vi]).trim().slice(0, 500);
      }
    }

    const errors = [];
    if (!rawName) errors.push('Missing contact name');
    if (!normalizedPhone) errors.push(`Invalid phone number: "${rawPhone}"`);

    if (errors.length > 0) {
      invalidRows.push({ rowNumber, rawName, rawPhone, errors });
      return;
    }

    const record = {
      rowNumber,
      name: rawName.slice(0, 120),
      phone: normalizedPhone,
      email,
      company,
      tags: [...new Set([...extraTags, ...rowTags])],
      consentStatus,
      optedOut: consentStatus === 'revoked',
      variables,
    };

    if (seenInFile.has(normalizedPhone)) {
      duplicateRows.push({ ...record, duplicateReason: 'duplicate_in_file' });
      return;
    }
    seenInFile.add(normalizedPhone);

    if (existingPhones.has(normalizedPhone)) {
      duplicateRows.push({ ...record, duplicateReason: 'already_exists' });
      return;
    }

    validRows.push(record);
  });

  return {
    headers,
    mapping: resolvedMapping,
    summary: {
      totalRows: parsed.rows.length,
      validCount: validRows.length,
      invalidCount: invalidRows.length,
      duplicateCount: duplicateRows.length,
    },
    validRows,
    invalidRows: invalidRows.slice(0, 200),
    duplicateRows: duplicateRows.slice(0, 200),
  };
}

function escapeCsvCell(value) {
  const str = value == null ? '' : String(value);
  // Neutralize CSV formula injection (=, +, -, @, tab, CR)
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function toCsv(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

module.exports = {
  normalizePhone,
  parseCsvText,
  parseXlsxBuffer,
  autoMapColumns,
  buildImportPreview,
  escapeCsvCell,
  toCsv,
};
