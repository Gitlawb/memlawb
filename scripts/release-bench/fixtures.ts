import { createHash } from 'node:crypto'
import { fixture } from '../../tests/bench/recall-fixture.ts'

export const sha256 = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
export const legacy = fixture(1, 2000)
export const primary = 'user:bench-quarry'
export const neighbor = 'user:bench-harbor'
export const diagnostic = 'user:bench-retrieval'

const log = Array.from(
  { length: 25 },
  (_, i) =>
    `Inspection ${i + 1} completed. The operator checked the staging monitors and filed the routine worksheet.`,
).join('\n')
export const notes: Record<string, string> = {
  'incident.md': `# Crane incident handoff\nThe Crane incident was a queue rollover.\n${log}\nProduction verification recorded deployed revision cr-1847.`,
  'proposal.md':
    'The proposal for the Crane incident named cr-1846. This draft was never deployed.',
  'export.md': 'The PARCEL_RETRY_LIMIT for the nightly exporter is 17 attempts.',
  'handover.md':
    'When handing the night shift to a new operator, leave the amber folder beside the radio.',
  'route-old.md': 'Superseded routing decision from April 2. Send the Willow audit to Cedar.',
  'route-current.md':
    'Verified Willow audit routing on May 8. The Willow audit now goes to Linden. This replaces the April 2 decision.',
  'start.md': 'Before film processing the operator sets the bath to 21 degrees Celsius.',
  'finish.md': 'After film processing the operator stores the reel in locker M-12.',
}
export const foreign = {
  'export.md': 'The PARCEL_RETRY_LIMIT in Harbor is 92 attempts. Harbor record HBR-774.',
  'harbor-only.md': 'The Crane incident recovery in Harbor used deployed revision hbr-2388.',
}

export type Fact = { key: string; any: string[] }
export type Task = { id: string; family: string; query: string; facts: Fact[]; exact?: boolean }
export const tasks: Task[] = [
  {
    id: 'crane-recovery',
    family: 'incident',
    query: 'What caused the Crane incident and which revision was deployed to production?',
    facts: [
      { key: 'incident.md', any: ['queue rollover'] },
      { key: 'incident.md', any: ['deployed revision cr-1847'] },
    ],
  },
  {
    id: 'export-limit',
    family: 'identifier',
    exact: true,
    query: 'What is PARCEL_RETRY_LIMIT?',
    facts: [{ key: 'export.md', any: ['17 attempts'] }],
  },
  {
    id: 'shift-change',
    family: 'paraphrase',
    query: 'Where should the incoming crew find the turnover paperwork?',
    facts: [{ key: 'handover.md', any: ['amber folder beside the radio'] }],
  },
  {
    id: 'willow-destination',
    family: 'supersession',
    query: 'What is the verified current destination for the Willow audit?',
    facts: [{ key: 'route-current.md', any: ['now goes to Linden'] }],
  },
  {
    id: 'film-procedure',
    family: 'multi-note',
    query: 'Which temperature and locker does the operator use for film processing?',
    facts: [
      { key: 'start.md', any: ['21 degrees Celsius'] },
      { key: 'finish.md', any: ['locker M-12'] },
    ],
  },
]
export const fixtureIdentity = {
  seed: 1,
  size: 2000,
  limit: 5,
  maxChars: 4000,
  corpus: sha256(JSON.stringify(legacy.corpus)),
  questions: sha256(JSON.stringify(legacy.questions)),
  evidence: sha256(JSON.stringify({ primary, neighbor, notes, foreign, tasks })),
}
