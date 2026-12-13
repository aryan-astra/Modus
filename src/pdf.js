const pdfStyles = `
:root {
  color-scheme: light;
  --ink: #202124; --muted: #54565a; --accent: #252629;
  --rule: #cdced0; --shade: #f3f4f5; --paper: #fff;
  --sans: "Segoe UI", Arial, sans-serif;
  --serif: Cambria, Georgia, serif;
  --mono: Consolas, "Liberation Mono", monospace;
  --body: 11pt; --leading: 1.45; --gap: 10pt; --column: 66pt;
  --title: 23pt; --pad: 15mm;
}
@page { size: A4; margin: 15mm }
* { box-sizing: border-box }
html { background: var(--paper); color: var(--ink); print-color-adjust: exact; -webkit-print-color-adjust: exact }
body { margin: 0; font: var(--body)/var(--leading) var(--sans); overflow-wrap: anywhere }
article + article { break-before: page }
.preview article { height:267mm; overflow:clip }
header { break-inside: avoid; break-after: avoid }
.brand { display: flex; align-items: center; gap: 7pt; border-bottom: 1.5pt solid var(--accent); padding-bottom: 9pt;
  color: var(--accent); font: 650 11pt var(--sans); letter-spacing: -.25pt }
.brand svg { width: 17pt; height: 17pt }
h1 { font: 650 var(--title)/1.14 var(--sans); letter-spacing: -.7pt; margin: 15pt 0 6pt; text-wrap: balance }
.meta { display: flex; flex-wrap: wrap; gap: 3pt 12pt; color: var(--muted); font: 9pt/1.5 var(--sans); margin-bottom: 14pt }
.turn { position: relative; border-top: .6pt solid var(--rule); padding: var(--gap) 0 var(--gap) var(--column) }
.by { position: absolute; left: 0; top: var(--gap); font: 600 9pt/1.6 var(--sans); color: var(--accent); break-after: avoid }
.ask .copy { font-weight: 600 }
.copy { white-space: pre-wrap; orphans: 2; widows: 2 }
.copy h2,.copy h3 { font: 650 1.22em/1.3 var(--sans); margin: 1em 0 .4em; break-after: avoid }
.copy h3 { font-size: 1.08em }
code { font: .91em/1.5 var(--mono); background: var(--shade); padding: .05em .25em; border-radius: 3px }
pre { padding: 9pt 11pt; margin: .7em 0; background: var(--shade); white-space: pre-wrap;
  font: 9.5pt/1.5 var(--mono); border-left: 1.6pt solid var(--accent); overflow-wrap: anywhere; tab-size: 4 }
pre code { padding: 0; font: inherit; background: transparent }
blockquote { margin: .5em 0; border-left: 2pt solid var(--rule); padding-left: 10pt; color: var(--muted) }
table { width: 100%; border-collapse: collapse; font: 10pt/1.4 var(--sans); margin: .8em 0; white-space: normal }
th,td { text-align: start; padding: 5pt; border-bottom: .6pt solid var(--rule); vertical-align: top }
th { background: var(--shade); color: var(--accent) }
tr { break-inside: avoid }
.copy > :first-child { margin-top: 0 }
.copy > :last-child { margin-bottom: 0 }
.folio { --ink:#27231e; --accent:#8a4029; --muted:#685e53; --rule:#ded8cd; --shade:#f5f1eb; --paper:#fffefa;
  --body:12pt; --leading:1.56; --gap:12pt; --column:0pt; --title:28pt }
.folio body { font-family:var(--serif) }
.folio .brand { border-bottom: .8pt solid var(--rule) }
.folio h1 { font: 500 var(--title)/1.14 var(--serif); letter-spacing:-.45pt; margin-top:20pt }
.folio .turn { border:0; padding:var(--gap) 0 }
.folio .by { position:static; margin-bottom:5pt; font:600 8pt var(--sans); text-transform:uppercase; letter-spacing:1.25pt }
.folio .ask { border-top:.6pt solid var(--rule); padding-bottom:6pt }
.folio .ask .copy { font:600 11.5pt/1.5 var(--sans) }
.folio .copy h2,.folio .copy h3 { font-family:var(--serif) }
.blueprint { --ink:#15243b; --accent:#184fb3; --rule:#becfe8; --shade:#eff4fc; --gap:14pt; --column:80pt;
  --title:26pt; --body:11.5pt; --leading:1.5 }
.blueprint h1 { color:var(--accent) }
.blueprint .meta,.blueprint .by { font-family:var(--mono) }
.blueprint .by b { display:block; font:16pt/1.15 var(--mono); margin-bottom:4pt }
.blueprint td,.blueprint th { border:.6pt solid var(--rule) }
.mono { --ink:#191919; --accent:#212121; --muted:#525252; --rule:#c8c8c8; --shade:#f1f1f1; --paper:white }
@media screen {
  html { background:#e7e7e7 }
  html.preview { overflow:hidden; background:var(--paper) }
  .preview body { height:297mm; overflow:clip }
  body { width:210mm; min-height:297mm; padding:var(--pad); margin:0 auto; background:var(--paper) }
  article + article { margin-top:2em }
}
`;

const pdfMark = '<svg aria-hidden="true" viewBox="0 0 128 128"><rect x="7" y="7" width="114" height="114" rx="17" fill="#151515"/><path fill="#fff" d="M26 26h31v22H46v32h11v22H26zM102 26H71v22h11v32H71v22h31zM58 49h12v30H58z"/></svg>';
const pdfEscape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function pdfInline(text) {
  return pdfEscape(text).replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g,
    (_, code, bold, italic) => code ? '<code>'+code+'</code>' : bold ? '<strong>'+bold+'</strong>' : '<em>'+italic+'</em>');
}

// Render only the small Markdown subset produced by Modus. Never insert
// page markup, execute scripts or load linked resources into the print view.
function pdfBody(message, preview) {
  const raw = String(message.markdown || message.text || '');
  const text = preview ? raw.slice(0, 12000) : raw;
  if (message.role === 'user') return pdfEscape(text);
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let prose = [];
  function flush() {
    if (prose.length) blocks.push(pdfInline(prose.join('\n')).trim());
    prose = [];
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^(`{3,})[\w+.-]*\s*$/);
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (fence) {
      flush();
      const code = [];
      while (++i < lines.length && lines[i].trim() !== fence[1]) code.push(lines[i]);
      blocks.push('<pre class="cb"><code>'+pdfEscape(code.join('\n'))+'</code></pre>');
    } else if (heading) {
      flush();
      const tag = heading[1].length > 2 ? 'h3' : 'h2';
      blocks.push('<'+tag+'>'+pdfInline(heading[2])+'</'+tag+'>');
    } else if (line.startsWith('|') && /^\|(?:\s*:?-+:?\s*\|)+$/.test(lines[i+1])) {
      flush();
      const row = (value, tag) => '<tr>'+value.slice(1,-1).split(/(?<!\\)\|/).map(cell =>
        '<'+tag+'>'+pdfInline(cell.trim().replaceAll('\\|','|'))+'</'+tag+'>').join('')+'</tr>';
      let table = '<table><thead>'+row(line,'th')+'</thead><tbody>';
      i++;
      while (/^\|.*\|$/.test(lines[i+1])) table += row(lines[++i],'td');
      blocks.push(table+'</tbody></table>');
    } else if (line.startsWith('> ')) {
      flush();
      blocks.push('<blockquote>'+pdfInline(line.slice(2))+'</blockquote>');
    } else prose.push(line);
  }
  flush();
  return blocks.join('');
}

export function renderPdf(conversations, { layout = 'digest', mono = false, preview = false } = {}) {
  const style = ['folio','blueprint'].includes(layout) ? layout : 'digest';
  const date = new Intl.DateTimeFormat(undefined, { dateStyle:'medium' }).format(new Date());
  const title = conversations.length === 1 ? pdfEscape(conversations[0].title || 'Chat') : 'Modus export';
  const pages = (preview ? conversations.slice(0,1) : conversations).map(chat => {
    const messages = chat.messages || [];
    const rows = (preview ? messages.slice(0,16) : messages).map((message, index) => {
      const ask = message.role === 'user';
      const number = style === 'blueprint' ? '<b>'+String(index+1).padStart(2,'0')+'</b>' : '';
      return '<section class="turn '+(ask?'ask':'reply')+'"><div class="by">'+number+(ask?'You':'ChatGPT')+
        '</div><div class="copy" dir="auto">'+pdfBody(message, preview)+'</div></section>';
    }).join('');
    const saved = chat.source && chat.source !== 'DOM' ? '<span>'+pdfEscape(chat.source)+'</span>' : '';
    return '<article><header><div class="brand">'+pdfMark+'Modus</div><h1 class="ctitle" dir="auto">'+
      pdfEscape(chat.title || 'Untitled')+'</h1><div class="meta"><span>'+pdfEscape(date)+'</span><span>'+
      (preview && chat.provisional ? 'Counting messages...' : messages.length+(messages.length === 1 ? ' message' : ' messages'))+'</span><span>Model: '+
      pdfEscape(chat.model || 'Not reported')+'</span>'+saved+'</div></header>'+rows+'</article>';
  }).join('');
  return '<!doctype html><html class="'+style+(mono?' mono':'')+(preview?' preview':'')+'"><head><meta charset="utf-8"><title>'+
    title+'</title><style>'+pdfStyles+'</style></head><body>'+pages+'</body></html>';
}
