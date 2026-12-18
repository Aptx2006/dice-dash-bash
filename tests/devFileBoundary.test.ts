import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, createServer } from 'vite'
import config from '../vite.config.ts'

test('S25 public 中误放的模拟存档和说明不对外提供，也不复制到构建目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dice-static-test-'))
  const options = { root, configFile: false as const, publicDir: config.publicDir, logLevel: 'silent' as const }
  try {
    await mkdir(join(root, 'public'))
    await writeFile(join(root, 'index.html'), '<main>game</main>')
    for (const file of ['rooms.sqlite', 'private.txt']) await writeFile(join(root, 'public', file), 'synthetic-private')
    await build(options)
    assert.deepEqual(await readdir(join(root, 'dist')), ['index.html'])
    const server = await createServer({ ...options, appType: 'mpa',
      server: { fs: config.server?.fs, host: '127.0.0.1', hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true } })
    try {
      await server.listen(0)
      const addr = server.httpServer!.address()
      assert.ok(addr && typeof addr !== 'string')
      for (const path of ['/rooms.sqlite', '/private.txt', '/public/private.txt', '/public/rooms.sqlite']) {
        const res = await fetch('http://127.0.0.1:' + addr.port + path)
        assert.ok([403, 404].includes(res.status), path)
        assert.doesNotMatch(await res.text(), /synthetic-private/)
      }
    } finally { await server.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('S24 Vite 普通静态目录允许说明文本，拒绝合成存档和事务文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dice-dev-test-'))
  const files = ['guide.txt', 'rooms.sqlite-wal', 'rooms.db', 'rooms.sqlite3-shm', 'rooms.db.bak']
  try {
    for (const name of files) await writeFile(join(root, name), 'synthetic-example')
    const server = await createServer({ root, configFile: false, publicDir: false, logLevel: 'silent',
      server: { fs: config.server?.fs, host: '127.0.0.1', hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true } })
    try {
      await server.listen(0)
      const addr = server.httpServer!.address()
      assert.ok(addr && typeof addr !== 'string')
      for (const name of files) {
        const res = await fetch('http://127.0.0.1:' + addr.port + '/' + name)
        const allowed = name === 'guide.txt'
        assert.equal(res.status, allowed ? 200 : 403, name)
        assert.equal((await res.text()).includes('synthetic-example'), allowed, name)
      }
    } finally { await server.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})
