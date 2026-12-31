// A small XML reader for SOAP, SyncML and provisioning documents: elements by their local
// name, attributes and text. No DTDs, so no entities but the five of XML and numeric ones.
const ENTITY = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, e) => {
  if (e[0] !== '#') return ENTITY[e] ?? whole;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n <= 0x10ffff ? String.fromCodePoint(n) : whole;
});
export const escapeXml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;

class Node {
  constructor(name) { this.name = name; this.attrs = {}; this.kids = []; this.own = ''; }
  /** Direct children with this local name. */
  all(name) { return this.kids.filter((k) => k.name === name); }
  /** The first element at a path of local names: get('SyncHdr', 'MsgID'). */
  get(...path) { return path.reduce((node, name) => node?.kids.find((k) => k.name === name), this); }
  /** The trimmed text at a path, or ''. */
  text(...path) { return (this.get(...path)?.own || '').trim(); }
  /** Every element below this one with this local name. */
  find(name) { return this.kids.flatMap((k) => [...(k.name === name ? [k] : []), ...k.find(name)]); }
}

export function parseXml(xml) {
  const root = new Node('');
  const open = [root];
  let read = 0;
  for (const m of String(xml).replace(/^\ufeff/, '').matchAll(TOKEN)) {
    if (m.index !== read) throw new Error('The XML is not well formed.');
    read = m.index + m[0].length;
    const [whole, cdata, close, name, attrs, self, text] = m;
    const top = open[open.length - 1];
    if (cdata !== undefined) top.own += cdata;
    else if (text !== undefined) top.own += decode(text);
    else if (!name || whole.startsWith('<!') || whole.startsWith('<?')) continue;
    else if (close) {
      if (open.length < 2 || top.full !== name) throw new Error(`The XML closes </${name}> where it should not.`);
      open.pop();
    } else {
      const node = new Node(name.split(':').pop());
      node.full = name;
      for (const [, k, a, b] of attrs.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[k.split(':').pop()] = decode(a ?? b);
      top.kids.push(node);
      if (!self) open.push(node);
    }
  }
  if (open.length !== 1 || read !== String(xml).replace(/^\ufeff/, '').length || !root.kids.length) throw new Error('The XML ends too early.');
  return root;
}
