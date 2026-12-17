#!/usr/bin/env node
// api/openapi.json から desktop/src/api-types.ts を生成する（openapi-typescript）。
// 先頭に GENERATED バナーを付与し、--check で再生成結果とコミット済みファイルの一致を検証する。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INPUT = path.join(ROOT, 'api', 'openapi.json')
const DEFAULT_OUTPUT = path.join(ROOT, 'desktop', 'src', 'api-types.ts')
export const BANNER = '// GENERATED from api/openapi.json by `npm run gen:api` (openapi-typescript) — do not edit\n'

function parseArgs(argv) {
  const out = { check: false, output: DEFAULT_OUTPUT }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--check') out.check = true
    else if (a === '--output' || a === '-o') {
      const v = argv[++i]
      if (!v) throw new Error(`${a} requires a path`)
      out.output = path.resolve(v)
    } else throw new Error(`unknown argument: ${a}`)
  }
  return out
}

function findCli() {
  const cli = path.join(ROOT, 'node_modules', 'openapi-typescript', 'bin', 'cli.js')
  if (!existsSync(cli)) {
    throw new Error('openapi-typescript is not installed. Run `npm ci` first.')
  }
  return cli
}

function generateTo(target) {
  const cli = findCli()
  mkdirSync(path.dirname(target), { recursive: true })
  execFileSync(process.execPath, [cli, INPUT, '-o', target], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const body = readFileSync(target, 'utf8')
  const withBanner = body.startsWith(BANNER) ? body : BANNER + body
  writeFileSync(target, withBanner, 'utf8')
  return withBanner
}

function main() {
  if (!existsSync(INPUT)) throw new Error(`missing OpenAPI schema: ${INPUT} (run scripts/export_openapi.py first)`)
  const args = parseArgs(process.argv.slice(2))
  if (args.check) {
    const dir = mkdtempSync(path.join(tmpdir(), 'cutline-api-types-'))
    try {
      const tmpOut = path.join(dir, 'api-types.ts')
      const generated = generateTo(tmpOut)
      const expected = existsSync(args.output) ? readFileSync(args.output, 'utf8') : ''
      if (generated !== expected) {
        console.error('api-types.ts is stale: run `npm run gen:api` and commit desktop/src/api-types.ts')
        process.exitCode = 1
        return
      }
      console.log('api-types.ts is fresh (matches api/openapi.json)')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    return
  }
  generateTo(args.output)
  console.log(`generated ${path.relative(ROOT, args.output)} from api/openapi.json`)
}

main()
