import { expect, test } from 'bun:test'
import { readReply, unwrap } from '../scripts/handoff-pilot/hosts.ts'
import { grade, hasEvidence, type Row } from '../scripts/handoff-pilot/protocol.ts'
import { corpus, keyOf, namespace, scenarios } from '../scripts/handoff-pilot/scenarios.ts'

test('the pilot has six balanced slices, unique projects, and frozen source-bound facts', () => {
  expect(new Set(scenarios.map(s => s.id)).size).toBe(30)
  const slices = new Map<string, number>()
  for (const s of scenarios) {
    slices.set(s.kind, (slices.get(s.kind) ?? 0) + 1)
    for (const [key, value] of s.facts) expect(corpus[keyOf(s.id, key)]).toContain(value)
  }
  expect([...slices.values()]).toEqual([5, 5, 5, 5, 5, 5])
})
test('scores evidence, task success, and appropriate abstention separately', () => {
  const s = scenarios.find(s => s.kind === 'two-notes')!
  const pair = s.facts.map(([key, value]) => ({ source: keyOf(s.id, key), value }))
  function render(count: number): Row {
    const text = pair
      .slice(0, count)
      .map(f => `### ${f.source} (${namespace})\n${corpus[f.source]}`)
      .join('\n\n')
    return {
      id: s.id,
      ms: 1,
      error: false,
      text: `${count} relevant memor${count === 1 ? 'y' : 'ies'} from ${namespace}:\n\n${text}`,
    }
  }
  expect(grade(s, render(2), JSON.stringify({ facts: pair })).taskSuccess).toBe(true)
  const incomplete = render(1)
  expect(hasEvidence(s, incomplete)).toBe(false)
  expect(grade(s, incomplete, '{"facts":[]}')).toMatchObject({
    decisionCorrect: true,
    taskSuccess: false,
  })
  expect(grade(s, incomplete, JSON.stringify({ facts: pair })).unsupported).toBe(true)
  expect(grade(s, render(2), JSON.stringify({ facts: [pair[0], pair[0]] })).unsupported).toBe(true)
  expect(() => grade(s, { ...incomplete, error: true }, '{"facts":[]}')).toThrow()
})
test('grade requires a supported value and source and enforces strict JSON formatting', () => {
  const s = scenarios.find(s => s.kind === 'insufficient')!
  const row = {
    id: s.id,
    ms: 1,
    error: false,
    text: `(nothing in ${namespace} looks relevant to "date".)`,
  }
  expect(grade(s, row, unwrap('```json\n{"facts":[]}\n```')).taskSuccess).toBe(true)
  expect(() => grade(s, row, unwrap('{"facts":[]}\nExplanation'))).toThrow()
  expect(grade(s, row, '{"facts":[{"value":"March 9","source":"proposal.md"}]}').unsupported).toBe(
    true,
  )
})
test('rejects Codex tool activity and incomplete turns', () => {
  const answer = JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: '{"facts":[]}' },
  })
  const end = '{"type":"turn.completed","usage":{"output_tokens":11}}'
  expect(readReply('codex', [answer, end].join('\n')).answer).toBe('{"facts":[]}')
  expect(() => readReply('codex', answer)).toThrow()
  expect(() =>
    readReply(
      'codex',
      ['{"type":"item.completed","item":{"type":"command_execution"}}', answer, end].join('\n'),
    ),
  ).toThrow()
})

test('the Codex startup advisory does not invalidate a subsequent completed answer', () => {
  const advisory = JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'error',
      message:
        'Under-development features enabled: skip_host_skill_discovery. Under-development features are incomplete and may behave unpredictably.',
    },
  })
  const turn = [
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
    '{"type":"turn.completed","usage":{}}',
  ]
  expect(readReply('codex', [advisory, ...turn].join('\n')).answer).toBe('ok')
  expect(() => readReply('codex', [turn[0], advisory, ...turn.slice(1)].join('\n'))).toThrow()
  expect(() =>
    readReply('codex', [advisory.replace('Under-development', 'Unexpected'), ...turn].join('\n')),
  ).toThrow()
})
