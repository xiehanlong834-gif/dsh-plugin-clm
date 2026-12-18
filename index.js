import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'

// Mirror DSH's automatic budgets. DSH retains the authoritative
// pressure gate, overflow recovery, manual /compact, and durable writer.
function budgets(config, info, route) {
  const window = info.context?.contextWindow
  const budget = window - (route.maxTokens ?? info.defaultMaxTokens ?? 0)
  const match = config.modelPolicies.find(p => p.provider === route.provider && p.model === route.model)
  const hard = Math.floor(Math.min(window * (match?.thresholdRatio ?? config.thresholdRatio),
    budget - (match?.headroomTokens ?? config.headroomTokens)))
  const policy = match?.retainTokens != null || match?.retainRatio != null ? match : config
  const keep = policy.retainTokens ?? Math.floor(budget * policy.retainRatio)
  if (Number.isSafeInteger(hard) && hard > keep) return { hard, keep }
}

// Stage only an immutable, balanced old span. Appends never move its boundary.
function snapshot(session, measurement, header, keep) {
  const nodes = session.surface.nodes
  if (!nodes.length || nodes.length !== measurement.nodes.length ||
      measurement.nodes.some((n, i) => n.seq !== nodes[i])) return
  const first = session.eventAt(nodes[0]).type === 'system/message' ? 1 : 0
  let cut = nodes.length, retained = 0
  do { retained += measurement.nodes[--cut].tokens }
  while (cut > first && retained < keep)
  while (cut > first && !toolPairingBalancedBefore(session, nodes[cut])) cut--
  if (cut <= first || !toolPairingBalancedAfter(session, nodes[cut - 1])) return
  const prefix = nodes.slice(0, cut)
  const input = {
    messages: prefix.map(seq => session.deriveEventMessage(session.eventAt(seq))).filter(m => m !== null),
    ...(header.tools === undefined ? {} : { tools: header.tools }),
  }
  return {
    input, header, prefix, generation: session.surface.replaceGeneration,
    start: nodes[first], end: prefix.at(-1),
  }
}

function current(job, session) {
  return job.generation === session.surface.replaceGeneration &&
    job.prefix.every((seq, i) => session.surface.nodes[i] === seq) &&
    isDeepStrictEqual(job.header, session.requestHeader())
}

export default class ClmCompactionEngine extends BasicCompactionEngine {
  static Config = z.object({
    ...BasicCompactionEngine.Config.dict,
    prepareRatio: z.number(),
  })

  jobs = new WeakMap()
  publishing = new WeakMap()
  shutdown = new AbortController()

  constructor(ctx, { prepareRatio = 0.85, ...base } = {}) {
    if (!(typeof prepareRatio === 'number' && prepareRatio > 0 && prepareRatio < 1))
      throw new RangeError('prepareRatio must be between 0 and 1 (exclusive)')
    super(ctx, base)
    this.prepareRatio = prepareRatio
    ctx.on('session/disposed', session => this.discard(session))
    ctx.on('dispose', () => this.shutdown.abort())
  }

  discard(session) {
    const job = this.jobs.get(session)
    this.jobs.delete(session)
    job?.controller.abort()
  }

  stage(agent, job) {
    const { session } = agent
    job.controller = new AbortController()
    const signal = AbortSignal.any([job.controller.signal, this.shutdown.signal, AbortSignal.timeout(120_000)])
    this.jobs.set(session, job)
    // This auxiliary call holds no session lock and owns no live turn.
    job.done = super.summarize(job.input, agent, signal).then(result => {
      signal.throwIfAborted()
      job.result = result
    }).catch(() => {
      if (this.jobs.get(session) === job) {
        this.jobs.delete(session)
        this.ctx.logger.warn('CLM background preparation failed; preserving live history')
      }
    })
  }

  // The durable transaction re-derives its own input. Reject even subtle
  // projection changes, leaving the existing history untouched.
  async summarize(input, agent, signal) {
    const job = this.publishing.get(agent.session)
    if (!job) return super.summarize(input, agent, signal)
    signal?.throwIfAborted()
    if (!current(job, agent.session) || !isDeepStrictEqual(input, job.input))
      throw new Error('CLM staged prefix no longer matches the session')
    return job.result
  }

  async compactIfNeeded(agent, trigger, signal) {
    const { session } = agent
    const header = session.requestHeader()
    if (trigger !== 'pressure' || !header?.config.provider || !header.config.model) {
      this.discard(session)
      return super.compactIfNeeded(agent, trigger, signal)
    }
    signal.throwIfAborted()
    const route = header.config
    const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal)
    signal.throwIfAborted()
    const policy = budgets(this.config, info, route)
    if (!policy) {
      this.discard(session)
      return super.compactIfNeeded(agent, trigger, signal)
    }
    const measurement = this.ctx.tokenMeter.measure(session, header)
    const pressure = measurement.totalTokens >= policy.hard
    const job = this.jobs.get(session)
    if (job && !current(job, session)) this.discard(session)
    else if (job) {
      if (!job.result && !pressure) return null
      if (!job.result) {
        const cancel = () => this.discard(session)
        signal.addEventListener('abort', cancel, { once: true })
        try { await job.done } finally { signal.removeEventListener('abort', cancel) }
        signal.throwIfAborted()
      }
      if (job.result && this.jobs.get(session) === job && current(job, session)) {
        this.jobs.delete(session)
        this.publishing.set(session, job)
        let result
        try {
          result = await super.compactRegion(job.start, job.end, agent, signal)
        } finally {
          this.publishing.delete(session)
        }
        // A large tool result may have exhausted the saved space already.
        if (this.ctx.tokenMeter.measure(session).totalTokens >= policy.hard)
          return (await super.compactIfNeeded(agent, trigger, signal)) ?? result
        return result
      }
      this.discard(session)
    }
    if (pressure) return super.compactIfNeeded(agent, trigger, signal)
    if (measurement.totalTokens >= Math.ceil(policy.hard * this.prepareRatio)) {
      const next = snapshot(session, measurement, header, policy.keep)
      if (next) this.stage(agent, next)
    }
    return null
  }
}
