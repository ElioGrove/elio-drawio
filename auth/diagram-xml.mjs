export const MAX_DIAGRAM_BYTES = 10 * 1024 * 1024;
export const HEADER_SCAN_LIMIT = 64 * 1024;
export const TAIL_SCAN_LIMIT = 64 * 1024;
export const FULL_CONTROL_SCAN_LIMIT = 512 * 1024;

const ALLOWED_ROOTS = ['mxfile', 'mxGraphModel'];
const FORBIDDEN_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;
const FORBIDDEN_DECL_RE = /<!(?:DOCTYPE|ENTITY)/i;
const XML_DECL_RE =
  /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/;
const XML_NAME_RE =
  /^[A-Za-z_:\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD][A-Za-z0-9._:\-\u00B7\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u037D\u037F-\u1FFF\u200C-\u200D\u203F-\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]*$/;

export class DiagramXmlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DiagramXmlError';
  }
}

function isXmlWs(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function validatePiContent(content) {
  if (!content || content.includes('?>')) {
    throw new DiagramXmlError('Invalid processing instruction');
  }
  let end = 0;
  while (end < content.length && !isXmlWs(content.charCodeAt(end))) end++;
  const target = content.slice(0, end);
  if (!target || !XML_NAME_RE.test(target) || target.toLowerCase() === 'xml') {
    throw new DiagramXmlError('Invalid processing instruction target');
  }
}

function parseRootOpenTag(buf, start, eof) {
  const len = buf.length;
  let i = start + 1;
  while (i < len) {
    const ch = buf.charCodeAt(i);
    if (isXmlWs(ch) || ch === 62 /* '>' */ || ch === 47 /* '/' */) break;
    i++;
  }
  const name = buf.slice(start + 1, i);
  if (i >= len) {
    if (!name || !ALLOWED_ROOTS.some((root) => root.startsWith(name))) {
      throw new DiagramXmlError('Invalid diagram root');
    }
    if (eof) throw new DiagramXmlError('Truncated root element');
    return { status: 'need-more' };
  }
  if (!ALLOWED_ROOTS.includes(name)) {
    throw new DiagramXmlError('Invalid diagram root');
  }

  const seenAttrs = new Set();
  while (i < len) {
    let hadWs = false;
    while (i < len && isXmlWs(buf.charCodeAt(i))) {
      hadWs = true;
      i++;
    }
    if (i >= len) break;

    const ch = buf.charCodeAt(i);
    if (ch === 62 /* '>' */) {
      return { status: 'ok', root: name, selfClosing: false, openEnd: i + 1 };
    }
    if (ch === 47 /* '/' */) {
      if (i + 1 >= len) {
        if (eof) throw new DiagramXmlError('Truncated self-closing root tag');
        return { status: 'need-more' };
      }
      if (buf.charCodeAt(i + 1) !== 62 /* '>' */) {
        throw new DiagramXmlError('Malformed self-closing root tag');
      }
      return { status: 'ok', root: name, selfClosing: true, openEnd: i + 2 };
    }

    if (!hadWs) {
      throw new DiagramXmlError('Missing whitespace before attribute');
    }

    const attrStart = i;
    while (i < len) {
      const c = buf.charCodeAt(i);
      if (isXmlWs(c) || c === 61 /* '=' */ || c === 62 || c === 47) break;
      i++;
    }
    if (i >= len) {
      if (eof) throw new DiagramXmlError('Truncated attribute name');
      return { status: 'need-more' };
    }
    const attrName = buf.slice(attrStart, i);
    if (!XML_NAME_RE.test(attrName) || seenAttrs.has(attrName)) {
      throw new DiagramXmlError('Invalid or duplicate attribute');
    }
    seenAttrs.add(attrName);

    while (i < len && isXmlWs(buf.charCodeAt(i))) i++;
    if (i >= len) {
      if (eof) throw new DiagramXmlError('Truncated attribute');
      return { status: 'need-more' };
    }
    if (buf.charCodeAt(i) !== 61 /* '=' */) {
      throw new DiagramXmlError('Expected "=" after attribute name');
    }
    i++;

    while (i < len && isXmlWs(buf.charCodeAt(i))) i++;
    if (i >= len) {
      if (eof) throw new DiagramXmlError('Missing attribute value');
      return { status: 'need-more' };
    }
    const quoteCode = buf.charCodeAt(i);
    if (quoteCode !== 34 /* '"' */ && quoteCode !== 39 /* "'" */) {
      throw new DiagramXmlError('Attribute value must be quoted');
    }
    const quoteChar = quoteCode === 34 ? '"' : "'";
    i++;

    const closeQuote = buf.indexOf(quoteChar, i);
    const valSlice = closeQuote === -1 ? buf.slice(i) : buf.slice(i, closeQuote);
    if (valSlice.includes('<')) {
      throw new DiagramXmlError('Invalid "<" in attribute value');
    }
    if (closeQuote === -1) {
      if (eof) throw new DiagramXmlError('Unclosed attribute value');
      return { status: 'need-more' };
    }
    i = closeQuote + 1;
  }

  if (eof) throw new DiagramXmlError('Unclosed root opening tag');
  return { status: 'need-more' };
}

function parseHeaderFrom(buf, state, eof) {
  if (buf.length === 0) {
    if (eof) throw new DiagramXmlError('Empty XML document');
    return { status: 'need-more' };
  }

  if (!state.checkedBom) {
    if (buf.charCodeAt(0) === 0xfeff) state.pos = 1;
    state.checkedBom = true;
  }

  if (!state.checkedXmlDecl) {
    const avail = buf.length - state.pos;
    if (avail === 0) {
      if (eof) throw new DiagramXmlError('Empty XML document');
      return { status: 'need-more' };
    }
    if (avail < 6) {
      const prefix = buf.slice(state.pos);
      if ('<?xml'.startsWith(prefix) || prefix === '<?xml') {
        if (eof) throw new DiagramXmlError('Truncated XML declaration');
        return { status: 'need-more' };
      }
      state.checkedXmlDecl = true;
    } else if (buf.startsWith('<?xml', state.pos)) {
      const after = buf.charCodeAt(state.pos + 5);
      if (isXmlWs(after) || after === 63 /* '?' */) {
        const closeIdx = buf.indexOf('?>', state.pos + 5);
        if (closeIdx === -1) {
          if (eof) throw new DiagramXmlError('Unclosed XML declaration');
          return { status: 'need-more' };
        }
        const decl = buf.slice(state.pos, closeIdx + 2);
        if (!XML_DECL_RE.test(decl)) {
          throw new DiagramXmlError('Invalid XML declaration');
        }
        state.pos = closeIdx + 2;
      }
      state.checkedXmlDecl = true;
    } else {
      state.checkedXmlDecl = true;
    }
  }

  while (state.pos < buf.length) {
    while (state.pos < buf.length && isXmlWs(buf.charCodeAt(state.pos))) state.pos++;
    if (state.pos >= buf.length) break;

    if (buf.charCodeAt(state.pos) !== 60 /* '<' */) {
      throw new DiagramXmlError('Unexpected content before root element');
    }
    if (state.pos + 1 >= buf.length) {
      if (eof) throw new DiagramXmlError('Truncated XML markup');
      return { status: 'need-more' };
    }

    const next = buf.charCodeAt(state.pos + 1);
    if (next === 33 /* '!' */) {
      const avail = buf.length - state.pos;
      if (avail < 4) {
        const prefix = buf.slice(state.pos);
        if (!'<!--'.startsWith(prefix)) {
          throw new DiagramXmlError('Forbidden declaration in XML prolog');
        }
        if (eof) throw new DiagramXmlError('Truncated XML comment');
        return { status: 'need-more' };
      }
      if (!buf.startsWith('<!--', state.pos)) {
        throw new DiagramXmlError('Forbidden declaration in XML prolog');
      }
      const closeIdx = buf.indexOf('-->', state.pos + 4);
      if (closeIdx === -1) {
        if (eof) throw new DiagramXmlError('Unclosed XML comment');
        return { status: 'need-more' };
      }
      const body = buf.slice(state.pos + 4, closeIdx);
      if (body.includes('--') || body.endsWith('-')) {
        throw new DiagramXmlError('Invalid XML comment');
      }
      state.pos = closeIdx + 3;
      continue;
    }

    if (next === 63 /* '?' */) {
      const closeIdx = buf.indexOf('?>', state.pos + 2);
      if (closeIdx === -1) {
        if (eof) throw new DiagramXmlError('Unclosed processing instruction');
        return { status: 'need-more' };
      }
      validatePiContent(buf.slice(state.pos + 2, closeIdx));
      state.pos = closeIdx + 2;
      continue;
    }

    return parseRootOpenTag(buf, state.pos, eof);
  }

  if (eof) throw new DiagramXmlError('Missing diagram root element');
  return { status: 'need-more' };
}

function validateMiscOnly(text) {
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    while (pos < len && isXmlWs(text.charCodeAt(pos))) pos++;
    if (pos >= len) break;

    if (text.startsWith('<!--', pos)) {
      const closeIdx = text.indexOf('-->', pos + 4);
      if (closeIdx === -1) throw new DiagramXmlError('Unclosed trailing comment');
      const body = text.slice(pos + 4, closeIdx);
      if (body.includes('--') || body.endsWith('-')) {
        throw new DiagramXmlError('Invalid trailing comment');
      }
      pos = closeIdx + 3;
      continue;
    }
    if (text.startsWith('<?', pos)) {
      const closeIdx = text.indexOf('?>', pos + 2);
      if (closeIdx === -1) throw new DiagramXmlError('Unclosed trailing processing instruction');
      validatePiContent(text.slice(pos + 2, closeIdx));
      pos = closeIdx + 2;
      continue;
    }
    throw new DiagramXmlError('Unexpected trailing content after root element');
  }
}

function validateClosingAndEpilog(tail, root) {
  let end = tail.length;
  while (end > 0) {
    while (end > 0 && isXmlWs(tail.charCodeAt(end - 1))) end--;
    if (end >= 7 && tail.endsWith('-->', end)) {
      const start = tail.lastIndexOf('<!--', end - 3);
      if (start === -1) break;
      const body = tail.slice(start + 4, end - 3);
      if (body.includes('--') || body.endsWith('-')) {
        throw new DiagramXmlError('Invalid trailing XML comment');
      }
      end = start;
      continue;
    }
    if (end >= 5 && tail.endsWith('?>', end)) {
      const start = tail.lastIndexOf('<?', end - 2);
      if (start === -1) break;
      validatePiContent(tail.slice(start + 2, end - 2));
      end = start;
      continue;
    }
    break;
  }

  if (end === 0 || tail.charCodeAt(end - 1) !== 62 /* '>' */) {
    throw new DiagramXmlError('Missing closing root tag');
  }
  let p = end - 1;
  while (p > 0 && isXmlWs(tail.charCodeAt(p - 1))) p--;

  const closePrefix = '</' + root;
  if (p < closePrefix.length || !tail.startsWith(closePrefix, p - closePrefix.length)) {
    throw new DiagramXmlError('Mismatched or missing closing root tag');
  }
}

export class DiagramXmlStreamValidator {
  #decoder = new TextDecoder('utf-8', { fatal: true });
  #headerState = { pos: 0, checkedBom: false, checkedXmlDecl: false };
  #headBuf = '';
  #headerDone = false;
  #root = null;
  #selfClosing = false;
  #totalBytes = 0;
  #declOverlap = '';
  #tailParts = [];
  #tailLen = 0;

  push(chunk) {
    if (!chunk || chunk.byteLength === 0) return;
    this.#totalBytes += chunk.byteLength;
    let text;
    try {
      text = this.#decoder.decode(chunk, { stream: true });
    } catch {
      throw new DiagramXmlError('Invalid UTF-8 encoding');
    }
    if (text.length === 0) return;
    this.#processText(text);
  }

  finish() {
    let finalText;
    try {
      finalText = this.#decoder.decode();
    } catch {
      throw new DiagramXmlError('Truncated UTF-8 sequence');
    }
    if (finalText.length > 0) {
      this.#processText(finalText);
    }

    if (!this.#headerDone) {
      if (FORBIDDEN_CONTROL_RE.test(this.#headBuf)) {
        throw new DiagramXmlError('Forbidden control character');
      }
      const res = parseHeaderFrom(this.#headBuf, this.#headerState, true);
      if (res.status !== 'ok') {
        throw new DiagramXmlError('Incomplete XML header');
      }
      this.#completeHeader(res);
    }

    let tail = this.#tailParts.length === 1 ? this.#tailParts[0] : this.#tailParts.join('');
    if (tail.length > TAIL_SCAN_LIMIT) {
      tail = tail.slice(-TAIL_SCAN_LIMIT);
    }
    if (FORBIDDEN_CONTROL_RE.test(tail)) {
      throw new DiagramXmlError('Forbidden control character in epilog');
    }

    if (this.#selfClosing) {
      validateMiscOnly(tail);
    } else {
      validateClosingAndEpilog(tail, this.#root);
    }

    return { root: this.#root, selfClosing: this.#selfClosing };
  }

  #processText(text) {
    if (!this.#headerDone) {
      if (FORBIDDEN_CONTROL_RE.test(text)) {
        throw new DiagramXmlError('Forbidden control character');
      }
      this.#headBuf += text;
      if (this.#headBuf.length <= 256 || text.includes('>')) {
        const res = parseHeaderFrom(this.#headBuf, this.#headerState, false);
        if (res.status === 'ok') {
          this.#completeHeader(res);
          return;
        }
      }
      if (this.#headBuf.length > HEADER_SCAN_LIMIT) {
        throw new DiagramXmlError('XML header exceeds size limit');
      }
      return;
    }
    this.#pushBodyText(text);
  }

  #completeHeader(res) {
    this.#headerDone = true;
    this.#root = res.root;
    this.#selfClosing = res.selfClosing;
    const remainder = this.#headBuf.slice(res.openEnd);
    this.#headBuf = '';
    if (remainder.length > 0) {
      this.#pushBodyText(remainder);
    }
  }

  #pushBodyText(text) {
    if (this.#selfClosing) {
      if (FORBIDDEN_CONTROL_RE.test(text)) {
        throw new DiagramXmlError('Forbidden control character');
      }
      this.#tailParts.push(text);
      this.#tailLen += text.length;
      if (this.#tailLen > TAIL_SCAN_LIMIT) {
        throw new DiagramXmlError('Unexpected trailing content after self-closing root');
      }
      return;
    }

    if (text.indexOf('\x00') !== -1) {
      throw new DiagramXmlError('Forbidden NUL byte');
    }
    if (this.#totalBytes <= FULL_CONTROL_SCAN_LIMIT && FORBIDDEN_CONTROL_RE.test(text)) {
      throw new DiagramXmlError('Forbidden control character');
    }

    if (FORBIDDEN_DECL_RE.test(text)) {
      throw new DiagramXmlError('Forbidden XML declaration');
    }
    if (this.#declOverlap) {
      const boundary = this.#declOverlap + text.slice(0, 16);
      if (FORBIDDEN_DECL_RE.test(boundary)) {
        throw new DiagramXmlError('Forbidden XML declaration');
      }
    }
    if (text.length >= 16) {
      this.#declOverlap = text.slice(-16);
    } else {
      const combined = this.#declOverlap + text;
      this.#declOverlap = combined.length > 16 ? combined.slice(-16) : combined;
    }

    if (text.length >= TAIL_SCAN_LIMIT) {
      const kept = text.slice(-TAIL_SCAN_LIMIT);
      this.#tailParts = [kept];
      this.#tailLen = kept.length;
    } else {
      this.#tailParts.push(text);
      this.#tailLen += text.length;
      while (
        this.#tailParts.length > 1 &&
        this.#tailLen - this.#tailParts[0].length >= TAIL_SCAN_LIMIT
      ) {
        this.#tailLen -= this.#tailParts.shift().length;
      }
    }
  }
}

export function validateDiagramXmlBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const validator = new DiagramXmlStreamValidator();
  validator.push(bytes);
  return validator.finish();
}

export async function readDiagramStream(request, { maxSize = MAX_DIAGRAM_BYTES } = {}) {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxSize) {
      return { ok: false, status: 413, reason: 'too_large_header' };
    }
  }
  if (!request.body) {
    return { ok: false, status: 413, reason: 'empty' };
  }

  const reader = request.body.getReader();
  const validator = new DiagramXmlStreamValidator();
  const chunks = [];
  let size = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > maxSize) {
        await reader.cancel();
        return { ok: false, status: 413, reason: 'too_large' };
      }
      validator.push(value);
      chunks.push(value);
    }
    const { root } = validator.finish();
    let bytes;
    if (chunks.length === 1) {
      bytes = chunks[0];
    } else {
      bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    chunks.length = 0;
    return { ok: true, bytes, root };
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof DiagramXmlError) {
      return { ok: false, status: 400, reason: 'invalid_xml' };
    }
    throw error;
  }
}
