import test from 'node:test'
import assert from 'node:assert/strict'
import { inspect, validPackage } from '../scripts/check-release.ts'

test('发布检查识别文本凭据，结果不含原值', () => {
  for (const prefix of ['sk-', 'ghp_', 'github_pat_']) {
    assert.equal(inspect('app.js', Buffer.from(prefix + 'x'.repeat(45)), true), 'credential')
  }
  assert.equal(inspect('doc', Buffer.from('DEEPSEEK_API_KEY=请自行填写')), 'clean')
})

test('S23 发布检查阻止房间数据库、事务文件和改名后的 SQLite 副本', () => {
  for (const path of ['rooms.sqlite-wal', 'rooms.sqlite-shm', 'rooms.sqlite3-journal', 'rooms.db.bak', 'rooms.sqlite.backup']) {
    assert.equal(inspect('dist/' + path, Buffer.alloc(0), true), 'private-file', path)
  }
  assert.equal(inspect('dist/cache.bin', Buffer.from('SQLite format 3\0synthetic'), true), 'private-file')
  assert.equal(inspect('dist/icon.png', Buffer.from([137, 80, 78, 71]), true), 'clean')
})

test('配置、数据库和调试产物按文件类型检查', () => {
  const empty = Buffer.alloc(0)
  for (const path of ['dist/.env.local', '.env', 'db/rooms.sqlite', 'server.key']) {
    assert.equal(inspect(path, empty), 'private-file')
  }
  assert.equal(inspect('.env.example', empty), 'clean')
  assert.equal(inspect('dist/a.js.map', empty, true), 'source-map')
  assert.equal(inspect('a.js', Buffer.from('//# sourceMappingURL=data:test'), true), 'source-map')
})

test('锁文件需要明确版本、npm 官方来源和 SHA512 摘要', () => {
  const pkg = { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a.tgz',
    integrity: 'sha512-' + Buffer.alloc(64).toString('base64') }
  assert.ok(validPackage(pkg))
  for (const change of [{ version: 'latest' }, { integrity: '' },
    { resolved: 'https://registry.npmjs.org.example.org/a.tgz' }]) {
    assert.equal(validPackage({ ...pkg, ...change }), false)
  }
})
