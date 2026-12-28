// Apple's XML property lists: what profiles, check-ins and commands are written in.

const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_m, e) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : NAMED[e]));
const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Reads a property list. Data becomes a Buffer and dates become Date. */
export function parsePlist(input) {
  if (Buffer.isBuffer(input) && input.subarray(0, 6).toString('latin1') === 'bplist') throw new Error('This is a binary property list. The simulator reads the XML form only.');
  const text = String(input).replace(/<!--[\s\S]*?-->/g, '');
  const start = text.search(/<plist[\s>]/);
  if (start < 0) throw new Error('This is not a property list: there is no <plist> in it.');
  const tags = /<(\/?)([a-z]+)[^>]*?(\/?)>/g;
  tags.lastIndex = text.indexOf('>', start) + 1;
  const next = () => {
    const m = tags.exec(text);
    if (!m) throw new Error('The property list ends too early.');
    return { close: m[1] === '/', tag: m[2], empty: m[3] === '/', from: m.index, to: tags.lastIndex };
  };
  const body = (t) => {
    if (t.empty) return '';
    const end = text.indexOf(`</${t.tag}>`, t.to);
    if (end < 0) throw new Error(`<${t.tag}> is never closed in the property list.`);
    tags.lastIndex = end + t.tag.length + 3;
    const raw = text.slice(t.to, end);
    const cdata = /^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/.exec(raw);
    return cdata ? cdata[1] : unescape(raw);
  };
  const value = (t) => {
    if (t.close) throw new Error(`Unexpected </${t.tag}> in the property list.`);
    if (t.tag === 'true' || t.tag === 'false') { if (!t.empty) body(t); return t.tag === 'true'; }
    if (t.tag === 'string') return body(t);
    if (t.tag === 'integer' || t.tag === 'real') return Number(body(t));
    if (t.tag === 'data') return Buffer.from(body(t).replace(/\s+/g, ''), 'base64');
    if (t.tag === 'date') return new Date(body(t));
    if (t.tag === 'array') {
      const out = [];
      if (t.empty) return out;
      for (let n = next(); !(n.close && n.tag === 'array'); n = next()) out.push(value(n));
      return out;
    }
    if (t.tag === 'dict') {
      const out = {};
      if (t.empty) return out;
      for (let n = next(); !(n.close && n.tag === 'dict'); n = next()) {
        if (n.tag !== 'key') throw new Error('A dictionary in the property list has a value without a key.');
        const key = body(n);
        out[key] = value(next());
      }
      return out;
    }
    throw new Error(`Unknown element <${t.tag}> in the property list.`);
  };
  return value(next());
}

function write(v) {
  if (v === undefined || v === null) return '';
  if (Buffer.isBuffer(v)) return `<data>${v.toString('base64')}</data>`;
  if (v instanceof Date) return `<date>${v.toISOString().slice(0, 19)}Z</date>`;
  if (Array.isArray(v)) return `<array>${v.map(write).join('')}</array>`;
  if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
  if (typeof v === 'number') return Number.isInteger(v) ? `<integer>${v}</integer>` : `<real>${v}</real>`;
  if (typeof v === 'object') return `<dict>${Object.entries(v).filter(([, x]) => x !== undefined && x !== null).map(([k, x]) => `<key>${escape(k)}</key>${write(x)}`).join('')}</dict>`;
  return `<string>${escape(v)}</string>`;
}

export const toPlist = (v) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${write(v)}</plist>\n`;
