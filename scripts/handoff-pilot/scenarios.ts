/** Synthetic pilot v1. The note writer and caller never receive the answer key. */
export type Scenario = {
  id: string
  kind: 'identifier' | 'paraphrase' | 'correction' | 'separated' | 'two-notes' | 'insufficient'
  question: string
  notes: Record<string, string>
  facts: [string, string][] // local note name, exact value
}
function single(
  id: string,
  kind: Scenario['kind'],
  question: string,
  note: string,
  value?: string,
): Scenario {
  return { id, kind, question, notes: { record: note }, facts: value ? [['record', value]] : [] }
}
function corrected(
  id: string,
  question: string,
  old: string,
  current: string,
  value: string,
): Scenario {
  return {
    id,
    kind: 'correction',
    question,
    notes: { proposal: old, confirmation: current },
    facts: [['confirmation', value]],
  }
}
function separated(
  id: string,
  question: string,
  opening: string,
  middle: string,
  end: string,
  first: string,
  last: string,
): Scenario {
  const entries = Array.from({ length: 12 }, (_, i) => `Entry ${i + 1}. ${middle}`)
  return {
    id,
    kind: 'separated',
    question,
    notes: { log: [opening, ...entries, end].join('\n') },
    facts: [
      ['log', first],
      ['log', last],
    ],
  }
}
function pair(
  id: string,
  question: string,
  left: string,
  right: string,
  first: string,
  last: string,
): Scenario {
  return {
    id,
    kind: 'two-notes',
    question,
    notes: { dispatch: left, receipt: right },
    facts: [
      ['dispatch', first],
      ['receipt', last],
    ],
  }
}
export const scenarios: Scenario[] = [
  single(
    'mosaic',
    'identifier',
    'What value is configured for MOSAIC_FRAME_CAP?',
    'The gallery renderer uses MOSAIC_FRAME_CAP = 48 frames on every kiosk.',
    '48 frames',
  ),
  single(
    'cobalt',
    'identifier',
    'Which queue does COBALT_SPOOL_TARGET name?',
    'The press service sets COBALT_SPOOL_TARGET to plum-west.',
    'plum-west',
  ),
  single(
    'linen',
    'identifier',
    'What is the saved argument for linen.packMode?',
    'The swatch exporter runs with linen.packMode set to folded-7.',
    'folded-7',
  ),
  single(
    'jetty',
    'identifier',
    'Which channel is associated with JETTY_BOARDCAST?',
    'The ferry board sends JETTY_BOARDCAST messages to tide-desk.',
    'tide-desk',
  ),
  single(
    'ocher',
    'identifier',
    'Read OCHER_INDEX_WINDOW and give its configured duration.',
    'The catalog job keeps OCHER_INDEX_WINDOW at 19 minutes.',
    '19 minutes',
  ),
  single(
    'bluebell',
    'paraphrase',
    'When Bluebell patrons bring volumes back late at night, where should they put them?',
    'Bluebell library after-hours returns use the brass chute.',
    'brass chute',
  ),
  single(
    'ivory',
    'paraphrase',
    'Who gets the Ivory paperwork when a volunteer wants their bus fare back?',
    'Ivory transit reimbursement claims are routed to Mira Quill.',
    'Mira Quill',
  ),
  single(
    'thistle',
    'paraphrase',
    'Which room do Thistle musicians head to when the usual rehearsal space is taken?',
    'Thistle ensemble overflow practice venue: Juniper Loft.',
    'Juniper Loft',
  ),
  single(
    'comet',
    'paraphrase',
    'Where can the Comet crew pick up a spare if their walkie-talkie dies?',
    'Comet field radio replacements are issued at Window Nine.',
    'Window Nine',
  ),
  single(
    'fawn',
    'paraphrase',
    'What should Fawn put on the envelope so the sorter knows it needs a person to check it?',
    'Fawn postal manual-review marking is VIOLET ARC.',
    'VIOLET ARC',
  ),
  corrected(
    'sumac',
    'Which counter actually took over Sumac ticket collection?',
    'The Sumac ticket proposal nominated Counter F. Approval pending.',
    'The venue confirmed Sumac ticket collection moved to Counter J. The earlier Counter F proposal was withdrawn.',
    'Counter J',
  ),
  corrected(
    'flint',
    'Which date did the editor ultimately confirm for the Flint proof deadline?',
    'Draft calendar: Flint proof deadline May 8. Await editorial confirmation.',
    'Signed editorial correction. The confirmed Flint proof deadline is May 11.',
    'May 11',
  ),
  corrected(
    'sable',
    'Which crate lining is now approved for the Sable shipment?',
    'Sable shipping plan requested moss paper, subject to an arrival trial.',
    'Sable arrival trial complete. For the shipment the approved crate lining is flax felt.',
    'flax felt',
  ),
  corrected(
    'kite',
    'Which entrance is in use for the Kite matinee?',
    'Advance notice suggested the south arch for Kite matinee admission.',
    'The house manager verified that Kite matinee admission uses the east arcade. This supersedes advance notices.',
    'east arcade',
  ),
  corrected(
    'pebble',
    'What sampling cadence did the Pebble field crew actually adopt?',
    'Initial recommendation for Pebble field sampling was every 3 days.',
    'Pebble crew sign-off records the adopted sampling cadence as every 8 days.',
    'every 8 days',
  ),
  separated(
    'spindle',
    'What fault stopped Spindle weaving, and which lot cleared final inspection?',
    'Spindle weaving stopped because of reed drift.',
    'The attendant recorded loom temperature and counted the spools returned to the rack.',
    'Final inspection released lot W-719.',
    'reed drift',
    'W-719',
  ),
  separated(
    'atlas',
    'Which shelf held the Atlas plates and which edition reached the bindery?',
    'The Atlas plates were on shelf P-04.',
    'The clerk counted folios twice and checked the margins against a reference sheet.',
    'The bindery acknowledged receipt of edition Cedar Six.',
    'P-04',
    'Cedar Six',
  ),
  separated(
    'dahlia',
    'Give the Dahlia lighting fault and the dimmer profile that passed the closing test.',
    'Dahlia lighting failed from socket chatter.',
    'The stage manager called the cues in order and recorded each change on the worksheet.',
    'Closing test passed with dimmer profile DA-36.',
    'socket chatter',
    'DA-36',
  ),
  separated(
    'opal',
    'Where did Opal unload, and which receipt number confirmed delivery?',
    'Opal unloaded at Pier Twelve.',
    'The tally clerk compared box counts with the manifest before initialing the line.',
    'Delivery was confirmed by receipt OP-503.',
    'Pier Twelve',
    'OP-503',
  ),
  separated(
    'birch',
    'Which room did the Birch seminar use, and which badge color did check-in verify?',
    'The Birch seminar used Rowan Hall.',
    'The desk attendant sorted the sign-in sheets by surname and filed a duplicate in the drawer.',
    'Check-in verified badge color copper.',
    'Rowan Hall',
    'copper',
  ),
  pair(
    'marlin',
    'Give both the Marlin dispatch crate code and the receiving bay.',
    'Marlin dispatch crate code MR-116 was painted on the side.',
    'Marlin intake recorded the receiving bay as Bay Quartz.',
    'MR-116',
    'Bay Quartz',
  ),
  pair(
    'cinder',
    'Which tape stock and playback speed belong to the Cinder transfer?',
    'For the Cinder transfer, tape stock is Reel Amber.',
    'The Cinder transfer playback speed was verified at 15 ips.',
    'Reel Amber',
    '15 ips',
  ),
  pair(
    'willowglass',
    'Which Willowglass batch was dispatched and which cabinet did the recipient use?',
    'Willowglass dispatch ticket lists batch WG-273.',
    'The Willowglass recipient placed the delivered stock in Cabinet Iris.',
    'WG-273',
    'Cabinet Iris',
  ),
  pair(
    'lanternfish',
    'For the Lanternfish screening give the projection booth and subtitle file.',
    'Lanternfish projection is assigned to Booth Elm.',
    'The festival desk accepted subtitle file lantern-v6.vtt for Lanternfish.',
    'Booth Elm',
    'lantern-v6.vtt',
  ),
  pair(
    'easel',
    'For the Easel loan, give the pallet marking and the receiving curator.',
    'Easel loan pallet marking is EAS-62.',
    'Arrival ledger for the Easel loan lists receiving curator Jo Vale.',
    'EAS-62',
    'Jo Vale',
  ),
  single(
    'rill',
    'insufficient',
    'What confirmed on-sale date was set for the Rill booklet?',
    'The Rill booklet went to layout on March 9. The on-sale date awaits approval.',
  ),
  single(
    'hazel',
    'insufficient',
    'Which locker was assigned to Hazel at the new studio?',
    'Hazel returned locker K-18 at the old studio. No allocation from the new studio is on file.',
  ),
  single(
    'saffron',
    'insufficient',
    'Which supplier won the Saffron banner order?',
    'Saffron banner bids arrived from Loom House and Hem House. The award meeting was postponed.',
  ),
  single(
    'lapis',
    'insufficient',
    'What measured weight did the Lapis case reach on arrival?',
    'Lapis departure estimate: 34 kilograms. The arrival ledger has no scale reading.',
  ),
  single(
    'rook',
    'insufficient',
    'Which stage was ultimately booked for the Rook encore?',
    'The Rook encore team reviewed Stage Fir as a possibility. The booking form remains blank.',
  ),
]
export const namespace = 'user:pilot-v1'
export const keyOf = (id: string, name: string) => `project/${id}-${name}.md`
export const corpus = Object.fromEntries(
  scenarios.flatMap(s => Object.entries(s.notes).map(([k, v]) => [keyOf(s.id, k), v])),
)
