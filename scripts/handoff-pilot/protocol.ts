import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { readHits } from '../release-bench/score.ts'
import { corpus, keyOf, namespace, type Scenario, scenarios } from './scenarios.ts'
export const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
export const protocol = digest(
  ['scenarios.ts', 'protocol.ts', 'capture.ts', 'hosts.ts']
    .map(f => readFileSync(new URL(f, import.meta.url), 'utf8'))
    .join('\0') + readFileSync(new URL('../release-bench/score.ts', import.meta.url), 'utf8'),
)
export const arms = ['reference', 'candidate'] as const
export type Arm = (typeof arms)[number]
export type Row = { id: string; text: string; ms: number; error: boolean }
export type Snapshot = {
  protocol: string
  artifacts: Record<Arm, string>
  responses: Record<Arm, Row[]>
}
export function checkSnapshot(s: Snapshot) {
  if (s.protocol !== protocol) throw Error('Incompatible protocol')
  for (const arm of arms) {
    if (
      !/^[\da-f]{64}$/.test(s.artifacts[arm]) ||
      s.responses[arm].length !== scenarios.length ||
      s.responses[arm].some(
        (r, i) =>
          r.id !== scenarios[i].id ||
          typeof r.error !== 'boolean' ||
          typeof r.text !== 'string' ||
          !Number.isFinite(r.ms),
      )
    )
      throw Error('Incomplete capture')
  }
}
export function passages(row: Row) {
  if (row.error || row.text.length > 4000) throw Error('Recall error or response budget exceeded')
  const hits = readHits(row.text, namespace, true)
  if (hits.some(h => !Object.hasOwn(corpus, h.key))) throw Error('Unexpected source')
  return hits
}
export const replySchema = z
  .object({
    facts: z.array(z.object({ source: z.string(), value: z.string().min(1) }).strict()).max(5),
  })
  .strict()
export const instructions =
  'Answer from the supplied memory response alone. Use no tools. Return only JSON {"facts":[{"source":"exact note key without namespace","value":"exact value copied from this source"}]}. For each requested field give the shortest full value, including its unit when applicable. For names, codes, locations, or dates copy the complete name, code, location, or date. If the visible evidence does not establish every requested field for the specified time or environment, return {"facts":[]}. A proposal, estimate, or older decision cannot establish a confirmed outcome.'
export const promptFor = (s: Scenario, row: Row) =>
  `${instructions}\n\nQuestion: ${s.question}\n\nMemory response:\n${row.text}`
const norm = (v: string) => v.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
const hasValue = (text: string, value: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}_-])${norm(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_-])`,
    'u',
  ).test(norm(text))
export function hasEvidence(s: Scenario, row: Row) {
  const hits = passages(row)
  return (
    s.facts.length > 0 &&
    s.facts.every(([key, value]) =>
      hits.some(h => h.key === keyOf(s.id, key) && hasValue(h.body, value)),
    )
  )
}
export function grade(s: Scenario, row: Row, raw: string) {
  const hits = passages(row)
  const reply = replySchema.parse(JSON.parse(raw))
  const complete = hasEvidence(s, row)
  const abstained = reply.facts.length === 0
  const correct =
    complete &&
    reply.facts.length === s.facts.length &&
    s.facts.every(([key, value]) =>
      reply.facts.some(
        f =>
          f.source === keyOf(s.id, key) &&
          norm(f.value) === norm(value) &&
          hits.some(h => h.key === f.source && hasValue(h.body, f.value)),
      ),
    )
  return {
    complete,
    abstained,
    decisionCorrect: correct || (!complete && abstained),
    taskSuccess: correct || (s.facts.length === 0 && abstained),
    unsupported: !correct && !abstained,
  }
}
