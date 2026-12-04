import { execFile, execFileSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  arms,
  checkSnapshot,
  digest,
  grade,
  passages,
  promptFor,
  protocol,
  type Snapshot,
} from './protocol.ts'
import { scenarios } from './scenarios.ts'

export type Host = 'codex' | 'claude'
export const models = { codex: 'gpt-6.2-sol', claude: 'claude-haiku-4-5-20251001' }
const seconds = 120
function argumentsFor(host: Host) {
  if (host === 'claude')
    return [
      '-p',
      '--safe-mode',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      '--no-session-persistence',
      '--output-format',
      'json',
      '--max-turns',
      '1',
      '--model',
      models.claude,
    ]
  return [
    'exec',
    '--ignore-user-config',
    '--ignore-rules',
    '--ephemeral',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '--disable',
    'shell_tool',
    '--disable',
    'unified_exec',
    '--disable',
    'apps',
    '--enable',
    'skip_host_skill_discovery',
    '-c',
    'suppress_unstable_features_warning=true',
    '-c',
    'web_search="disabled"',
    '-c',
    'model_reasoning_effort="low"',
    '-c',
    'developer_instructions="Answer the supplied synthetic question only. Use no tools."',
    '--model',
    models.codex,
    '--json',
    '-',
  ]
}

export function readReply(host: Host, stdout: string) {
  if (host === 'claude') {
    const r = JSON.parse(stdout)
    if (r.is_error || r.subtype !== 'success' || typeof r.result !== 'string')
      throw Error('Invalid Claude result')
    return {
      answer: r.result,
      usage: r.usage,
      observedModel: Object.keys(r.modelUsage ?? {}).join(','),
    }
  }
  const events = stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  // CLI 0.173 emits the feature advisory as an item of type "error" before
  // turn.started. Keep actual turn errors and unexpected tools disqualifying.
  const firstTurn = events.findIndex(e => e.type === 'turn.started')
  const isStartupAdvisory = (e: (typeof events)[number], i: number) =>
    i < firstTurn &&
    e.type === 'item.completed' &&
    e.item?.type === 'error' &&
    typeof e.item.message === 'string' &&
    e.item.message.startsWith(
      'Under-development features enabled: skip_host_skill_discovery. Under-development features are incomplete',
    )
  if (
    events.some(
      (e, i) =>
        e.type === 'turn.failed' ||
        e.type === 'error' ||
        (e.item &&
          !['agent_message', 'reasoning'].includes(e.item.type) &&
          !isStartupAdvisory(e, i)),
    )
  )
    throw Error('Failed turn or unexpected tool activity')
  const messages = events.filter(
    e => e.type === 'item.completed' && e.item?.type === 'agent_message',
  )
  const done = events.find(e => e.type === 'turn.completed')
  if (messages.length !== 1 || !done) throw Error('Incomplete Codex result')
  return { answer: messages[0].item.text as string, usage: done.usage, observedModel: null }
}
function category(detail: string) {
  if (/usage limit|rate.limit|quota|out of.*credits|overloaded|capacity|429/i.test(detail))
    return 'quota or capacity'
  if (/authenticat|unauthorized|not logged|sign in|login required|401|403/i.test(detail))
    return 'authentication or access'
  if (
    /model.*(not found|unavailable|not available|not supported|does not exist)|model_not_found/i.test(
      detail,
    )
  )
    return 'model unavailable'
  if (/timed out|deadline|ETIMEDOUT/i.test(detail)) return 'timeout'
  if (/connect|socket|network|ENOTFOUND|dns/i.test(detail)) return 'connection'
  return 'host execution'
}
async function invoke(host: Host, prompt: string, cwd: string) {
  return new Promise<{ stdout: string; error: string | null }>(res => {
    const child = execFile(
      host,
      argumentsFor(host),
      { cwd, timeout: seconds * 1000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        res({
          stdout,
          error: err ? category(err.killed ? 'timed out' : `${stdout} ${stderr}`) : null,
        })
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(prompt)
  })
}
export function unwrap(text: string) {
  return text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1')
}
export async function run(snapshotFile: string, output: string, host: Host, limit: number) {
  if (
    !['codex', 'claude'].includes(host) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > scenarios.length * 2
  )
    throw Error('Invalid host or call limit')
  const body = readFileSync(snapshotFile, 'utf8'),
    snap: Snapshot = JSON.parse(body)
  checkSnapshot(snap)
  const snapshot = digest(body)
  const dir = join(resolve(output), host)
  mkdirSync(dir, { recursive: true })
  const version = execFileSync(host, ['--version'], { encoding: 'utf8' }).trim()
  const manifest = JSON.stringify({
    protocol,
    snapshot,
    host,
    model: models[host],
    version,
    arguments: argumentsFor(host),
    timeoutSeconds: seconds,
  })
  const config = join(dir, 'manifest.json')
  try {
    writeFileSync(config, manifest, { flag: 'wx' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  if (readFileSync(config, 'utf8') !== manifest)
    throw Error('Cannot mix runs with different snapshots, settings or CLI versions')
  const work = mkdtempSync(join(tmpdir(), 'empty-handoff-host-'))
  let index = 0
  try {
    for (const [i, s] of scenarios.entries()) {
      const order = (i + Number(host === 'claude')) % 2 === 0 ? arms : ([arms[1], arms[0]] as const)
      for (const arm of order) {
        if (++index > limit) return
        const path = join(dir, `${s.id}-${arm}.json`)
        if (existsSync(path)) continue
        const row = snap.responses[arm][i]
        const prompt = promptFor(s, row)
        const base = {
          protocol,
          snapshot,
          host,
          model: models[host],
          id: s.id,
          arm,
          promptHash: digest(prompt),
        }
        const lock = `${path}.started`
        writeFileSync(lock, JSON.stringify(base), { flag: 'wx' })
        const start = performance.now()
        let failure: string | null = null
        let reply: ReturnType<typeof readReply> | null = null
        let result: ReturnType<typeof grade> | null = null
        try {
          passages(row)
          const raw = await invoke(host, prompt, work)
          failure = raw.error
          if (!failure) {
            try {
              reply = readReply(host, raw.stdout)
            } catch {
              failure = category(raw.stdout)
            }
          }
          if (reply) {
            try {
              result = grade(s, row, unwrap(reply.answer))
            } catch {
              failure = 'invalid answer format'
            }
          }
        } catch {
          failure = 'recall or host error'
        }
        const record = { ...base, ms: performance.now() - start, failure, reply, result }
        const temp = `${path}.tmp`
        writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' })
        linkSync(temp, path)
        rmSync(temp)
        rmSync(lock)
        console.log(
          `${host} ${index}/${limit} ${s.id} ${arm} ${failure ?? (result?.taskSuccess ? 'success' : 'miss')}`,
        )
        if (failure && !['invalid answer format', 'timeout'].includes(failure))
          throw Error(`${host} stopped after ${failure}; completed calls are retained.`)
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
if (import.meta.main) {
  const [snapshot, dir, host, limit = '60'] = process.argv.slice(2)
  if (!snapshot || !dir || !host)
    throw Error('Usage: hosts.ts SNAPSHOT OUTPUT_DIR codex|claude [TOTAL_CALL_LIMIT]')
  await run(snapshot, dir, host as Host, Number(limit))
}
