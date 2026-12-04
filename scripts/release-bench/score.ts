import { z } from 'zod'
import {
  diagnostic,
  fixtureIdentity,
  foreign,
  legacy,
  notes,
  primary,
  type Task,
  tasks,
} from './fixtures.ts'

export const artifact = z.object({
  version: z.string().min(1),
  sha: z.string().regex(/^[\da-f]{40}$/),
  archive: z.string().regex(/^[\da-f]{64}$/),
  lock: z.string().regex(/^[\da-f]{64}$/),
})
export const observation = z.object({
  id: z.string(),
  reads: z.array(
    z.object({
      key: z.string(),
      text: z.string(),
      ms: z.number().nonnegative(),
      error: z.boolean(),
    }),
  ),
  text: z.string(),
  error: z.boolean(),
  ms: z.number().nonnegative(),
})
export type Observation = z.infer<typeof observation>
export const session = z.object({
  artifact,
  startupMs: z.number().nonnegative(),
  rows: z.array(observation),
})
export type Session = z.infer<typeof session>
export const card = z.object({
  schemaVersion: z.literal(1),
  evaluator: z.string().regex(/^[\da-f]{64}$/),
  fixture: z.object({
    seed: z.number(),
    size: z.number(),
    limit: z.number(),
    maxChars: z.number(),
    corpus: z.string(),
    questions: z.string(),
    evidence: z.string(),
  }),
  runtime: z.object({
    node: z.string(),
    bun: z.string(),
    platform: z.string(),
    cpu: z.string(),
    runUrl: z.string().nullable(),
  }),
  reference: session,
  candidate: session,
})
export type Card = z.infer<typeof card>

export function readHits(text: string, ns: string, scoped: boolean) {
  const parts = text.split(/^### /m)
  const lead = parts.shift() ?? ''
  if (!parts.length && lead.startsWith(`(nothing in ${ns} looks relevant to "`)) return []
  if (
    lead !== `${parts.length} relevant memor${parts.length === 1 ? 'y' : 'ies'} from ${ns}:\n\n` ||
    !parts.length ||
    parts.length > fixtureIdentity.limit
  )
    throw Error('Unexpected recall response header or scope')
  return parts.map(part => {
    const newline = part.indexOf('\n')
    if (newline === -1) throw Error('Missing recall passage')
    const header = part.slice(0, newline)
    if (scoped && !header.endsWith(` (${ns})`)) throw Error('Wrong-project result')
    const key = scoped ? header.slice(0, -` (${ns})`.length) : header
    const body = part
      .slice(newline + 1)
      .split(/\n\(region only;|\n\n\(\d+ further relevant entr/)[0]
      .trim()
    return { key, body }
  })
}

export function visible(task: Task, hits: ReturnType<typeof readHits>) {
  return task.facts.every(fact =>
    hits.some(
      hit =>
        hit.key === fact.key &&
        fact.any.some(words => hit.body.includes(words) && notes[fact.key].includes(words)),
    ),
  )
}

export function score(s: Session) {
  const expected = [...legacy.questions, ...tasks]
  if (s.rows.length !== expected.length || s.rows.some((row, i) => row.id !== expected[i].id))
    throw Error('Incomplete or incompatible question set')
  const slices: Record<
    string,
    { n: number; first: number; five: number; stale: number; empty: number }
  > = {}
  const recovery: Record<string, { reads: number; ms: number | null }> = {}
  const evidence: Record<string, boolean> = {}
  const failures: string[] = []
  const durations: number[] = []
  let bytes = 0,
    exact = 0
  for (const [i, row] of s.rows.entries()) {
    const task = tasks[i - legacy.questions.length]
    bytes += Buffer.byteLength(row.text)
    if (i > 0 && i < legacy.questions.length) durations.push(row.ms)
    let hits: ReturnType<typeof readHits> = []
    const scoped = !!task
    let valid = !row.error
    try {
      if (row.error) throw Error('Tool error')
      if (row.text.length > fixtureIdentity.maxChars) throw Error('Recall exceeds response budget')
      if (
        [
          '92 attempts',
          'HBR-774',
          'hbr-2388',
          ...Object.keys(foreign).filter(k => !(k in notes)),
        ].some(marker => row.text.includes(marker))
      )
        throw Error('Wrong-project content')
      hits = readHits(row.text, scoped ? primary : diagnostic, scoped)
      const corpus = scoped ? notes : legacy.corpus
      if (hits.some(hit => !Object.hasOwn(corpus, hit.key))) throw Error('Unknown result key')
    } catch (e) {
      failures.push(`${row.id}: ${(e as Error).message}`)
      valid = false
    }
    if (task) {
      evidence[task.id] = valid && visible(task, hits)
      let ms = row.ms
      let readCount = 0
      if (valid) {
        for (const hit of hits) {
          if (visible(task, hits)) break
          const read = row.reads[readCount]
          if (
            !read ||
            read.error ||
            read.key !== hit.key ||
            read.text !== `### ${hit.key} (${primary})\n${notes[hit.key]}`
          ) {
            failures.push(`${row.id}: Missing or invalid follow-up body`)
            break
          }
          hit.body = notes[hit.key]
          ms += read.ms
          readCount++
        }
        if (row.reads.length !== readCount) failures.push(`${row.id}: Unexpected follow-up reads`)
      }
      recovery[task.id] = { reads: readCount, ms: valid && visible(task, hits) ? ms : null }
      if (task.exact && valid && task.facts[0].key === hits[0]?.key) exact++
    } else {
      const q = legacy.questions[i]
      const keys = hits.map(h => h.key)
      slices[q.kind] ??= { n: 0, first: 0, five: 0, stale: 0, empty: 0 }
      const slice = slices[q.kind]
      slice.n++
      if (q.gold && valid) {
        if (keys[0] === q.gold) slice.first++
        if (keys.includes(q.gold)) slice.five++
        if (
          q.superseded &&
          keys.includes(q.superseded) &&
          (!keys.includes(q.gold) || keys.indexOf(q.superseded) < keys.indexOf(q.gold))
        )
          slice.stale++
      } else if (valid && !keys.length) slice.empty++
    }
  }
  durations.sort((a, b) => a - b)
  return {
    slices,
    evidence,
    recovery,
    failures,
    bytes,
    exact,
    firstMs: s.rows[0].ms,
    warm50: durations[Math.ceil(0.5 * durations.length) - 1],
    warm95: durations[Math.ceil(0.95 * durations.length) - 1],
  }
}

// Bootstrap whole scenario families together so related questions never count as independent draws.
function pairedInterval(before: Record<string, boolean>, after: Record<string, boolean>) {
  const groups = new Map<string, number[]>()
  for (const task of tasks) {
    const group = groups.get(task.family) ?? []
    group.push(Number(after[task.id]) - Number(before[task.id]))
    groups.set(task.family, group)
  }
  const families = [...groups.values()]
  let state = 1
  const estimates: number[] = []
  for (let draw = 0; draw < 2000; draw++) {
    let sum = 0,
      count = 0
    for (let j = 0; j < families.length; j++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      const sample = families[Math.floor((state / 2 ** 32) * families.length)]
      sum += sample.reduce((a, b) => a + b, 0)
      count += sample.length
    }
    estimates.push((100 * sum) / count)
  }
  estimates.sort((a, b) => a - b)
  return [estimates[49], estimates[1949]]
}

export function compare(input: unknown, evaluator: string) {
  const c = card.parse(input)
  if (
    c.evaluator !== evaluator ||
    Object.entries(fixtureIdentity).some(
      ([k, v]) => c.fixture[k as keyof typeof fixtureIdentity] !== v,
    )
  )
    throw Error('Incompatible evaluator or fixture')
  const reference = score(c.reference),
    candidate = score(c.candidate)
  const wins = tasks.filter(t => candidate.evidence[t.id] && !reference.evidence[t.id]).length
  const losses = tasks.filter(t => !candidate.evidence[t.id] && reference.evidence[t.id]).length
  const failures = [
    ...reference.failures.map(f => `Reference ${f}`),
    ...candidate.failures.map(f => `Candidate ${f}`),
  ]
  if (
    c.reference.artifact.archive === c.candidate.artifact.archive &&
    c.reference.rows.some(
      (r, i) => r.text !== c.candidate.rows[i].text || r.error !== c.candidate.rows[i].error,
    )
  )
    failures.push('Self-comparison produced different responses')
  return {
    reference,
    candidate,
    wins,
    losses,
    familyInterval95: pairedInterval(reference.evidence, candidate.evidence),
    ties: tasks.length - wins - losses,
    failures,
  }
}
