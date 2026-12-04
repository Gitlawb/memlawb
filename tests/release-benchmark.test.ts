import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  diagnostic,
  fixtureIdentity,
  legacy,
  primary,
  sha256,
  tasks,
} from '../scripts/release-bench/fixtures.ts'
import { references } from '../scripts/release-bench/release.ts'
import { evaluator, summary, validate } from '../scripts/release-bench/run.ts'
import { type Card, compare, type Session, score } from '../scripts/release-bench/score.ts'

function sample(): Session {
  const miss = (scope: string) =>
    `(nothing in ${scope} looks relevant to "query". 2 entries searched, 2 below the relevance floor and withheld. Call memory_list.)`
  const row = (id: string, text: string) => ({ id, text, ms: 1, error: false, reads: [] })
  return {
    artifact: {
      sha: 'a'.repeat(40),
      archive: sha256('archive'),
      lock: sha256('lock'),
      version: '0.3.0',
    },
    startupMs: 1,
    rows: [
      ...legacy.questions.map(q => row(q.id, miss(diagnostic))),
      ...tasks.map(t => row(t.id, miss(primary))),
    ],
  }
}
const reply = (content: string, scope = primary) =>
  `1 relevant memory from ${primary}:\n\n### incident.md (${scope})\n${content}`
function crane(s: Session) {
  return s.rows[legacy.questions.length]
}

test('keeps incomplete passages and tool errors in the denominator and requires the applicable source', () => {
  const s = sample()
  const row = crane(s)
  row.text = reply('queue rollover. deployed revision cr-1847')
  expect(score(s).evidence[row.id]).toBe(true)
  row.text = reply('queue rollover.')
  expect(score(s).evidence[row.id]).toBe(false)
  row.text = reply('queue rollover. deployed revision cr-1847').replace(
    '### incident.md',
    '### proposal.md',
  )
  expect(score(s).evidence[row.id]).toBe(false)
  row.error = true
  expect(score(s).failures).toContain(`${row.id}: Tool error`)
  expect(Object.keys(score(s).evidence)).toHaveLength(tasks.length)
})
test('rejects foreign result headers and foreign bodies mislabeled as a local key', () => {
  const s = sample(),
    row = crane(s)
  for (const text of [
    reply('queue rollover. deployed revision cr-1847', 'user:bench-harbor'),
    reply('The limit is 92 attempts.'),
  ]) {
    row.text = text
    expect(score(s).failures).toHaveLength(1)
    expect(score(s).evidence[row.id]).toBe(false)
  }
})
test('requires the complete compatible scorecard and binds it to the archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scorecard-control-'))
  try {
    const path = join(dir, 'card.json'),
      archive = join(dir, 'candidate.tgz')
    writeFileSync(archive, 'archive')
    const s = sample()
    const card: Card = {
      schemaVersion: 1,
      evaluator,
      fixture: fixtureIdentity,
      runtime: { node: 'test', bun: 'test', cpu: 'test', platform: 'test', runUrl: null },
      candidate: s,
      reference: s,
    }
    const check = () => validate(path, archive, s.artifact.sha)
    expect(check).toThrow()
    writeFileSync(
      path,
      JSON.stringify({
        ...card,
        results: compare(card, evaluator),
        markdown: summary(card, compare(card, evaluator)),
      }),
    )
    expect(check).not.toThrow()
    writeFileSync(archive, 'different')
    expect(check).toThrow('archive')
    expect(() => compare({ ...card, schemaVersion: 2 }, evaluator)).toThrow()
    expect(() =>
      compare({ ...card, fixture: { ...fixtureIdentity, limit: 10 } }, evaluator),
    ).toThrow('Incompatible')
    expect(() =>
      compare({ ...card, candidate: { ...s, rows: s.rows.slice(1) } }, evaluator),
    ).toThrow('Incomplete')
    const changed = structuredClone(s)
    crane(changed).text = reply('queue rollover.')
    expect(compare({ ...card, candidate: changed }, evaluator).failures).toContain(
      'Self-comparison produced different responses',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('selects the preceding shipped stable version below a backport and deduplicates the anchor', () => {
  const versions = ['0.3.0', '0.3.2', '0.3.10', '0.3.11-rc.1', '0.4.1']
  expect(references('0.3.1', versions)).toEqual(['0.3.0'])
  expect(references('0.3.11', versions)).toEqual(['0.3.10', '0.3.0'])
})
