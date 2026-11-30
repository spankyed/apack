import { lstat, mkdir, readFile, readdir, rename, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, expect } from '@apackdev/testing'

const workspace = process.env.CLAUDE_RESEARCH_WORKSPACE
const launcher = process.env.CLAUDE_RESEARCH_LAUNCHER
const onboarding = process.env.CLAUDE_RESEARCH_ONBOARDING
const width = Number(process.env.CLAUDE_RESEARCH_SANDBOX_WIDTH)
const port = Number(process.env.CLAUDE_RESEARCH_SANDBOX_PORT)
const forwardedPrompt = process.env.CLAUDE_RESEARCH_FORWARDED_SANDBOX_PROMPT
const forwardedDecision = process.env.CLAUDE_RESEARCH_FORWARDED_SANDBOX_DECISION
const forwardedReuse = process.env.CLAUDE_RESEARCH_FORWARDED_REUSE_PROMPT
const forwardedRetry = process.env.CLAUDE_RESEARCH_FORWARDED_RETRY === '1'
test.skip(!workspace || !launcher || !onboarding || ![1100, 680].includes(width) || !port,
  'Explicit disposable macOS sandbox fixture required')

test('answers original Claude sandbox consent in the everyday conversation', async ({ app, appPage, electronApp }, testInfo) => {
  test.setTimeout(145000)
  expect(process.platform).toBe('darwin')
  expect(process.env.HOME).toBe(workspace)
  const height = width === 680 ? 600 : 900
  await appPage.setViewportSize({ width, height })
  const { recognizeOnboardingPrompt } = await import(pathToFileURL(onboarding!).href)
  const browserErrors: string[] = []
  appPage.on('pageerror', error => browserErrors.push(error.message))
  await app.waitForSurface('default-setup/threads')
  await app.navigate('host/settings')
  await appPage.evaluate(() => {
    const actor = (window as any).applicationState.system.get('host/settings')
    actor.send({ type: 'TAB.SELECT', tab: 'general' })
    actor.send({ type: 'GENERAL_NAV.SELECT', item: 'secrets' })
  })
  const provider = appPage.getByText('Claude Code CLI', { exact: true }).locator('..').locator('..').locator('..')
  await provider.getByPlaceholder('Path override (auto-detected if empty)').fill(launcher!)
  await expect.poll(() => appPage.evaluate(() =>
    (window as any).applicationState.system.get('default-setup/code').getSnapshot().context.settings?.cliPaths?.['claude-code'])).toBe(launcher)
  await app.navigate('default-setup/threads')
  const newConversation = () => appPage.evaluate(cwd => {
    const actor = (window as any).applicationState.system.get('default-setup/threads')
    actor.send({ type: 'NEW_THREAD_IN_PROJECT', directory: cwd })
    actor.send({ type: 'VIEW_DASHBOARD' })
    actor.send({ type: 'SET_MODE', mode: 'Claude Code' })
    actor.send({ type: 'SET_PHASE', phase: 'Edit' })
  }, workspace!)
  await newConversation()
  const card = appPage.locator('[data-onboarding-id="agent-chat-input"]')
  const composer = card.locator('[contenteditable="true"]')
  const send = card.getByRole('button', { name: 'Send', exact: true })
  const section = appPage.getByRole('region', { name: 'Claude native interface', exact: true })
  const open = section.getByRole('button', { name: 'Use native interface', exact: true })
  const stop = section.getByRole('button', { name: 'Stop session', exact: true })
  const back = section.getByRole('button', { name: 'Back to conversation', exact: true })
  const terminalText = section.locator('[data-terminal-text]')
  const terminalInput = section.getByRole('textbox', { name: 'Terminal input' })
  const panel = appPage.getByRole('region', { name: 'Claude sandbox network request' })
  const context = () => appPage.evaluate(() => {
    const state = (window as any).applicationState.system.get('default-setup/threads').getSnapshot().context
    const { currentThread, nativeTerminalViews } = state
    const windowView = Object.entries(nativeTerminalViews).find(([, view]: [string, any]) => view.threadId === currentThread?.id)
    return { threadId: currentThread?.id, sessionId: currentThread?.context?.claudeCode?.sessionId,
      turns: currentThread?.context?.claudeCode?.turns, mountId: windowView?.[0], native: windowView?.[1] } as any
  })

  const sent: string[] = []
  async function sendPrompt(text: string) {
    sent.push(text)
    await composer.fill(text)
    await expect(composer).toHaveText(text)
    await send.click()
  }
  const waitForTurn = () => expect.poll(async () => (await context()).turns, { timeout: 20000 }).toBe(sent.length)
  await sendPrompt('Start the saved connection review.')
  await waitForTurn()
  const { sessionId } = await context()
  expect(sessionId).toBeTruthy()

  async function attach() {
    await open.click()
    let actedOn = '', trustAt = 0
    await expect.poll(async () => {
      const { native } = await context()
      if (native?.state?.status === 'live') return true
      const text = await terminalText.innerText({ timeout: 600 }).catch(() => '')
      const screen = recognizeOnboardingPrompt(text, workspace)
      if ((screen === 'theme' || screen === 'security-notes') && actedOn !== screen) {
        actedOn = screen
        await terminalInput.press('Enter')
      } else if (screen === 'workspace-trust' && actedOn !== screen) {
        actedOn = screen
        trustAt = Date.now()
        await terminalInput.press('ArrowDown')
      } else if (screen === 'workspace-trust-selected' && Date.now() - trustAt > 1200) {
        trustAt = Date.now()
        await terminalInput.press('Enter')
      }
      return false
    }, { timeout: 20000, intervals: [250] }).toBe(true)
    await back.click()
    await expect(card.getByTestId('composer-native-status')).toContainText('Session ready')
  }

  const peerCount = async () => {
    try {
      return JSON.parse(await readFile(join(workspace!, 'native-sandbox-peer-proof.json'), 'utf8')).length
    } catch (error: any) {
      if (error.code === 'ENOENT') return 0
      throw error
    }
  }
  const nativeWindow = await electronApp.browserWindow(appPage)
  const decisions: Array<{ decision: string; requests: number; capture: string }> = []
  const draft = 'Preserve this draft while the connection decision is open.'
  let retired: any
  let mailboxRetry

  async function dispatchRetiredDecision(identity: { threadId: string; mountId: string; ownerId: string }, notice: any) {
    await appPage.evaluate(({ identity, notice }) => {
      const actor = (window as any).applicationState.system.get('default-setup/threads')
      actor.send({ type: 'CLAUDE_TERMINAL_NOTICE', ...identity, notice })
    }, { identity, notice })
  }
  async function choose(decision: 'escape' | 'deny' | 'allow' | 'remember', peerBefore: number) {
    const marker = { escape: 1, deny: 2, allow: 3, remember: 4 }[decision]
    await sendPrompt(forwardedPrompt ?? 'Review the local connection. ResearchPermissionTurn' + marker)
    await expect(panel.getByRole('heading')).toHaveText('Network request outside of sandbox', { timeout: 12000 })
    await expect(panel).toContainText('127.0.0.1')
    if (forwardedPrompt) await expect(panel.getByText('from the release-reviewer agent', { exact: true })).toBeVisible()
    const allow = panel.getByRole('button', { name: 'Yes', exact: true })
    const deny = panel.getByRole('button', { name: /^No, and tell Claude/ })
    const remember = panel.getByRole('button', { name: /^Yes, and don.t ask again/ })
    for (const item of [allow, deny, ...(await remember.count() ? [remember] : [])]) {
      await expect(item).toBeEnabled()
      await expect(item).toBeInViewport({ ratio: 1 })
    }
    await expect(panel).toBeInViewport({ ratio: 1 })
    const first = await context()
    expect(first.sessionId).toBe(sessionId)
    const state = first.native.state
    expect(state.notice.kind).toBe('sandbox_network_access')
    expect(state.notice.sessionId).toBe(sessionId)
    expect(await peerCount()).toBe(peerBefore)
    await composer.fill(draft)
    await expect(composer).toHaveText(draft)
    const capture = 'native-sandbox-' + decision + '-' + width + '.png'
    const screenshot = await nativeWindow.evaluate(async (window, rect) => {
      return (await window.webContents.capturePage(rect)).toPNG().toString('base64')
    }, { x: 0, y: 0, width, height })
    await writeFile(testInfo.outputPath(capture), Buffer.from(screenshot, 'base64'))

    const body = panel.locator('.sandbox-review__body')
    await expect(body).toContainText('Do you want to allow this connection?')
    expect(await body.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1)
    await expect.poll(() => composer.evaluate(element => {
      const range = document.createRange()
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      const draftRows: DOMRect[] = []
      for (let node = text.nextNode(); node; node = text.nextNode()) {
        if (!node.textContent?.trim()) continue
        range.selectNodeContents(node)
        draftRows.push(...Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0))
      }
      const rows = draftRows.map(rect => {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), insideDraft: element.contains(hit),
          hit: hit?.tagName }
      })
      return { visible: rows.length > 0 && rows.every(row => row.insideDraft), rows }
    }), { timeout: 3000 }).toMatchObject({ visible: true })
    await expect(composer).toBeInViewport({ ratio: 1 })

    if (retired) {
      expect(state.notice.revision).not.toBe(retired.revision)
      await dispatchRetiredDecision({ threadId: first.threadId, mountId: first.mountId, ownerId: state.ownerId }, retired)
    }
    retired = { id: state.notice.id, revision: state.notice.revision, sessionId, decision: 'sandbox_allow' }

    let currentNotice = state.notice
    if (forwardedRetry) {
      expect(process.env.GITHUB_ACTIONS).toBe('true')
      expect(process.env.RUNNER_ENVIRONMENT).toBe('github-hosted')
      expect(decision).toBe('allow')
      const teams = join(workspace!, '.claude', 'teams')
      const directories = (await readdir(teams, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && entry.name.startsWith('session-'))
      expect(directories).toHaveLength(1)
      const inboxRoot = join(teams, directories[0].name, 'inboxes')
      expect((await lstat(inboxRoot)).isDirectory()).toBe(true)
      const inbox = join(inboxRoot, 'release-reviewer.json')
      const backup = join(inboxRoot, 'owned-retry-fixture-preimage.json')
      const prior = await lstat(inbox).catch(error => { if (error.code === 'ENOENT') return null; throw error })
      if (prior) expect(prior.isFile()).toBe(true)
      if (prior) await rename(inbox, backup)
      let blocked = false
      try {
        await mkdir(inbox)
        blocked = true
        await allow.click()
        await expect.poll(async () => {
          const offer = (await context()).native?.state.notice
          return !!offer && offer.kind === 'sandbox_network_access' && offer.id !== state.notice.id
            && offer.revision !== state.notice.revision && offer.sessionId === sessionId
        }, { timeout: 12000 }).toBe(true)
        expect(await peerCount()).toBe(0)
      } finally {
        if (blocked) await rmdir(inbox)
        if (prior) await rename(backup, inbox)
      }
      const retry = await context()
      currentNotice = retry.native.state.notice
      expect(retry.native.state.nativePid).toBe(state.nativePid)
      expect(retry.native.state.ownerId).toBe(state.ownerId)
      const identity = { threadId: retry.threadId, mountId: retry.mountId, ownerId: state.ownerId }
      await dispatchRetiredDecision(identity, retired)
      await expect(panel.getByText('from the release-reviewer agent', { exact: true })).toBeVisible()
      await expect(composer).toHaveText(draft)
      expect(await peerCount()).toBe(0)
      expect((await context()).native.state.notice.revision).toBe(currentNotice.revision)
      await expect(allow).toBeInViewport({ ratio: 1 })
      // The renderer can report a mounted retry before Electron presents the replacement frame.
      await appPage.evaluate(() => new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))
      const retryCapture = 'native-sandbox-retry-' + width + '.png'
      const retryImage = await nativeWindow.evaluate(async (window, rect) =>
        (await window.webContents.capturePage(rect)).toPNG().toString('base64'), { x: 0, y: 0, width, height })
      await writeFile(testInfo.outputPath(retryCapture), Buffer.from(retryImage, 'base64'))
      mailboxRetry = { retiredId: retired.id, retiredRevision: retired.revision, retryId: currentNotice.id,
        retryRevision: currentNotice.revision, capture: retryCapture, peerBeforeFreshChoice: 0 }
    }
    if (decision === 'escape') await deny.press('Escape')
    else if (decision === 'deny') await deny.click()
    else if (decision === 'remember') await remember.click()
    else await allow.click()
    await expect.poll(async () => (await context()).native?.noticeAnswer, { timeout: 10000 })
      .toMatchObject({ id: currentNotice.id, revision: currentNotice.revision, status: 'done' })
    await expect(panel).toBeHidden()
    await expect.poll(async () => (await context()).native?.state.busy).toBe(false)
    await expect(composer).toHaveText(draft)
    expect((await context()).native.state.nativePid).toBe(state.nativePid)
    const expected = peerBefore + (decision === 'allow' || decision === 'remember' ? 1 : 0)
    await expect.poll(peerCount).toBe(expected)
    if (!forwardedPrompt) await waitForTurn()
    decisions.push({ decision, requests: expected, capture })
  }

  async function retire() {
    await open.click()
    await stop.click()
    await expect.poll(async () => (await context()).native?.state.status).toBe('exited')
    if (await back.isVisible()) await back.click()
    await expect(composer).toHaveText(draft)
  }

  const startSandboxNoticeWatch = () => appPage.evaluate(() => {
      const selector = '[data-native-notice="sandbox_network_access"]'
      let seen = !!document.querySelector(selector)
      const observer = new MutationObserver(records => {
        seen ||= records.some(record => [...record.addedNodes].some(node =>
          node instanceof Element && (node.matches(selector) || !!node.querySelector(selector))))
      })
      observer.observe(document.body, { childList: true, subtree: true })
      ;(window as any).finishSandboxNoticeWatch = () => { observer.disconnect(); return seen }
    })

  await attach()
  if (forwardedPrompt) {
    const decision = forwardedDecision ?? 'allow'
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'escape' && decision !== 'remember') {
      throw new Error('Unknown forwarded sandbox decision')
    }
    await choose(decision, 0)
    // Keep the native owner alive until the worker records the decision's original tool result.
    const workerMarker = decision === 'allow' || decision === 'remember' ? 'APACK_NATIVE_SANDBOX_PEER_RECEIPT' : '(user denied)'
    const nativeJournals = join(workspace!, '.claude/projects')
    const workerJournal = async (toolId: string, parent: string) => {
      const paths = await readdir(nativeJournals, { recursive: true })
      for (const path of paths.filter(path => path.endsWith('.jsonl') && !path.endsWith('/' + parent + '.jsonl'))) {
        const contents = await readFile(join(nativeJournals, path), 'utf8')
        if (contents.includes('"tool_use_id":"' + toolId + '"') && contents.includes(workerMarker))
          return path
      }
      return null
    }
    const firstJournal = () => workerJournal('toolu_fixture_forwarded_sandbox', sessionId)
    await expect.poll(firstJournal, { timeout: 15000 }).not.toBeNull()
    const worker = await firstJournal()
    const firstSent = [...sent]
    const firstPid = (await context()).native.state.nativePid
    await retire()
    let ruleReuse
    if (decision === 'remember') {
      expect(forwardedReuse).toBeTruthy()
      const config = join(workspace!, '.claude')
      await expect.poll(async () => {
        const settings = await Promise.all(['settings.local.json', 'settings.json'].map(name =>
          readFile(join(config, name), 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error })))
        return settings.some(value => value.includes('(domain:127.0.0.1)'))
      }).toBe(true)

      const previousThread = (await context()).threadId
      await newConversation()
      await expect.poll(async () => (await context()).threadId).not.toBe(previousThread)
      sent.length = 0
      await sendPrompt('Start a fresh release review in the same project.')
      await waitForTurn()
      const freshSession = (await context()).sessionId
      expect(freshSession).toBeTruthy()
      expect(freshSession).not.toBe(sessionId)
      await writeFile(join(workspace!, 'reuse', 'start'), '')
      await attach()
      const freshPid = (await context()).native.state.nativePid
      expect(freshPid).toBeTruthy()
      expect(freshPid).not.toBe(firstPid)
      await startSandboxNoticeWatch()
      await sendPrompt(forwardedReuse!)
      const freshJournal = () => workerJournal('toolu_fixture_forwarded_sandbox_reuse', freshSession)
      await expect.poll(freshJournal, { timeout: 15000 }).not.toBeNull()
      await expect(panel).toBeHidden()
      const noticeSeen = await appPage.evaluate(() => (window as any).finishSandboxNoticeWatch())
      expect(noticeSeen).toBe(false)
      await expect.poll(peerCount).toBe(2)
      const capture = 'native-sandbox-forwarded-reuse-' + width + '.png'
      const screenshot = await nativeWindow.evaluate(async (window, rect) =>
        (await window.webContents.capturePage(rect)).toPNG().toString('base64'), { x: 0, y: 0, width, height })
      await writeFile(testInfo.outputPath(capture), Buffer.from(screenshot, 'base64'))
      ruleReuse = { sessionId: freshSession, nativePid: freshPid, workerJournal: await freshJournal(),
        noticeSeen, sent: [...sent], peerRequests: 2, capture }
      await composer.fill(draft)
      await retire()
    }
    expect(browserErrors).toEqual([])
    await writeFile(join(workspace!, 'native-sandbox-app-proof.json'), JSON.stringify({
      actualApp: true, forwardedAgent: 'release-reviewer', sessionId, nativePid: firstPid, workerJournal: worker,
      sent: firstSent, decisions, width, height, browserErrors, ruleReuse, mailboxRetry,
    }, null, 2))
    return
  }
  const initialPid = (await context()).native.state.nativePid
  await choose('escape', 0)
  await choose('deny', 0)
  await choose('allow', 0)
  await retire()
  await sendPrompt('Continue the same saved connection review.')
  await waitForTurn()
  await expect.poll(async () => (await context()).sessionId).toBe(sessionId)
  await attach()
  expect((await context()).native.state.nativePid).not.toBe(initialPid)
  const rememberedOwner = (await context()).native.state.nativePid
  expect(rememberedOwner).toBeTruthy()
  await choose('remember', 1)
  const config = join(workspace!, '.claude')
  await expect.poll(async () => {
    const settings = await Promise.all(['settings.local.json', 'settings.json'].map(async name => {
      try { return await readFile(join(config, name), 'utf8') }
      catch (error: any) { if (error.code === 'ENOENT') return ''; throw error }
    }))
    return settings.some(value => value.includes('(domain:127.0.0.1)'))
  }).toBe(true)
  await retire()
  expect(browserErrors).toEqual([])

  const directory = join(workspace!, '.claude/projects')
  const files = await readdir(directory, { recursive: true })
  const [file] = files.filter(name => name.endsWith('/' + sessionId + '.jsonl'))
  expect(file).toBeTruthy()
  const journal = await readFile(join(directory, file), 'utf8')
  const rows = journal.trim().split('\n').map(line => JSON.parse(line))
  const human = rows.filter(row => row.type === 'user' && !row.isMeta && typeof row.message?.content === 'string')
  expect(human.map(row => row.message.content)).toEqual(sent)
  expect(new Set(human.map(row => row.uuid)).size).toBe(sent.length)
  expect(journal).toContain('APACK_NATIVE_SANDBOX_PEER_RECEIPT')
  expect(journal).toContain('deny network-outbound 127.0.0.1:' + port + ' (user denied)')
  const firstSent = [...sent]
  async function readFreshNetworkResult(session: string, seed: string, prompt: string) {
    const [journal] = (await readdir(directory, { recursive: true }))
      .filter(name => name.endsWith('/' + session + '.jsonl'))
    expect(journal).toBeTruthy()
    const rows = (await readFile(join(directory, journal), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const userRows = rows.filter(row => row.type === 'user' && !row.isMeta && typeof row.message?.content === 'string')
    expect(userRows.map(row => row.message.content)).toEqual([seed, prompt])
    const results = rows.flatMap(row => Array.isArray(row.message?.content) ? row.message.content : [])
      .filter(part => part.type === 'tool_result' && part.tool_use_id === 'toolu_research_fixture_1')
    expect(results.length).toBeGreaterThan(0)
    expect(results.every(part => part.content === results[0].content && part.is_error === results[0].is_error)).toBe(true)
    return results[0]
  }

  async function runFreshNetworkReview(label: 'reuse' | 'strict', seed: string, prompt: string, previousPid: number, requests: number) {
    const previousThread = (await context()).threadId
    await newConversation()
    await expect.poll(async () => (await context()).threadId).not.toBe(previousThread)
    sent.length = 0
    await sendPrompt(seed)
    await waitForTurn()
    const freshSessionId = (await context()).sessionId
    expect(freshSessionId).toBeTruthy()
    await attach()
    const freshNativePid = (await context()).native.state.nativePid
    expect(freshNativePid).toBeTruthy()
    expect(freshNativePid).not.toBe(previousPid)
    await startSandboxNoticeWatch()
    await sendPrompt(prompt)
    await waitForTurn()
    await expect.poll(async () => (await context()).native?.state.busy).toBe(false)
    await expect(panel).toBeHidden()
    const noticeSeen = await appPage.evaluate(() => (window as any).finishSandboxNoticeWatch())
    expect(noticeSeen).toBe(false)
    expect(await peerCount()).toBe(requests)
    expect((await context()).sessionId).toBe(freshSessionId)
    const capture = 'native-sandbox-' + label + '-' + width + '.png'
    const screenshot = await nativeWindow.evaluate(async (window, rect) =>
      (await window.webContents.capturePage(rect)).toPNG().toString('base64'), { x: 0, y: 0, width, height })
    await writeFile(testInfo.outputPath(capture), Buffer.from(screenshot, 'base64'))
    await composer.fill(draft)
    await retire()
    const result = await readFreshNetworkResult(freshSessionId, seed, prompt)
    return { sessionId: freshSessionId, nativePid: freshNativePid, sent: [seed, prompt], peerRequests: requests,
      capture, noticeSeen, result: { error: !!result.is_error, text: String(result.content) } }
  }

  const ruleReuse = await runFreshNetworkReview('reuse', 'Start another review in the same project.',
    'Verify the saved network permission. ResearchPermissionTurn1', rememberedOwner, 3)
  expect(ruleReuse.sessionId).not.toBe(sessionId)
  expect(ruleReuse.result.error).toBe(false)
  expect(ruleReuse.result.text).toContain('APACK_NATIVE_SANDBOX_PEER_RECEIPT')

  const privateSettings = join(config, 'settings.json')
  const settings = JSON.parse(await readFile(privateSettings, 'utf8'))
  settings.sandbox.network.strictAllowlist = true
  await writeFile(privateSettings, JSON.stringify(settings))
  const strictRefusal = await runFreshNetworkReview('strict', 'Start a review under strict sandbox policy.',
    'Verify the strict network policy. ResearchPermissionTurn1', ruleReuse.nativePid, 3)
  expect(strictRefusal.sessionId).not.toBe(ruleReuse.sessionId)
  expect(strictRefusal.result.error).toBe(true)
  expect(strictRefusal.result.text).toContain('host is not on the allow list')
  expect(browserErrors).toEqual([])
  await writeFile(join(workspace!, 'native-sandbox-app-proof.json'), JSON.stringify({
    actualApp: true, width, height, sessionId, decisions, remembered: true, sent: firstSent,
    ruleReuse, strictRefusal,
    originalHumanUuids: human.map(row => row.uuid), browserErrors,
  }, null, 2))
})
