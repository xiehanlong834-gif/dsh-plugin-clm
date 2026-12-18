import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Projections from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import LlmRuntime, { LlmAdapter, createMessage, createUserMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import Basic from '@deepseek-ai/dsh-compaction-basic'
import Clm from './index.js'

// DSH 0.3 moved the session implementation to a separate package.
const sessionAPI = await import('@deepseek-ai/dsh-session')
const { default: SessionStore, Session } = sessionAPI.Session
  ? sessionAPI : await import('@deepseek-ai/dsh-session-store')
const dataAPI = sessionAPI.Session ? undefined : await import('@deepseek-ai/dsh-session-data')

// Exercise the host's own event validation, replay and store lifecycle, in memory.
function openSession(ctx, events) {
  if (!dataAPI) return events ? Session.create('restored', events) : ctx.sessions.create()
  const id = events ? 'restored' : 'active'
  const log = sessionAPI.checkSessionLog(id, sessionAPI.buildSessionHeader(id), events, 0, 'snapshot')
  const data = new dataAPI.ArraySessionData(log, ctx.sessionData)
  const session = ctx.sessions.prepare(data, { mode: events ? 'restore' : 'create' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}

const route = { provider: 'main', model: 'demo' }
const text = value => [{ type: 'text', text: value }]
const user = value => createUserMessage({ content: text(value), source: { kind: 'user' } })
const append = { surfaceOp: 'append' }

function writeTurn(session, turn, length = 340, tool = false) {
  session.append('user/message', user('Q' + turn + ' ' + 'plan '.repeat(length / 5)), append)
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) session.append('request/header', { header: { config: route }, reason: 'initial' })
  const content = text('A' + turn + ' ' + 'note '.repeat(length / 5))
  const id = 'call-' + turn
  if (tool) content.push({ type: 'tool-call', id, name: 'read', arguments: '{}' })
  session.append('assistant/message', {
    turn, step: 1, stream: [],
    message: createMessage({ role: 'assistant', content, source: { kind: 'model', ...route } }),
  }, append)
  if (tool) {
    session.append('tool/call', { turn, step: 1, callId: id, name: 'read', arguments: '{}' })
    session.append('tool/result', { turn, step: 1, message: createToolResultMessage({
      callId: id, content: text('tool result ' + turn), isError: false,
    }) }, append)
  }
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: turn + 1 })
}

async function fixture({ Engine = Clm, config = {}, latency = 0, respond = async () => 'Summary of old turns.', tool = false } = {}) {
  const ctx = new Context()
  if (dataAPI) new dataAPI.SessionDataService(ctx)
  new SessionStore(ctx)
  new Projections(ctx)
  new LlmRuntime(ctx)
  new TokenMeter(ctx)
  const calls = []
  class Local extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 1024 } }
    }
    async *stream(options) {
      calls.push(options)
      await delay(latency, undefined, { signal: options.signal })
      yield { type: 'text-delta', index: 0, text: await respond(options) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['main', 'background'], new Local())
  new Engine(ctx, {
    thresholdRatio: 0.8, retainTokens: 150, headroomTokens: 128, maxTokens: 128,
    summarizationProvider: 'background', summarizationModel: 'compress',
    ...(Engine === Clm ? { prepareRatio: 0.5 } : {}), ...config,
  })
  // In 0.3 the store registers its request-header projection via Cordis injection.
  if (dataAPI) await setImmediate()
  const session = openSession(ctx)
  const agent = { session, options: route }
  session.append('turn/start', { turn: 1 })
  for (let t = 1; t <= 3; t++) writeTurn(session, t, 340, tool && t === 3)
  assert.deepEqual(session.requestHeader().config, route)
  const signal = new AbortController().signal
  const gate = async () => ctx.waterfall('agent/pre-step', {
    agent, signal, modelSelection: route,
  }, async () => 'foreground')
  return { ctx, agent, session, calls, gate, signal,
    pressure: () => ctx.compaction.compactIfNeeded(agent, 'pressure', signal),
    count: () => ctx.tokenMeter.measure(session).totalTokens,
    summaries: () => session.snapshotEvents().filter(x => x.type === 'compaction/summary') }
}

test('stages without locking, then commits the exact old span through the DSH writer', async () => {
  const f = await fixture({ latency: 80 })
  assert.ok(f.count() >= 410 && f.count() < 819, String(f.count()))
  const before = [...f.session.surface.nodes]
  assert.equal(await f.gate(), 'foreground')
  const job = f.ctx.compaction.jobs.get(f.session)
  assert.ok(job && !job.result)
  writeTurn(f.session, 4, 40)
  assert.equal(await f.gate(), 'foreground')
  assert.equal(f.session.snapshotEvents().some(e => e.type === 'compaction/start'), false)
  await job.done
  assert.ok(job.result)
  const delta = f.session.surface.nodes.slice(before.length)
  const result = await f.pressure()
  assert.deepEqual(result.shadowedSeqs, job.prefix)
  assert.deepEqual(f.session.surface.nodes.slice(1), [...before.slice(job.prefix.length), ...delta])
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].provider, 'background')
  assert.equal(f.calls[0].purpose, 'compaction')
  assert.equal(f.summaries().length, 1)
  const restored = openSession(f.ctx, f.session.snapshotEvents())
  assert.deepEqual(restored.surface.nodes, f.session.surface.nodes)
})

test('retained tail never splits a tool-call/result pair', async () => {
  const f = await fixture({ tool: true, config: { retainTokens: 1 } })
  await f.pressure()
  await f.ctx.compaction.jobs.get(f.session).done
  const original = f.session.surface.nodes.slice(-2)
  assert.deepEqual(original.map(i => f.session.eventAt(i).type), ['assistant/message', 'tool/result'])
  await f.pressure()
  assert.deepEqual(f.session.surface.nodes.slice(-2), original)
  assert.equal(f.summaries().length, 1)
})

test('discards a rewritten prefix even when an old summary is already ready', async () => {
  const f = await fixture()
  await f.pressure()
  const job = f.ctx.compaction.jobs.get(f.session)
  await job.done
  f.session.append('user/message', user('correction'), {
    surfaceOp: { op: 'replace', startSeq: job.start, endSeq: job.end }, sourceEventSeqs: job.prefix,
  })
  await f.pressure()
  assert.equal(f.summaries().length, 0)
  assert.equal(f.session.eventAt(f.session.surface.nodes[0]).data.content[0].text, 'correction')
})

test('session disposal cancels speculative work', async () => {
  const f = await fixture({ latency: 200 })
  await f.pressure()
  const job = f.ctx.compaction.jobs.get(f.session)
  f.ctx.emit('session/disposed', f.session)
  await job.done
  assert.ok(job.controller.signal.aborted)
  assert.equal(f.ctx.compaction.jobs.has(f.session), false)
  assert.equal(f.summaries().length, 0)
})

test('failed background call preserves live history; normal gate retries at hard pressure', async () => {
  let attempts = 0
  const f = await fixture({ respond: async () => {
    if (++attempts === 1) throw new Error('controlled failure')
    return 'recovery'
  } })
  const before = [...f.session.surface.nodes]
  await f.pressure()
  await f.ctx.compaction.jobs.get(f.session).done
  assert.deepEqual(f.session.surface.nodes, before)
  assert.equal(f.summaries().length, 0)
  writeTurn(f.session, 4, 700)
  assert.ok(f.count() >= 819)
  await f.pressure()
  assert.equal(f.calls.length, 2)
  assert.equal(f.summaries()[0].data.summary[0].text, 'recovery')
})

test('late at hard pressure waits for the existing job and avoids duplicate calls', async () => {
  const f = await fixture({ latency: 40 })
  await f.pressure()
  writeTurn(f.session, 4, 700)
  assert.ok(f.count() >= 819)
  assert.ok(!f.ctx.compaction.jobs.get(f.session).result)
  const result = await f.pressure()
  assert.ok(result)
  assert.equal(f.calls.length, 1)
  assert.ok(f.count() < 819)
})

test('DSH rejects a growing summary and closes the failed transaction', async () => {
  const f = await fixture({ respond: async () => 'oversize '.repeat(700) })
  const before = [...f.session.surface.nodes]
  await f.pressure()
  await f.ctx.compaction.jobs.get(f.session).done
  await assert.rejects(f.pressure(), /not smaller/)
  assert.deepEqual(f.session.surface.nodes, before)
  assert.equal(f.summaries().length, 0)
  const end = f.session.snapshotEvents().at(-1)
  assert.equal(end.type, 'compaction/end')
  assert.match(JSON.stringify(end.data.error), /not smaller/)
})

test('native DSH pressure gate vs CLM with the same controlled local delay', async () => {
  const rows = []
  for (const Engine of [Basic, Clm]) {
    const f = await fixture({ Engine, latency: 100, config: { thresholdRatio: 0.57 } })
    const start = performance.now()
    await f.gate()
    const first = performance.now()
    const job = f.ctx.compaction.jobs?.get(f.session)
    if (Engine === Clm) assert.ok(job && !job.result)
    writeTurn(f.session, 4, 35)
    await delay(150) // synthetic foreground interval, identical for both policies
    const readyBeforeGate = !!job?.result
    const gateStart = performance.now()
    await f.gate()
    const gateEnd = performance.now()
    assert.equal(f.summaries().length, 1)
    assert.equal(f.calls.length, 1)
    assert.equal(readyBeforeGate, Engine === Clm)
    assert.deepEqual(f.summaries()[0].data.shadowedSeqs, [1, 4, 8, 10])
    rows.push({ engine: Engine.name, mockDelayMs: 100, foregroundMs: 150,
      firstGateMs: first - start, readyBeforeGate, secondGateMs: gateEnd - gateStart,
      summarizedNodes: f.summaries()[0].data.shadowedSeqs.length })
  }
  console.log(JSON.stringify(rows))
})

test('route changes invalidate pending summaries', async () => {
  const f = await fixture({ latency: 60 })
  await f.pressure()
  const job = f.ctx.compaction.jobs.get(f.session)
  f.session.append('request/header', { header: { config: { ...route, model: 'new' } }, reason: 'change' })
  await f.pressure()
  await job.done
  assert.equal(job.controller.signal.aborted, true)
  assert.equal(f.summaries().length, 0)
  f.ctx.compaction.discard(f.session)
})

test('auto disabled, below threshold and route-specific retention', async () => {
  const manual = await fixture({ config: { auto: false } })
  await manual.gate()
  assert.ok(!manual.ctx.compaction.jobs.has(manual.session))
  const below = await fixture({ config: { prepareRatio: 0.9 } })
  await below.gate()
  assert.ok(!below.ctx.compaction.jobs.has(below.session))
  const custom = await fixture({ config: { modelPolicies: [{ ...route, retainTokens: 260 }] } })
  await custom.gate()
  const job = custom.ctx.compaction.jobs.get(custom.session)
  await job.done
  assert.equal(job.prefix.length, 3)
  await assert.rejects(fixture({ config: { prepareRatio: 1 } }), /prepareRatio/)
})

test('manual compaction leaves pending speculative work unusable', async () => {
  const f = await fixture({ latency: 5 })
  await f.pressure()
  const job = f.ctx.compaction.jobs.get(f.session)
  await job.done
  // Emulate a separate, explicit DSH range transaction on this open turn.
  await f.ctx.compaction.compactRegion(job.start, job.end, f.agent, f.signal)
  assert.equal(f.summaries().length, 1)
  await f.pressure()
  assert.equal(f.summaries().length, 1)
  assert.equal(job.controller.signal.aborted, true)
})
