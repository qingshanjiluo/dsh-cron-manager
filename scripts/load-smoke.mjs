/**
 * Loads the built artifact and asserts it exports the Cordis function-plugin
 * face the harness loader requires. Run after `npm run build`.
 * @module
 */
import assert from 'node:assert/strict'

const mod = await import(new URL('../lib/index.js', import.meta.url).href)

assert.equal(mod.name, 'dsh-cron-manager', 'plugin name export')
assert.deepEqual(mod.inject, ['tools'], 'inject declares the tools service')
assert.equal(typeof mod.apply, 'function', 'apply is a function')
assert.ok(mod.Config, 'Config schema export present')

const registered = []
mod.apply(
  { tools: { register: def => registered.push(def) } },
  { defaultZone: 'UTC', defaultCount: 5, maxCount: 50 },
)
assert.deepEqual(
  registered.map(t => t.name).sort(),
  ['cron_describe', 'cron_next', 'cron_parse'],
  'all three tools register',
)

console.log('load-smoke: ok —', registered.length, 'tools registered from built artifact')
