#!/usr/bin/env node
// Pre-release guard: scan the tracked tree and the working tree for anything
// that must never ship — real credential values, private keys, credential or
// data files, and machine-specific absolute paths.
//
// Files it reads are the ones git would ship: `git ls-files` plus untracked files
// that are not ignored. Placeholder values in .env.example (blank after `=`) and
// obviously fake fixture values are allowed by construction.
//
// Exits 1 and prints findings when something looks wrong; exits 0 when clean.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'

const ALLOWLIST_FILES = new Set([
  '.env.example', // names only, every value blank
  'package-lock.json', // integrity hashes, not credentials
])

// Value shapes that are real credentials regardless of context.
const VALUE_PATTERNS = [
  { name: 'openai-style key', re: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { name: 'github token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'aws access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  // Only a real PEM block: header, base64 body, matching footer. A test that
  // asserts on the header string (or embeds a FAKE placeholder) does not match.
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]{20,}?-----END (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
]

// `NAME=value` assignments with a non-trivial value, for credential-ish names.
const ENV_ASSIGNMENT = /^\s*(?:export\s+)?([A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|CREDENTIAL)[A-Z0-9_]*)\s*=\s*(.+)$/

// Files that must never be tracked.
const FORBIDDEN_FILES = [
  /(^|\/)\.env$/,
  /(^|\/)\.env\.[^.]+$/,
  // Credential *data* files, not the source modules that manage credentials.
  /(^|\/)credentials(?:\.enc)?\.json$/,
  /(^|\/)credentials\.key$/,
  /(^|\/)mcp-requests\.jsonl$/,
  /(^|\/)openbroker\.config\.json$/,
  /(^|\/)ledger\.json(\.bak)?$/,
  /(^|\/)sources\.json$/,
  /(^|\/)trading-audit\.jsonl$/,
  /(^|\/)service\.token$/,
]

// Absolute paths that leak a developer machine into the repo.
const ABSOLUTE_PATH = /(?:[A-Za-z]:\\Users\\|\/Users\/[a-z0-9._-]+\/|\/home\/[a-z0-9._-]+\/)/i

const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

function insideGitWorkTree() {
  try { git(['rev-parse', '--is-inside-work-tree']); return true } catch { return false }
}

/**
 * Files to scan. Inside a git checkout that means "what git would ship".
 * Outside one (a release archive extracted somewhere) it walks the tree instead,
 * skipping the same things .gitignore would.
 */
function listedFiles() {
  if (insideGitWorkTree()) {
    const tracked = git(['ls-files']).split('\n').filter(Boolean)
    const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
    return [...new Set([...tracked, ...untracked])].filter((file) => {
      try { return statSync(file).isFile() } catch { return false }
    })
  }
  const skip = /^(node_modules|\.git)(\/|$)/
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = dir === '.' ? entry.name : `${dir}/${entry.name}`
      if (skip.test(file)) continue
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile()) out.push(file)
    }
  }
  walk('.')
  return out
}

const findings = []

for (const file of listedFiles()) {
  if (FORBIDDEN_FILES.some((re) => re.test(file)) && !file.endsWith('.example')) {
    findings.push(`${file}: 凭据或数据文件不应进入仓库`)
    continue
  }
  if (/^(node_modules|vendor)\//.test(file)) continue
  if (ALLOWLIST_FILES.has(file)) continue
  // Binary-ish files are skipped by extension rather than sniffing content.
  if (/\.(png|jpe?g|gif|webp|ico|woff2?|zip|pdf)$/i.test(file)) continue

  let text
  try { text = readFileSync(file, 'utf8') } catch { continue }
  const lines = text.split('\n')

  for (const [index, line] of lines.entries()) {
    for (const { name, re } of VALUE_PATTERNS) {
      if (re.test(line)) findings.push(`${file}:${index + 1}: 疑似真实凭据（${name}）`)
    }
    const assignment = ENV_ASSIGNMENT.exec(line)
    if (assignment) {
      const value = assignment[2].trim().replace(/^['"]|['"]$/g, '')
      // Empty, placeholder-only, or an obvious fake value is fine.
      const looksPlaceholder = value === ''
        || /^(<.*>|\$\{.*\}|\.\.\.|x+|\*+|-+|\u2026+)$/i.test(value)
        || /^\.\.\..*#/.test(value)
        || /^(your|my|test|fake|dummy|example|changeme|placeholder|not-an?|should-be)/i.test(value)
      if (!looksPlaceholder && value.length >= 8 && !/^['"]?\$/.test(value)) {
        findings.push(`${file}:${index + 1}: ${assignment[1]} 被赋了非占位值`)
      }
    }
    if (ABSOLUTE_PATH.test(line) && !/\busers?\b.*(example|path|your)/i.test(line)) {
      findings.push(`${file}:${index + 1}: 出现开发者本机绝对路径`)
    }
  }
}

if (findings.length) {
  process.stderr.write('secret scan: 发现问题\n')
  for (const finding of findings) process.stderr.write('  ' + finding + '\n')
  process.exit(1)
}

process.stdout.write('secret scan: 干净（没有凭据值、凭据文件或本机绝对路径）\n')
