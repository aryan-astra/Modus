// Build store packages with browser-managed updates. Run from the project root.
import './build-content.js';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const base = JSON.parse(read('manifest.json'));
const files = [
  'LICENSE', 'net-sniffer.js', 'content.js', 'styles.css',
  'popup.css', 'src/settings.js', 'src/export-tabs.js', ...Object.values(base.icons),
];

// The unpacked edition alone checks GitHub for newer builds.
const popup = read('popup.js')
  .replace(/^import .*from '\.\/src\/release-updates.js';\n/m, '')
  .replace(/function showReleaseUpdate[\s\S]*?(?=^init\(\)\.catch)/m, '')
  .replace(/^refreshPopupRelease\(\)\.catch.*$/m, '');
const html = read('popup.html').replace(/    <aside class="release-notice"[\s\S]*?id="release-announcement".*\n/, '');
if (popup.includes('elease') || html.includes('release-notice') || !popup.includes('init().catch')) {
  throw new Error('Review popup changes before packaging');
}

for (const target of ['firefox', 'edge']) {
  const dest = join('modus-v' + base.version + '-stores', target);
  if (existsSync(dest)) throw new Error('Use a clean output directory for ' + target);
  const manifest = structuredClone(base);
  manifest.name = 'Modus for ChatGPT';
  manifest.description = 'See which model replied, organize ChatGPT conversations, and export chats as PDF, Markdown, text or JSON.';
  manifest.permissions = ['storage'];
  if (target === 'firefox') {
    delete manifest.minimum_chrome_version;
    manifest.background = { scripts: ['background.js'], type: 'module' };
    manifest.browser_specific_settings = {
      gecko: {
        id: 'modus@aryan-astra.github.io',
        strict_min_version: '140.0',
        data_collection_permissions: { required: ['none'] },
      },
    };
  }
  function write(file, data) {
    const output = join(dest, file);
    mkdirSync(dirname(output), { recursive: true });
    // Firefox exposes promise-based WebExtension APIs on browser.
    if (target === 'firefox' && file.endsWith('.js')) {
      data = data.replace(/\bchrome\.(runtime|tabs|storage)\b/g, 'browser.$1');
    }
    writeFileSync(output, data);
  }
  write('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  write('background.js', "import { exportFromTab } from './src/export-tabs.js';\nchrome.runtime.onConnect.addListener(exportFromTab);\n");
  write('popup.js', popup);
  write('popup.html', html);
  for (const file of files) write(file, file.endsWith('.png') ? readFileSync(file) : read(file));
  console.log('Built ' + dest);
}
