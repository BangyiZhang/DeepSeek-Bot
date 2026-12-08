// Check a packaged app: copy files that end in .asar with its copy of a user's folders, process an image with its sharp, convert a Word document with its LibreOffice engine, then start it on throwaway folders with the ds-bot mock model, choose a model,
// send a message, wait for the reply, then close the window the way a user does: the window hides
// and the app goes on. The window comes back when the app is started again, and the app ends the
// way the tray's Quit ends it. Fails on a page error or a non-zero exit.
// Usage: node scripts/check-packed.mjs [app executable] [screenshot.png]
// The executable defaults to the one that `npm run pack` or `npm run dist` writes into dist-pack/.
import { spawn, spawnSync } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import { hostExecutable } from '../src/host-process.mjs'
import { APP_ID, mockKeychainArgs } from '../src/legacy.mjs'
import { collectMacAppExecutables, deriveMachOUuid, formatUuid, readMachOUuids } from './macho-uuid.mjs'

const EXPECTED_MAC_HELPER_SUFFIXES = [' Helper', ' Helper (GPU)', ' Helper (Plugin)', ' Helper (Renderer)']

function verifyMacMachOUuids(executablePath) {
  const productFilename = basename(executablePath)
  const appPath = resolve(executablePath, '..', '..', '..')
  const targets = collectMacAppExecutables(appPath, productFilename)
  const foundIds = new Set(targets.map(target => target.binaryId))
  const expectedIds = [
    `Contents/MacOS/${productFilename}`,
    ...EXPECTED_MAC_HELPER_SUFFIXES.map(suffix => `Contents/Frameworks/${productFilename}${suffix}.app/Contents/MacOS/${productFilename}${suffix}`),
  ]
  const missingHelpers = expectedIds.filter(id => !foundIds.has(id))
  if (missingHelpers.length > 0) {
    throw new Error(`missing expected macOS executables: ${missingHelpers.join(', ')}`)
  }
  const verified = []
  for (const { filePath, binaryId } of targets) {
    const slices = readMachOUuids(readFileSync(filePath))
    for (const slice of slices) {
      const expected = formatUuid(deriveMachOUuid({ appId: APP_ID, binaryId, cpuType: slice.cpuType, cpuSubType: slice.cpuSubType }))
      if (slice.uuidString !== expected) {
        throw new Error(`${binaryId} LC_UUID is ${slice.uuidString}, expected ${expected}`)
      }
      verified.push(`${binaryId}=${slice.uuidString}`)
    }
  }
  return verified
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const [given, shotFile] = process.argv.slice(2)
const executable = given || packedExecutable()

function packedExecutable() {
  const out = join(root, 'dist-pack')
  if (process.platform === 'win32') return join(out, 'win-unpacked', 'DS Bot.exe')
  // executableName in electron-builder.yml.
  if (process.platform === 'linux') return join(out, 'linux-unpacked', 'dsbot')
  const dir = ['mac-arm64', 'mac'].find(name => existsSync(join(out, name))) ?? 'mac'
  return join(out, dir, 'DS Bot.app', 'Contents', 'MacOS', 'DS Bot')
}

if (!existsSync(executable)) {
  console.error(`check-packed: no app at ${executable}. Run npm run pack first.`)
  process.exit(2)
}

// The Office payload sits next to the asar as extraResources, and the LibreOffice Kit CLI is a
// plain file in the unpacked tree; without them the app's Office skills and tools cannot run.
{
  const resources = process.platform === 'darwin' ? join(dirname(executable), '..', 'Resources') : join(dirname(executable), 'resources')
  const windows = process.platform === 'win32'
  const unpacked = process.platform === 'linux' ? 'app' : 'app.asar.unpacked'
  const required = [
    'primary-runtime/runtime.json',
    join('primary-runtime', 'dependencies', 'python', ...(windows ? ['python.exe'] : ['bin', 'python3'])),
    join('primary-runtime', 'dependencies', 'node', 'bin', windows ? 'node.exe' : 'node'),
    join('office-skills', 'office', 'SKILL.md'),
    join(unpacked, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js'),
    join(unpacked, 'node_modules', 'ds-bot', 'office.js'),
  ]
  const missing = required.filter((entry) => !existsSync(join(resources, entry)))
  // macOS carries the signed "DSH Computer Use" helper outside the asar, in a
  // hash-named folder; find it by its name rather than the changing hash.
  if (process.platform === 'darwin') {
    const rootDir = join(resources, unpacked, 'node_modules', '@deepseek-ai', 'dsh-experimental-cua-macos', 'native', 'bin')
    const dirs = existsSync(rootDir) ? readdirSync(rootDir) : []
    const helper = dirs.flatMap(dir => {
      const here = join(rootDir, dir)
      return existsSync(here) ? readdirSync(here).map(hash => join(here, hash, 'DSH Computer Use.app')) : []
    }).find(entry => existsSync(entry))
    if (helper === undefined) missing.push(join(unpacked, 'node_modules', '@deepseek-ai', 'dsh-experimental-cua-macos', 'native', 'bin', '<arch>', '<hash>', 'DSH Computer Use.app'))
  }
  if (missing.length > 0) {
    console.error(`check-packed: FAILED: missing from ${resources}:\n  ${missing.join('\n  ')}`)
    process.exit(1)
  }
  if (process.platform === 'darwin') {
    try {
      const verified = verifyMacMachOUuids(executable)
      console.log(`check-packed: macOS LC_UUID verified on ${String(verified.length)} slice(s) (${verified.join(', ')})`)
    } catch (error) {
      console.error(`check-packed: FAILED: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
  }
}

const work = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'ds-bot-packed-')))
mkdirSync(join(work, 'home'))
mkdirSync(join(work, 'home', 'profiles', 'ds-bot'), { recursive: true })
writeFileSync(join(work, 'home', 'profiles', 'ds-bot', 'cordis.patch.yml'), '- id: bot\n  config:\n    localCodex: false\n    localAntigravity: false\n    updateCheck: false\n    diagnosticsFile: false\n')
mkdirSync(join(work, 'workspace'))
writeFileSync(join(work, 'workspace', 'chat-facts.txt'), 'DURABLE_CHAT_FIXTURE_FACT: isolated confirmation fixture.\n')
mkdirSync(join(work, 'shell'))
// CDP cannot answer the native first-close dialog. The notice has its own tests; this check
// exercises hiding and reopening a window after the user has acknowledged it.
writeFileSync(join(work, 'shell', 'tray-close-acknowledged'), '')
const children = []

function stopChildren() {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    // On Windows a plain kill ends only the main process; /T takes the Host and Electron's helpers along.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else child.kill()
  }
}

// An app that hangs, for example behind its error box, must not hold up CI.
setTimeout(() => {
  console.error('check-packed: FAILED: gave up after 8 minutes')
  stopChildren()
  process.exit(1)
}, 8 * 60_000).unref()

// Run from inside this checkout, the app would find a module that the build left out in the
// checkout's own node_modules, so the check runs a copy of the app from the throwaway folder.
function outsideCheckout(file) {
  const fromCheckout = relative(resolve(root, '..'), file)
  if (fromCheckout.startsWith('..') || isAbsolute(fromCheckout)) return file
  const appDir = process.platform === 'darwin' ? resolve(file, '..', '..', '..') : dirname(file)
  const copy = join(work, basename(appDir))
  cpSync(appDir, copy, { recursive: true, verbatimSymlinks: true })
  console.log(`check-packed: runs a copy of ${appDir} in ${work}`)
  return join(copy, relative(appDir, file))
}

// The copy that the import and the data move share, in Electron's own fs, which plain Node and so
// the tests do not have: a user's files that end in .asar arrive as they are and can be removed.
function checkAsarCopy(app) {
  const resources = process.platform === 'darwin' ? resolve(app, '..', '..', 'Resources') : join(dirname(app), 'resources')
  const tree = join(resources, process.platform === 'linux' ? 'app' : 'app.asar', 'src', 'copy-tree.mjs')
  const result = spawnSync(app, ['-e', `
    const assert = require('node:assert/strict')
    const { join } = require('node:path')
    const { pathToFileURL } = require('node:url')
    const work = ${JSON.stringify(join(work, 'asar-copy'))}
    // asar's own format: two size headers, the length of the JSON, the JSON padded to 4 bytes, the files.
    const json = Buffer.from(JSON.stringify({ files: { 'f.txt': { size: 2, offset: '0' } } }))
    const padded = Math.ceil(json.length / 4) * 4
    const archive = Buffer.alloc(16 + padded + 2)
    for (const [at, size] of [[0, 4], [4, 8 + padded], [8, 4 + padded], [12, json.length]]) archive.writeUInt32LE(size, at)
    json.copy(archive, 16)
    archive.write('hi', 16 + padded)
    import(pathToFileURL(${JSON.stringify(tree)}).href).then(async ({ copyTree, disk }) => {
      assert.ok(process.versions.electron, 'this check needs Electron')
      const files = { 'valid.asar': archive, 'junk.asar': Buffer.from('no archive'), 'folder.asar/in.txt': Buffer.from('in') }
      for (const [name, content] of Object.entries(files)) {
        disk.mkdirSync(join(work, 'from', name, '..'), { recursive: true })
        disk.writeFileSync(join(work, 'from', name), content)
      }
      assert.deepEqual(await copyTree(join(work, 'from'), join(work, 'to'), { skip: true }), [])
      for (const [name, content] of Object.entries(files)) assert.ok(disk.readFileSync(join(work, 'to', name)).equals(content), name)
      await disk.promises.rm(join(work, 'to'), { recursive: true })
      assert.equal(disk.existsSync(join(work, 'to')), false)
      console.log('check-packed: files that end in .asar are copied as they are')
    }).catch((error) => { console.error(error); process.exit(1) })
  `], { cwd: work, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' }, encoding: 'utf8', timeout: 60_000 })
  if (result.error || result.status !== 0) throw new Error(`the .asar copy check failed (exit ${String(result.status)}): ${result.error?.message ?? result.stderr}`)
  console.log(result.stdout.trim())
}

// Run a script with the Host's runtime and the app's dependencies as the Host loads them,
// outside the checkout and not with the CI runner's Node.
function runInHost(app, what, script, timeout) {
  const resources = process.platform === 'darwin' ? resolve(app, '..', '..', 'Resources') : join(dirname(app), 'resources')
  const linux = process.platform === 'linux'
  const prelude = `
    const assert = require('node:assert/strict')
    const { createRequire } = require('node:module')
    ${linux ? "assert.equal(process.versions.electron, undefined, 'the Linux Host must not run in Electron')" : ''}
    const appRequire = createRequire(${JSON.stringify(join(resources, linux ? 'app' : 'app.asar', 'package.json'))})
  `
  const result = spawnSync(linux ? hostExecutable(resources) : app, ['-e', prelude + script], {
    cwd: work, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    encoding: 'utf8', timeout,
  })
  if (result.error || result.status !== 0) throw new Error(`packaged ${what} failed (exit ${String(result.status)}, signal ${String(result.signal)}): ${result.error?.message ?? ''}\n${result.stderr ?? ''}`)
  console.log(result.stdout.trim())
}

function checkSharp(app) {
  runInHost(app, 'sharp', `
    const sharp = appRequire('sharp')
    ;(async () => {
      const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ff0000' } }).png().toBuffer()
      const { data, info } = await sharp(image).resize(2, 2).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      assert.equal(info.width, 2)
      assert.equal(info.height, 2)
      assert.deepEqual([...data], Array.from({ length: 4 }, () => [255, 0, 0]).flat())
      console.log('check-packed: sharp image processing passed (libvips ' + sharp.versions.vips + ')')
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `, 30_000)
}

// A zip archive of stored (uncompressed) files.
function zip(files) {
  const records = []
  const directory = []
  let offset = 0
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path)
    const data = Buffer.from(text)
    // The fields that the local header and the directory entry share: zip 2.0, stored, dated 1980-01-01.
    const shared = Buffer.alloc(26)
    shared.writeUInt16LE(20, 0)
    shared.writeUInt16LE(0x21, 8)
    shared.writeUInt32LE(crc32(data), 10)
    shared.writeUInt32LE(data.length, 14)
    shared.writeUInt32LE(data.length, 18)
    shared.writeUInt16LE(name.length, 22)
    const local = Buffer.alloc(4)
    local.writeUInt32LE(0x04034b50)
    const entry = Buffer.alloc(6)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    const entryEnd = Buffer.alloc(14)
    entryEnd.writeUInt32LE(offset, 10)
    records.push(local, shared, name, data)
    directory.push(entry, shared, entryEnd, name)
    offset += local.length + shared.length + name.length + data.length
  }
  const listing = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(listing.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...records, listing, end])
}

function wordDocument(text) {
  return zip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  })
}

// File previews convert Office files with the LibreOffice engine, a program that the kit
// resolves and starts. From inside the asar it cannot start, and every preview fails (#679).
function checkOffice(app) {
  const folder = join(work, 'office')
  mkdirSync(folder)
  const input = join(folder, 'check.docx')
  const output = join(folder, 'check.pdf')
  writeFileSync(input, wordDocument('packaged app check'))
  runInHost(app, 'Office conversion', `
    const { readFileSync } = require('node:fs')
    const { pathToFileURL } = require('node:url')
    ;(async () => {
      const kit = await import(pathToFileURL(appRequire.resolve('@deepseek-ai/libreoffice-kit')).href)
      const { backend } = await kit.discoverRuntime()
      const converter = await kit.createConverter({ fontMetadataCacheDirectory: ${JSON.stringify(join(folder, 'fonts'))} })
      try {
        await converter.render({ inputPath: ${JSON.stringify(input)}, outputPath: ${JSON.stringify(output)} })
      } finally {
        await converter.dispose()
      }
      assert.equal(readFileSync(${JSON.stringify(output)}).subarray(0, 5).toString('latin1'), '%PDF-')
      console.log('check-packed: Office conversion passed (' + backend + ' engine)')
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `, 180_000)
}

// The browser plugins drive the app's own browser through Playwright; without it in the package
// every browser tool failed before it did anything.
function checkPlaywright(app) {
  runInHost(app, 'Playwright', `
    const { chromium } = createRequire(appRequire.resolve('ds-bot/package.json'))('playwright-core')
    assert.equal(typeof chromium.connectOverCDP, 'function')
    console.log('check-packed: the browser plugins find Playwright')
  `, 30_000)
}

// Computer use on Windows loads the Cua Driver SDK's DLL by a path that the SDK derives from its
// own module; a module inside the asar gives a path that Windows' loader cannot open (#1025).
// The SDK is found the way the provider's import finds it, then asked for its tools.
function checkComputerUse(app) {
  runInHost(app, 'computer use driver', `
    const { existsSync } = require('node:fs')
    const { join } = require('node:path')
    const { pathToFileURL } = require('node:url')
    ;(async () => {
      const provider = appRequire.resolve('@deepseek-ai/dsh-experimental-computer-use-cua-driver-native')
      const sdk = createRequire(provider).resolve.paths('@trycua/cua-driver')
        .map(dir => join(dir, '@trycua', 'cua-driver')).find(dir => existsSync(join(dir, 'package.json')))
      assert.ok(sdk !== undefined, 'the provider finds no @trycua/cua-driver')
      assert.ok(!/[\\\\/]app\\.asar[\\\\/]/u.test(sdk), 'the Cua Driver SDK is inside the asar: ' + sdk)
      const { CuaDriver } = await import(pathToFileURL(join(sdk, 'dist', 'index.js')).href)
      const driver = CuaDriver.create(undefined)
      const { tools } = JSON.parse(await driver.listToolsJson())
      assert.ok(tools.length > 0, 'the Cua Driver lists no tools')
      await driver.shutdown?.()
      console.log('check-packed: the Cua Driver loads from ' + sdk + ' and lists ' + tools.length + ' tools')
    })().then(() => process.exit(process.exitCode ?? 0), error => { console.error(error); process.exit(1) })
  `, 60_000)
}

function startMock() {
  const mock = spawn(process.execPath, [join(root, '..', 'ds-bot', 'dev', 'mock-llm.mjs')], {
    env: { ...process.env, MOCK_PORT: '0', MOCK_LOG: join(work, 'mock.log') }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(mock)
  return new Promise((done, reject) => {
    let text = ''
    mock.stdout.setEncoding('utf8')
    mock.stdout.on('data', (chunk) => {
      text += chunk
      const url = /http:\/\/127\.0\.0\.1:\d+\/v1/u.exec(text)?.[0]
      if (url) done(url)
    })
    mock.once('exit', (code) => { reject(new Error(`check-packed: the mock model stopped (exit ${String(code)})`)) })
  })
}

// Let the OS avoid occupied and reserved ports instead of guessing a fixed range.
async function freePort() {
  const server = createServer()
  await new Promise((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const { port } = server.address()
  await new Promise((done, reject) => { server.close(error => error ? reject(error) : done()) })
  return port
}

async function appPage(port, deadline, main = false) {
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${String(port)}/json/list`)).json()
      const page = targets.find(target => main ? target.type === 'node' : target.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//u.test(target.url))
      if (page) return page
    } catch {
      // The debugging port is not listening yet.
    }
    await sleep(500)
  }
  throw new Error('the app window did not appear')
}

// The Host goes on while the window is hidden: its port answers.
async function hostAlive() {
  const { port } = JSON.parse(readFileSync(join(work, 'shell', 'host-port.json'), 'utf8'))
  await new Promise((done, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); done() })
    socket.once('error', reject)
  })
}

// The tray's Quit ends the app. The check cannot click the tray icon, so it asks the browser
// target of the debugging port to close, which ends the app gracefully.

function devtools(url, problems) {
  const socket = new WebSocket(url)
  const pending = new Map()
  let next = 1
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.method === 'Runtime.exceptionThrown') problems.push(`exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`)
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') problems.push(`console.error: ${message.params.args.map(arg => arg.value ?? arg.description).join(' ')}`)
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') problems.push(`log: ${message.params.entry.text} ${message.params.entry.url ?? ''}`)
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  const opened = new Promise((done, reject) => {
    socket.addEventListener('open', done, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  const call = (method, params = {}) => new Promise((done, reject) => {
    const id = next++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`the window did not answer ${method}`))
    }, 30_000)
    const settle = action => (value) => { clearTimeout(timer); action(value) }
    pending.set(id, { resolve: settle(done), reject: settle(reject) })
    socket.send(JSON.stringify({ id, method, params }))
  })
  return { opened, call, close: () => { socket.close() } }
}

// material.css and macos.css style the app's own frame; every rule must still match an element
// on every platform so selector drift shows here rather than as a broken window. The page is
// not in fullscreen here, so html:not([data-fullscreen]) is stripped before checking.
const frameSheets = ['material.css', 'macos.css']
// A rule that only ever matches a view the team first screen does not show cannot be judged
// here: the Classic Agent bar mounts lazily (#2953), so a rule styling it would read as stale
// drift. Such a rule says so in a comment right above it; the marker survives into the prelude
// as a sentinel, which keeps the position intact for the rule splitting below.
const FRAME_SKIP_MARKER = 'check-packed: skip-frame-check'
const FRAME_SKIP_SENTINEL = '\u0000skip\u0000'
function frameRules(file) {
  const css = readFileSync(join(root, 'src', file), 'utf8').replace(/\/\*([\s\S]*?)\*\//gu, (all, body) => (body.includes(FRAME_SKIP_MARKER) ? FRAME_SKIP_SENTINEL : ''))
  const rules = []
  const skipped = []
  for (const [, prelude] of css.matchAll(/([^{}]+)\{/gu)) {
    const marked = prelude.includes(FRAME_SKIP_SENTINEL)
    const selectors = prelude.split(',')
      .map(selector => selector.replaceAll(FRAME_SKIP_SENTINEL, '').trim().replace(/::(?:before|after)$/u, '').replace(/^html(?::not\(\[data-fullscreen\]\))?\s*/u, ''))
      .filter(selector => selector !== '' && selector !== 'body')
    if (selectors.length === 0) continue
    if (marked) skipped.push(selectors)
    else rules.push(selectors)
  }
  return { rules, skipped }
}

async function checkBotBrowser(evaluate, until, botId) {
  const tabId = 'packaged-browser-probe'
  const args = `${JSON.stringify(botId)}, ${JSON.stringify(tabId)}`
  await evaluate(`window.dsBotApp.browser.views.create(${args}, 'about:blank')`)
  try {
    await until(`window.dsBotApp.browser.views.sync(${JSON.stringify(botId)}).then(tabs => tabs.some(tab => tab.tabId === ${JSON.stringify(tabId)} && tab.url === 'about:blank' && !tab.loading))`, 'the native Bot browser')
    await evaluate(`window.dsBotApp.browser.views.place(${JSON.stringify(tabId)}, { left: 100, top: 100, width: 320, height: 240 }, true)`)
    const url = await evaluate(`window.dsBotApp.browser.views.read(${args}, 'location.href')`)
    if (url !== 'about:blank') throw new Error('the native Bot browser did not load its isolated page')
    await evaluate(`window.dsBotApp.browser.views.hold(${JSON.stringify(botId)}, true)`)
    await evaluate(`window.dsBotApp.browser.views.hold(${JSON.stringify(botId)}, false)`)
  } finally {
    await evaluate(`window.dsBotApp.browser.views.close(${args})`)
  }
  const remaining = await evaluate(`window.dsBotApp.browser.views.sync(${JSON.stringify(botId)})`)
  if (remaining.some(tab => tab.tabId === tabId)) throw new Error('the native Bot browser did not close')
  console.log('check-packed: native Bot browser creation, rendering, takeover and cleanup passed')
}

async function checkMessageSpacing(evaluate) {
  const messages = await evaluate(`(() => {
    // A user message is .bt-ubody, or the host's own bubble inside .bt-uhost (user-message.js).
    return [...document.querySelectorAll('[data-chat-flow] .bt-bubble,[data-chat-flow] .bt-ubody,[data-chat-flow] .bt-uhost [class*="_bubble"]')].map(node => {
      const rect = node.getBoundingClientRect()
      // A sent time sits under a message's last bubble and belongs to that message.
      const stack = node.closest('.bt-astack,.bt-ustack')
      const time = stack?.querySelector(':scope > .bt-utime')
      const last = stack ? [...stack.querySelectorAll('.bt-bubble,.bt-ubody,.bt-uhost [class*="_bubble"]')].at(-1) === node : false
      const bottom = time && last ? Math.max(rect.bottom, time.getBoundingClientRect().bottom) : rect.bottom
      return { kind: node.closest('[data-chat-flow-kind]')?.getAttribute('data-chat-flow-kind'), top: rect.top, bottom, height: rect.height }
    }).filter(message => message.height > 0)
  })()`)
  const user = messages.findIndex(message => message.kind === 'user')
  const before = messages[user - 1], after = messages[user + 1]
  if (!before || !after || before.kind !== 'assistant-step' || after.kind !== 'assistant-step'
    || Math.abs(messages[user].top - before.bottom - 12) > 0.5 || Math.abs(after.top - messages[user].bottom - 12) > 0.5) {
    throw new Error(`message spacing must be balanced around the user reply: ${JSON.stringify(messages)}`)
  }
  if (messages.some((message, index) => index > 0 && message.kind === 'assistant-step' && messages[index - 1].kind === 'assistant-step'
    && Math.abs(message.top - messages[index - 1].bottom - 4) > 0.5)) {
    throw new Error(`continuous Bot bubbles lost their compact grouping: ${JSON.stringify(messages)}`)
  }
  console.log('check-packed: balanced message spacing passed (12px between speakers, 4px within a reply)')
}

async function checkSelectionReply(cdp, evaluate, until) {
  const selected = await evaluate(`(() => {
    const bubble = document.querySelector('.bt-bubble')
    const walk = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
    let node
    while (node = walk.nextNode()) {
      if (node.textContent.trim().length < 12 || node.parentElement.closest('button')) continue
      const range = document.createRange()
      range.setStart(node, 2); range.setEnd(node, 10)
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      return selection.toString()
    }
    throw new Error('No selectable fixture text')
  })()`)
  await until("!!document.querySelector('.bt-selection-reply:not([data-leaving]) button')", 'the selected-text reply action')
  await evaluate("document.querySelector('.bt-selection-reply button').click()")
  const editor = "document.querySelector('[role=textbox][contenteditable=true]')"
  await until(`${editor}.innerText.includes(${JSON.stringify(`> ${selected}`)})`, 'only the selected text reaching the quote composer')
  if ((await evaluate(`${editor}.innerText`)).trim() !== `> ${selected}`.trim()) throw new Error('The selection reply included unselected message text')
  const modifiers = process.platform === 'darwin' ? 4 : 2
  for (const type of ['keyDown', 'keyUp']) await cdp.call('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers, windowsVirtualKeyCode: 65 })
  for (const type of ['keyDown', 'keyUp']) await cdp.call('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
  await until(`${editor}.innerText.trim() === ''`, 'the quote draft clearing without being sent')
  console.log('check-packed: selected-text reply and composer insertion passed')
}

async function checkHeaderPill(cdp, evaluate, until) {
  const originalDark = await evaluate("matchMedia('(prefers-color-scheme: dark)').matches")
  const collapsed = "document.querySelector('.bt-leftcol')?.dataset.left === 'rail'"
  const toggle = async () => {
    await evaluate(`(() => {
      const button = document.querySelector('.bt-side-collapse,.bt-title-toggle')
      if (!button) throw new Error('missing left sidebar toggle')
      button.click()
    })()`)
  }
  const measure = async (isCollapsed, hover, detailsOpen = false) => {
    const deadline = Date.now() + 10_000
    let state
    do {
      const point = await evaluate(`(() => {
        const rect = document.querySelector('.bt-pill').getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, hovered: document.querySelector('.bt-pill').matches(':hover') }
      })()`)
      await evaluate('document.activeElement?.blur()')
      if (point.hovered !== hover) await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover ? point.x : 1100, y: hover ? point.y : 800 })
      // The sidebar spring moves the pill after its collapsed attribute changes.
      // Re-target its current bounds and wait for actual hover and final geometry.
      await sleep(100)
      state = await evaluate(`(() => {
        const pill = document.querySelector('.bt-pill')
        const avatar = pill.querySelector('.bt-pill-avatar')
        const name = pill.querySelector('.bt-pill-name')
        const go = pill.querySelector('.bt-pill-go')
        const memory = pill.querySelector('.bt-pill-mem')
        const rect = name.getBoundingClientRect()
        const path = go.querySelector('path')
        const glyphLeft = new DOMPoint(path.getBBox().x, 0).matrixTransform(path.getScreenCTM()).x
        return {
          hovered: pill.matches(':hover'), focused: pill.matches(':focus-visible'), expanded: pill.getAttribute('aria-expanded'),
          avatar: getComputedStyle(avatar).display !== 'none',
          avatarSize: [avatar.offsetWidth, avatar.offsetHeight],
          name: name.textContent.trim(), nameWidth: rect.width,
          gap: rect.left - avatar.getBoundingClientRect().right,
          cssGap: getComputedStyle(pill).columnGap,
          memoryWidth: memory.getBoundingClientRect().width, memoryMargin: getComputedStyle(memory).marginLeft,
          goWidth: go.getBoundingClientRect().width, goMargin: getComputedStyle(go).marginLeft,
          goGap: go.getBoundingClientRect().left - rect.right, glyphGap: glyphLeft - rect.right,
        }
      })()`)
      const showChevron = hover && !detailsOpen
      const good = state.hovered === hover && !state.focused && state.expanded === String(detailsOpen)
        && state.avatar && state.name.length > 0 && state.nameWidth > 0
        && state.cssGap === '4px' && state.avatarSize.every(size => size === 24) && Math.abs(state.gap - 4) < 0.5
        && state.memoryWidth === 0 && state.memoryMargin === '-4px'
        && (showChevron ? state.goWidth === 10 && state.goMargin === '-2px' && Math.abs(state.goGap - 2) < 0.5 && state.glyphGap <= 6
          : state.goWidth === 0 && state.goMargin === '-4px')
      if (good) return
    } while (Date.now() < deadline)
    throw new Error(`header pill layout (collapsed=${isCollapsed}, hover=${hover}, details=${detailsOpen}): ${JSON.stringify(state)}`)
  }
  try {
    await cdp.call('Page.bringToFront')
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false })
    for (const dark of [false, true]) {
      // These are final-geometry checks; native background windows can throttle
      // animation frames while another app has focus.
      await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
      await until(`document.body.hasAttribute('data-ds-dark-theme') === ${dark}`, 'the color scheme')
      if (await evaluate(collapsed)) await toggle()
      await until(`!(${collapsed})`, 'the expanded Chief selection')
      const selection = await evaluate(`(() => {
        const style = getComputedStyle(document.querySelector('.bt-tile[aria-current="page"]'))
        return { shadow: style.boxShadow, border: style.borderTopWidth, background: style.backgroundColor }
      })()`)
      if (selection.shadow !== 'none' || selection.border !== '0px' || selection.background === 'rgba(0, 0, 0, 0)') {
        throw new Error(`Chief selection must have a background without a ring: ${JSON.stringify(selection)}`)
      }
      for (const isCollapsed of [false, true]) {
        if (await evaluate(collapsed) !== isCollapsed) await toggle()
        await until(isCollapsed ? collapsed : `!(${collapsed})`, 'the sidebar state')
        for (const hover of [false, true]) await measure(isCollapsed, hover)
        await evaluate("document.querySelector('.bt-pill').click()")
        await until("document.querySelector('.bt-pill').getAttribute('aria-expanded') === 'true'", 'open conversation details')
        for (const hover of [false, true]) await measure(isCollapsed, hover, true)
        await evaluate("document.querySelector('.bt-pill').click()")
        await until("document.querySelector('.bt-pill').getAttribute('aria-expanded') === 'false'", 'close conversation details')
        await measure(isCollapsed, true)
        if (shotFile) {
          const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' })
          const target = resolve(`${shotFile.replace(/\.png$/u, '')}-header-${dark ? 'dark' : 'light'}-${isCollapsed ? 'collapsed' : 'expanded'}.png`)
          writeFileSync(target, Buffer.from(data, 'base64'))
          console.log(`check-packed: saved ${target}`)
        }
      }
    }
    // Left navigation layout must not change the details cue or hide the avatar.
    await toggle()
    await until(`!(${collapsed})`, 'the expanded sidebar')
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 650, height: 900, deviceScaleFactor: 1, mobile: false })
    await until(collapsed, 'responsive sidebar collapse')
    await measure(true, false)
    await toggle()
    await until(`!(${collapsed})`, 'manual narrow sidebar expansion')
    await measure(false, true)
    console.log('check-packed: details-only chevron, persistent avatar and borderless Chief selection passed in both themes and responsive sidebar states')
  } finally {
    await cdp.call('Emulation.clearDeviceMetricsOverride')
    await cdp.call('Emulation.setEmulatedMedia', { features: [] })
    await until(`document.body.hasAttribute('data-ds-dark-theme') === ${originalDark}`, 'the original color scheme')
    await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
  }
}

// The fork's own packaged checks, run in the team window after the chat check:
// the Bot browser, durable task cards and the unified Tasks page.
async function forkChecks(cdp, { evaluate, until, main }) {
  const selection = await evaluate(`(() => {
    const tile = document.querySelector('.bt-tile[aria-current="page"]')
    if (!tile) return null
    const style = getComputedStyle(tile)
    return { shadow: style.boxShadow, border: style.borderTopWidth, background: style.backgroundColor }
  })()`)
  if (!selection || selection.shadow !== 'none' || selection.border !== '0px' || selection.background === 'rgba(0, 0, 0, 0)') {
    throw new Error(`the selected Chief tile must use only a background highlight: ${JSON.stringify(selection)}`)
  }
  await checkMessageSpacing(evaluate)
  await checkSelectionReply(cdp, evaluate, until)
  await checkHeaderPill(cdp, evaluate, until)
  await checkBotBrowser(evaluate, until, main)
  const api = (endpoint, payload = {}) => evaluate(`fetch('api/bot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(${JSON.stringify({ endpoint, payload })}) }).then(r => r.json()).then(r => { if (!r.ok) throw new Error(r.error?.message); return r.value })`)
  await api('set-prefs', { durableTasks: true })
  await api('update-bot', { id: main, workDir: join(work, 'workspace') })
  await api('send', { sessionId: main, text: 'Durable HITL fixture' })
  await until(`document.body.innerText.includes('Confirm HITL fixture continuation?')`, 'the durable task question in the Bot chat')
  const held = (await api('durable-state')).jobs.at(-1)
  if (!held.question || held.state.status === 'terminal') throw new Error('the question must keep its original task unfinished')
  await until("!!document.querySelector('.bt-q-dock .bt-q-opt') && document.querySelector('.bt-q-dock').textContent.includes('Confirm HITL fixture continuation?')", 'the interactive durable question dock, independently of its history record')
  for (const theme of ['dark', 'light']) {
    await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await until(`document.body.hasAttribute('data-ds-dark-theme') === ${theme === 'dark'}`, `the ${theme} question card`)
    const card = await evaluate(`(() => { const node = document.querySelector('.bt-q-dock'); const box = node?.getBoundingClientRect(); return box && { width: box.width, height: box.height, text: node.innerText, dismiss: !!node.querySelector('.bt-q-x') } })()`)
    if (!card || card.width < 200 || card.height < 60 || !card.text.includes('Continue') || card.dismiss) throw new Error(`invalid durable question card: ${JSON.stringify(card)}`)
    if (shotFile) {
      const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' })
      writeFileSync(resolve(`${shotFile}.${theme}.png`), Buffer.from(data, 'base64'))
    }
  }
  await cdp.call('Emulation.setEmulatedMedia', { features: [] })
  await evaluate("[...document.querySelectorAll('.bt-q-dock .bt-q-opt')].find(node => node.querySelector('.bt-q-label')?.textContent === 'Continue').click()")
  await until(`fetch('api/bot', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({endpoint:'durable-state',payload:{key:${JSON.stringify(held.key)}}}) }).then(r=>r.json()).then(r=>r.value.jobs[0]?.state.outcome?.status === 'completed')`, 'the same task continuing after the card answer')
  const resumed = (await api('durable-state', { key: held.key })).jobs[0]
  if (resumed.taskId !== held.taskId || resumed.sessionIds[0] !== held.sessionIds[0] || !resumed.state.outcome.result[0].includes('HITL resumed in original session')) throw new Error('question answer lost task identity or its continuation result')
  console.log('check-packed: durable question visible in both themes, real card answer continues the same Pi task and DSH session')
  await until(`fetch('api/bot', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({endpoint:'durable-state',payload:{key:${JSON.stringify(held.key)}}}) }).then(r=>r.json()).then(r=>r.value.jobs[0]?.notification?.status === 'delivered')`, 'the saved task report reaching its Bot')
  await until(`fetch('api/bot', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({endpoint:'state',payload:{}}) }).then(r=>r.json()).then(r=>!r.value.work.turns[r.value.bots.find(b=>b.id===${JSON.stringify(main)})?.sessionId ?? ${JSON.stringify(main)}])`, 'the Bot finishing its task report')
  await api('send', { sessionId: main, text: 'Durable PLAN fixture' })
  await until(`document.body.innerText.includes('Proceed with planned changes?')`, 'the second of three planned stages')
  const planJob = (await api('durable-state')).jobs.at(-1)
  const planProbe = `(() => {
    const card = [...document.querySelectorAll('.bt-durable-chat')].find(node=>node.querySelector('strong')?.textContent === 'Review project changes')
    if (!card) return null
    const rows = [...card.querySelectorAll('.bt-task-steps>li')]
    const box = card.getBoundingClientRect()
    return { names:rows.map(row=>row.querySelector('.bt-task-step-title').textContent), states:rows.map(row=>row.dataset.state), current:rows.findIndex(row=>row.getAttribute('aria-current')==='step'), count:card.querySelector('.bt-task-plan-count')?.textContent, width:box.width, overflow:card.scrollWidth > card.clientWidth + 1 }
  })()`
  await until(`JSON.stringify((${planProbe})?.states) === JSON.stringify(['completed','waiting','pending'])`, 'the chat card refreshing its saved/current/pending steps')
  for (const theme of ['dark', 'light']) {
    await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await until(`document.body.hasAttribute('data-ds-dark-theme') === ${theme === 'dark'}`, `the ${theme} stage plan`)
    const plan = await evaluate(planProbe)
    if (JSON.stringify(plan?.names) !== JSON.stringify(['Read the project','Confirm the changes','Report the result']) || JSON.stringify(plan.states) !== JSON.stringify(['completed','waiting','pending']) || plan.current !== 1 || plan.overflow) throw new Error(`Invalid task plan: ${JSON.stringify(plan)}`)
    if (shotFile) { const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' }); writeFileSync(resolve(`${shotFile}.plan-${theme}.png`), Buffer.from(data, 'base64')) }
  }
  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 640, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  if ((await evaluate(planProbe))?.overflow) throw new Error('Task plan overflows its narrow conversation column')
  const planToggle = "[...document.querySelectorAll('.bt-durable-chat')].find(node=>node.querySelector('strong')?.textContent === 'Review project changes').querySelector('.bt-task-plan-toggle')"
  await evaluate(`${planToggle}.click()`)
  await until(`${planToggle}.getAttribute('aria-expanded') === 'false'`, 'task steps collapsing')
  await evaluate(`${planToggle}.click()`)
  await cdp.call('Emulation.clearDeviceMetricsOverride')
  await cdp.call('Emulation.setEmulatedMedia', { features: [] })
  await evaluate("[...document.querySelectorAll('.bt-q-dock .bt-q-opt')].find(node=>node.querySelector('.bt-q-label')?.textContent==='Continue').click()")
  await until(`fetch('api/bot', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({endpoint:'durable-state',payload:{key:${JSON.stringify(planJob.key)}}}) }).then(r=>r.json()).then(r=>r.value.jobs[0]?.state.outcome?.status === 'completed')`, 'all three planned stages finishing')
  await until(`(${planProbe})?.states.every(state=>state==='completed')`, 'the conversation card showing all steps completed')
  console.log('check-packed: three-step conversation plan shows saved/current/pending stages, supports both themes and narrow layout, and updates to all completed')
  const historyProbe = `(() => {
    const card = [...document.querySelectorAll('.bt-durable-chat')].find(node=>node.querySelector('strong')?.textContent === 'Review project changes')
    const question = card?.querySelector('.bt-task-history-question')
    return { question:question?.textContent ?? '', answer:question?.querySelector('.bt-task-history-answer')?.textContent ?? '',
      entries:card?.querySelectorAll('.bt-task-history-list>li').length ?? 0, canAnswer:!!question?.querySelector('button'),
      overflow:card ? card.scrollWidth > card.clientWidth + 1 : true }
  })()`
  await until(`(${historyProbe}).answer.includes('Continue')`, 'the saved answer appearing in task history')
  const savedHistory = (await api('durable-state', { key: planJob.key })).jobs[0].history
  if (savedHistory?.questions.length !== 1 || savedHistory.questions[0].status !== 'answered' || savedHistory.questions[0].answer !== 'Continue'
    || !savedHistory.events.some(event => event.type === 'answer_continued') || !savedHistory.events.some(event => event.type === 'completed')) throw new Error('Task history did not retain its answer and lifecycle')
  await cdp.call('Page.reload', {})
  await until(`(${historyProbe}).answer.includes('Continue')`, 'saved question and answer after reloading the packaged app')
  for (const theme of ['dark', 'light']) {
    await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await until(`document.body.hasAttribute('data-ds-dark-theme') === ${theme === 'dark'}`, `the ${theme} task history`)
    const history = await evaluate(historyProbe)
    if (!history.question.includes('Proceed with planned changes?') || !history.answer.includes('Continue') || history.canAnswer || history.overflow) throw new Error(`Invalid read-only task history: ${JSON.stringify(history)}`)
  }
  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 640, height: 900, deviceScaleFactor: 1, mobile: false })
  if ((await evaluate(historyProbe)).overflow) throw new Error('Task history overflows its narrow conversation column')
  await evaluate("[...document.querySelectorAll('.bt-durable-chat')].find(node=>node.querySelector('strong')?.textContent === 'Review project changes').querySelector('.bt-task-history-more')?.click()")
  await until(`(${historyProbe}).entries === ${savedHistory.events.length + savedHistory.questions.length}`, 'all saved activity entries expanding')
  await cdp.call('Emulation.clearDeviceMetricsOverride')
  await cdp.call('Emulation.setEmulatedMedia', { features: [] })
  console.log('check-packed: task questions, answers and activity survive reload, remain read-only, and render in both themes and a narrow column')
  await evaluate("[...document.querySelectorAll('.bt-durable-chat')].find(node=>node.querySelector('strong')?.textContent === 'Review project changes').querySelector('.bt-durable-chat-actions button').click()")
  // Settings groups its pages since 0.3.10: the Tasks page is the Scheduled tasks part of Team.
  await until("document.querySelector('.bt-settings-item[aria-current=page] .bt-settings-label')?.textContent === 'Team' && !!document.querySelector('.bt-tasks-page [data-task-source=durable]')", 'the legacy task link opening unified Tasks settings')
  const taskTabs = "[...document.querySelectorAll('.bt-tasks-page>.bt-seg button')]"
  await evaluate(`${taskTabs}.find(node=>node.textContent === 'Scheduled tasks').click()`)
  await until(`${taskTabs}.find(node=>node.textContent === 'Scheduled tasks')?.getAttribute('aria-pressed') === 'true' && !document.querySelector('.bt-tasks-page [data-task-source=durable]')`, 'the original scheduled-task view')
  await evaluate(`${taskTabs}.find(node=>node.textContent === 'Saved progress').click()`)
  await until("!!document.querySelector('.bt-tasks-page .bt-task-card [data-task-source=durable]')", 'Pi tasks using the shared Bot task card')
  for (const theme of ['dark', 'light']) {
    await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await until(`document.body.hasAttribute('data-ds-dark-theme') === ${theme === 'dark'}`, `the ${theme} unified Tasks view`)
    await cdp.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
    const cards = await evaluate("[...document.querySelectorAll('.bt-tasks-page .bt-task-card')].map(node=>({ source:node.querySelector('[data-task-source]')?.dataset.taskSource, overflow:node.scrollWidth>node.clientWidth+1, progress:!!node.querySelector('.bt-task-progress'), color:getComputedStyle(node).backgroundColor }))")
    if (!cards.length || cards.some(card=>card.source !== 'durable' || card.overflow || !card.progress || card.color === 'rgba(0, 0, 0, 0)')) throw new Error(`Invalid shared task cards: ${JSON.stringify(cards)}`)
  }
  await cdp.call('Emulation.clearDeviceMetricsOverride')
  await cdp.call('Emulation.setEmulatedMedia', { features: [] })
  await evaluate("document.querySelector('.bt-settings-close').click()")
  console.log('check-packed: shared task cards, legacy links and independent task tabs work in both themes and a 390px window')
}

async function chat(cdp) {
  const evaluate = async expression => (await cdp.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value
  const until = async (expression, label, ms = 120_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evaluate(`(async () => Boolean(await (${expression})))()`)) return
      await sleep(250)
    }
    throw new Error(`timed out waiting for ${label}`)
  }
  const text = needle => `document.body.innerText.includes(${JSON.stringify(needle)})`
  await cdp.call('Runtime.enable')
  await cdp.call('Log.enable')
  await until("document.querySelector('.bt-tile, .bt-row')", 'the team')
  for (const file of frameSheets) {
    const { rules, skipped } = frameRules(file)
    for (const rule of skipped) console.log(`check-packed: src/${file}: not judged here (needs another view): ${rule.join(', ')}`)
    const stale = await evaluate(`${JSON.stringify(rules)}.filter(rule => !rule.some(selector => document.querySelector(selector) !== null)).map(rule => rule.join(', '))`)
    if (stale.length > 0) throw new Error(`src/${file} no longer matches the page: ${stale.join(' | ')}`)
  }
  const main = await evaluate("fetch('api/bot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'state', payload: {} }) }).then(r => r.json()).then(r => r.value.mainBotId)")
  await evaluate(`document.querySelector(${JSON.stringify(`[data-bot-id="${main}"]`)}).click()`)
  await until("document.querySelector('.bt-model-chip[aria-label]')", 'the model choice')
  // Wait for a real model chip: setup actions share the chip class while the catalog is
  // still loading, but only model choices carry an aria-label. The chip is rebound while the
  // first team state arrives, so retry while the unchosen chip is still there.
  const greeting = text('先让团队帮你做哪块')
  const greetingDeadline = Date.now() + 120_000
  let modelClicks = 0
  let nextModelClick = 0
  for (;;) {
    if (await evaluate(`(async () => Boolean(await (${greeting})))()`)) break
    if (Date.now() >= greetingDeadline) throw new Error(`timed out waiting for the greeting after ${modelClicks} model-choice click(s)`)
    if (Date.now() >= nextModelClick && await evaluate("(() => { const chip = document.querySelector('.bt-model-chip[aria-label]:not(:disabled)'); if (chip === null || chip.disabled) return false; chip.click(); return true })()")) {
      modelClicks += 1
      nextModelClick = Date.now() + 5_000
    }
    await sleep(250)
  }
  // Click the composer through the input pipeline. A bare focus() is not enough where no window
  // manager gives the window focus (xvfb in CI): the text and the Enter would go nowhere.
  const box = "[...document.querySelectorAll('[role=textbox][contenteditable=true], textarea')].at(-1)"
  const readDraft = `String((() => { const el = ${box}; return el?.tagName === 'TEXTAREA' ? el.value : (el?.innerText ?? '') })())`
  const focusCheck = "document.hasFocus() && ((document.activeElement?.isContentEditable ?? false) || document.activeElement?.tagName === 'TEXTAREA')"
  // A greeting that just arrived leaves the composer rebinding: for a moment the field is
  // not editable, so a click lands on it but does not focus it. The probe and the click are
  // separate round trips, so keep probing and click only where the field itself is on top
  // until the field holds focus.
  const probe = `(() => {
    const el = ${box}
    if (el === undefined) return null
    const rect = el.getBoundingClientRect()
    for (const part of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      const point = { x: rect.x + rect.width * part, y: rect.y + rect.height / 2 }
      const hit = document.elementFromPoint(point.x, point.y)
      if (hit === el || (hit !== null && el.contains(hit))) return { x: point.x, y: point.y }
    }
    return null
  })()`
  let shot = null
  let clicked = false
  const deadline = Date.now() + 30_000
  // Even if the page's own JS focus() already flipped activeElement and document.hasFocus(), click
  // at least once through CDP's input pipeline so Xvfb / Aura routes keyboard focus to the widget.
  while (Date.now() < deadline && (!clicked || !(await evaluate(`Boolean(${focusCheck})`)))) {
    const point = await evaluate(probe)
    if (point !== null && point !== undefined) {
      shot = point
      await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
      clicked = true
      await sleep(300)
    } else await sleep(250)
  }
  if (!(await evaluate(`Boolean(${focusCheck})`))) {
    // Say what was under the cursor, what held the focus and how large the window was.
    const state = await evaluate(`(() => {
      const el = ${box}
      const rect = el === undefined ? null : el.getBoundingClientRect().toJSON()
      const point = rect === null ? null : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      const hit = point === null ? null : document.elementFromPoint(point.x, point.y)
      const cover = hit?.closest?.('[role=dialog],[aria-modal=true],[data-slot]')
      const brief = node => (node === null || node === undefined ? null : { tag: node.tagName ?? null, class: String(node.getAttribute?.('class') ?? '').slice(0, 160) })
      return JSON.stringify({
        inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight], screen: [screen.width, screen.height], dpr: devicePixelRatio, focused: document.hasFocus(),
        click: ${JSON.stringify(shot)}, probe: point, box: rect,
        hit: brief(hit),
        cover: cover === null || cover === undefined ? null : { tag: cover.tagName, slot: cover.getAttribute('data-slot'), role: cover.getAttribute('role'), modal: cover.getAttribute('aria-modal') },
        active: brief(document.activeElement),
      })
    })()`)
    throw new Error(`timed out waiting for the focused composer; page state: ${state}`)
  }
  await cdp.call('Input.insertText', { text: 'packaged app check' })
  await until(`${readDraft}.includes('packaged app check')`, 'the typed message', 10_000)
  // Wait until the composer's send button is enabled before pressing Enter.
  const send = `(() => {
    let node = ${box}
    while (node && !node.querySelector?.('button.dsb-send, button[aria-busy]')) node = node.parentElement
    return node?.querySelector('button.dsb-send, button[aria-busy]') ?? null
  })()`
  const snapshot = `(() => {
    const el = ${box}
    const button = ${send}
    return {
      at: performance.now(), focused: document.hasFocus(), visibility: document.visibilityState,
      active: document.activeElement?.tagName ?? null,
      editable: (document.activeElement?.isContentEditable ?? false) || document.activeElement?.tagName === 'TEXTAREA',
      editorComposing: el?.hasAttribute('data-composer-composing') ?? false, popup: document.querySelector('[role=listbox]') !== null,
      draft: el === undefined ? null : (el.tagName === 'TEXTAREA' ? el.value : (el.innerText ?? null)),
      send: button === null ? null : { label: button.getAttribute('aria-label'), disabled: button.disabled },
    }
  })()`
  const composerState = () => evaluate(`JSON.stringify({ ...${snapshot}, enter: window.__packedEnter ?? null, tail: document.body.innerText.slice(-300) })`)
  try {
    // Capture readiness in the existing probe: an extra CDP round trip before Enter can hide a race.
    await until(`(() => {
      const button = ${send}
      if (button === null || button.disabled) return false
      if (window.__packedEnter === undefined) {
        const trace = window.__packedEnter = { events: [] }
        // Every press is recorded, not just the first: a run that needed the second one has to
        // say so.
        for (const type of ['keydown', 'keyup']) window.addEventListener(type, event => {
          const entry = { ...${snapshot}, type, key: event.key, code: event.code, keyCode: event.keyCode,
            target: event.target?.tagName ?? null, composing: event.isComposing, repeat: event.repeat,
            shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey }
          trace.events.push(entry)
          // A later task sees preventDefault from every capture and bubble handler.
          setTimeout(() => { entry.prevented = event.defaultPrevented }, 0)
        }, { capture: true })
      }
      return true
    })()`, 'the send button', 30_000)
  } catch (error) {
    throw new Error(`${error.message}; composer: ${await composerState()}`)
  }
  const message = 'packaged app check'
  const draft = readDraft
  let previousDraft = null
  let sent = false
  for (let press = 1; press <= 3 && !sent; press += 1) {
    if (press > 1) {
      await sleep(1000)
      const state = JSON.parse(await evaluate(`JSON.stringify({ ...${snapshot}, enterCount: window.__packedEnter?.events?.length ?? 0 })`))
      const shown = String(state.draft ?? '')
      if (!shown.includes(message)) break
      if (shown !== previousDraft) break
      if (state.send === null || state.send.disabled) break
      if (!state.editable) break
      // When the previous press never reached the page at all under Xvfb, re-prime focus through
      // Page.bringToFront and a real click on the composer before pressing Enter again.
      if (state.enterCount === 0) {
        await cdp.call('Page.bringToFront').catch(() => {})
        const point = await evaluate(probe)
        if (point !== null && point !== undefined) {
          await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
          await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
          await sleep(200)
        }
      }
    }
    previousDraft = await evaluate(draft)
    for (const type of ['keyDown', 'keyUp']) await cdp.call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    try {
      await until(`!${draft}.includes(${JSON.stringify(message)})`, 'Enter to send the message', 10_000)
      sent = true
    } catch {
      // The field still holds the text; the next pass reads the state before deciding to press again.
    }
  }
  if (!sent) throw new Error(`timed out waiting for Enter to send the message; composer: ${await composerState()}`)
  // The mock model starts its reply with 收到： and the message.
  try {
    await until(text('收到：packaged app check'), 'the reply')
  } catch (error) {
    throw new Error(`${error.message}; composer: ${await composerState()}`)
  }
  await sleep(1000)
  console.log(`check-packed: chat ${JSON.stringify(await evaluate('document.body.innerText.slice(-200)'))}`)
  if (process.platform === 'darwin') await checkComputerHelper(evaluate, until)
  return { evaluate, until, main }
}

async function checkComputerHelper(evaluate, until) {
  const helperHome = join(work, 'shell', 'computer-use')
  const call = (endpoint, payload = {}) => `fetch('api/bot', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: ${JSON.stringify(JSON.stringify({ endpoint, payload }))},
  }).then(r => r.json()).then(r => r.value)`
  const provider = `${call('state')}.then(state => state.computer.provider)`

  // A file at the copy location forces a real filesystem error without touching the bundle.
  writeFileSync(helperHome, '')
  await evaluate(call('computer-set-enabled', { enabled: true }))
  await until(`${provider}.then(provider => provider.state !== 'loading')`, 'the computer-use provider error')
  const failure = await evaluate(provider)
  if (failure.state !== 'error' || !failure.message.startsWith('Could not prepare the macOS computer-use helper:')) {
    throw new Error(`expected the helper preparation error: ${JSON.stringify(failure)}`)
  }
  rmSync(helperHome)
  const retry = await evaluate(call('computer-provider-retry'))
  if (retry?.provider?.state !== 'ready') {
    throw new Error(`the computer-use provider could not retry: ${JSON.stringify(retry?.provider)}`)
  }
  console.log('check-packed: retry prepared the computer-use helper outside the app')

  // The hosted macOS 26 Intel runner hangs in IconServices when the DSH helper starts.
  if (process.arch === 'x64' && process.env.GITHUB_ACTIONS === 'true') {
    console.log('check-packed: skipping the native permission query on the hosted Intel runner')
  } else {
    const status = await evaluate(call('computer-system-status'))
    if (typeof status?.accessibility !== 'boolean' || !status?.helper?.path?.startsWith(helperHome + '/')) {
      throw new Error(`the computer-use helper did not answer from outside the app: ${JSON.stringify(status)}`)
    }
    console.log(`check-packed: the computer-use helper answers from ${status.helper.path}`)
  }
  await evaluate(call('computer-set-enabled', { enabled: false }))
}

let failed = false
const problems = []
try {
  const packedApp = outsideCheckout(resolve(executable))
  checkAsarCopy(packedApp)
  checkSharp(packedApp)
  checkOffice(packedApp)
  checkPlaywright(packedApp)
  if (process.platform === 'win32') checkComputerUse(packedApp)
  const modelUrl = await startMock()
  const port = await freePort()
  const mainPort = await freePort()
  // A terminal inside an Electron-based editor may set ELECTRON_RUN_AS_NODE, which turns the app into plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env
  Object.assign(env, {
    DS_BOT_HOME: join(work, 'home'), DS_BOT_SHELL_DATA: join(work, 'shell'),
    DS_BOT_WORKSPACE: join(work, 'workspace'),
    DEEPSEEK_BASE_URL: modelUrl, DEEPSEEK_API_KEY: 'mock-key',
    DS_BOT_TELEMETRY_DISABLED: '1',
  })
  // Never touch the host macOS login keychain with an ad-hoc temporary copy of DS Bot.app.
  const macArgs = mockKeychainArgs()
  const app = spawn(packedApp, [...macArgs, `--remote-debugging-port=${String(port)}`, `--inspect=127.0.0.1:${String(mainPort)}`], { stdio: 'inherit', env })
  children.push(app)
  const exited = new Promise((done) => { app.once('exit', (code, signal) => { done({ code, signal }) }) })
  const cdp = devtools((await appPage(port, Date.now() + 120_000)).webSocketDebuggerUrl, problems)
  await cdp.opened
  const main = devtools((await appPage(mainPort, Date.now() + 30_000, true)).webSocketDebuggerUrl, problems)
  await main.opened
  const windowState = async expression => {
    const answer = await main.call('Runtime.evaluate', {
      expression: `(() => { const { app, BrowserWindow } = process.getBuiltinModule('module').createRequire(process.execPath)('electron'); const win = BrowserWindow.getAllWindows()[0]; return ${expression} })()`,
      returnByValue: true, awaitPromise: true,
    })
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text)
    return answer.result?.value
  }
  const mockKeychain = await windowState("app.commandLine.hasSwitch('use-mock-keychain')")
  if (mockKeychain !== (process.platform === 'darwin')) {
    throw new Error(`expected mock keychain=${String(process.platform === 'darwin')}, got ${String(mockKeychain)}`)
  }
  // Wait until the start window finishes its cross-fade and closes before driving the team window;
  // otherwise the splash teardown on Xvfb drops window focus after the composer was clicked.
  const revealEnd = Date.now() + 120_000
  while (Date.now() < revealEnd) {
    if (await windowState('BrowserWindow.getAllWindows().length === 1 && win !== undefined && !win.isDestroyed() && win.isVisible()') === true) break
    await sleep(200)
  }
  if (await windowState('BrowserWindow.getAllWindows().length === 1 && win !== undefined && !win.isDestroyed() && win.isVisible()') !== true) {
    throw new Error('timed out waiting for the start window to hand off to the team window')
  }
  await windowState('win.focus(), win.webContents.focus(), true')
  await cdp.call('Page.bringToFront').catch(() => {})
  const chatError = await chat(cdp).then(tools => forkChecks(cdp, tools)).then(() => undefined, error => error)
  if (shotFile) {
    const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' })
    writeFileSync(resolve(shotFile), Buffer.from(data, 'base64'))
    console.log(`check-packed: saved ${resolve(shotFile)}`)
  }
  if (chatError) throw chatError
  // Close the native window: a renderer-initiated close can stop page CDP evaluations even
  // when Electron prevents the close. Read visibility from the main process as well.
  await windowState('win.close()')
  await sleep(4000)
  if (app.exitCode !== null) throw new Error('the app ended with its window')
  const closed = '!win.isVisible() && !win.isMinimized()'
  if (await windowState(`win !== undefined && !win.isDestroyed() && ${closed}`) !== true) throw new Error('the window did not move to the background')
  await hostAlive()
  console.log('check-packed: the window is in the background and the Host goes on')
  // Starting the app again brings the window back; the second copy ends at once, because the
  // first one holds the lock.
  const second = spawn(packedApp, [...macArgs, `--remote-debugging-port=${String(await freePort())}`], { stdio: 'ignore', env })
  children.push(second)
  const secondExit = await Promise.race([new Promise((done) => { second.once('exit', (code) => { done(code) }) }), sleep(30_000).then(() => undefined)])
  if (secondExit === undefined) throw new Error('the second copy of the app did not end')
  if (app.exitCode !== null) throw new Error('the app ended when it was started again')
  if (await windowState('win !== undefined && !win.isDestroyed() && win.isVisible()') !== true) throw new Error('the window did not come back')
  console.log('check-packed: the window came back when the app was started again')
  if (problems.length > 0) throw new Error(`page problems:\n  ${problems.join('\n  ')}`)
  cdp.close()
  await windowState("process.getBuiltinModule('module').createRequire(process.execPath)('electron').app.quit()")
  main.close()
  const outcome = await Promise.race([exited, sleep(40_000).then(() => undefined)])
  if (outcome === undefined) throw new Error('the app did not exit after the quit')
  console.log(`check-packed: app exited (code ${String(outcome.code)}, signal ${String(outcome.signal)})`)
  if (outcome.code !== 0) throw new Error(`the app exited with code ${String(outcome.code)}`)
  console.log('check-packed: passed')
} catch (error) {
  failed = true
  let detail = error instanceof Error ? error.message : String(error)
  try {
    if (existsSync(join(work, 'mock.log'))) {
      const log = readFileSync(join(work, 'mock.log'), 'utf8')
      detail += `; mock model log tail: ${log.length === 0 ? '<empty>' : log.slice(-4000)}`
    } else detail += '; mock model log: <missing>'
  } catch {}
  console.error(`check-packed: FAILED: ${detail}`)
}
stopChildren()
await sleep(500)
rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
process.exit(failed ? 1 : 0)
