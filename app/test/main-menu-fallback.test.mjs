// Without a system tray, the application menu of macOS still carries the standard Quit (⌘Q).
import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

// The menu of macOS is the menu of the app on macOS.
Object.defineProperty(process, 'platform', { value: 'darwin' })

before(async () => {
  // The desktop has no tray.
  state.trayFails = true
  await startApp({ packaged: false })
})

test('macOS without a tray still hides the window and restores it through the Dock', async () => {
  await waitFor(() => window() !== undefined, 'open the window')
  hostState.release()
  await handOff()
  const win = window()
  win.show()
  win.close()
  assert.equal(win.isVisible(), false)
  assert.equal(win.isMinimized(), false)
  assert.equal(state.quits, 0)
  app.emit('activate')
  assert.equal(win.isVisible(), true)
  assert.equal(window(), win)
})

test('the application menu of macOS still carries Quit when there is no tray', async () => {
  await waitFor(() => state.menus.length > 0, 'set the menu')
  assert.equal(state.tray, undefined, 'there is no tray')
  const items = state.menus.at(-1).template[0].submenu
  assert.deepEqual(items.at(-1), { role: 'quit' }, 'the menu ends the app via the standard Quit role')
  assert.equal(items.filter(item => item.role === 'quit').length, 1, 'no duplicate Quit item')
  app.quit()
  await waitFor(() => state.quits > 0, 'end the app')
})
