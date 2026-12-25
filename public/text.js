// Turns an AI's Markdown into page elements. It never uses innerHTML, so text
// from an AI or a file can't slip code into the page. Pictures are not loaded,
// because a picture address could be used to leak information.
export function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'color') n.style.setProperty('--c', v);
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n && typeof v !== 'string') n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return n;
}

const marks = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*|(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])|~~(\S(?:.*?\S)?)~~|\[([^\]\n]+)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"])/g;
function inline(text) {
  const out = [];
  let from = 0;
  for (const m of text.matchAll(marks)) {
    if (m.index > from) out.push(text.slice(from, m.index));
    from = m.index + m[0].length;
    if (m[2] !== undefined) out.push(el('code', {}, m[2].replace(/^ (.+) $/, '$1')));
    else if (m[3] !== undefined) out.push(el('strong', {}, inline(m[3])));
    else if (m[4] !== undefined) out.push(el('em', {}, inline(m[4])));
    else if (m[5] !== undefined) out.push(el('s', {}, inline(m[5])));
    else {
      const url = m[7] ?? m[8], label = m[6] ?? m[8];
      out.push(/^https?:\/\//i.test(url) ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: url }, label) : m[6] !== undefined ? el('code', { title: url }, label) : m[0]);
    }
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

const bullet = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replaceAll('\\|', '|'));

function list(lines, i, depth) {
  const first = bullet.exec(lines[i]), ordered = /\d/.test(first[2]);
  const node = el(ordered ? 'ol' : 'ul', ordered && parseInt(first[2]) !== 1 ? { start: String(parseInt(first[2])) } : {});
  let item;
  while (i < lines.length) {
    const m = bullet.exec(lines[i]);
    if (m && m[1].length > depth + 1 && item) { const [sub, next] = list(lines, i, m[1].length); item.append(sub); i = next; continue; }
    if (m && m[1].length < depth) break;
    if (m) {
      if (/\d/.test(m[2]) !== ordered) break;
      const task = /^\[([ xX])\]\s+(.*)$/.exec(m[3]);
      item = el('li', {}, task ? (task[1] === ' ' ? '☐ ' : '☑ ') : '', inline(task ? task[2] : m[3]));
      node.append(item);
      i++;
    } else if (lines[i].trim() && /^\s+/.test(lines[i]) && item && !/^\s*```/.test(lines[i])) { item.append(' ', ...inline(lines[i].trim())); i++; }
    else if (!lines[i].trim() && bullet.test(lines[i + 1] || '')) i++;
    else break;
  }
  return [node, i];
}

const words = 'and as async await break case catch class const continue def default delete do elif else elseif end enum except export extends finally fn for foreach from func function if impl import in interface let local match mut new nil not null none None or package param pass private public raise repeat return self static struct super switch then this throw true True try type typeof undefined until use using var void while with yield false False'.split(' ');
const dash = /^(lua|luau|sql|haskell|hs)$/, hash = /^(py|python|sh|bash|shell|yaml|yml|toml|ps1|powershell|ruby|rb|r|conf|ini)$/;
/** Light colouring that works for most languages. Unknown text simply stays plain. */
export function colour(text, lang = '') {
  if (text.length > 60_000 || /^(text|txt|plain|output)?$/.test(lang) && !lang) return [text];
  const note = dash.test(lang) ? '--\\[\\[[\\s\\S]*?\\]\\]|--.*' : hash.test(lang) ? '#.*' : '//.*|/\\*[\\s\\S]*?\\*/|<!--[\\s\\S]*?-->';
  const re = new RegExp(`(${note})|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(\\d[\\d._a-fA-Fx]*)\\b|\\b(${words.join('|')})\\b|([A-Za-z_]\\w*)(?=\\()`, 'g');
  const out = [];
  let from = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > from) out.push(text.slice(from, m.index));
    out.push(el('span', { class: m[1] ? 'c1' : m[2] ? 'c2' : m[3] ? 'c3' : m[4] ? 'c4' : 'c5' }, m[0]));
    from = m.index + m[0].length;
  }
  out.push(text.slice(from));
  return out;
}

export function codeBlock(text, lang) {
  const copy = el('button', { onclick: async () => { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; setTimeout(() => (copy.textContent = 'Copy'), 1500); } }, 'Copy');
  return el('div', { class: 'copy' }, el('pre', {}, el('code', {}, colour(text, lang))), copy);
}

export function markdown(source) {
  const lines = source.replace(/\r/g, '').split('\n'), out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const fence = /^\s*(```+|~~~+)\s*([\w+#-]*)/.exec(l);
    if (fence) {
      const from = ++i;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) i++;
      out.push(codeBlock(lines.slice(from, i++).join('\n'), fence[2].toLowerCase()));
      continue;
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(l);
    if (h) { out.push(el(`h${Math.min(4, h[1].length + 1)}`, {}, inline(h[2]))); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push(el('hr')); i++; continue; }
    if (bullet.test(l)) { const [n, next] = list(lines, i, bullet.exec(l)[1].length); out.push(n); i = next; continue; }
    if (/^\s*>/.test(l)) {
      const from = i;
      while (i < lines.length && /^\s*>/.test(lines[i])) i++;
      out.push(el('blockquote', {}, markdown(lines.slice(from, i).map((x) => x.replace(/^\s*> ?/, '')).join('\n'))));
      continue;
    }
    if (l.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '') && lines[i + 1].includes('-')) {
      const head = cells(l), rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(el('div', { class: 'wide' }, el('table', {}, el('thead', {}, el('tr', {}, head.map((c) => el('th', {}, inline(c))))), el('tbody', {}, rows.map((r) => el('tr', {}, head.map((_, k) => el('td', {}, inline(r[k] || '')))))))));
      continue;
    }
    const from = i++;
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>)/.test(lines[i]) && !bullet.test(lines[i])) i++;
    const p = el('p');
    lines.slice(from, i).forEach((x, k) => p.append(...(k ? [el('br')] : []), ...inline(x)));
    out.push(p);
  }
  return out;
}
