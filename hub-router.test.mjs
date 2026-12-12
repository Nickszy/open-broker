// Hub router: the sidebar highlight must follow the URL, including the paths
// where the browser fires no hashchange (direct open, history API, bfcache).
//
// hub/app.js is a browser module, so this test builds a tiny DOM stand-in and
// imports it as-is. No build step, no jsdom: the module only touches a handful
// of DOM methods, and fake ones are enough to assert the contract.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

function makeDom({ hash = '#/overview' } = {}) {
  const attrs = new Map()
  const navItems = ['overview', 'positions', 'connectors', 'requests'].map((view) => {
    const linkAttrs = new Map()
    return {
      dataset: { view },
      setAttribute: (name, value) => linkAttrs.set(name, String(value)),
      removeAttribute: (name) => linkAttrs.delete(name),
      getAttribute: (name) => (linkAttrs.has(name) ? linkAttrs.get(name) : null),
    }
  })
  const elements = {
    'view-title': { textContent: '' },
    'view-sub': { textContent: '' },
    'view-root': {
      innerHTML: '',
      attributes: attrs,
      setAttribute: (name, value) => attrs.set(name, String(value)),
      querySelectorAll: () => [],
    },
  }
  const listeners = new Map()
  globalThis.location = { hash }
  globalThis.window = {
    addEventListener: (name, fn) => { listeners.set(name, [...(listeners.get(name) || []), fn]) },
    fire: (name) => { for (const fn of listeners.get(name) || []) fn({ type: name }) },
  }
  globalThis.document = {
    title: '',
    querySelectorAll: (selector) => (selector === '.nav-item' ? navItems : []),
    getElementById: (id) => elements[id] || null,
  }
  return {
    navItems,
    elements,
    listeners,
    activeViews: () => navItems.filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.dataset.view),
  }
}

const APP_URL = pathToFileURL(join(import.meta.dirname, 'hub', 'app.js')).href
const app = await import(APP_URL)

test('路由：直接用 #/requests 打开时，左侧高亮就是请求记录', async () => {
  const dom = makeDom({ hash: '#/requests' })
  app.registerView('requests', async () => {})
  await app.renderRoute()
  assert.deepEqual(dom.activeViews(), ['requests'])
  assert.equal(dom.elements['view-title'].textContent, '请求记录')
  assert.equal(document.title, 'Open Broker — 请求记录')
})

test('路由：hash 变化后高亮同步切换，旧的高亮被移除', async () => {
  const dom = makeDom({ hash: '#/overview' })
  for (const name of ['overview', 'positions', 'connectors', 'requests']) app.registerView(name, async () => {})
  await app.renderRoute()
  assert.deepEqual(dom.activeViews(), ['overview'])
  for (const route of ['connectors', 'requests', 'positions']) {
    location.hash = `#/${route}`
    await app.renderRoute()
    assert.deepEqual(dom.activeViews(), [route], `#/${route} 应只高亮自己`)
  }
})

test('路由：hash 变了但没触发 hashchange（history API / bfcache）也能对上', async () => {
  const dom = makeDom({ hash: '#/connectors' })
  for (const name of ['overview', 'positions', 'connectors', 'requests']) app.registerView(name, async () => {})
  await app.renderRoute()
  assert.deepEqual(dom.activeViews(), ['connectors'])

  // 打开新地址但浏览器没有派发 hashchange（直接改 location 的边界情况）
  location.hash = '#/requests'
  assert.equal(app.syncRoute(), true, 'URL 变了就应触发一次渲染')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(dom.activeViews(), ['requests'], '高亮必须跟着 URL 走')

  // 同一个路由重复 sync 不应重渲染
  location.hash = '#/requests'
  assert.equal(app.syncRoute(), false)
})

test('路由：慢视图返回时不覆盖已经切走的路由高亮', async () => {
  const dom = makeDom({ hash: '#/connectors' })
  let release
  app.registerView('connectors', () => new Promise((resolve) => { release = resolve }))
  app.registerView('requests', async () => {})
  const slow = app.renderRoute()
  location.hash = '#/requests'
  await app.renderRoute()
  assert.deepEqual(dom.activeViews(), ['requests'])
  release()
  await slow
  assert.deepEqual(dom.activeViews(), ['requests'], '旧渲染完成不得把高亮改回连接器')
})

test('路由：#/nope 与空 hash 都回落到总览', async () => {
  makeDom({ hash: '#/nope' })
  assert.equal(app.currentRoute(), 'overview')
  location.hash = ''
  assert.equal(app.currentRoute(), 'overview')
  location.hash = '#/requests?tab=all'
  assert.equal(app.currentRoute(), 'requests', '查询串不影响路由')
})
