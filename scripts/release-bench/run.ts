import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  diagnostic,
  fixtureIdentity,
  foreign,
  legacy,
  neighbor,
  notes,
  primary,
  sha256,
  tasks,
} from './fixtures.ts'
import { type Card, compare, type Observation, readHits, type Session, visible } from './score.ts'

export const evaluator = sha256(
  ['run.ts', 'fixtures.ts', 'score.ts', '../../tests/bench/recall-fixture.ts']
    .map(f => readFileSync(new URL(f, import.meta.url), 'utf8'))
    .join('\0'),
)
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
function unpack(archive: string, sha: string, dir: string) {
  if (!/^[a-f\d]{40}$/.test(sha)) throw Error('Provide a full Git commit SHA')
  mkdirSync(dir)
  execFileSync('tar', ['-xzf', archive, '-C', dir, 'package/dist', 'package/package.json'])
  const pkg = readJson(join(dir, 'package/package.json'))
  if (pkg.name !== '@twigpine/openrecall') throw Error('Unexpected package')
  return {
    cli: join(dir, 'package/dist/openrecall.js'),
    artifact: {
      sha,
      version: pkg.version,
      lock: sha256(execFileSync('git', ['show', `${sha}:bun.lock`])),
      archive: sha256(readFileSync(archive)),
    },
  }
}
function environment(home: string) {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    OPENRECALL_HOME: home,
    OPENRECALL_URL: 'local',
    OPENRECALL_PASSPHRASE: 'disposable benchmark fixture',
    OPENRECALL_NAMESPACE: diagnostic,
    RATE_LIMIT_BURST: '5000',
  }
}
function seed(cli: string, dir: string) {
  for (const [namespace, entries] of [
    [diagnostic, legacy.corpus],
    [primary, notes],
    [neighbor, foreign],
  ] as const) {
    const source = join(dir, 'source', namespace.replace(':', '-'))
    for (const [key, body] of Object.entries(entries)) {
      const path = join(source, key)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, body)
    }
    execFileSync('node', [cli, 'push', source], {
      env: { ...environment(dir), OPENRECALL_NAMESPACE: namespace },
      timeout: 120000,
    })
  }
}

async function measure(build: ReturnType<typeof unpack>, dir: string): Promise<Session> {
  const client = new Client({ name: 'release-benchmark', version: '1' })
  const transport = new StdioClientTransport({
    command: 'node',
    args: [build.cli, 'mcp'],
    env: environment(dir),
    cwd: dir,
    stderr: 'ignore',
  })
  const rows: Observation[] = []
  try {
    const start = performance.now()
    await client.connect(transport)
    const startupMs = performance.now() - start
    for (const q of [...legacy.questions, ...tasks]) {
      const args = 'facts' in q ? { namespaces: [primary] } : { namespace: diagnostic }
      const start = performance.now()
      try {
        const r = await client.callTool({
          name: 'memory_recall',
          arguments: { query: q.query, limit: fixtureIdentity.limit, ...args },
        })
        const text = responseText(r.content)
        const row: Observation = {
          id: q.id,
          text,
          error: r.isError === true,
          ms: performance.now() - start,
          reads: [],
        }
        rows.push(row)
        if ('facts' in q && !row.error) {
          // Read only keys the response actually exposed, in their displayed order.
          // The scorer supplies the stopping rule. This is an instrumented reader.
          try {
            const hits = readHits(text, primary, true)
            for (const hit of hits) {
              if (visible(q, hits)) break
              if (!Object.hasOwn(notes, hit.key)) break
              const begin = performance.now()
              const get = await client.callTool({
                name: 'memory_get',
                arguments: { key: hit.key, namespace: primary },
              })
              const body = responseText(get.content)
              row.reads.push({
                key: hit.key,
                text: body,
                ms: performance.now() - begin,
                error: get.isError === true,
              })
              if (get.isError || body !== `### ${hit.key} (${primary})\n${notes[hit.key]}`) break
              hit.body = notes[hit.key]
            }
          } catch {
            /* Validation records malformed passages and incomplete follow-up reads. */
          }
        }
      } catch {
        rows.push({
          id: q.id,
          text: 'Transport or content error',
          reads: [],
          error: true,
          ms: performance.now() - start,
        })
      }
    }
    return { artifact: build.artifact, startupMs, rows }
  } finally {
    await client.close()
  }
}
function responseText(content: unknown) {
  if (
    !Array.isArray(content) ||
    !content.length ||
    content.some(v => v.type !== 'text' || typeof v.text !== 'string')
  )
    throw Error('Expected text content')
  return content.map(v => v.text).join('\n')
}

export function summary(c: Card, result: ReturnType<typeof compare>) {
  const { reference: a, candidate: b } = result
  const pair = (x: number, y: number, n: number) => ` | ${x}/${n} | ${y}/${n} |`
  const cost = (r: { reads: number; ms: number | null }) =>
    `${r.reads} / ${r.ms === null ? 'unrecovered' : r.ms.toFixed(1)}`
  const n = tasks.length
  const lines = [
    '# OpenRecall release benchmark',
    '',
    `Reference \`v${c.reference.artifact.version} @ ${c.reference.artifact.sha}\`. Candidate \`v${c.candidate.artifact.version} @ ${c.candidate.artifact.sha}\`.`,
    '',
    '| Measure | Reference | Candidate |',
    '|---|---:|---:|',
    '| Complete evidence in first recall' +
      pair(
        Object.values(a.evidence).filter(Boolean).length,
        Object.values(b.evidence).filter(Boolean).length,
        n,
      ),
    `| Exact identifier first${pair(a.exact, b.exact, tasks.filter(t => t.exact).length)}`,
  ]
  for (const [kind, s] of Object.entries(a.slices)) {
    const t = b.slices[kind]
    if (kind === 'unanswerable') lines.push(`| Correct abstention${pair(s.empty, t.empty, s.n)}`)
    else {
      lines.push(
        `| ${kind} correct first${pair(s.first, t.first, s.n)}`,
        `| ${kind} correct in five${pair(s.five, t.five, s.n)}`,
      )
      if (kind === 'update')
        lines.push(`| Stale ahead of current within five${pair(s.stale, t.stale, s.n)}`)
    }
  }
  lines.push(
    `| Total visible UTF-8 bytes | ${a.bytes} | ${b.bytes} |`,
    `| Local startup through MCP initialization (ms) | ${c.reference.startupMs.toFixed(1)} | ${c.candidate.startupMs.toFixed(1)} |`,
    `| First recall after initialization (ms) | ${a.firstMs.toFixed(1)} | ${b.firstMs.toFixed(1)} |`,
    `| Warm local recall p50 / p95 (ms) | ${a.warm50.toFixed(1)} / ${a.warm95.toFixed(1)} | ${b.warm50.toFixed(1)} / ${b.warm95.toFixed(1)} |`,
    '',
    `First-response evidence changed by ${((100 * (result.wins - result.losses)) / n).toFixed(1)} percentage points across ${n} equally weighted synthetic scenarios. Paired family-bootstrap 95% interval [${result.familyInterval95.join(', ')}] points. Candidate wins / losses / ties: ${result.wins} / ${result.losses} / ${result.ties}.`,
    '',
    '| Evidence scenario | Reference | Candidate | Reference extra reads / ms to evidence | Candidate extra reads / ms to evidence |',
    '|---|---|---|---:|---:|',
    ...tasks.map(
      t =>
        `| ${t.id} | ${a.evidence[t.id] ? 'complete' : 'miss'} | ${b.evidence[t.id] ? 'complete' : 'miss'} | ${cost(a.recovery[t.id])} | ${cost(b.recovery[t.id])} |`,
    ),
    '',
    'Development pilot. Local timings cover one fresh process per build and 204 warm diagnostic queries. Extra reads use visible keys in rank order until all required facts are present. Agent actions, synced-store latency and a held-out estimate of improvement remain unmeasured.',
    '',
    result.failures.length
      ? `Failed guardrails: ${result.failures.join(', ')}`
      : 'All deterministic guardrails passed.',
    '',
  )
  return lines.join('\n')
}

export function validate(path: string, archive: string, sha: string) {
  const input = readJson(path)
  const result = compare(input, evaluator)
  if (
    input.candidate.artifact.sha !== sha ||
    input.candidate.artifact.archive !== sha256(readFileSync(archive))
  )
    throw Error('Scorecard does not describe the candidate archive and commit')
  if (JSON.stringify(result) !== JSON.stringify(input.results))
    throw Error('Scorecard summary differs from observations')
  if (result.failures.length) throw Error(result.failures.join('\n'))
  const markdown = summary(input, result)
  if (input.markdown !== markdown) throw Error('Inconsistent Markdown summary')
  return markdown
}

async function main(args: string[]) {
  if (args.length === 4 && args[0] === 'validate') {
    validate(args[1], args[2], args[3])
    return
  }
  if (args.length !== 5)
    throw Error(
      'Usage: run.ts REF.tgz REF_SHA CANDIDATE.tgz SHA NEW_OUTPUT_DIR | validate CARD.json CANDIDATE.tgz SHA',
    )
  const [a, asha, b, bsha, out] = args
  const tmp = mkdtempSync(join(tmpdir(), 'openrecall-pair-'))
  try {
    const ref = unpack(resolve(a), asha, join(tmp, 'reference')),
      candidate = unpack(resolve(b), bsha, join(tmp, 'candidate'))
    const source = join(tmp, 'seed')
    seed(ref.cli, source)
    for (const name of ['A', 'B'])
      cpSync(join(source, 'data'), join(tmp, name, 'data'), { recursive: true })
    const card: Card = {
      schemaVersion: 1,
      evaluator,
      fixture: fixtureIdentity,
      runtime: {
        node: execFileSync('node', ['-v'], { encoding: 'utf8' }).trim(),
        bun: Bun.version,
        platform: [platform(), release(), arch()].join(' '),
        cpu: cpus()[0].model,
        runUrl: process.env.GITHUB_RUN_ID
          ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
          : null,
      },
      reference: await measure(ref, join(tmp, 'A')),
      candidate: await measure(candidate, join(tmp, 'B')),
    }
    const results = compare(card, evaluator)
    mkdirSync(out)
    writeFileSync(
      join(out, 'scorecard-v1.json'),
      `${JSON.stringify({ ...card, results, markdown: summary(card, results) }, null, 2)}\n`,
    )
    writeFileSync(join(out, 'scorecard-v1.md'), summary(card, results))
    validate(join(out, 'scorecard-v1.json'), b, bsha)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
if (import.meta.main) await main(process.argv.slice(2))
