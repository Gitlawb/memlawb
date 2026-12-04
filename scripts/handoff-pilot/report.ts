import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { models, unwrap } from './hosts.ts'
import {
  type Arm,
  arms,
  checkSnapshot,
  digest,
  grade,
  hasEvidence,
  promptFor,
  protocol,
  type Snapshot,
} from './protocol.ts'
import { scenarios } from './scenarios.ts'

type Graded = {
  taskSuccess: boolean
  decisionCorrect: boolean
  abstained: boolean
  unsupported: boolean
  error: boolean
}
function paired(before: boolean[], after: boolean[]) {
  if (!before.length || before.length !== after.length) throw Error('Incomplete pairs')
  const changes = before.map((v, i) => Number(after[i]) - Number(v))
  const wins = changes.filter(x => x === 1).length,
    losses = changes.filter(x => x === -1).length
  let state = 9
  const deltas: number[] = []
  for (let j = 0; j < 5000; j++) {
    let sum = 0
    for (let k = 0; k < changes.length; k++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      sum += changes[Math.floor((changes.length * state) / 2 ** 32)]
    }
    deltas.push((100 * sum) / changes.length)
  }
  deltas.sort((a, b) => a - b)
  return {
    wins,
    losses,
    ties: before.length - wins - losses,
    delta: (100 * (wins - losses)) / changes.length,
    interval: [deltas[124], deltas[4874]],
  }
}

export function report(snapshotPath: string, sessionDir: string, out: string) {
  const bytes = readFileSync(snapshotPath, 'utf8'),
    snapshot: Snapshot = JSON.parse(bytes)
  checkSnapshot(snapshot)
  const snapshotHash = digest(bytes)
  const eligible = scenarios.filter(s => s.facts.length).length
  const evidence = arms.map(arm =>
    scenarios.map((s, i) => {
      try {
        return hasEvidence(s, snapshot.responses[arm][i])
      } catch {
        return false
      }
    }),
  )
  const count = (values: boolean[]) => values.filter(Boolean).length
  const lines = [
    '# Agent handoff pilot',
    '',
    `Each host saw 30 synthetic cases on two builds, once per case and build. A fresh session received the first bounded MCP response. Success required every requested value and its source, or abstention on an unanswerable task. Errors count as failures.`,
    '',
    '| Measure | Reference | Candidate |',
    '|---|---:|---:|',
    `| First-response evidence, answerable cases | ${count(evidence[0])}/${eligible} | ${count(evidence[1])}/${eligible} |`,
  ]
  const summary: Record<string, unknown> = {}
  const details: string[] = []
  const comparisons: string[] = []
  const textChanged = scenarios.map(
    (_, i) => snapshot.responses.reference[i].text !== snapshot.responses.candidate[i].text,
  )
  const sliceRows: string[] = []
  for (const host of ['codex', 'claude'] as const) {
    const dir = join(sessionDir, host)
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
    if (
      manifest.snapshot !== snapshotHash ||
      manifest.host !== host ||
      manifest.model !== models[host] ||
      manifest.protocol !== protocol
    )
      throw Error('Incompatible host manifest')
    const results = { reference: [] as Graded[], candidate: [] as Graded[] }
    for (const arm of arms) {
      for (const [i, s] of scenarios.entries()) {
        const file = join(dir, `${s.id}-${arm}.json`)
        if (!existsSync(file)) throw Error(`Missing host observation: ${host} ${arm} ${s.id}`)
        const r = JSON.parse(readFileSync(file, 'utf8'))
        const row = snapshot.responses[arm][i]
        if (
          r.id !== s.id ||
          r.arm !== arm ||
          r.host !== host ||
          r.protocol !== protocol ||
          r.snapshot !== snapshotHash ||
          r.promptHash !== digest(promptFor(s, row)) ||
          r.model !== models[host]
        )
          throw Error('Host observation mismatch')
        let g: Graded
        if (r.failure)
          g = {
            taskSuccess: false,
            decisionCorrect: false,
            abstained: false,
            unsupported: false,
            error: true,
          }
        else g = { ...grade(s, row, unwrap(r.reply.answer)), error: false }
        results[arm].push(g)
        if (!g.taskSuccess)
          details.push(
            `| ${host} | ${arm} | ${s.id} | ${r.failure ?? (g.abstained ? 'abstained on answerable task' : 'incorrect value, evidence or citation')} |`,
          )
      }
    }
    const stats = (arm: Arm) => {
      const set = results[arm]
      return {
        success: set.filter(r => r.taskSuccess).length,
        decisions: set.filter(r => r.decisionCorrect).length,
        unsupported: set.filter(r => r.unsupported).length,
        errors: set.filter(r => r.error).length,
        correctAbstentions: set.filter((r, i) => r.abstained && !scenarios[i].facts.length).length,
      }
    }
    const a = stats('reference'),
      b = stats('candidate')
    const p = paired(
      results.reference.map(r => r.taskSuccess),
      results.candidate.map(r => r.taskSuccess),
    )
    const sameResponseFlips = scenarios.filter(
      (_, i) =>
        !textChanged[i] && results.reference[i].taskSuccess !== results.candidate[i].taskSuccess,
    ).length
    comparisons.push(
      `| ${host} | ${p.wins} | ${p.losses} | ${p.ties} | ${p.delta.toFixed(1)} | [${p.interval.map(x => x.toFixed(1)).join(', ')}] | ${sameResponseFlips} |`,
    )
    const byKind = Object.fromEntries(
      [...new Set(scenarios.map(s => s.kind))].map(kind => {
        const counts = arms.map(
          arm => results[arm].filter((r, i) => scenarios[i].kind === kind && r.taskSuccess).length,
        )
        sliceRows.push(`| ${host} | ${kind} | ${counts[0]}/5 | ${counts[1]}/5 |`)
        return [kind, { reference: counts[0], candidate: counts[1] }]
      }),
    )
    summary[host] = {
      byKind,
      sameResponseFlips,
      model: models[host],
      cli: manifest.version,
      reference: a,
      candidate: b,
      paired: p,
    }
    lines.push(
      `| ${host} supported task success | ${a.success}/30 | ${b.success}/30 |`,
      `| ${host} answered or abstained appropriately given visible evidence | ${a.decisions}/30 | ${b.decisions}/30 |`,
      `| ${host} correctly declined unanswerable cases | ${a.correctAbstentions}/5 | ${b.correctAbstentions}/5 |`,
      `| ${host} incorrect nonempty answers | ${a.unsupported}/30 | ${b.unsupported}/30 |`,
      `| ${host} execution or format errors | ${a.errors}/30 | ${b.errors}/30 |`,
    )
  }
  lines.push(
    '',
    '| Case type | Reference complete evidence | Candidate complete evidence |',
    '|---|---:|---:|',
  )
  for (const kind of new Set(scenarios.filter(s => s.facts.length).map(s => s.kind))) {
    const n = scenarios.filter(s => s.kind === kind).length
    const [a, b] = evidence.map(
      side => side.filter((ok, i) => ok && scenarios[i].kind === kind).length,
    )
    lines.push(`| ${kind} | ${a}/${n} | ${b}/${n} |`)
  }
  lines.push(
    '',
    '| Host | Wins | Losses | Ties | Change (points) | Paired 95% interval (points) | Flips on identical responses |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...comparisons,
    '',
    `The two builds returned different first-response text on ${textChanged.filter(Boolean).length}/30 cases.`,
    '',
    '| Host | Case type | Reference task success | Candidate task success |',
    '|---|---|---:|---:|',
    ...sliceRows,
    '',
    '| Host | Build | Task | Miss |',
    '|---|---|---|---|',
    ...details,
    '',
    'Each scenario contributes one paired observation per host. The JSON includes paired wins, losses, ties and empirical 95% bootstrap intervals by host. The five examples in each class share design choices. This authored pilot measures supported answers from the first response. Interactive tool choice, downstream actions and production generalization require separate evaluation.',
    '',
  )
  writeFileSync(
    join(out, 'results.json'),
    `${JSON.stringify({ protocol, snapshot: snapshotHash, artifacts: snapshot.artifacts, eligible, visible: evidence.map(count), hosts: summary }, null, 2)}\n`,
  )
  writeFileSync(join(out, 'results.md'), lines.join('\n'))
}
if (import.meta.main) {
  const [snapshot, sessions, out] = process.argv.slice(2)
  if (!out) throw Error('Usage: report.ts SNAPSHOT SESSIONS_DIR EXISTING_OUTPUT_DIR')
  report(snapshot, sessions, out)
}
