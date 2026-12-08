import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const workspaceRoot = path.resolve(process.cwd())
const pluginEntry = pathToFileURL(path.join(workspaceRoot, 'fs-operator', 'index.js')).href
const base = path.join(workspaceRoot, '.dsh', 'workspace', 'fs-operator-test', 'temp', `run-${process.pid}`)
const root = path.join(base, 'root')
const outsideDir = path.join(base, 'outside')

const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const canSpawn = await new Promise((resolve) => {
  try {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true, stdio: 'ignore' })
    child.on('error', () => resolve(false))
    child.on('close', () => resolve(true))
  } catch {
    resolve(false)
  }
})

await fsp.rm(base, { recursive: true, force: true })
await fsp.mkdir(root, { recursive: true })
await fsp.mkdir(outsideDir, { recursive: true })
await fsp.mkdir(path.join(root, 'sub'), { recursive: true })

const { apply } = await import(pluginEntry)

function makeCtx(targetRoot, config, policy) {
  const tools = new Map()
  const guards = []
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    workingDirectory: { ensure: async () => targetRoot },
    get(name) {
      if (name !== 'sandboxPolicy' || policy === undefined) return undefined
      return { resolve: () => policy }
    },
    logger: { warn() {} },
  }
  apply(ctx, config)
  return { tools, guards }
}

const signal = new AbortController().signal
const exec = { agent: {}, signal }

async function run(tools, name, args) {
  return tools.get(name).execute(args, exec)
}

async function expectFailure(fn, match) {
  try {
    await fn()
  } catch (error) {
    assert.match(error.message, match)
    return error
  }
  throw new Error(`expected failure matching ${match}`)
}

let passed = 0
let skipped = 0
async function test(name, body) {
  try {
    const result = await body()
    if (result === 'skip') {
      skipped += 1
      console.log(`SKIP  ${name}`)
      return
    }
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${error.stack ?? error}`)
    process.exitCode = 1
  }
}

const { tools, guards } = makeCtx(root, {})
const guard = guards[0]

await test('fs_copy copies a file', async () => {
  await fsp.writeFile(path.join(root, 'a.txt'), 'hello')
  const value = await run(tools, 'fs_copy', { path: 'a.txt', destination: 'b.txt' })
  assert.equal(await fsp.readFile(path.join(root, 'b.txt'), 'utf8'), 'hello')
  assert.equal(value.kind, 'file')
  assert.equal(value.entries, 1)
  assert.match(value.summary, /^Copied/)
})

await test('fs_move moves into an existing directory', async () => {
  const value = await run(tools, 'fs_move', { path: 'b.txt', destination: 'sub' })
  assert.equal(value.destination, path.join(root, 'sub', 'b.txt'))
  assert.equal(await fsp.readFile(path.join(root, 'sub', 'b.txt'), 'utf8'), 'hello')
  assert.equal(await fsp.access(path.join(root, 'b.txt')).then(() => true, () => false), false)
})

await test('fs_rename renames in place', async () => {
  const value = await run(tools, 'fs_rename', { path: 'sub/b.txt', name: 'c.txt' })
  assert.equal(value.destination, path.join(root, 'sub', 'c.txt'))
  assert.equal(await fsp.readFile(path.join(root, 'sub', 'c.txt'), 'utf8'), 'hello')
})

await test('fs_rename rejects a path as the name', async () => {
  await expectFailure(() => run(tools, 'fs_rename', { path: 'a.txt', name: 'sub/a.txt' }), /single file name/)
})

await test('copy refuses an existing destination without overwrite', async () => {
  await fsp.writeFile(path.join(root, 'sub', 'a.txt'), 'existing')
  await expectFailure(() => run(tools, 'fs_copy', { path: 'a.txt', destination: 'sub/a.txt' }), /destination already exists/)
})

await test('copy overwrite replaces through the recycle bin', async () => {
  const value = await run(tools, 'fs_copy', { path: 'a.txt', destination: 'sub/a.txt', overwrite: true })
  assert.equal(value.destination, path.join(root, 'sub', 'a.txt'))
  assert.match(value.summary, /Recycle Bin/)
  assert.match(value.summary, /1 entry/)
  assert.equal(await fsp.readFile(path.join(root, 'sub', 'a.txt'), 'utf8'), 'hello')
})

await test('overwrite records the recycle outcome in the audit trail', async () => {
  const log = path.join(root, '.dsh', 'fs-operator', 'history.jsonl')
  const lines = (await fsp.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  const overwrite = lines.findLast((line) => line.tool === 'fs_copy' && line.overwrote === true)
  assert.ok(overwrite, 'expected an audit line for the overwrite')
  assert.equal(overwrite.recycled, true)
})

await test('copy is recursive and preserves nested content', async () => {
  await fsp.mkdir(path.join(root, 'tree', 'deep'), { recursive: true })
  await fsp.writeFile(path.join(root, 'tree', 'deep', 'leaf.txt'), 'leaf')
  await fsp.writeFile(path.join(root, 'tree', 'top.txt'), 'top')
  const value = await run(tools, 'fs_copy', { path: 'tree', destination: 'tree-copy' })
  assert.equal(await fsp.readFile(path.join(root, 'tree-copy', 'deep', 'leaf.txt'), 'utf8'), 'leaf')
  assert.equal(value.kind, 'directory')
  assert.ok(value.entries >= 4)
})

await test('copy refuses a directory into itself', async () => {
  await expectFailure(() => run(tools, 'fs_copy', { path: 'tree', destination: 'tree/inside' }), /into itself/)
})

await test('move refuses a directory inside itself', async () => {
  await expectFailure(() => run(tools, 'fs_move', { path: 'tree', destination: 'tree' }), /into it|same path|inside/)
})

await test('without a policy service, writes outside the working directory are refused', async () => {
  await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'x')
  await expectFailure(() => run(tools, 'fs_delete', { path: path.join(outsideDir, 'secret.txt') }), /working directory/)
  await expectFailure(() => run(tools, 'fs_copy', { path: 'a.txt', destination: path.join(outsideDir, 'a.txt') }), /working directory/)
})

await test('reads outside the working directory stay allowed', async () => {
  const value = await run(tools, 'fs_copy', { path: path.join(outsideDir, 'secret.txt'), destination: 'from-outside.txt' })
  assert.equal(await fsp.readFile(path.join(root, 'from-outside.txt'), 'utf8'), 'x')
  assert.equal(value.kind, 'file')
})

await test('outside-destination refusal says what to do instead', async () => {
  const error = await expectFailure(
    () => run(tools, 'fs_copy', { path: 'a.txt', destination: path.join(outsideDir, 'blocked.txt') }),
    /working directory/,
  )
  assert.match(error.message, /ask the user/)
  assert.equal(await fsp.access(path.join(outsideDir, 'blocked.txt')).then(() => true, () => false), false)
})

await test('deleting the working directory itself is refused', async () => {
  await expectFailure(() => run(tools, 'fs_delete', { path: '.' }), /working directory itself/)
})

await test('drive and volume roots are refused', async () => {
  const loose = makeCtx(root, { confineToWorkingDirectory: false })
  const driveRoot = `${path.parse(root).root}`
  await expectFailure(() => run(loose.tools, 'fs_delete', { path: driveRoot }), /root|drive/)
  if (process.platform === 'win32') {
    await expectFailure(() => run(loose.tools, 'fs_delete', { path: '\\' }), /root|drive/)
  }
})

await test('top-level data directories are refused', async () => {
  const loose = makeCtx(root, { confineToWorkingDirectory: false })
  const driveRoot = path.parse(root).root
  const usersDir = path.join(driveRoot, 'Users')
  await expectFailure(() => run(loose.tools, 'fs_delete', { path: usersDir }), /drive-root level|top-level data directory/)
})

await test('symlinked sources are refused', async () => {
  const link = path.join(root, 'link.txt')
  try {
    await fsp.symlink(path.join(outsideDir, 'secret.txt'), link)
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') return 'skip'
    throw error
  }
  await expectFailure(() => run(tools, 'fs_copy', { path: 'link.txt', destination: 'link-copy.txt' }), /symlinks are not supported/)
})

await test('fs_delete removes a file to the recycle bin', async () => {
  const target = path.join(root, 'sub', 'c.txt')
  const value = await run(tools, 'fs_delete', { path: 'sub/c.txt' })
  console.log(`      summary: ${value.summary}`)
  assert.equal(await fsp.access(target).then(() => true, () => false), false)
  assert.match(value.summary, /Recycle Bin/)
})

await test('fs_delete removes a directory to the recycle bin', async () => {
  const value = await run(tools, 'fs_delete', { path: 'tree-copy' })
  assert.equal(await fsp.access(path.join(root, 'tree-copy')).then(() => true, () => false), false)
  assert.equal(value.kind, 'directory')
})

await test('shell guard blocks destructive verbs', async () => {
  for (const command of [
    'rm -rf build',
    'del /s /q node_modules',
    'Remove-Item -Recurse -Force .\\out',
    'Get-ChildItem . | Remove-Item -Recurse',
    'cmd /c rd /s /q cache',
    'git clean -fdx',
    'move src\\a.txt dst\\a.txt',
    'robocopy src dst /mir',
  ]) {
    const denial = guard({ name: 'pwsh', arguments: { command } })
    assert.ok(denial?.reason, `expected denial for: ${command}`)
    assert.match(denial.reason, /fs_move|fs_delete/)
  }
})

await test('shell guard blocks catastrophic delete shapes', async () => {
  for (const command of [
    'rmdir /s /q "\\"',
    'cmd /c rmdir /s /q "\\"',
    'rd /s /q "D:\\"',
    '$p = "D:\\"; rmdir /s /q "$p"',
    'Remove-Item -Recurse -Force "D:\\"',
    'Remove-Item -Recurse -Force "$p"',
    'del /s /f /q D:\\*',
    'Get-ChildItem D:\\ | Remove-Item -Recurse -Force',
    'format D: /q /y',
    'diskpart /s clean.txt',
    "rmdir '\\' /s",
  ]) {
    const denial = guard({ name: 'pwsh', arguments: { command } })
    assert.ok(denial?.reason, `expected denial for: ${command}`)
    assert.equal(denial.info?.code, 'FS_CATASTROPHIC_DELETE', `expected the catastrophic code for: ${command}`)
    assert.match(denial.reason, /fs_delete/)
  }
})

await test('shell guard keeps ordinary deletes on the normal message', async () => {
  const denial = guard({ name: 'pwsh', arguments: { command: 'Remove-Item -Force .\\build\\out.txt' } })
  assert.ok(denial?.reason)
  assert.notEqual(denial.info?.code, 'FS_CATASTROPHIC_DELETE')
})

await test('shell guard allows benign commands', async () => {
  for (const command of [
    'npm run build',
    'git commit -m "fix; rm bug in parser"',
    'Get-ChildItem .',
    'node -e "console.log(1)"',
    'git status',
  ]) {
    assert.equal(guard({ name: 'pwsh', arguments: { command } }), undefined, `unexpected denial: ${command}`)
  }
})

await test('shell guard ignores non-shell tools', async () => {
  assert.equal(guard({ name: 'read', arguments: { file_path: 'rm -rf' } }), undefined)
})

await test('entry limit refuses oversized trees before touching them', async () => {
  const { tools: limitedTools } = makeCtx(root, { maxEntries: 3 })
  await expectFailure(() => run(limitedTools, 'fs_delete', { path: 'tree' }), /more than 3 entries/)
  assert.equal(await fsp.access(path.join(root, 'tree')).then(() => true, () => false), true)
})

await test('audit trail records operations', async () => {
  const log = path.join(root, '.dsh', 'fs-operator', 'history.jsonl')
  const lines = (await fsp.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(lines.length >= 3)
  assert.ok(lines.every((line) => typeof line.at === 'string' && typeof line.tool === 'string'))
  assert.ok(lines.some((line) => line.tool === 'fs_rename' && line.ok === true))
})

await test('fs_list reports entries with kind and size', async () => {
  await fsp.mkdir(path.join(root, 'listme', 'nested'), { recursive: true })
  await fsp.writeFile(path.join(root, 'listme', 'x.txt'), 'abc')
  const value = await run(tools, 'fs_list', { path: 'listme' })
  assert.equal(value.kind, 'directory')
  assert.equal(value.entries, 2)
  const file = value.items.find((item) => item.name === 'x.txt')
  const dir = value.items.find((item) => item.name === 'nested')
  assert.equal(file.kind, 'file')
  assert.equal(file.size, 3)
  assert.equal(dir.kind, 'directory')
})

await test('fs_list defaults to the working directory', async () => {
  const value = await run(tools, 'fs_list', {})
  assert.equal(value.path, root)
  assert.ok(value.entries >= 1)
})

await test('fs_stat distinguishes file and directory', async () => {
  const file = await run(tools, 'fs_stat', { path: 'listme/x.txt' })
  assert.equal(file.kind, 'file')
  assert.equal(file.size, 3)
  const dir = await run(tools, 'fs_stat', { path: 'listme' })
  assert.equal(dir.kind, 'directory')
  assert.equal(dir.entries, 2)
  await expectFailure(() => run(tools, 'fs_stat', { path: 'missing-path' }), /does not exist/)
})

await test('fs_hash computes sha256 and md5', async () => {
  const value = await run(tools, 'fs_hash', { path: 'listme/x.txt' })
  assert.equal(value.algorithm, 'sha256')
  assert.equal(value.digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(value.bytes, 3)
  const md5 = await run(tools, 'fs_hash', { path: 'listme/x.txt', algorithm: 'md5' })
  assert.equal(md5.algorithm, 'md5')
  assert.equal(md5.digest, '900150983cd24fb0d6963f7d28e17f72')
  await expectFailure(() => run(tools, 'fs_hash', { path: 'listme' }), /regular file/)
})

await test('fs_mkdir creates nested directories and refuses a duplicate', async () => {
  const value = await run(tools, 'fs_mkdir', { path: 'made/deep', recursive: true })
  assert.equal(value.path, path.join(root, 'made', 'deep'))
  assert.equal(await fsp.access(path.join(root, 'made', 'deep')).then(() => true, () => false), true)
  await expectFailure(() => run(tools, 'fs_mkdir', { path: 'made/deep', recursive: true }), /already exists/)
})

await test('fs_mkdir without recursive refuses a missing parent', async () => {
  await expectFailure(() => run(tools, 'fs_mkdir', { path: 'no/parent/dir' }), /parent directory does not exist/)
})

await test('fs_mkdir honors a read-only policy', async () => {
  const ro = makeCtx(root, {}, { mode: 'read-only', workspaceRoot: root })
  await expectFailure(() => run(ro.tools, 'fs_mkdir', { path: 'nope' }), /read-only/)
})

await test('a read-only policy refuses writes', async () => {
  const ro = makeCtx(root, {}, { mode: 'read-only', workspaceRoot: root })
  await expectFailure(() => run(ro.tools, 'fs_delete', { path: 'a.txt' }), /read-only/)
  await expectFailure(() => run(ro.tools, 'fs_copy', { path: 'a.txt', destination: 'ro-copy.txt' }), /read-only/)
})

await test('a workspace-write policy confines writes to its roots', async () => {
  const ww = makeCtx(root, {}, { mode: 'workspace-write', workspaceRoot: root })
  const value = await run(ww.tools, 'fs_copy', { path: 'a.txt', destination: 'ww-copy.txt' })
  assert.equal(value.destination, path.join(root, 'ww-copy.txt'))
  await expectFailure(
    () => run(ww.tools, 'fs_copy', { path: 'a.txt', destination: path.join(outsideDir, 'ww.txt') }),
    /does not allow writing/,
  )
})

await test('a danger-full-access policy allows writes outside the working directory', async () => {
  const full = makeCtx(root, {}, { mode: 'danger-full-access', workspaceRoot: root })
  const value = await run(full.tools, 'fs_copy', { path: 'a.txt', destination: path.join(outsideDir, 'full.txt') })
  assert.equal(value.destination, path.join(outsideDir, 'full.txt'))
  assert.equal(await fsp.readFile(path.join(outsideDir, 'full.txt'), 'utf8'), 'hello')
  await run(full.tools, 'fs_delete', { path: path.join(outsideDir, 'full.txt') })
  assert.equal(await fsp.access(path.join(outsideDir, 'full.txt')).then(() => true, () => false), false)
})

await test('even danger-full-access refuses a directory that contains the working directory', async () => {
  const full = makeCtx(root, {}, { mode: 'danger-full-access', workspaceRoot: root })
  await expectFailure(() => run(full.tools, 'fs_delete', { path: base }), /contains the working directory/)
})

await test('even danger-full-access refuses drive-root-level deletes', async () => {
  if (process.platform !== 'win32') return 'skip'
  const full = makeCtx(root, {}, { mode: 'danger-full-access', workspaceRoot: root })
  const usersDir = path.join(path.parse(root).root, 'Users')
  await expectFailure(() => run(full.tools, 'fs_delete', { path: usersDir }), /drive-root level/)
})

await test('even danger-full-access refuses operating-system files', async () => {
  if (process.platform !== 'win32') return 'skip'
  const full = makeCtx(root, {}, { mode: 'danger-full-access', workspaceRoot: root })
  const hosts = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
  await expectFailure(() => run(full.tools, 'fs_delete', { path: hosts }), /operating-system files/)
})

await test('the shell guard blocks direct .NET deletion APIs', async () => {
  const denial = guard({
    name: 'pwsh',
    arguments: { command: "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('C:\\Users\\x','OnlyErrorDialogs','SendToRecycleBin')" },
  })
  assert.ok(denial?.reason)
  assert.match(denial.reason, /fs_delete/)
})

console.log(`\n${passed} checks passed, ${skipped} skipped${canSpawn ? '' : ' (child processes blocked here; recycle-bin path needs in-app verification)'}`)
if (process.exitCode === undefined) {
  await fsp.rm(base, { recursive: true, force: true })
} else {
  console.log(`test data kept at ${base}`)
}
