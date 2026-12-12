// Spec installs: pinning semantics, atomic placement, npm and git paths.
//
// npm is exercised with an injected resolver/installer (no registry, no
// network). git runs for real, against a repository created in a temp dir and
// reached through its file:// URL — the same code path github: takes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  installPluginSpec, resolveNpm, installNpm, resolveGit, installGit, describeResolved, installRoot, isManagedInstall, npmInstallEnv, InstallError,
} from './plugin-installer.mjs'
import { PluginRegistry } from './plugin-registry.mjs'
import { loadConfig, saveConfig } from './plugin-config.mjs'
import { makeTempRoot, writeNativePlugin } from './fixtures/plugin-fixtures.mjs'

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** A real local git repo containing one native plugin, reachable by file://. */
function makeGitRepo({ id = 'git-bank', version = '0.1.0', tag = null, branch = 'main' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'open-broker-git-'))
  git(['init', '--quiet', '-b', branch], root)
  git(['config', 'user.name', 'Fixture'], root)
  git(['config', 'user.email', 'fixture@example.invalid'], root)
  git(['config', 'commit.gpgsign', 'false'], root)
  const write = (v) => {
    writeFileSync(join(root, 'plugin.json'), JSON.stringify({
      id, name: 'Git Bank', version: v, description: 'Fixture git plugin.', type: 'native', entry: './index.mjs',
    }, null, 2))
    writeFileSync(join(root, 'index.mjs'), `export default {
  id: ${JSON.stringify(id)},
  label: 'Git Bank',
  defaultTransport: 'native',
  transports: { native: { async listAccounts() { return { accounts: [], warnings: [] } }, async fetchSnapshot() { return { complete: true, queriedAt: '2026-01-01', warnings: [], holdings: [] } } } },
}
`)
  }
  write(version)
  git(['add', '-A'], root)
  git(['commit', '--quiet', '-m', `initial ${version}`], root)
  const first = git(['rev-parse', 'HEAD'], root).trim()
  if (tag) git(['tag', tag], root)
  const url = pathToFileURL(root).href
  const advance = (v) => {
    write(v)
    git(['add', '-A'], root)
    git(['commit', '--quiet', '-m', `bump ${v}`], root)
    return git(['rev-parse', 'HEAD'], root).trim()
  }
  return { root, url, first, advance, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** Stubbed npm: writes a package whose plugin.json declares the given version. */
function fakeNpmInstall(versions = {}) {
  const calls = []
  const install = async ({ name, version, dir }) => {
    calls.push({ name, version, dir, ignoreScripts: true })
    const pkgDir = join(dir, 'node_modules', ...name.split('/'))
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }))
    writeFileSync(join(pkgDir, 'plugin.json'), JSON.stringify({
      id: name.replace(/^@[^/]+\//, '').replace(/[^a-z0-9-]/g, '-'),
      name: 'NPM Bank', version, description: 'Fixture npm plugin.', type: 'native', entry: './index.mjs',
    }))
    const id = JSON.parse(readFileSync(join(pkgDir, 'plugin.json'), 'utf8')).id
    writeFileSync(join(pkgDir, 'index.mjs'), `export default {
  id: ${JSON.stringify(id)},
  label: 'NPM Bank',
  defaultTransport: 'native',
  transports: { native: { async listAccounts() { return { accounts: [], warnings: [] } }, async fetchSnapshot() { return { complete: true, queriedAt: '2026-01-01', warnings: [], holdings: [] } } } },
}
`)
  }
  const resolve = async ({ name }) => ({ version: versions[name] || '1.0.0' })
  return { install, resolve, calls }
}

test('npm：裸包名解析成具体版本并钉死，安装脚本不跑、devDependencies 不装', async () => {
  const dataDir = makeTempRoot('open-broker-install-')
  const npm = fakeNpmInstall({ 'acme-bank': '2.4.1' })
  try {
    const result = await installPluginSpec('acme-bank', {
      dataDir, env: {}, npmResolve: npm.resolve, npmInstall: npm.install,
    })
    assert.equal(result.manifest.id, 'acme-bank')
    assert.equal(result.resolved.type, 'npm')
    assert.equal(result.resolved.package, 'acme-bank')
    assert.equal(result.resolved.version, '2.4.1', '裸包名应钉在安装时解析出的版本')
    assert.equal(result.resolved.pinned, true)
    assert.equal(npm.calls.length, 1)
    assert.equal(npm.calls[0].version, '2.4.1')
    // 装到数据目录下，不写进仓库
    assert.ok(result.dir.startsWith(installRoot(dataDir)), result.dir)
    assert.ok(existsSync(join(dataDir, 'plugins', 'npm', 'acme-bank', '2.4.1')), '应落在 <dataDir>/plugins/npm/<包>/<版本>')

    const install = await import('./plugin-installer.mjs')
    const resolvedDir = result.dir
    assert.equal(isManagedInstall(resolvedDir, dataDir), true, '数据目录下的安装应被认作可清理')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('npm：安装环境强制 ignore-scripts 与 omit=dev，根 package.json 只声明这一个依赖', async () => {
  const dir = makeTempRoot('open-broker-npm-default-')
  const seen = []
  try {
    const env = npmInstallEnv({ npm_config_ignore_scripts: 'false' })
    assert.equal(env.npm_config_ignore_scripts, 'true', '用户环境里打开脚本也不能生效')
    assert.equal(env.npm_config_omit, 'dev')

    await installNpm({ name: 'acme-bank', selector: { type: 'version', value: '1.0.0' }, display: 'acme-bank@1.0.0' }, {
      root: dir,
      env: { npm_config_ignore_scripts: 'false' },
      version: '1.0.0',
      npmInstall: async ({ dir: target, env: childEnv }) => {
        seen.push(childEnv)
        // 真正走 npm 前先拦下来：只检查环境与 package.json 契约
        assert.equal(childEnv.npm_config_ignore_scripts, 'true')
        assert.equal(childEnv.npm_config_omit, 'dev')
        const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'))
        assert.deepEqual(pkg.dependencies, { 'acme-bank': '1.0.0' })
        assert.equal(pkg.devDependencies, undefined)
        const pkgDir = join(target, 'node_modules', 'acme-bank')
        mkdirSync(pkgDir, { recursive: true })
        writeFileSync(join(pkgDir, 'plugin.json'), JSON.stringify({
          id: 'acme-bank', type: 'native', entry: './index.mjs', version: '1.0.0',
        }))
        writeFileSync(join(pkgDir, 'index.mjs'), 'export default { id: "acme-bank", transports: { native: { async fetchSnapshot() { return {} } } } }\n')
      },
    })
    assert.equal(seen.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('npm：tag 跟随、精确版本钉死，解析结果写进 resolved', async () => {
  const dataDir = makeTempRoot('open-broker-install-')
  const npm = fakeNpmInstall({ 'tagged-bank': '3.0.0-beta.2' })
  try {
    const tagged = await installPluginSpec('tagged-bank@next', { dataDir, env: {}, npmResolve: npm.resolve, npmInstall: npm.install })
    assert.equal(tagged.resolved.tag, 'next')
    assert.equal(tagged.resolved.pinned, false, 'tag 不是钉死，只是跟随')
    assert.equal(tagged.resolved.version, '3.0.0-beta.2')
    const pin = describeResolved(tagged.resolved)
    assert.equal(pin.updateable, true)
    assert.match(pin.text, /跟随 next → 3\.0\.0-beta\.2/)

    const exact = await installPluginSpec('tagged-bank@3.0.0-beta.2', { dataDir, env: {}, npmResolve: npm.resolve, npmInstall: npm.install })
    assert.equal(exact.resolved.pinned, true)
    assert.equal(describeResolved(exact.resolved).updateable, false, '精确版本不可更新')
    assert.match(describeResolved(exact.resolved).text, /钉在 3\.0\.0-beta\.2/)

    // 精确版本的解析目标必须带上版本，不能落到 tag 上
    let asked = null
    await resolveNpm({ name: 'x', selector: { type: 'version', value: '1.2.3' }, display: 'x@1.2.3' }, {
      npmResolve: async ({ target }) => { asked = target; return { version: '1.2.3' } },
    })
    assert.equal(asked, 'x@1.2.3')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('git：github: 语法糖走同一条 git 路径（file:// 仓库），无 ref 钉 commit、有 ref 跟随', async () => {
  const repo = makeGitRepo({ id: 'git-bank' })
  const dataDir = makeTempRoot('open-broker-install-')
  try {
    // 相当于 github:owner/repo，只是 URL 换成本地 file://
    const pinned = await installPluginSpec(`${repo.url}#${repo.first}`, { dataDir, env: {} })
    assert.equal(pinned.resolved.type, 'git')
    assert.equal(pinned.resolved.commit, repo.first)
    assert.equal(pinned.manifest.id, 'git-bank')
    assert.ok(pinned.dir.includes(repo.first.slice(0, 7)), '目录名带 commit 前缀')

    const tracking = await installPluginSpec(`${repo.url}#main`, { dataDir, env: {} })
    assert.equal(tracking.resolved.ref, 'main')
    assert.equal(tracking.resolved.pinned, false)
    assert.equal(tracking.resolved.commit, repo.first)
    assert.equal(describeResolved(tracking.resolved).updateable, true)
    assert.match(describeResolved(tracking.resolved).text, /跟随 main → /)

    // 上游前进后：跟随的条目显式更新才动
    const second = repo.advance('0.2.0')
    assert.notEqual(second, repo.first)
    const moved = await installPluginSpec(`${repo.url}#main`, { dataDir, env: {} })
    assert.equal(moved.resolved.commit, second, '显式重装才会移动到新 commit')
    assert.equal(moved.manifest.version, '0.2.0')
    // 钉死的条目还是原来的 commit，且与跟随的条目各占一个目录
    assert.equal(pinned.dir.includes(repo.first.slice(0, 7)), true)
    const stillPinned = JSON.parse(readFileSync(join(pinned.dir, 'plugin.json'), 'utf8'))
    assert.equal(stillPinned.version, '0.1.0')
    assert.notEqual(moved.dir, pinned.dir, '不同 commit 各装一份，互不覆盖')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    repo.cleanup()
  }
})

test('git：resolveGit 能解析分支与标签，未知 ref 报错', async () => {
  const repo = makeGitRepo({ id: 'git-bank', tag: 'v1.0.0' })
  try {
    const branch = await resolveGit({ url: repo.url, ref: 'main', display: `${repo.url}#main` })
    assert.equal(branch.commit, repo.first)
    const tag = await resolveGit({ url: repo.url, ref: 'v1.0.0', display: `${repo.url}#v1.0.0` })
    assert.equal(tag.commit, repo.first, '标签应通过 ^{} 解析到 commit')
    await assert.rejects(() => resolveGit({ url: repo.url, ref: 'no-such-ref', display: 'x' }), /无法解析/)
    await assert.rejects(() => installGit({ url: `${repo.url}-missing`, ref: 'main', display: 'x' }, { root: makeTempRoot(), env: {} }), InstallError)
  } finally {
    repo.cleanup()
  }
})

test('失败不留半成品：解析失败 / 安装失败都不产生目录与配置', async () => {
  const dataDir = makeTempRoot('open-broker-install-')
  try {
    await assert.rejects(() => installPluginSpec('bad-bank', {
      dataDir,
      env: {},
      npmResolve: async () => { throw new InstallError('resolve-failed', 'registry 不可达') },
      npmInstall: async () => { throw new Error('must not be called') },
    }), /registry 不可达/)
    assert.deepEqual(readdirSync(installRoot(dataDir)), [], '解析失败不应留下任何目录')

    await assert.rejects(() => installPluginSpec('bad-bank', {
      dataDir,
      env: {},
      npmResolve: async () => ({ version: '1.0.0' }),
      npmInstall: async ({ dir }) => {
        mkdirSync(join(dir, 'node_modules', 'bad-bank'), { recursive: true })
        throw new InstallError('install-failed', 'npm install 退出码 1')
      },
    }), /npm install 退出码 1/)
    assert.deepEqual(readdirSync(installRoot(dataDir)), [], '安装失败应清掉临时目录')

    // manifest 无效：装完也拒绝，并且不落地
    await assert.rejects(() => installPluginSpec('broken-bank', {
      dataDir,
      env: {},
      npmResolve: async () => ({ version: '1.0.0' }),
      npmInstall: async ({ dir }) => {
        const pkgDir = join(dir, 'node_modules', 'broken-bank')
        mkdirSync(pkgDir, { recursive: true })
        writeFileSync(join(pkgDir, 'plugin.json'), '{ not json')
      },
    }), /不是合法 JSON/)
    assert.deepEqual(readdirSync(installRoot(dataDir)), [], 'manifest 无效不应留下安装目录')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('本地路径：就地加载不复制，resolved 记 path', async () => {
  const dataDir = makeTempRoot('open-broker-install-')
  const externalRoot = makeTempRoot('open-broker-path-')
  const dir = writeNativePlugin(externalRoot, { id: 'path-bank' })
  try {
    const result = await installPluginSpec(dir, { dataDir, env: {} })
    assert.equal(result.dir, dir, '应返回原目录，不复制')
    assert.equal(result.resolved.type, 'path')
    assert.equal(describeResolved(result.resolved).text, '就地加载')
    assert.deepEqual(readdirSync(installRoot(dataDir)), [], '不应在数据目录里产生副本')
    // 未注册的本地路径不是我们可删的东西
    assert.equal(isManagedInstall(dir, dataDir), false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(externalRoot, { recursive: true, force: true })
  }
})

test('注册表：addPlugin 记录 source/resolved，updatePlugin 只动跟随的条目', async () => {
  const repo = makeGitRepo({ id: 'branch-bank' })
  const dataDir = makeTempRoot('open-broker-data-')
  const pluginsDir = makeTempRoot('open-broker-plug-')
  try {
    saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
    const registry = new PluginRegistry({ dataDir, pluginsDir, env: {}, config: loadConfig(dataDir) })
    await registry.load()

    const added = await registry.addPlugin(`${repo.url}#main`)
    assert.equal(added.id, 'branch-bank')
    assert.equal(added.source, `${repo.url}#main`, 'source 保存用户输入的原样')
    assert.equal(added.resolved.ref, 'main')
    assert.equal(added.pin.updateable, true)
    assert.match(added.pin.text, /跟随 main/)

    const saved = JSON.parse(readFileSync(join(dataDir, 'openbroker.config.json'), 'utf8'))
    const entry = saved.plugins.find((p) => p.id === 'branch-bank')
    assert.equal(entry.source, `${repo.url}#main`)
    assert.equal(entry.resolved.type, 'git')
    assert.equal(entry.resolved.commit, repo.first)

    // 上游前进，未显式更新前仍是旧版本
    const second = repo.advance('0.2.0')
    await registry.setEnabled('branch-bank', true)
    let listed = registry.get('branch-bank')
    assert.equal(listed.version, '0.1.0', '没有显式更新就不该悄悄升级')

    const update = await registry.updatePlugin('branch-bank')
    assert.equal(update.changed, true)
    assert.equal(update.plugin.resolved.commit, second)
    assert.equal(registry.get('branch-bank').version, '0.2.0')

    // 同一来源重复添加 = 替换，不报冲突
    const readded = await registry.addPlugin(`${repo.url}#main`)
    assert.equal(readded.id, 'branch-bank')
    assert.equal(registry.list().filter((p) => p.id === 'branch-bank').length, 1)
    await registry.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
    repo.cleanup()
  }
})

test('注册表：同一插件换来源（tag → commit）替换而不是叠加，配置只留一条', async () => {
  const repo = makeGitRepo({ id: 'swap-bank' })
  const dataDir = makeTempRoot('open-broker-data-')
  const pluginsDir = makeTempRoot('open-broker-plug-')
  try {
    saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
    const registry = new PluginRegistry({ dataDir, pluginsDir, env: {}, config: loadConfig(dataDir) })
    await registry.load()
    await registry.addPlugin(`${repo.url}#main`)
    const first = registry.get('swap-bank')
    assert.equal(first.resolved.pinned, false)
    const firstDir = first.resolved.dir

    // 同一个插件，换成钉 commit 的来源
    const swapped = await registry.addPlugin(`${repo.url}#${repo.first}`)
    assert.equal(swapped.id, 'swap-bank')
    assert.equal(swapped.resolved.pinned, true)
    assert.equal(swapped.pin.text, `钉在 commit ${repo.first.slice(0, 7)}`)
    assert.equal(registry.list().filter((plugin) => plugin.id === 'swap-bank').length, 1)

    const saved = JSON.parse(readFileSync(join(dataDir, 'openbroker.config.json'), 'utf8'))
    const rows = saved.plugins.filter((row) => row.id === 'swap-bank')
    assert.equal(rows.length, 1, '同一 id 在配置里只能有一条：' + JSON.stringify(saved.plugins))
    assert.equal(rows[0].source, `${repo.url}#${repo.first}`)
    // 两个来源解析到同一个 commit，目录是同一个；换到别的 commit 时旧副本要清掉
    await registry.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
    repo.cleanup()
  }
})

test('注册表：id 被别人占用时拒绝安装，且不留下安装副本', async () => {
  const repo = makeGitRepo({ id: 'futu' })
  const dataDir = makeTempRoot('open-broker-data-')
  const pluginsDir = makeTempRoot('open-broker-plug-')
  try {
    saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
    const registry = new PluginRegistry({ dataDir, pluginsDir, env: {}, config: loadConfig(dataDir) })
    await registry.load()
    await assert.rejects(() => registry.addPlugin(`${repo.url}#main`), (error) => {
      assert.equal(error.code, 'conflict')
      assert.match(error.message, /已被其他来源占用/)
      return true
    })
    assert.equal(registry.get('futu').origin, 'built-in', '内置连接器必须原封不动')
    const saved = JSON.parse(readFileSync(join(dataDir, 'openbroker.config.json'), 'utf8'))
    assert.deepEqual(saved.plugins, [], '被拒绝的安装不应写配置')
    await registry.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
    repo.cleanup()
  }
})

test('注册表：钉死的条目拒绝更新并说明原因；内置与本地目录同样拒绝', async () => {
  const repo = makeGitRepo({ id: 'pin-bank' })
  const dataDir = makeTempRoot('open-broker-data-')
  const pluginsDir = makeTempRoot('open-broker-plug-')
  try {
    saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
    const registry = new PluginRegistry({ dataDir, pluginsDir, env: {}, config: loadConfig(dataDir) })
    await registry.load()
    await registry.addPlugin(`${repo.url}#${repo.first}`)
    assert.equal(registry.get('pin-bank').pin.pinned, true)
    await assert.rejects(() => registry.updatePlugin('pin-bank'), (error) => {
      assert.equal(error.code, 'not-updateable')
      assert.match(error.message, /固定/)
      return true
    })
    await assert.rejects(() => registry.updatePlugin('futu'), /没有可更新的来源/)

    writeNativePlugin(pluginsDir, { id: 'local-bank' })
    await registry.load()
    await assert.rejects(() => registry.updatePlugin('local-bank'), /就地加载|只有安装的插件能更新/)
    await registry.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
    repo.cleanup()
  }
})

test('注册表：移除安装的插件会清掉数据目录下的副本，本地路径只取消注册', async () => {
  const dataDir = makeTempRoot('open-broker-data-')
  const pluginsDir = makeTempRoot('open-broker-plug-')
  const externalRoot = makeTempRoot('open-broker-path-')
  const npm = fakeNpmInstall({ 'removable-bank': '1.1.0' })
  const localDir = writeNativePlugin(externalRoot, { id: 'kept-bank' })
  try {
    saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
    const registry = new PluginRegistry({
      dataDir,
      pluginsDir,
      env: {},
      config: loadConfig(dataDir),
      installer: { npmResolve: npm.resolve, npmInstall: npm.install },
    })
    await registry.load()
    const added = await registry.addPlugin('removable-bank')
    const installedDir = added.resolved.dir
    assert.ok(existsSync(installedDir))
    await registry.removePlugin('removable-bank')
    assert.equal(existsSync(installedDir), false, '数据目录下的安装副本应被删除')

    await registry.addPlugin(localDir)
    const removed = await registry.removePlugin('kept-bank')
    assert.equal(removed.dirRemoved, false)
    assert.ok(existsSync(localDir), '用户自己的目录不能被删')
    await registry.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
    rmSync(externalRoot, { recursive: true, force: true })
  }
})
