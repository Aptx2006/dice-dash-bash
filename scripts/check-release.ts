import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const credentials = /\b(?:sk-[\w-]{20,}|gh[pousr]_[\w]{30,}|github_pat_[\w]{40,})|-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/

export function inspect(path: string, data: Buffer, dist = false) {
  if (/(^|\/)\.env(?!\.example$)(?:\.|$)|\.(?:p12|pfx|key)$|\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?(?:\.(?:bak|backup))?$/i.test(path)) return 'private-file'
  if (data.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) return 'private-file'
  if (dist && /\.map$/.test(path)) return 'source-map'
  const body = data.toString()
  if (dist && /sourceMappingURL=data:/.test(body)) return 'source-map'
  if (credentials.test(body)) return 'credential'
  return 'clean'
}

export function validPackage(pkg: { version?: string, resolved?: string, integrity?: string }) {
  return /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(pkg.version ?? '')
    && /^https:\/\/registry\.npmjs\.org\/[^?#\\\s]+\.tgz$/.test(pkg.resolved ?? '')
    && /^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity ?? '')
}

function run() {
  let ids = ''
  const git = (...args: string[]) => execFileSync('git', ['-c', 'safe.directory=' + process.cwd().replaceAll('\\', '/'), ...args],
    { maxBuffer: 128 * 1024 ** 2, input: args.includes('--batch') ? ids : undefined })
  ids = git('rev-list', '--objects', '--all', '--no-object-names').toString()
  const issues: string[] = []
  const counts = { workspace: 0, dist: 0, history: 0, metadata: 0 }
  function check(scope: 'workspace' | 'dist' | 'history', name: string, data: Buffer) {
    counts[scope]++
    const result = inspect(name, data, scope === 'dist')
    if (result !== 'clean') issues.push([scope, result, credentials.test(name) ? '[masked]' : name].join(' '))
  }
  const packages = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages
  delete packages['']
  if (!Object.keys(packages).length) throw Error('Empty lockfile')
  for (const name in packages) {
    if (!validPackage(packages[name])) issues.push('lock entry ' + (credentials.test(name) ? '[masked]' : name))
  }
  const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean)
  for (const file of files) {
    if (!lstatSync(file).isFile()) throw Error('Unsupported workspace entry')
    check('workspace', file, readFileSync(file))
  }
  for (const file of readdirSync('dist', { recursive: true, encoding: 'utf8' })) {
    const path = 'dist/' + file.replaceAll('\\', '/')
    const stat = lstatSync(path)
    if (stat.isDirectory()) continue
    if (!stat.isFile()) throw Error('Unsupported build entry')
    check('dist', path, readFileSync(path))
  }
  if (!lstatSync('dist/index.html').isFile()) throw Error('Missing production build')
  if (git('rev-parse', '--is-shallow-repository').toString().trim() !== 'false') throw Error('Shallow history')
  const batch = git('cat-file', '--batch')
  let offset = 0
  for (const id of ids.trim().split('\n')) {
    const end = batch.indexOf(10, offset)
    const [hash, kind, length] = batch.toString('ascii', offset, end).split(' ')
    const next = end + 1 + Number(length)
    if (end < 0 || hash !== id || batch[next] !== 10) throw Error('Incomplete history')
    if (kind === 'blob') check('history', id, batch.subarray(end + 1, next))
    if (kind === 'commit' || kind === 'tag') {
      counts.metadata++
      if (credentials.test(batch.toString('utf8', end + 1, next))) issues.push('metadata credential ' + id)
    }
    offset = next + 1
  }
  console.log(JSON.stringify({ head: git('rev-parse', 'HEAD').toString().trim(),
    packages: Object.keys(packages).length, ...counts, issues }, null, 2))
  if (issues.length) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run() } catch {
    console.error('检查未完成，请检查 Git、锁文件、工作区和构建目录。')
    process.exitCode = 2
  }
}
