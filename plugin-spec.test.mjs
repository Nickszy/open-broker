// Plugin spec grammar: every accepted form, the pinned/tracking distinction,
// and the rejections. No filesystem, no network — this is pure parsing.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parsePluginSpec, tryParsePluginSpec, isInstallableSpec, describeSpec, isLocalPath, PluginSpecError,
} from './plugin-spec.mjs'

test('spec：裸包名与 scope 包名 = 安装时钉版本', () => {
  const plain = parsePluginSpec('open-broker-broker-foo')
  assert.equal(plain.kind, 'npm')
  assert.equal(plain.name, 'open-broker-broker-foo')
  assert.equal(plain.selector, null)
  assert.equal(plain.pinned, false, '还没解析，解析后才钉')
  assert.equal(plain.tracking, false)
  assert.equal(plain.display, 'open-broker-broker-foo')
  // (安装器会把解析出的版本写进 resolved 并钉住)

  const scoped = parsePluginSpec('@acme/open-broker-bank')
  assert.equal(scoped.name, '@acme/open-broker-bank')
  const scopedTag = parsePluginSpec('@acme/open-broker-bank@next')
  assert.equal(scopedTag.name, '@acme/open-broker-bank')
  assert.deepEqual(scopedTag.selector, { type: 'tag', value: 'next' })
})

test('spec：精确版本钉死，dist-tag 跟随', () => {
  const exact = parsePluginSpec('acme-bank@1.2.3')
  assert.deepEqual(exact.selector, { type: 'version', value: '1.2.3' })
  assert.equal(exact.pinned, true)
  assert.equal(exact.tracking, false)

  const next = parsePluginSpec('acme-bank@next')
  assert.deepEqual(next.selector, { type: 'tag', value: 'next' })
  assert.equal(next.pinned, false)
  assert.equal(next.tracking, true, 'tag 才跟着 tag 走，且只在显式更新时重解析')

  const latest = parsePluginSpec('acme-bank@latest')
  assert.equal(latest.tag, 'latest')
  assert.equal(latest.tracking, true)
})

test('spec：github 只是 https 的语法糖，带 #ref 跟随、不带钉 commit', () => {
  const pinned = parsePluginSpec('github:acme/open-broker-bank')
  assert.equal(pinned.kind, 'git')
  assert.equal(pinned.url, 'https://github.com/acme/open-broker-bank')
  assert.equal(pinned.ref, null)
  assert.equal(pinned.pinned, false)
  assert.equal(pinned.tracking, false)

  const branch = parsePluginSpec('github:acme/open-broker-bank#main')
  assert.equal(branch.url, 'https://github.com/acme/open-broker-bank')
  assert.equal(branch.ref, 'main')
  assert.equal(branch.tracking, true)

  const tag = parsePluginSpec('github:acme/open-broker-bank#v1.4.0')
  assert.equal(tag.ref, 'v1.4.0')
  assert.equal(tag.tracking, true)
})

test('spec：git 地址（含 git+ 前缀与 SSH）与 #ref', () => {
  const plain = parsePluginSpec('https://example.com/acme/bank.git')
  assert.equal(plain.kind, 'git')
  assert.equal(plain.url, 'https://example.com/acme/bank.git')
  assert.equal(plain.ref, null)

  const plus = parsePluginSpec('git+https://example.com/acme/bank.git#release')
  assert.equal(plus.url, 'https://example.com/acme/bank.git')
  assert.equal(plus.ref, 'release')

  const fileUrl = parsePluginSpec('file:///tmp/open-broker-fixture-repo#main')
  assert.equal(fileUrl.kind, 'git')
  assert.equal(fileUrl.url, 'file:///tmp/open-broker-fixture-repo')
  assert.equal(fileUrl.ref, 'main')
})

test('spec：本地路径就地加载，不复制', () => {
  for (const value of ['./plugins/my-bank', '../shared/bank', '/opt/brokers/acme', 'C:\\brokers\\acme', 'D:/brokers/x']) {
    const spec = parsePluginSpec(value)
    assert.equal(spec.kind, 'path', value)
    assert.equal(spec.path, value)
    assert.equal(spec.pinned, true)
  }
  assert.equal(isLocalPath('./x'), true)
  assert.equal(isLocalPath('@scope/x'), false)
})

test('spec：非法输入给出可读错误，而不是默默当成包名', () => {
  const bad = [
    '', '   ',
    'github:acme', 'github:acme/repo#', 'github:acme/repo#a..b',
    'name@', 'name@1.2', 'name@1.2.3.4', 'UPPER/case', 'a b', 'has space',
    'ftp://example.com/x.git', 'http://exa mple.com/x.git',
    'github:acme/repo#bad ref',
    `x@${'a'.repeat(400)}`,
  ]
  for (const value of bad) {
    const result = tryParsePluginSpec(value)
    assert.equal(result.ok, false, `应拒绝：${JSON.stringify(value)}`)
    assert.ok(result.error && result.error.length, `应给出错误信息：${JSON.stringify(value)}`)
  }
  assert.throws(() => parsePluginSpec(''), PluginSpecError)
  assert.throws(() => parsePluginSpec('github:acme'), (error) => error.code === 'bad-spec')
})

test('spec：builtin: 与 describeSpec 的稳定形状', () => {
  const builtin = parsePluginSpec('builtin:ths')
  assert.equal(builtin.kind, 'builtin')
  assert.equal(builtin.id, 'ths')
  assert.equal(isInstallableSpec('builtin:ths'), false, '内置条目不可安装')

  assert.deepEqual(describeSpec(parsePluginSpec('acme@1.2.3')), { type: 'npm', package: 'acme', version: '1.2.3', pinned: true })
  assert.deepEqual(describeSpec(parsePluginSpec('acme@next')), { type: 'npm', package: 'acme', tag: 'next', pinned: false })
  assert.deepEqual(describeSpec(parsePluginSpec('github:acme/repo#main')), { type: 'git', url: 'https://github.com/acme/repo', ref: 'main', pinned: false })
  assert.deepEqual(describeSpec(parsePluginSpec('./x')), { type: 'path', path: './x', pinned: true })
  assert.equal(isInstallableSpec('acme@1.2.3'), true)
  assert.equal(isInstallableSpec('nonsense with spaces'), false)
})
