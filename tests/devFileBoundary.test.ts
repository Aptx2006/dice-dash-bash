import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'vite'
import config from '../vite.config.ts'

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
