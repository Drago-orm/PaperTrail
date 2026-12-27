// Start metadata_smoke_app.py, run Vite with PAPERTRAIL_API_PORT=18018, and start Chromium with a CDP port.
// BASE_URL, BACKEND_URL and BROWSER_URL point to the three loopback instances.
import assert from 'node:assert/strict'
import { metadataPreview } from '../src/libraryApi.ts'

function loopback(name) {
  const url = new URL(process.env[name] ?? '')
  assert.equal(url.hostname, '127.0.0.1', name + ' must name a loopback test instance')
  return url.origin
}
const frontend = loopback('BASE_URL'), backend = loopback('BACKEND_URL')
const browser = loopback('BROWSER_URL')
let operation = 'M01 GET /openapi.json'
async function http(base, path, status = 200) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(10000) })
  assert.equal(response.status, status, `GET ${path} HTTP ${response.status}; expected ${status}`)
  return response.json()
}
const pathFor = id => `/api/documents/${id}/metadata`
const localButton = '从当前 PDF 补填空白字段'
const aiButton = 'AI 识别空白字段'
let socket
try {
  const fixtures = await http(backend, '/api/_metadata_smoke')
  assert.deepEqual(await http(frontend, '/api/_metadata_smoke'), fixtures, 'proxy must point to the same isolated data')
  assert.ok((await http(backend, '/openapi.json')).paths['/api/documents/{document_id}/metadata']?.get,
    'GET metadata route is missing even if health is OK')
  const path = pathFor(fixtures.new.id)
  const direct = metadataPreview(await http(backend, path))
  assert.deepEqual(metadataPreview(await http(frontend, path)), direct)
  assert.equal(direct.candidates.title[0].values[0], 'Smoke New Paper')
  console.log('M01 GET metadata HTTP 200 through backend and Vite proxy')

  const tab = (await http(browser, '/json/list')).find(tab => tab.type === 'page')
  socket = new WebSocket(tab.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let sequence = 0
  const pending = new Map(), requests = [], responses = []
  let simulate404 = false
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data), request = pending.get(message.id)
    if (request) {
      pending.delete(message.id)
      if (message.error) request.reject(Error(message.error.message))
      else request.resolve(message.result)
    }
    if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request)
    if (message.method === 'Network.responseReceived') responses.push(message.params.response)
    if (message.method === 'Fetch.requestPaused') {
      const requestId = message.params.requestId
      if (simulate404) {
        simulate404 = false
        void call('Fetch.fulfillRequest', { requestId, responseCode: 404, responseHeaders: [
          { name: 'Content-Type', value: 'application/json' },
        ], body: Buffer.from('{"detail":"Not Found"}').toString('base64') })
      } else void call('Fetch.continueRequest', { requestId })
    }
  })
  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(expression) {
    const reply = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (reply.exceptionDetails) throw Error('browser evaluation failed: ' +
      (reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text).split('\n')[0])
    return reply.result.value
  }
  async function wait(expression, reason) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(`Boolean(${expression})`)) return
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    throw Error(reason)
  }
  const click = (label, scope) => evaluate(`(()=>{const b=[...document.querySelectorAll(${JSON.stringify(scope+' button')})]
    .find(v=>v.textContent.trim()===${JSON.stringify(label)});if(!b||b.disabled)throw Error('button unavailable');b.click()})()`)
  const text = field => evaluate(`document.querySelector('[aria-label="编辑${field}"]').value`)
  function edit(field, value) {
    return evaluate(`(()=>{const e=document.querySelector('[aria-label="编辑${field}"]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(value)});
      e.dispatchEvent(new Event('input',{bubbles:true}));})()`)
  }
  async function returnToLibrary() {
    await evaluate("location.hash='library'")
    await wait("!document.querySelector('section[aria-label=文献库]').hidden", 'library did not open')
  }
  async function choose(title, id) {
    await returnToLibrary()
    await wait(`[...document.querySelectorAll('.paper-list button')].some(e=>e.textContent===${JSON.stringify(title)})`, 'fixture missing from library')
    await click(title, '.paper-list')
    await wait("location.hash.startsWith('#workbench/') && !document.querySelector('section[aria-label=研读工作台]').hidden",
      'workbench did not open')
    assert.ok(await evaluate("document.querySelector('section[aria-label=文献库]').hidden"))
    await selectDocument(id)
    await evaluate(`document.querySelector('.reading-metadata').open=true`)
  }
  async function selectDocument(id) {
    await wait(`[...(document.querySelector('[aria-label="文件版本"]')?.options??[])].some(o=>o.value===${JSON.stringify(id)})`, 'attachment not listed')
    await evaluate(`(()=>{const s=document.querySelector('[aria-label="文件版本"]');const id=${JSON.stringify(id)};
      if(s.value!==id){s.value=id;s.dispatchEvent(new Event('change',{bubbles:true}))}})()`)
    await wait(`document.querySelector('[aria-label="文件版本"]')?.value===${JSON.stringify(id)}&&document.querySelector('.reading-metadata')?.textContent.includes('解析覆盖：')`,
      'document or parse report not loaded')
  }
  const outcome = content => wait(`document.querySelector('.metadata-outcome')?.textContent.includes(${JSON.stringify(content)})`, 'missing feedback: '+content)
  async function openLibrary() {
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('library navigation timed out')), 10000)
      function listener(event) {
        if (JSON.parse(event.data).method !== 'Page.loadEventFired') return
        clearTimeout(timer)
        socket.removeEventListener('message', listener)
        resolve()
      }
      socket.addEventListener('message', listener)
    })
    await call('Page.navigate', { url: frontend + '/?metadata-smoke=' + Date.now() + '#library' })
    await loaded
  }
  await call('Page.enable')
  await call('Network.enable')
  operation = 'R04 reading overview and note verification'
  await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 800, deviceScaleFactor: 1, mobile: false })
  await openLibrary()
  const todayCount = "document.querySelector('.today-total strong')?.textContent"
  await wait(todayCount + "==='0'", 'loading the library must not count as reading')
  assert.equal(await evaluate("document.querySelectorAll('.daily-bars button').length"), 7)
  await click('近 30 天', '.period-switch')
  await wait("document.querySelectorAll('.daily-bars button').length===30", 'monthly chart not displayed')
  await click('missing.pdf', '.paper-list')
  await wait("document.querySelector('.pdf-reader [role=alert]')", 'missing PDF did not fail')
  await wait("document.querySelector('.reading-assistant [role=alert]')", 'missing attachment marked as read')
  assert.equal(await evaluate("document.querySelector('.reading-assistant').textContent.includes('已读取文献')"), false)
  assert.equal(await evaluate(todayCount), '0', 'failed PDF counted')
  await choose('Smoke Replay', fixtures.replay.id)
  const status = "document.querySelector('[aria-label=阅读状态]').value"
  await wait(status + "==='reading'", 'first rendered page did not mark the paper as reading')
  await click('旋转 90°', '.reading-source')
  await click('下一页', '.reading-source')
  await wait(status + "==='read'", 'seeing all pages did not mark the paper as read')
  const select = (label, value) => evaluate(`(()=>{
    const s=document.querySelector('[aria-label="${label}"]');s.value=${JSON.stringify(value)};
    s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await returnToLibrary()
  await wait(todayCount + "==='1'", 'rendered PDF not counted')
  await evaluate("document.querySelector('.daily-bars .is-today').click()")
  const onePaper = "document.querySelectorAll('.library-paper-list li').length===1 && document.querySelector('.paper-title').textContent==='Smoke Replay'"
  await wait(onePaper, 'day filter selected wrong papers')
  await evaluate("document.querySelector('.status-legend button:first-child').click()")
  await wait(`document.querySelector('[aria-label="阅读状态筛选"]').value==='read' && ${onePaper}`, 'reading status filter failed')
  await evaluate("document.querySelector('.status-ring').click()")
  await wait("document.querySelectorAll('.library-paper-list li').length===5", 'clear filter failed')
  await evaluate("location.hash='workbench'")
  await wait("!document.querySelector('section[aria-label=研读工作台]').hidden", 'workbench did not reopen')
  await click('完整流程', '.research-actions')
  await wait("document.querySelector('[aria-label=流程兴趣]')", 'research workflow options missing')
  await click('文章 Idea', '.research-actions')
  await wait("document.querySelector('.reading-notes .primary').textContent.includes('生成 Idea')", 'idea action missing')
  await click('精读', '.research-actions')
  await select('精读模式', 'replay')
  await click('运行精读 / 重新运行', '.reading-notes')
  await wait("document.querySelector('.verification-summary')?.textContent.includes('9 项')", 'replay notes not rendered')
  await evaluate("document.querySelector('.verification-summary button').click()")
  assert.ok(await evaluate("document.activeElement.matches('.note-item')"), 'verification item did not receive focus')
  assert.equal(requests.filter(r => r.method === 'PUT' && r.url.includes('/reading-day?')).length, 2)
  await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 740, deviceScaleFactor: 1, mobile: false })
  await wait('document.documentElement.scrollWidth<=document.documentElement.clientWidth', 'overflow on narrow screen')
  console.log('R04 workbench route, automatic reading status, daily count, filters and replay passed')
  await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false })
  await openLibrary()
  await wait(todayCount + "==='1'", 'reading count did not survive reload')
  operation = 'M02 GET ' + path
  await choose('Smoke New Paper', fixtures.new.id)
  await wait(status + "==='reading'", 'multi-page paper should start in progress')
  await call('Emulation.setFocusEmulationEnabled', { enabled: true })
  await evaluate(`(() => {
    const field = document.querySelector('.reading-source .pdf-page-nav input')
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'3')
    field.dispatchEvent(new Event('input',{bubbles:true}))
  })()`)
  await evaluate("document.querySelector('.reading-source .pdf-page-nav input').blur()")
  await wait("document.querySelector('.reading-source .pdf-page-nav button:last-child').disabled", 'page number did not commit')
  await call('Emulation.setFocusEmulationEnabled', { enabled: false })
  await wait(status + "==='read'", 'jump from first to last page did not mark as read')
  await click('上一页', '.reading-source .pdf-page-nav')
  await wait("document.querySelector('.reading-source .pdf-page-nav input').valueAsNumber===2", 'return to middle page failed')
  assert.equal(await evaluate(status), 'read')
  assert.equal((await http(backend, '/api/papers?title=Smoke+New+Paper'))[0].reading_status, 'read')
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false })
  await wait(`(() => { const s=document.querySelector('.sidebar')
    return getComputedStyle(s).scrollbarWidth==='none' && s.scrollHeight<=s.clientHeight })()`, 'sidebar overflow at 600px')
  await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false })
  assert.equal(await text('authors'), 'Mina Chen')
  assert.equal(await text('keywords'), 'catalog\nevidence')
  await click(localButton, '.reading-metadata')
  await wait(`document.querySelector('.reading-metadata [role="status"]')?.textContent.includes('字段已有内容')`, 'all filled must not report success')
  assert.equal(requests.filter(r => r.method === 'GET' && r.url === frontend+path).length, 1)
  assert.ok(responses.some(r => r.url === frontend+path && r.status === 200))
  console.log('M02 GET HTTP 200; all-filled draft reports no changes')

  operation = 'M01 GET ' + path
  await call('Fetch.enable', { patterns: [{ urlPattern: frontend + path }] })
  simulate404 = true
  await click(localButton, '.reading-metadata')
  await wait(`document.querySelector('.metadata-error')?.textContent.includes('接口未加载')`, 'missing-route error must be scoped and distinguishable')
  assert.ok(await evaluate(`document.querySelector('.reading-metadata').textContent.includes('解析覆盖：parsed')`))
  await call('Fetch.disable')
  const nonexistent = await http(frontend, pathFor(fixtures.new.paper_id), 404)
  const missing = await http(frontend, pathFor(fixtures.missing.id), 404)
  assert.match(nonexistent.detail, /附件不存在/)
  assert.match(missing.detail, /原 PDF 文件缺失/)
  console.log('M01 GET HTTP 404 errors distinguish route, attachment and source file')

  operation = 'M02 GET ' + pathFor(fixtures.old.id)
  await choose('Smoke Old Paper', fixtures.old.id)
  await edit('authors', 'Manual Draft')
  await click(localButton, '.reading-metadata')
  await outcome('已补填关键词')
  assert.equal(await text('title'), 'Smoke Old Paper')
  assert.equal(await text('authors'), 'Manual Draft')
  assert.equal(await text('keywords'), 'legacy\nsearchable')
  assert.equal(await text('abstract'), 'We compared two models, with 1.5 times the data.')
  const filtered = '/api/papers?title=Smoke+Old+Paper&keyword=searchable'
  assert.deepEqual(await http(frontend, filtered), [])
  operation = 'M02 PATCH /api/papers/' + fixtures.old.paper_id
  await click('保存元数据', '.reading-metadata form')
  await wait(`document.body.textContent.includes('元数据已保存')`, 'save not confirmed')
  assert.equal((await http(backend, filtered)).length, 1)
  await openLibrary()
  await choose('Smoke Old Paper', fixtures.old.id)
  assert.equal(await text('authors'), 'Manual Draft')
  assert.equal(await text('keywords'), 'legacy\nsearchable')
  console.log('M02 PATCH HTTP 200; draft preserves edits, save survives reload')

  const aiPath = pathFor(fixtures.ai.id) + '/ai'
  const calls = () => requests.filter(r => r.method === 'POST' && r.url.endsWith('/metadata/ai'))
  operation = 'M05 POST ' + aiPath
  await choose('Smoke AI Paper', fixtures.ai.id)
  assert.equal(calls().length, 0, 'open, reload and local metadata must not start AI')
  assert.ok(await evaluate(`document.querySelector('#metadata-ai-disclosure')?.textContent.includes('首页最多 6000')`))
  await evaluate(`(()=>{const b=[...document.querySelectorAll('.reading-metadata button')]
    .find(e=>e.textContent.trim()==='AI 识别空白字段');b.click();b.click()})()`)
  await wait(`[...document.querySelectorAll('.reading-metadata button')].some(b=>b.disabled&&b.textContent.trim()==='AI 识别中…')`, 'busy button not disabled')
  await selectDocument(fixtures.alternate.id)
  await new Promise(resolve => setTimeout(resolve, 1200))
  assert.equal(calls().length, 1, 'double-click or file switch started an extra request')
  assert.equal(await text('authors'), '')
  assert.ok(await evaluate(`!document.querySelector('.reading-metadata q')`), 'stale AI result reached alternate attachment')
  console.log('M05 POST once on double click; stale response discarded after attachment switch')

  operation = 'M03 POST ' + aiPath
  await selectDocument(fixtures.ai.id)
  await click(aiButton, '.reading-metadata')
  assert.equal(await text('keywords'), '')
  await edit('authors', 'Manual During AI')
  await outcome('仅有待人工确认的候选')
  assert.ok(responses.some(r => r.url === frontend+aiPath && r.status === 200))
  assert.equal(await text('authors'), 'Manual During AI')
  assert.equal(await text('keywords'), '')
  assert.ok(await evaluate(`[...document.querySelectorAll('.reading-metadata p')].some(p=>p.querySelector('q')?.textContent==='Alice Chen'&&p.querySelector('button').disabled)`))
  assert.deepEqual(JSON.parse(calls()[1].postData).fields, ['authors','keywords','abstract'])
  await evaluate(`[...document.querySelectorAll('.reading-metadata p')].find(p=>p.querySelector('q')?.textContent.includes('Keywords:')).querySelector('button').click()`)
  assert.equal(await text('keywords'), 'citations\npeer review')
  assert.deepEqual(await http(backend, '/api/papers?title=Smoke+AI+Paper&keyword=citations'), [])
  operation = 'M03 PATCH /api/papers/' + fixtures.ai.paper_id
  await click('保存元数据', '.reading-metadata form')
  await wait(`document.body.textContent.includes('元数据已保存')`, 'accepted AI draft not saved')
  const saved = await http(backend, '/api/papers?title=Smoke+AI+Paper&keyword=citations')
  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0].authors, ['Manual During AI'])
  console.log('M03 POST HTTP 200 AI candidates contain source quotes; PATCH alone persists, edits during AI stay intact')

  operation = 'R02 GET /api/documents/' + fixtures.old.id
  const document = await http(backend, '/api/documents/' + fixtures.old.id)
  const second = document.evidence.find(block => block.physical_page === 2)
  assert.ok(second, 'fixture lacks second-page evidence')
  await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false })
  await choose('Smoke Old Paper', fixtures.old.id)
  await evaluate(`document.querySelector('.reading-metadata').open=false`)
  const nav = '.reading-source .pdf-page-nav'
  await wait(`document.querySelector('${nav} input')?.valueAsNumber===1&&!document.querySelector('${nav} input').disabled`, 'reader never became ready')
  await evaluate(`[...document.querySelectorAll('.evidence-list button')].find(b=>b.textContent.endsWith('We compared two models,')).click()`)
  await wait("document.querySelectorAll('.reading-source .evidence-highlight').length===2", 'cross-line highlight missing')
  assert.ok(await evaluate("[...document.querySelectorAll('.evidence-list button')].some(b=>b.textContent.endsWith('with 1.5 times the data.'))"))
  assert.equal(await evaluate(`document.querySelector('${nav} button').disabled`), true)
  const jump = async () => {
    await evaluate(`document.querySelector('.evidence-list button[data-evidence-id="${second.id}"]').click()`)
    await wait(`document.querySelector('.reading-source .evidence-highlight')?.dataset.evidenceId===${JSON.stringify(second.id)}`, 'second-page highlight missing')
    assert.equal(await evaluate(`document.querySelector('${nav} input').valueAsNumber`), 2)
    assert.equal(await evaluate(`document.querySelector('${nav} button:last-child').disabled`), true)
  }
  await jump()
  await evaluate(`window.scrollTo(0,document.documentElement.scrollHeight)`)
  assert.ok(await evaluate(`(()=>{const r=document.querySelector('${nav}').getBoundingClientRect();return r.top<innerHeight&&r.bottom>0})()`))
  await click('上一页', nav)
  await wait(`document.querySelector('${nav} input').valueAsNumber===1&&!document.querySelector('.reading-source .evidence-highlight')`, 'manual navigation did not clear highlight')
  assert.equal(await evaluate(`document.querySelector('.reading-source .pdf-scroll').scrollTop`), 0)
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await jump()
  assert.ok(await evaluate(`document.documentElement.scrollWidth<=innerWidth`))
  assert.ok(await evaluate(`document.querySelector('.reading-source').getBoundingClientRect().top>=document.querySelector('.sidebar').getBoundingClientRect().bottom-2`))
  console.log('R02 GET HTTP 200: desktop and narrow highlight page 2; footer works after scroll and manual return starts at top')

  operation = 'R05 direct workbench link'
  await call('Page.navigate', { url: frontend + '/?workbench-smoke=1#workbench/' + fixtures.old.paper_id })
  await wait("document.querySelector('.reading-header h2')?.textContent==='Smoke Old Paper'", 'direct link failed')
  assert.ok(await evaluate("document.querySelector('section[aria-label=文献库]').hidden"))

  operation = 'A01 automatic PDF attachment, questions, follow-up and citations'
  await wait("document.querySelector('.assistant-file')?.textContent.includes('已读取文献：Smoke Old Paper')", 'missing automatic attachment')
  const questions = () => requests.filter(r => r.url.endsWith('/assistant/questions'))
  assert.equal(questions().length, 0, 'opening the PDF issued a question')
  async function ask() {
    await wait("document.querySelector('.reading-assistant textarea')", 'question input missing')
    await evaluate("document.querySelector('.assistant-examples button')?.click()")
    await click('发送', '.reading-assistant')
  }
  await ask()
  await wait("document.querySelector('.assistant-answer')?.textContent==='第二页给出了证据。'", 'answer missing')
  await evaluate("document.querySelector('.assistant-source').click()")
  await wait(`document.querySelector('.reading-source .evidence-highlight')?.dataset.evidenceId===${JSON.stringify(second.id)}`, 'answer cited wrong evidence')
  await evaluate(`(()=>{const e=document.querySelector('.reading-assistant textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'在哪一页？');
    e.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await click('发送', '.reading-assistant')
  await wait("document.querySelector('.assistant-log').textContent.includes('追问仍指向第二页。')", 'follow-up lost its history')
  assert.equal(JSON.parse(questions()[1].postData).history.length, 1)
  await click('清空对话', '.reading-assistant')
  await wait("!document.querySelector('.assistant-answer')", 'clear chat failed')
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'))
  await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false })
  await choose('Smoke AI Paper', fixtures.ai.id)
  await ask()
  await wait("document.querySelector('.assistant-log').textContent.includes('正在查阅原文')", 'missing in-flight state')
  await selectDocument(fixtures.alternate.id)
  await wait("document.querySelector('.assistant-file')?.textContent.includes('已读取文献：Smoke AI Paper')", 'alternate file not attached')
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.ok(await evaluate("!document.querySelector('.assistant-question, .assistant-answer')"), 'old conversation leaked into alternate attachment')
  assert.ok(await evaluate("document.querySelector('.reading-assistant').getBoundingClientRect().left > document.querySelector('.reading-source').getBoundingClientRect().left"))
  console.log('A01 automatic attachment, multi-turn answers, PDF citation jump and switch isolation passed')

  operation = 'D01 delete from removed entries only, cancellation and confirmation'
  await evaluate("location.hash='compare'")
  for (const paperId of [fixtures.ai.paper_id, fixtures.replay.paper_id]) {
    const selector = JSON.stringify('[aria-label="选择比较 ' + paperId + '"]')
    await wait(`document.querySelector(${selector})`, 'comparison paper missing')
    await evaluate(`document.querySelector(${selector}).click()`)
  }
  await wait("document.querySelectorAll('.study-editor').length===2", 'comparison selection missing')
  await returnToLibrary()
  await wait("document.querySelectorAll('.library-paper-list li').length===5", 'library refresh missing')
  assert.equal(await evaluate("document.querySelectorAll('.delete-paper').length"), 0)
  await evaluate(`[...document.querySelectorAll('.library-paper-list li')].find(li=>li.textContent.includes('Smoke AI Paper')).querySelector('.paper-action').click()`)
  await wait("document.querySelectorAll('.library-paper-list li').length===4", 'soft remove failed')
  await evaluate("document.querySelector('.removed-control input').click()")
  await wait("document.querySelector('.delete-paper')", 'permanent delete not offered')
  await click('永久删除', '.library-paper-list')
  await wait("document.querySelector('.delete-dialog[open]')?.textContent.includes('2 个 PDF')", 'missing scope')
  await click('取消', '.delete-dialog')
  assert.equal((await http(backend, '/api/papers?removed=true')).length, 1)
  await click('永久删除', '.library-paper-list')
  await wait("document.querySelector('.confirm-delete:not(:disabled)')", 'confirmation disabled')
  await click('确认永久删除', '.delete-dialog')
  await wait("document.querySelector('.empty-library')?.textContent.includes('移除区')", 'removed entry still listed')
  await http(backend, '/api/documents/' + fixtures.ai.id, 404)
  await http(backend, '/api/documents/' + fixtures.alternate.id, 404)
  assert.equal((await http(backend, '/api/papers')).length, 4)
  await wait("document.querySelectorAll('.study-editor').length===1 && document.querySelector('.study-editor h3').textContent==='Smoke Replay'", 'stale or unrelated comparison selection')
  assert.ok(await evaluate("!document.querySelector('.reading-assistant')"), 'deleted attachment is still in the assistant')
  console.log('D01 scoped deletion and cancellation, both attachment versions gone, other papers retained')

  operation = 'R01 dashboard, graph, library assistant and deep link'
  await evaluate("location.hash='dashboard'")
  await wait("document.querySelectorAll('.calendar a').length===182", 'calendar missing')
  await evaluate("document.querySelector('.calendar a:last-child').click()")
  await wait("location.hash.startsWith('#library?read_on=') && document.querySelectorAll('.library-paper-list li').length>0", 'day filter failed')
  await wait("document.querySelector('.applied-filters button')", 'missing date chip')
  await evaluate("document.querySelector('.applied-filters button').click()")
  await wait("location.hash==='#library' && !document.querySelector('.applied-filters')", 'stale filter link')
  await evaluate("location.hash='graph/" + fixtures.old.paper_id + "'")
  await wait("document.querySelector('.map-node.center')?.textContent.includes('Smoke Old Paper')", 'graph focus missing')
  await evaluate("document.querySelector('.graph-actions a:last-child').click()")
  await wait("document.querySelector('.scope-options input:checked') && document.querySelector('.global-layout textarea')", 'scope missing')
  async function queryLibrary(question, action) {
    await evaluate(`(()=>{const e=document.querySelector('.global-layout textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(question)});
      e.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await click(action, '.global-layout')
  }
  await queryLibrary('proof', '仅检索原文')
  await wait("document.querySelector('.global-source')?.textContent.includes('Second page proof')", 'local search failed')
  await queryLibrary('Locate proof', '发送')
  await wait("document.querySelectorAll('.global-source').length===2", 'answer missing')
  const payload = JSON.parse(requests.filter(r => r.url.endsWith('/api/research/questions')).at(-1).postData)
  assert.deepEqual(payload.history, [])
  assert.deepEqual(payload.paper_ids, [fixtures.old.paper_id])
  await evaluate("document.querySelectorAll('.global-source')[1].click()")
  await wait(`document.querySelector('.reading-source .evidence-highlight')?.dataset.evidenceId===${JSON.stringify(second.id)}`, 'wrong attachment or evidence')
  await evaluate('history.back()')
  await wait("location.hash.startsWith('#assistant/') && document.querySelectorAll('.global-source').length===2", 'conversation lost')
  console.log('R01 dashboard, graph, private search, scoped question, citation and return passed')

  operation = 'I01 Idea version links'
  await evaluate("location.hash='ideas'")
  await wait("document.querySelectorAll('.idea-fields textarea').length===5", 'idea form missing')
  async function fillIdea(selector, value) {
    await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(value)});
      e.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  }
  for (const key of ['question','hypothesis','derivation','difference','innovation']) {
    await fillIdea('#idea-' + key, 'test ' + key)
  }
  await click('保存 Idea', '.idea-editor')
  await wait("location.hash.startsWith('#ideas/') && document.querySelector('[aria-label=Idea版本]')", 'first save link missing')
  const initialLink = await evaluate('location.hash')
  await fillIdea('#idea-innovation', 'revised innovation')
  await click('保存新版本', '.idea-editor')
  await wait(`location.hash!==${JSON.stringify(initialLink)} && location.hash==='#ideas/'+document.querySelector('[aria-label=Idea版本]').value`, 'version link not updated')
  await call('Page.reload', {ignoreCache:true})
  await wait("document.querySelector('#idea-innovation')?.value==='revised innovation'", 'reload opened previous idea version')
  console.log('I01 create, revise and reload the latest Idea passed')
} catch (error) {
  console.error(operation + ': ' + error.message)
  process.exitCode = 1
} finally {
  socket?.close()
}
