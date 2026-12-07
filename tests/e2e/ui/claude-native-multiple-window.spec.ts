import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, expect } from '@apackdev/testing'
const workspace = process.env.CLAUDE_RESEARCH_WORKSPACE, launcher = process.env.CLAUDE_RESEARCH_LAUNCHER, onboarding = process.env.CLAUDE_RESEARCH_ONBOARDING
delete process.env.FORCE_COLOR
test.skip(!workspace || !launcher || !onboarding, 'Explicit private native terminal fixture required')
test('keeps independent window drafts and native ownership through popout detach', async ({ app, appPage, electronApp }, testInfo) => {
  test.setTimeout(90000)
  expect(process.env.HOME).toBe(workspace)
  const configPath = join(workspace!, '.claude', '.claude.json')
  const config = await readFile(configPath, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return {}
    throw error
  })
  // This ownership journey starts in an already-onboarded disposable workspace.
  await writeFile(configPath, JSON.stringify({
    ...config,
    hasCompletedOnboarding: true,
    projects: {
      ...config.projects,
      [workspace!]: { ...config.projects?.[workspace!], hasTrustDialogAccepted: true },
    },
  }))
  const {promptMedia: _promptMedia,promptSyntax: _promptSyntax,uiCopy: _uiCopy,uiSelection: _uiSelection}=JSON.parse(await readFile(join(workspace!,'question-preview-fixture.json'),'utf8'))
  const { recognizeOnboardingPrompt } = await import(pathToFileURL(onboarding!).href)
  const errors: string[] = []; appPage.on('pageerror', error => errors.push(error.message))
  await app.waitForSurface('default-setup/threads'); await app.navigate('default-setup/threads')
  await app.navigate('host/settings')
  await appPage.evaluate(() => { const settings = (window as any).applicationState.system.get('host/settings'); settings.send({ type: 'TAB.SELECT', tab: 'general' }); settings.send({ type: 'GENERAL_NAV.SELECT', item: 'secrets' }) })
  const provider = appPage.getByText('Claude Code CLI', { exact: true }).locator('..').locator('..').locator('..')
  await provider.getByPlaceholder('Path override (auto-detected if empty)').fill(launcher!)
  await appPage.waitForTimeout(700)
  await app.navigate('default-setup/threads')
  await appPage.evaluate(cwd => { const actor = (window as any).applicationState.system.get('default-setup/threads'); actor.send({ type: 'NEW_THREAD_IN_PROJECT', directory: cwd }); actor.send({ type: 'VIEW_DASHBOARD' }); actor.send({ type: 'SET_MODE', mode: 'Claude Code' }); actor.send({ type: 'SET_PHASE', phase: 'Edit' }) }, workspace!)
  const card = appPage.locator('[data-onboarding-id="agent-chat-input"]')
  await card.locator('[contenteditable="true"]').fill('Review the release notes for this project.')
  await card.getByRole('button', { name: 'Send', exact: true }).click()
  const context = () => appPage.evaluate(() => { const state = (window as any).applicationState.system.get('default-setup/threads').getSnapshot().context; return { threadId: state.currentThread?.id, topic: state.currentThread?.topic, sessionId: state.currentThread?.context?.claudeCode?.sessionId, turns: state.currentThread?.context?.claudeCode?.turns, claude: state.currentThread?.context?.claudeCode, messages: state.currentThread?.messages, native: Object.values(state.nativeTerminalViews).find((view: any) => view.threadId === state.currentThread?.id) } as any })
  await expect.poll(async () => (await context()).turns).toBe(1)
  const sessionId = (await context()).sessionId; expect(sessionId).toBeTruthy()
  const expectedStatus = `AppNativeMain ${sessionId}`
  const section = appPage.getByRole('region', { name: 'Claude native interface', exact: true })
  await expect(section.getByRole('button', { name: 'Use native interface', exact: true })).toBeEnabled()
  await section.getByRole('button', { name: 'Use native interface', exact: true }).click()
  const input = section.locator("textarea[aria-label=\"Terminal input\"]")
  const output = section.locator('[data-terminal-text]')
  let lastOnboarding: string | undefined
  try {
    await expect.poll(async () => {
      const { native } = await context()
      if (native?.state?.status === 'live' && native.state.mainStatus?.includes(expectedStatus)) return true
      const text = await output.innerText({ timeout: 700 }).catch(() => '')
      const screen = recognizeOnboardingPrompt(text, workspace)
      if (screen && screen !== lastOnboarding) {
        lastOnboarding = screen
        if (screen === 'workspace-trust') await input.press('ArrowDown')
        else if (screen === 'theme' || screen === 'security-notes' || screen === 'workspace-trust-selected') await input.press('Enter')
      }
      return false
    }, { timeout: 25000, intervals: [250] }).toBe(true)
  } catch (error) {
    const { native } = await context()
    await writeFile(join(workspace!, 'native-multiple-window-startup.json'), JSON.stringify({
      state: native?.state?.status,
      problem: native?.problem ?? native?.state?.problem,
      mainStatus: native?.state?.mainStatus,
      terminalText: await output.innerText({ timeout: 700 }).catch(() => ''),
      lastOnboarding,
    }))
    throw error
  }
  await expect(card).toBeHidden()
  const main = section.getByTestId('native-main-status')
  await expect(main).toContainText(expectedStatus)
  const boundNativePid = (await context()).native.state.nativePid
  await section.getByRole('button', { name: 'Back to conversation', exact: true }).click()
  const status = card.getByTestId('composer-native-status')
  await expect(status).toContainText(expectedStatus)
  const composer = card.locator('[contenteditable="true"]')

  const threadId=(await context()).threadId
  await composer.fill('Main window release draft.')
  const opened=electronApp.waitForEvent('window')
  await appPage.evaluate(()=>(window as any).electronAPI.surfaces.popout('default-setup/threads','Threads'))
  const popout=await opened
  popout.on('pageerror',error=>errors.push(error.message))
  await popout.waitForLoadState('domcontentloaded')
  await expect.poll(()=>popout.evaluate(()=>!!(window as any).applicationState?.system.get('default-setup/threads'))).toBe(true)
  await popout.evaluate(threadId=>(window as any).applicationState.system.get('default-setup/threads').send({type:'OPEN_THREAD_CHAT',threadId}),threadId)
  const second=popout.locator('[data-onboarding-id="agent-chat-input"]')
  const secondComposer=second.locator('[contenteditable="true"]')
  await expect(secondComposer).toBeVisible()
  await secondComposer.fill('Popout release draft 👋')
  await expect(composer).toHaveText('Main window release draft.')
  await expect(second.getByTestId('composer-native-status')).toContainText(expectedStatus)
  const secondOwner=await popout.evaluate(()=>{const c=(window as any).applicationState.system.get('default-setup/threads').getSnapshot().context;return Object.values(c.nativeTerminalViews).find((v:any)=>v.threadId===c.currentThread.id) as any})
  expect(secondOwner.state.nativePid).toBe(boundNativePid);expect(secondOwner.state.sessionId).toBe(sessionId)
  const expand=async(target:typeof card)=>{const tools=target.getByRole('button',{name:'Session tools',exact:true});if(await tools.getAttribute('aria-expanded')!=='true')await tools.click()}
  await expand(card);await expand(second)
  const receipts=async()=>JSON.parse(await readFile(join(workspace!,'native-multiple-window-receipts.json'),'utf8').catch(()=>'[]'))
  // Original reach=first selects attachment order, not the window containing the clicked button.
  await second.getByRole('button',{name:'Read window draft',exact:true}).click()
  await expect.poll(async()=>(await receipts()).length).toBe(1)
  expect((await receipts())[0].before.text).toBe('Main window release draft.')
  await second.getByRole('button',{name:'Fill window draft',exact:true}).click()
  await expect.poll(async()=>(await receipts()).length).toBe(2)
  expect((await receipts())[1].result.isFilled).toBe(true)
  await expect(composer).toHaveText('Original first-client fill.')
  await expect(secondComposer).toHaveText('Popout release draft 👋')
  const capability = (page: typeof appPage) => page.evaluate(() => {
    const context = (window as any).applicationState.system.get('default-setup/threads').getSnapshot().context
    for (const [mountId, view] of Object.entries(context.nativeUiViews) as [string, any][]) {
      if (view.threadId !== context.currentThread.id || view.state.status !== 'live') continue
      const nodes = [view.state]
      let visited = 0
      while (nodes.length && ++visited < 20000) {
        const node = nodes.pop()
        if (!node || typeof node !== 'object') continue
        if (node.kind === 'button' && node.label === 'Read window draft' && typeof node.actionId === 'string') {
          return { threadId: view.threadId as string, mountId, actionId: node.actionId as string }
        }
        nodes.push(...Object.values(node).filter(value => value && typeof value === 'object'))
      }
    }
  })
  let foreign: Awaited<ReturnType<typeof capability>>
  let own: Awaited<ReturnType<typeof capability>>
  await expect.poll(async () => {
    ;[foreign, own] = await Promise.all([capability(popout), capability(appPage)])
    return !!foreign && !!own && foreign.mountId !== own.mountId
  }).toBe(true)
  const replayFromMain = async (phase: 'foreign-live' | 'foreign-closed', expectedReads: number) => {
    // The supported test API waits for backend acceptance on the main renderer's own connection.
    await app.send('default-setup/threads', { type: 'CLAUDE_UI_PRESS', ...foreign! })
    await card.getByRole('button', { name: 'Read window draft', exact: true }).click()
    await expect.poll(async () => (await receipts()).length).toBe(expectedReads)
    expect((await receipts()).at(-1)).toMatchObject({ kind: 'read', before: { text: 'Original first-client fill.' } })
    await expect(composer).toHaveText('Original first-client fill.')
    return { phase, acknowledgedFromMain: true, event: foreign }
  }
  const liveReplay = await replayFromMain('foreign-live', 3)
  await expect(secondComposer).toHaveText('Popout release draft 👋')
  for (const [width, height] of [[1100, 900], [680, 600]]) {
    for (const [page, target, name] of [[appPage, card, 'main'], [popout, second, 'popout']] as const) {
      await page.setViewportSize({ width, height })
      const tools = target.getByRole('button', { name: 'Session tools', exact: true })
      if (await tools.getAttribute('aria-expanded') === 'true') await tools.click()
      await expect(target.getByRole('button', { name: 'Send', exact: true })).toBeInViewport()
      const window = await electronApp.browserWindow(page)
      const image = await window.evaluate(async (window, size) => {
        const capture = await window.webContents.capturePage({ x: 0, y: 0, ...size })
        return { size: capture.getSize(), png: capture.toPNG().toString('base64') }
      }, { width, height })
      expect(image.size).toEqual({ width, height })
      await writeFile(testInfo.outputPath(`native-multiple-window-${name}-${width}.png`), Buffer.from(image.png, 'base64'))
    }
  }
  await popout.close()
  await expect(status).toContainText(expectedStatus)
  expect((await context()).native.state.nativePid).toBe(boundNativePid)
  await expect(composer).toHaveText('Original first-client fill.')
  await expand(card)
  const closedReplay = await replayFromMain('foreign-closed', 4)
  const tools=card.getByRole('button',{name:'Session tools',exact:true});if(await tools.getAttribute('aria-expanded')==='true')await tools.click()
  await composer.fill('Continue after closing the popout.')
  await card.getByRole('button',{name:'Send',exact:true}).click()
  await expect.poll(async()=>(await context()).native.state.busy).toBe(false)
  await expect(composer).toHaveText('')
  await section.getByRole('button',{name:'Use native interface',exact:true}).click()
  await section.getByRole('button',{name:'Stop session',exact:true}).click()
  await expect.poll(async()=>(await context()).native?.state.status??'exited').toMatch(/^(exited|error)$/)
  const back=section.getByRole('button',{name:'Back to conversation',exact:true});if(await back.isVisible())await back.click()
  await composer.fill('Resume the same release review after window cleanup.')
  await card.getByRole('button',{name:'Send',exact:true}).click()
  await expect.poll(async()=>(await context()).claude.chatState).toBe('success')
  expect((await context()).sessionId).toBe(sessionId);expect(errors).toEqual([])
  await writeFile(join(workspace!,'native-multiple-window-proof.json'),JSON.stringify({boundNativePid,sessionId,foreign,own,replays:[liveReplay,closedReplay],receipts:await receipts(),secondOwner:secondOwner.state}))
  await writeFile(join(workspace!,'native-terminal-app-evidence.json'),JSON.stringify({actualAppGui:true,nativePlanScenario:'theme',nativeMultipleWindows:true,nativeWindowDrafts:true,nativeWindowRouting:true,nativeForeignWindowRefused:true,nativeWindowDetachSurvived:true,resumedPrintSameSession:true,sessionId,finalSessionId:sessionId,boundNativePid,browserErrors:errors}))
})
