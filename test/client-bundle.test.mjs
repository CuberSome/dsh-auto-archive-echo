/**
 * Smoke test for the browser half without a browser: load lib/client.js through a fake
 * __ModuleLoader__, hand it a fake React and a recording slots service, then assert that apply()
 * registers both mount points with the expected keys.
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

// Resolve from this file, not the cwd: the test runner may start us from anywhere.
const here = path.dirname(fileURLToPath(import.meta.url))
const file = process.argv[2] && fs.existsSync(process.argv[2])
  ? process.argv[2]
  : path.join(here, '..', 'lib', 'client.js')
const source = fs.readFileSync(file, 'utf8')

const registrations = []
const seenRequires = []

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useSyncExternalStore: (_subscribe, read) => read(),
}

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
}
sandbox.window = {
  __ModuleLoader__: {
    load: (spec) => {
      assert.equal(typeof spec.id, 'string', 'loader entry must declare an id string')
      assert.equal(typeof spec.factory, 'function', 'loader entry must declare a factory')
      const require = (name) => {
        seenRequires.push(name)
        if (name === 'react') return fakeReact
        throw new Error(`unexpected require: ${name}`)
      }
      sandbox.__loaded = spec.factory(require)
      sandbox.__loadedId = spec.id
    },
  },
}

vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: file })

assert.equal(sandbox.__loadedId, 'dsh-auto-archive-echo', 'loader id must match the package name')

const mod = sandbox.__loaded
assert.ok(mod, 'factory must return module.exports')
// Spread first: the module runs in its own vm realm, so its Array prototype differs from ours.
// `configForms` must be declared: an undeclared cordis service throws from the property getter,
// so a "runtime guard" around the read can never run. See the throwing-getter case below.
assert.deepEqual([...mod.inject], ['slots', 'configForms'], 'client must inject slots and configForms')
assert.match(source, /configForms/, 'client must still read the configuration controller at runtime')
assert.equal(typeof mod.apply, 'function', 'client must export apply')

const ctx = {
  slots: {
    inject(name, cb) {
      registrations.push({ kind: 'inject', name })
      cb()
    },
    register(spec, component) {
      registrations.push({ kind: 'register', name: spec.name, id: spec.id, key: spec.key, order: spec.order, component })
      return () => {}
    },
  },
  configForms: {
    get(ns) {
      registrations.push({ kind: 'configForms', ns })
      return {
        subscribe: () => () => {},
        getSnapshot: () => ({ status: 'loading' }),
        set: () => {},
      }
    },
  },
}

mod.apply(ctx)

const registers = registrations.filter((entry) => entry.kind === 'register')
console.log('requires      :', seenRequires.join(', '))
console.log('injects       :', registrations.filter((e) => e.kind === 'inject').map((e) => e.name).join(', '))
console.log('registers     :', registers.map((e) => `${e.name}[${e.id ?? e.key ?? '-'}]`).join(', '))

const section = registers.find((entry) => entry.name === 'settings.section')
assert.ok(section, 'must register settings.section')
assert.equal(section.id, 'auto-archive-echo')
assert.equal(section.order, 60)
assert.equal(typeof section.component, 'function')

const bundleConfig = registers.find((entry) => entry.name === 'plugins.bundle.config')
assert.ok(bundleConfig, 'must register plugins.bundle.config')
assert.equal(bundleConfig.key, 'dsh-auto-archive-echo')

// The settings page must resolve its namespace on the client configForms service.
const ns = registrations.find((entry) => entry.kind === 'configForms')
assert.ok(!ns || ns.ns === 'dsh-auto-archive-echo', 'namespace must be the cordis entry id')

// A field that exists in FIELDS but in no GROUPS renders nowhere: the page silently loses an
// input, and the only symptom is a setting the user cannot reach. Compare both lists by regex
// instead of trusting a reader to notice.
const fieldKeys = [...source.matchAll(/^\s{8}key: '([A-Za-z]+)',$/gm)].map((match) => match[1])
const groupedKeys = [...source.matchAll(/^\s+keys: \[(.+)\],$/gm)]
  .flatMap((match) => [...match[1].matchAll(/'([A-Za-z]+)'/g)].map((hit) => hit[1]))

assert.ok(fieldKeys.length >= 12, `expected at least 12 declared fields, parsed ${fieldKeys.length}`)
assert.ok(groupedKeys.length >= 12, `expected every field to be grouped, parsed ${groupedKeys.length}`)
assert.deepEqual(
  [...new Set(fieldKeys)].sort(),
  [...new Set(groupedKeys)].sort(),
  'FIELDS and GROUPS must cover exactly the same keys',
)
assert.equal(new Set(groupedKeys).size, groupedKeys.length, 'a field must appear in exactly one group')

// Bounds are read from the host schema; a hard-coded copy alone is what let the page accept
// numbers the host later refused.
assert.match(source, /function schemaBounds\(/, 'client must read bounds from the host schema')
assert.match(source, /function boundsProblem\(/, 'client must validate numbers before staging them')
assert.match(source, /API_BASE \+ '\/undo'/, 'client must offer the undo route')

// Decoding the host schema is the part that actually drifted: schemastery serialises as
// `{ uid, refs }`, and a parser that only understands `{ refs, dict }` returns nothing at all —
// silently, because every field just keeps its hard-coded fallback.
const { schemaBounds, boundsProblem } = mod.__internals
assert.ok(schemaBounds, 'schemaBounds must be reachable for testing')

const meta = { min: 1, max: 9, step: 1, default: 3, volatile: true }
const uidShape = {
  uid: 7,
  refs: {
    7: { type: 'object', dict: { alpha: 3, beta: 5 } },
    3: { type: 'number', meta },
    5: { type: 'number', meta: { min: 0, max: 100 } },
  },
}
const flatDictShape = {
  refs: { 3: { type: 'number', meta }, 5: { type: 'number', meta: { min: 0, max: 100 } } },
  dict: { alpha: 3, beta: 5 },
}

for (const [label, schema] of [['{ uid, refs }', uidShape], ['{ refs, dict }', flatDictShape]]) {
  const bounds = schemaBounds(schema)
  assert.equal(Object.keys(bounds).length, 2, `${label} must yield both fields, got ${JSON.stringify(bounds)}`)
  assert.equal(bounds.alpha.max, 9, `${label} must read nested meta`)
  assert.equal(bounds.beta.min, 0, `${label} must read per-field meta`)
}

// The module runs in its own vm realm, so its objects have a different Object.prototype —
// compare key counts rather than deep-equality against a literal.
assert.equal(Object.keys(schemaBounds(undefined)).length, 0, 'a missing schema must yield no bounds')
assert.equal(schemaBounds({ alpha: { type: 'number', meta } }).alpha.max, 9, 'a flat schema must work too')

// The bounds are what the input validates against, so an out-of-range value must name the field
// and the range instead of silently staging.
const probe = { key: 'alpha', label: 'Alpha', type: 'number', min: 1, max: 9, step: 1 }
assert.match(boundsProblem(probe, 12), /9/)
assert.match(boundsProblem(probe, 0), /1/)
assert.match(boundsProblem(probe, 1.5), /整数|integer/)
assert.equal(boundsProblem(probe, 5), '')
assert.equal(boundsProblem({ ...probe, type: 'boolean' }, true), '')

// A host that did not inject `configForms` makes the property read itself throw — cordis refuses
// the access rather than returning undefined. Guarding only `forms.get(...)` therefore leaves the
// throw uncaught and blanks the whole settings panel, which is exactly the crash this pins down.
const throwingCtx = { slots: { inject: (_name, cb) => cb(), register: () => () => {} } }
Object.defineProperty(throwingCtx, 'configForms', {
  get() {
    throw new Error('cannot get property "configForms" without inject')
  },
})

mod.apply(throwingCtx)
const doomed = registrations.filter((entry) => entry.kind === 'register' && entry.name === 'settings.section').pop()
assert.ok(doomed, 'the second mount must still register settings.section')
assert.doesNotThrow(
  () => doomed.component({ ctx: throwingCtx }),
  'a throwing service getter must degrade to the offline notice, not crash the panel',
)

console.log('result        : OK — both mount points registered')
