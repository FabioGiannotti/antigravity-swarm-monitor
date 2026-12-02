'use strict';
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const watch = process.argv.includes('--watch');
const minify = process.argv.includes('--minify');
const outDir = path.join(__dirname, 'out');
fs.mkdirSync(outDir, { recursive: true });

const options = {
  entryPoints: [path.join(__dirname, 'src', 'extension.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: path.join(outDir, 'extension.js'),
  external: ['vscode', 'node:sqlite'],
  logLevel: 'info',
  minify: minify,
  sourcemap: false,
};

const webview = {
  entryPoints: [
    path.join(__dirname, 'src', 'webview', 'main.ts'),
    path.join(__dirname, 'src', 'webview', 'styles.css'),
  ],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2020',
  outdir: path.join(outDir, 'webview'),
  logLevel: 'info',
  minify: minify,
  sourcemap: false,
};

(async () => {
  if (watch) {
    const ctx1 = await esbuild.context(options);
    const ctx2 = await esbuild.context(webview);
    await ctx1.watch();
    await ctx2.watch();
    console.log('[watch] in ascolto di modifiche...');
  } else {
    await esbuild.build(options);
    await esbuild.build(webview);
    console.log('[build] completata');
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
