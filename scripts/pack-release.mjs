#!/usr/bin/env node
// Build the release archive from the git tree, so the zip and the pushed commit
// are byte-identical by construction.
//
// Included: exactly the blobs `git ls-tree -r` reports for the commit being
// packed. Blobs are read with `git cat-file`, NOT from the working tree: this
// checkout has core.autocrlf=true, so reading files off disk would ship CRLF
// while the pushed repo stores LF. Same names, same bytes — or the archive is
// not the release.
//
// Excluded: anything git does not track (node_modules, data dirs, .env, plugin
// directories, request logs) — none of those appear in git ls-tree.
// The archive is laid out flat at the root, matching the published repo layout.
//
// Usage: node scripts/pack-release.mjs [output.zip] [commit]
import { execFileSync } from 'node:child_process'
import { createWriteStream, existsSync, statSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'

const output = process.argv[2] || 'open-broker.zip'
const commit = process.argv[3] || 'HEAD'

const git = (args, options = {}) => execFileSync('git', args, { encoding: 'buffer', ...options })
const gitText = (args) => git(args).toString('utf8')

// Anything matching these must never be inside the archive.
// `.env.example` is exempt on purpose: it ships blank variable names only.
const FORBIDDEN = [
  /(^|\/)node_modules\//,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$)[^/]+$/,
  /(^|\/)credentials(?:\.enc)?\.json$/,
  /(^|\/)credentials\.key$/,
  /(^|\/)mcp-requests\.jsonl$/,
  /(^|\/)trading-audit\.jsonl$/,
  /(^|\/)openbroker\.config\.json$/,
  /(^|\/)ledger\.json(\.bak)?$/,
  /(^|\/)sources\.json$/,
  /(^|\/)service\.token$/,
  // A user's local plugin directory. `plugins/index.json` is the repo's own
  // community index, which does ship inside the archive.
  /(^|\/)plugins\/(?!index\.json$)/,
]

// -z keeps names verbatim (no quoting of non-ASCII paths).
// --full-tree so the listing does not depend on the current directory.
const entries = git(['ls-tree', '-r', '-z', '--full-tree', commit])
  .toString('utf8')
  .split('\0')
  .filter(Boolean)
  .map((record) => {
    // "<mode> SP <type> SP <object> TAB <path>"
    const tab = record.indexOf('\t')
    const [mode, type, object] = record.slice(0, tab).split(' ')
    return { mode, type, object, path: record.slice(tab + 1) }
  })
  .filter((entry) => entry.type === 'blob') // submodules (commit) have no content to pack

const files = entries.map((entry) => entry.path)

const forbidden = files.filter((file) => FORBIDDEN.some((re) => re.test(file)))
if (forbidden.length) {
  process.stderr.write('pack-release: 拒绝打包以下文件\n')
  for (const file of forbidden) process.stderr.write('  ' + file + '\n')
  process.exit(1)
}

// ── minimal ZIP writer (store + deflate, no external dependency) ──

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xFFFFFFFF
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

// Fixed DOS timestamp keeps the archive byte-stable across rebuilds.
const DOS_TIME = 0
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1

const localParts = []
const centralParts = []
let offset = 0
let compressedTotal = 0
let rawTotal = 0

for (const entry of entries) {
  const file = entry.path
  // Blob bytes exactly as stored in the commit. Never the working-tree copy.
  const raw = git(['cat-file', 'blob', entry.object])
  const deflated = deflateRawSync(raw, { level: 9 })
  // Store when compression does not help (already-compressed content).
  const useDeflate = deflated.length < raw.length
  const body = useDeflate ? deflated : raw
  const method = useDeflate ? 8 : 0
  const nameBuffer = Buffer.from(file, 'utf8')
  const crc = crc32(raw)

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4) // version needed
  local.writeUInt16LE(0x0800, 6) // UTF-8 names
  local.writeUInt16LE(method, 8)
  local.writeUInt16LE(DOS_TIME, 10)
  local.writeUInt16LE(DOS_DATE, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(body.length, 18)
  local.writeUInt32LE(raw.length, 22)
  local.writeUInt16LE(nameBuffer.length, 26)
  local.writeUInt16LE(0, 28)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4) // version made by
  central.writeUInt16LE(20, 6) // version needed
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt16LE(method, 10)
  central.writeUInt16LE(DOS_TIME, 12)
  central.writeUInt16LE(DOS_DATE, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(body.length, 20)
  central.writeUInt32LE(raw.length, 24)
  central.writeUInt16LE(nameBuffer.length, 28)
  central.writeUInt16LE(0, 30) // extra
  central.writeUInt16LE(0, 32) // comment
  central.writeUInt16LE(0, 34) // disk
  central.writeUInt16LE(0, 36) // internal attrs
  // External attrs: unix mode in the high 16 bits, taken from git so the
  // executable bit survives. `<<` overflows to signed here; coerce to unsigned.
  const unixMode = entry.mode === '100755' ? 0o100755 : 0o100644
  central.writeUInt32LE(((unixMode << 16) >>> 0), 38)
  central.writeUInt32LE(offset, 42)

  localParts.push(local, nameBuffer, body)
  centralParts.push(central, nameBuffer)
  offset += local.length + nameBuffer.length + body.length
  compressedTotal += body.length
  rawTotal += raw.length
}

const centralDirectory = Buffer.concat(centralParts)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0)
end.writeUInt16LE(0, 4)
end.writeUInt16LE(0, 6)
end.writeUInt16LE(files.length, 8)
end.writeUInt16LE(files.length, 10)
end.writeUInt32LE(centralDirectory.length, 12)
end.writeUInt32LE(offset, 16)
end.writeUInt16LE(0, 20)

if (existsSync(output)) unlinkSync(output)
const stream = createWriteStream(output)
const done = new Promise((resolve, reject) => {
  stream.on('error', reject)
  stream.on('finish', resolve)
})
for (const part of localParts) stream.write(part)
stream.write(centralDirectory)
stream.end(end)
await done

const digest = createHash('sha256')
for (const entry of entries) digest.update(git(['cat-file', 'blob', entry.object]))
const size = statSync(output).size

const packedCommit = gitText(['rev-parse', '--short', commit]).trim()
process.stdout.write(`pack-release: ${output}  (from ${packedCommit}, blobs not working tree)\n`)
process.stdout.write(`  files:      ${files.length}\n`)
process.stdout.write(`  raw:        ${(rawTotal / 1024).toFixed(1)} KiB\n`)
process.stdout.write(`  archive:    ${(compressedTotal / 1024).toFixed(1)} KiB payload, ${(size / 1024).toFixed(1)} KiB on disk\n`)
process.stdout.write(`  tree hash:  ${digest.digest('hex').slice(0, 16)}\n`)
