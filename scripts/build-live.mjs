import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['tests/live.eda.ts'], bundle: true, format: 'iife',
  platform: 'browser', globalName: 'pcbSmartScaleTest', write: false,
});
await mkdir('dist', { recursive: true });
await writeFile('dist/live.eda.js', outputFiles[0].text + '\nreturn await pcbSmartScaleTest.run();\n');
