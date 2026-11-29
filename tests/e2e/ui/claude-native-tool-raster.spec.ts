import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, expect } from '@apackdev/testing'

const workspace = process.env.CLAUDE_RESEARCH_RASTER_WORKSPACE
const launcher = process.env.CLAUDE_RESEARCH_RASTER_LAUNCHER
const onboarding = process.env.CLAUDE_RESEARCH_ONBOARDING
test.skip(!workspace || !launcher || !onboarding, 'Explicit disposable native Raster fixture required')

test('mirrors an original Raster update on a Read request and result', async ({ app, appPage, electronApp }, testInfo) => {
  test.setTimeout(125000)
  expect(process.env.HOME).toBe(workspace)
  const { recognizeOnboardingPrompt } = await import(pathToFileURL(onboarding!).href)
  await app.waitForSurface('default-setup/threads')
  await app.navigate('host/settings')
  await appPage.evaluate(() => {
    const settings = (window as any).applicationState.system.get('host/settings')
    settings.send({ type: 'TAB.SELECT', tab: 'general' })
    settings.send({ type: 'GENERAL_NAV.SELECT', item: 'secrets' })
  })
  const provider = appPage.getByText('Claude Code CLI', { exact: true }).locator('..').locator('..').locator('..')
  await provider.getByPlaceholder('Path override (auto-detected if empty)').fill(launcher!)
  await expect.poll(() => appPage.evaluate(() =>
    (window as any).applicationState.system.get('default-setup/code').getSnapshot().context.settings?.cliPaths?.['claude-code'])).toBe(launcher)
  await app.navigate('default-setup/threads')
  await appPage.evaluate(project => {
    const threads = (window as any).applicationState.system.get('default-setup/threads')
    threads.send({ type: 'NEW_THREAD_IN_PROJECT', directory: project })
    threads.send({ type: 'VIEW_DASHBOARD' })
    threads.send({ type: 'SET_MODE', mode: 'Claude Code' })
    threads.send({ type: 'SET_PHASE', phase: 'Edit' })
  }, join(workspace!, 'project'))
  const browserErrors: string[] = []
  appPage.on('pageerror', error => browserErrors.push(error.message))
  const card = appPage.locator('[data-onboarding-id="agent-chat-input"]')
  const draft = card.locator('[contenteditable="true"]')
  const send = card.getByRole('button', { name: 'Send', exact: true })
  const section = appPage.getByRole('region', { name: 'Claude native interface', exact: true })
  const open = section.getByRole('button', { name: 'Use native interface', exact: true })
  const back = section.getByRole('button', { name: 'Back to conversation', exact: true })
  const input = section.getByRole('textbox', { name: 'Terminal input' })
  const output = section.locator('[data-terminal-text]')
  const toolRasters = '[data-native-raster]:not([data-native-placement] [data-native-raster])'
  const raster = appPage.locator(toolRasters)
  const noticeRaster = appPage.locator('[data-native-placement="InfoNotice"] [data-native-raster]')
  const durationRaster = appPage.locator('[data-native-placement="TurnDuration"] [data-native-raster]')
  async function sendText(text: string) { await draft.fill(text); await send.click() }
  async function showBothRasters(paints: typeof raster) {
    await expect(async () => {
      await paints.last().scrollIntoViewIfNeeded({ timeout: 1500 })
      await expect(paints.first()).toBeInViewport({ timeout: 1000 })
      await expect(paints.last()).toBeInViewport({ timeout: 1000 })
    }).toPass({ timeout: 8000 })
  }
  const context = (page = appPage) => page.evaluate(() => {
    const state = (window as any).applicationState.system.get('default-setup/threads').getSnapshot().context
    const thread = state.currentThread
    const view = Object.values(state.nativeTerminalViews).find((entry: any) => entry.threadId === thread?.id) as any
    return { threadId: thread?.id, session: thread?.context?.claudeCode?.sessionId, turns: thread?.context?.claudeCode?.turns,
      pid: view?.state?.nativePid, nativeStatus: view?.state?.status,
      mounts: Object.entries(state.nativeUiViews).map(([id, item]) => ({ id, threadId: (item as any).threadId })),
      issue: view?.problem, blockedInput: view?.state?.inputBlocked, terminal: view?.output?.map((chunk: any) => chunk.text).join('').slice(-16000) }
  })
  const receipt = async () => {
    const path = join(workspace!, 'project', 'native-raster-pair-receipts.json')
    const value = await readFile(path, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '[]'
      throw error
    })
    try { return JSON.parse(value) } catch { return [] }
  }
  const capture = async (name: string, width: number, height: number, page = appPage) => {
    const window = await electronApp.browserWindow(page)
    const captured = await window.evaluate(async (window, size) => {
      const image = await window.webContents.capturePage({ x: 0, y: 0, ...size })
      return { size: image.getSize(), png: image.toPNG().toString('base64') }
    }, { width, height })
    expect(captured.size).toEqual({ width, height })
    await writeFile(testInfo.outputPath(name), Buffer.from(captured.png, 'base64'))
  }

  await sendText('Start the release checklist review.')
  await expect.poll(async () => (await context()).turns).toBe(1)
  const { session } = await context()
  expect(session).toBeTruthy()
  await open.click()
  let lastOnboarding = ''
  const project = join(workspace!, 'project')
  try { await expect.poll(async () => {
    const current = await context()
    if (current.nativeStatus === 'live') return true
    const screen = recognizeOnboardingPrompt(current.terminal ?? await output.innerText({ timeout: 700 }).catch(() => ''), project)
    if (screen && screen !== lastOnboarding) {
      lastOnboarding = screen
      if (screen === 'theme' || screen === 'security-notes' || screen === 'workspace-trust-selected') await input.press('Enter')
      else if (screen === 'workspace-trust') await input.press('ArrowDown')
    }
    return false
  }, { timeout: 25000 }).toBe(true)
  } catch (error) {
    await writeFile(join(workspace!, 'native-tool-raster-startup-failure.json'), JSON.stringify({
      context: await context(), screen: await output.innerText({ timeout: 700 }).catch(() => ''), lastOnboarding,
    }))
    throw error
  }
  const { pid } = await context()
  expect(pid).toBeGreaterThan(1)
  await back.click()
  await sendText('Read the local release checklist.')
  await expect.poll(async () => (await context()).turns).toBe(2)
  await open.click()
  await input.press('Control+o')
  await expect(output).toContainText(/Showing detailed transcript/i, { timeout: 10000 })
  await writeFile(join(workspace!, 'native-tool-raster-terminal-proof.json'), JSON.stringify({
    visible: await output.innerText(), context: await context(),
  }))
  await expect(output).toContainText('RASTER-A')
  await expect(output).toContainText('RASTER-B')
  await back.click()
  const block = appPage.locator('[data-native-tool-activity][data-native-tool-ids~="native_broker_approval_1"]').first()
  const disclosure = block.locator('button[aria-expanded]').first()
  await expect(disclosure).toBeVisible()
  if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click()
  await expect(raster).toHaveText(['RASTER-A', 'RASTER-B'])
  const retained = 'Keep these release notes while the native preview changes.'
  await draft.fill(retained)
  const command = (value: string) => writeFile(join(project, 'raster-command.txt'), value)
  await command('paint-pair')
  await expect.poll(receipt).toEqual([{ phase: 'paint-pair', requestId: 'native_broker_approval_1', result: {} }])
  await expect(raster).toHaveText(['PAINT-OK', 'PAINT-OK'])
  const captures = []
  const threadId = (await context()).threadId
  expect(threadId).toBeTruthy()
  let lateWindow
  const opened = electronApp.waitForEvent('window')
  await appPage.evaluate(() => (window as any).electronAPI.surfaces.popout('default-setup/threads', 'Threads'))
  const popout = await opened
  popout.on('pageerror', error => browserErrors.push(error.message))
  await popout.waitForLoadState('domcontentloaded')
  try {
    await expect.poll(() => popout.evaluate(() => Boolean((window as any).applicationState?.system.get('default-setup/threads')))).toBe(true)
    await popout.setViewportSize({ width: 1100, height: 900 })
    await popout.evaluate(id => (window as any).applicationState.system.get('default-setup/threads').send({ type: 'OPEN_THREAD_CHAT', threadId: id }), threadId)
    const peerCard = popout.locator('[data-onboarding-id="agent-chat-input"]')
    const peerDraft = peerCard.locator('[contenteditable="true"]')
    const peerRaster = popout.locator(toolRasters)
    const peerDisclosure = popout.locator('[data-native-tool-activity][data-native-tool-ids~="native_broker_approval_1"]').first().locator('button[aria-expanded]').first()
    await expect(peerDisclosure).toBeVisible()
    if (await peerDisclosure.getAttribute('aria-expanded') !== 'true') await peerDisclosure.click()
    await expect(peerRaster).toHaveText(['PAINT-OK', 'PAINT-OK'])
    await showBothRasters(peerRaster)
    await peerDraft.fill('Keep the independent popout draft.')
    await expect(peerDraft).toHaveText('Keep the independent popout draft.')
    await expect(draft).toHaveText(retained)
    expect(await receipt()).toEqual([{ phase: 'paint-pair', requestId: 'native_broker_approval_1', result: {} }])
    const secondary = await context(popout)
    expect(secondary).toMatchObject({ threadId, session, pid, turns: 2 })
    lateWindow = { threadId, session, pid, turns: secondary.turns, paints: await peerRaster.allTextContents() }
    const file = 'native-tool-raster-late-window.png'
    await capture(file, 1100, 900, popout)
    captures.push(file)
  } finally {
    await popout.close()
  }
  await expect(raster).toHaveText(['PAINT-OK', 'PAINT-OK'])
  for (const [width, height] of [[1100,900],[680,600]] as const) {
    await appPage.setViewportSize({ width, height })
    await expect(draft).toHaveText(retained)
    await expect(send).toBeInViewport()
    try {
      await expect(raster).toHaveText(['PAINT-OK', 'PAINT-OK'], { timeout: 7000 })
    } catch (error) {
      await writeFile(join(workspace!, 'native-tool-raster-resize-failure.json'), JSON.stringify({
        width, found: await raster.allTextContents(), aria: await block.innerText(),
      }))
      await capture('native-tool-raster-' + width + '-resize-failure.png', width, height)
      throw error
    }
    if (width === 1100) {
      await raster.first().scrollIntoViewIfNeeded()
      await expect(raster.first()).toBeInViewport()
      await expect(raster.last()).toBeInViewport()
      const file = 'native-tool-raster-1100.png'
      await capture(file, width, height)
      captures.push(file)
    } else {
      for (const [row, name] of [[raster.first(), 'request'], [raster.last(), 'result']] as const) {
        await expect.poll(async () => {
          await row.scrollIntoViewIfNeeded({ timeout: 1200 }).catch(() => {})
          return row.textContent({ timeout: 500 }).catch(() => null)
        }).toBe('PAINT-OK')
        await expect(row).toBeInViewport()
        await expect(send).toBeInViewport()
        const file = 'native-tool-raster-680-' + name + '.png'
        await capture(file, width, height)
        captures.push(file)
      }
    }
  }

  await expect(noticeRaster).toHaveText('NOTICE-A')
  await expect(durationRaster).toHaveText('DURATN-A')
  const beforeGap = (await context()).mounts.filter(mount => mount.threadId === threadId).map(mount => mount.id)
  expect(beforeGap.length).toBeGreaterThan(0)
  await appPage.getByText('Getting Started', { exact: true }).first().click()
  await expect.poll(async () => (await context()).threadId).not.toBe(threadId)
  await expect(appPage.locator('[data-native-raster]')).toHaveCount(0)
  await expect.poll(async () => (await context()).mounts.some(mount => beforeGap.includes(mount.id))).toBe(false)
  const closedMounts = (await context()).mounts.map(mount => mount.id)
  await command('paint-gap')
  await expect.poll(async () => (await receipt()).at(-1)).toEqual({
    phase: 'paint-gap', requestId: 'native_broker_approval_1', result: {},
  })
  await appPage.evaluate(id => (window as any).applicationState.system.get('default-setup/threads').send({ type: 'OPEN_THREAD_CHAT', threadId: id }), threadId)
  await expect.poll(async () => (await context()).threadId).toBe(threadId)
  await expect(disclosure).toBeVisible()
  if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click()
  await expect(raster).toHaveText(['AFTERGAP','AFTERGAP'])
  await expect(noticeRaster).toHaveText('NOTICE-B')
  await expect(durationRaster).toHaveText('DURATN-B')
  const placements = JSON.parse(await readFile(join(project, 'native-raster-placement-receipts.json'), 'utf8'))
  expect(placements).toEqual([
    { component: 'InfoNotice', requestId: expect.stringContaining('notice:'), result: {} },
    { component: 'TurnDuration', requestId: expect.any(String), result: {} },
  ])
  await expect(draft).toHaveText(retained)
  const returned = await context()
  expect(returned).toMatchObject({ pid, session, turns: 2 })
  const afterGap = returned.mounts.filter(mount => mount.threadId === threadId).map(mount => mount.id)
  expect(afterGap.length).toBeGreaterThan(0)
  expect(afterGap.some(mount => beforeGap.includes(mount))).toBe(false)
  const viewGap = { retired: beforeGap, whileAway: closedMounts, opened: afterGap, pid, session, paints: await raster.allTextContents(),
    placements, placementText: { InfoNotice: await noticeRaster.textContent(), TurnDuration: await durationRaster.textContent() } }
  await appPage.setViewportSize({ width: 1100, height: 900 })
  await showBothRasters(raster)
  const reopened = 'native-tool-raster-after-view-gap.png'
  await capture(reopened, 1100, 900)
  captures.push(reopened)
  for (const [width, height] of [[1100, 900], [680, 600]] as const) {
    await appPage.setViewportSize({ width, height })
    for (const [paint, label, text] of [[noticeRaster, 'notice', 'NOTICE-B'], [durationRaster, 'duration', 'DURATN-B']] as const) {
      await expect(async () => {
        const reading = await appPage.getByTestId('chat-transcript').locator('.overflow-y-auto').first().boundingBox()
        const row = await paint.boundingBox()
        expect(reading).toBeTruthy()
        expect(row).toBeTruthy()
        if (row!.y < reading!.y || row!.y + row!.height > reading!.y + reading!.height) {
          await appPage.mouse.move(reading!.x + reading!.width / 2, reading!.y + reading!.height / 2)
          await appPage.mouse.wheel(0, Math.trunc(row!.y - reading!.y - reading!.height / 2))
        }
        await expect(paint).toHaveText(text, { timeout: 1000 })
        await expect(paint).toBeInViewport({ ratio: 1, timeout: 1000 })
        await expect(draft).toHaveText(retained, { timeout: 1000 })
        await expect(draft).toBeInViewport({ timeout: 1000 })
        await expect(send).toBeInViewport({ timeout: 1000 })
        await expect(send).toBeEnabled({ timeout: 1000 })
      }).toPass({ timeout: 8000 })
      const file = 'native-tool-raster-restored-' + label + '-' + width + '.png'
      await capture(file, width, height)
      captures.push(file)
    }
  }

  await command('hide-request')
  await expect(raster).toHaveText(['AFTERGAP'])
  await command('paint-result')
  await expect.poll(async () => (await receipt()).at(-1)).toEqual({
    phase: 'paint-result', requestId: 'native_broker_approval_1', result: {},
  })
  await expect(raster).toHaveText(['REVIEWED'])
  await expect(draft).toHaveText(retained)
  expect(await context()).toMatchObject({ pid, session, turns: 2 })
  await open.click()
  await section.getByRole('button', { name: 'Stop session', exact: true }).click()
  await expect.poll(async () => (await context()).nativeStatus).toBe('exited')
  await back.click()
  await expect(raster).toHaveCount(0)
  await expect(draft).toHaveText(retained)
  await send.click()
  await expect.poll(async () => (await context()).turns).toBe(3)
  expect((await context()).session).toBe(session)
  expect(browserErrors).toEqual([])
  await writeFile(join(workspace!, 'native-tool-raster-app-proof.json'), JSON.stringify({ session, pid, captures, retained, lateWindow, viewGap, paints: await receipt() }))
})
