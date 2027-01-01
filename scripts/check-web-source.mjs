import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const index = args.indexOf('--root')
const root = index >= 0 ? path.resolve(args[index + 1]) : path.resolve(import.meta.dirname, '../web')
const entries = ['src', 'index.html', 'vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json']
const errors = []
let files = 0
function inspect(absolute, relative) {
  if (!existsSync(absolute)) { errors.push(`Missing source input ${relative}`); return }
  if (statSync(absolute).isDirectory()) {
    for (const name of readdirSync(absolute).sort()) inspect(path.join(absolute, name), `${relative}/${name}`)
    return
  }
  files++
  if (/\.(?:ts|js|mjs|vue|css|html|json)$/.test(relative) && readFileSync(absolute).includes(Buffer.from('\r\n'))) {
    errors.push(`CRLF source ${relative}. Save it as LF as required by web/** in .gitattributes before building.`)
  }
}
for (const entry of entries) inspect(path.join(root, entry), entry)
if (errors.length) {
  for (const error of errors) console.error(`FAIL ${error}`)
  process.exitCode = 1
} else console.log(`PASS ${files} frontend source inputs have reproducible LF text bytes`)
