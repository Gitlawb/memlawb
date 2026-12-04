import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { arms, checkSnapshot, digest, protocol, type Row, type Snapshot } from './protocol.ts'
import { corpus, namespace, scenarios } from './scenarios.ts'

async function capture(reference: string, candidate: string, out: string) {
  const tmp = mkdtempSync(join(tmpdir(), 'handoff-capture-'))
  try {
    const base = join(tmp, 'seed')
    const env = (home: string) => ({
      PATH: process.env.PATH ?? '',
      HOME: home,
      OPENRECALL_HOME: home,
      OPENRECALL_URL: 'local',
      OPENRECALL_PASSPHRASE: 'synthetic handoff pilot',
      OPENRECALL_NAMESPACE: namespace,
      RATE_LIMIT_BURST: '5000',
    })
    for (const [key, body] of Object.entries(corpus)) {
      const path = join(tmp, 'notes', key)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, body)
    }
    const snap: Snapshot = {
      protocol,
      artifacts: { reference: '', candidate: '' },
      responses: { reference: [], candidate: [] },
    }
    for (const arm of arms) {
      const dir = join(tmp, arm)
      mkdirSync(dir)
      const archive = resolve(arm === 'reference' ? reference : candidate)
      snap.artifacts[arm] = digest(readFileSync(archive))
      execFileSync('tar', ['-xzf', archive, '-C', dir, 'package/dist', 'package/package.json'])
      if (
        JSON.parse(readFileSync(join(dir, 'package/package.json'), 'utf8')).name !==
        '@twigpine/openrecall'
      )
        throw Error('Unexpected product archive')
      const cli = join(dir, 'package/dist/openrecall.js')
      if (arm === 'reference')
        execFileSync('node', [cli, 'push', join(tmp, 'notes')], { env: env(base), timeout: 120000 })
      cpSync(join(base, 'data'), join(dir, 'data'), { recursive: true })
      const client = new Client({ name: 'handoff-pilot', version: '1' })
      try {
        await client.connect(
          new StdioClientTransport({
            command: 'node',
            args: [cli, 'mcp'],
            env: env(dir),
            cwd: dir,
            stderr: 'ignore',
          }),
        )
        for (const s of scenarios) {
          const start = performance.now()
          const row: Row = { id: s.id, text: '', error: true, ms: 0 }
          try {
            const r = await client.callTool({
              name: 'memory_recall',
              arguments: { query: s.question, namespaces: [namespace], limit: 5 },
            })
            const block = zText(r.content)
            row.text = block
            row.error = !!r.isError
          } catch {
            row.text = 'Recall transport or content error'
          }
          row.ms = performance.now() - start
          snap.responses[arm].push(row)
        }
      } finally {
        await client.close()
      }
    }
    checkSnapshot(snap)
    writeFileSync(out, `${JSON.stringify(snap, null, 2)}\n`, { flag: 'wx' })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
function zText(content: unknown) {
  if (
    !Array.isArray(content) ||
    content.length !== 1 ||
    content[0].type !== 'text' ||
    typeof content[0].text !== 'string'
  )
    throw Error('Expected a single text block')
  return content[0].text as string
}
if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length !== 3) throw Error('Usage: capture.ts REF.tgz CANDIDATE.tgz NEW_SNAPSHOT.json')
  await capture(args[0], args[1], args[2])
}
