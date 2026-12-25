import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import JSZip from 'jszip';

const common = { bundle: true, platform: 'browser', format: 'iife', target: 'chrome110' };
await Promise.all([
  build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/index.js', globalName: 'edaEsbuildExportName' }),
  build({ ...common, entryPoints: ['src/panel.ts'], outfile: 'dist/panel.js' }),
]);
const manifest = JSON.parse(await readFile('extension.json', 'utf8'));
const zip = new JSZip();
for (const file of [
  'extension.json', 'dist/index.js', 'README.md', 'CHANGELOG.md', 'TESTING.md',
  'images/logo.png', 'images/scale-preview.png', 'images/scale-result.png',
]) {
  zip.file(file, await readFile(file), { createFolders: false });
}
const html = await readFile('iframe/panel.html', 'utf8');
const css = await readFile('iframe/panel.css', 'utf8');
const js = await readFile('dist/panel.js', 'utf8');
// EasyEDA loads packaged iframe HTML in an isolated document without a relative asset base.
zip.file('iframe/panel.html', html.replace('<!-- PANEL_STYLE -->', () => `<style>${css}</style>`)
  .replace('<!-- PANEL_SCRIPT -->', () => `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>`), { createFolders: false });
await mkdir('release', { recursive: true });
const path = `release/${manifest.name}_v${manifest.version}.eext`;
await writeFile(path, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', streamFiles: true }));
console.log(path);
