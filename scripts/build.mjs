#!/usr/bin/env node
/**
 * Build desktop/src/plugin.ts -> desktop/plugin.js (single ESM bundle).
 *
 * - runtime imports are external (only @hermes/plugin-sdk / react / react/jsx-runtime)
 * - no minification; tree-shaking keeps exported __internals / default used by probes/tests
 * - the generated file is committed and loaded directly by Hermes Desktop
 */
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = path.join(ROOT, 'desktop', 'src', 'plugin.ts')
const DEFAULT_OUT = path.join(ROOT, 'desktop', 'plugin.js')

function parseOut() {
  const i = process.argv.indexOf('--out')
  if (i >= 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1])
  if (process.env.CUTLINE_PLUGIN_OUT) return path.resolve(process.env.CUTLINE_PLUGIN_OUT)
  return DEFAULT_OUT
}

const outfile = parseOut()
const t0 = performance.now()
fs.mkdirSync(path.dirname(outfile), { recursive: true })
await build({
  absWorkingDir: ROOT,
  entryPoints: [ENTRY],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  external: ['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'],
  jsx: 'automatic',
  jsxImportSource: 'react',
  minify: false,
  charset: 'utf8',
  treeShaking: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  banner: { js: '// GENERATED from desktop/src/plugin.ts — do not edit' },
})
const elapsed = performance.now() - t0
if (outfile === DEFAULT_OUT) {
  const size = fs.statSync(outfile).size
  console.log(`built ${path.relative(ROOT, outfile)} (${size} bytes) in ${elapsed.toFixed(0)}ms`)
} else {
  console.log(`built ${outfile} (${fs.statSync(outfile).size} bytes) in ${elapsed.toFixed(0)}ms`)
}
