import React, { useMemo, useState } from 'react'
import * as XLSX from 'xlsx'
import * as pdfjsLib from 'pdfjs-dist'
import { createWorker } from 'tesseract.js'

pdfjsLib.GlobalWorkerOptions.workerSrc =
  `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`

const INPUTS = [
  { key: 'wagesheet', label: 'Wagesheet (Excel)', accept: '.xlsx,.xls', hint: 'Name, UAN, IP Number, Agency, State, ESIC @ 0.75%, PF @ 12%' },
  { key: 'pf', label: 'PF ECR (PDF)', accept: '.pdf', hint: 'EPFO Electronic Challan cum Return' },
  { key: 'esic', label: 'ESIC ECR (PDF)', accept: '.pdf', hint: 'ESIC Contribution History' },
]
const STATUSES = ['All', 'Matched', 'Name mismatch', 'Amount mismatch', 'Missing', 'Review required']
const STATUS_STYLE = {
  Matched: { background: '#e6f4ea', color: '#137333' },
  'Name mismatch': { background: '#fef7e0', color: '#9a5700' },
  'Amount mismatch': { background: '#fce8e6', color: '#b3261e' },
  Missing: { background: '#f1f3f4', color: '#5f6368' },
  'Review required': { background: '#e8f0fe', color: '#174ea6' },
}
const AMOUNT_TOLERANCE = 0.01
const NAME_POLICY = 'Titles, case, punctuation, spacing and word order are ignored, and common transliteration variants are accepted. One-letter differences, initials and missing words go to Review required. Any other difference is a Name mismatch.'

const cleanHeader = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
const normalizeName = value => String(value ?? '')
  .toUpperCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^A-Z\s]/g, ' ')
  .replace(/\s+/g, ' ').trim()
const nameTokens = value => normalizeName(value).split(' ').filter(Boolean).sort()
const sortedName = value => nameTokens(value).join(' ')
const normalizeId = value => {
  const s = String(value ?? '').trim()
  if (!s) return ''
  if (/^\d+(\.\d+)?[eE][+-]?\d+$/.test(s)) {
    const n = Number(s)
    return Number.isFinite(n) ? BigInt(Math.round(n)).toString() : ''
  }
  return s.replace(/\D/g, '')
}
const fixOcrDigits = value => String(value ?? '')
  .replace(/[OoQq]/g, '0').replace(/[Il|]/g, '1')
  .replace(/[Ss]/g, '5').replace(/[Bb]/g, '8')
const parseNum = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const n = Number(String(value ?? '').replace(/,/g, '').replace(/[^\d.-]/g, ''))
  return Number.isFinite(n) ? n : 0
}
const money = value => value == null ? '—' : `₹${Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const diffMoney = value => `${value > 0 ? '+' : ''}${money(value)}`
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function getField(row, aliases) {
  const keys = Object.keys(row)
  for (const alias of aliases) {
    const a = cleanHeader(alias)
    const key = keys.find(k => cleanHeader(k) === a) ||
      keys.find(k => cleanHeader(k).includes(a))
    if (key !== undefined) return row[key]
  }
  return ''
}

async function parseWagesheet(file) {
  const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellText: true, cellDates: false })
  const sheet = workbook.Sheets[workbook.SheetNames[0]]
  if (!sheet) throw new Error('The Excel file has no worksheet.')
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false })
  return rows.map((row, index) => ({
    id: index + 1,
    name: String(getField(row, ['employee name', 'name', 'emp name'])).trim(),
    uan: normalizeId(getField(row, ['uan'])),
    ipNumber: normalizeId(getField(row, ['ip number', 'ip no', 'ipnumber'])),
    agency: String(getField(row, ['agency'])).trim(),
    state: String(getField(row, ['state'])).trim(),
    esicAmount: parseNum(getField(row, ['esic @ 0.75%', 'esic 0.75', 'esic'])),
    pfAmount: parseNum(getField(row, ['pf @ 12%', 'pf 12', 'pf'])),
  })).filter(row => row.name || row.uan || row.ipNumber)
}

// Rebuild table rows from the PDF's own text layer. A tab marks a column gap,
// which keeps "Name as per ECR" and "Name as per UAN Repository" apart.
function itemsToLines(items) {
  const rows = []
  for (const item of items.filter(i => i.str.trim())) {
    const x = item.transform[4]
    const y = item.transform[5]
    let row = rows.find(r => Math.abs(r.y - y) <= 3)
    if (!row) rows.push(row = { y, cells: [] })
    row.cells.push({ x, end: x + item.width, size: item.height || 8, str: item.str.trim() })
  }
  return rows.sort((a, b) => b.y - a.y).map(row => {
    row.cells.sort((a, b) => a.x - b.x)
    return row.cells.reduce((line, cell, i) => {
      if (!i) return cell.str
      const gap = cell.x - row.cells[i - 1].end
      return line + (gap > cell.size * 0.8 ? '\t' : ' ') + cell.str
    }, '')
  })
}

// Uses the text layer when there is one (exact); OCR only for scanned pages.
async function extractPdfText(file, label, setStatus) {
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise
  let text = ''
  let usedOcr = false
  let worker
  try {
    for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
      setStatus(`${label}: reading page ${pageNo}/${pdf.numPages}`)
      const page = await pdf.getPage(pageNo)
      const lines = itemsToLines((await page.getTextContent()).items)
      if (lines.join('').length > 40) {
        text += `\n${lines.join('\n')}`
        continue
      }
      usedOcr = true
      worker = worker || await createWorker('eng')
      const viewport = page.getViewport({ scale: 3 })
      const canvas = document.createElement('canvas')
      canvas.width = viewport.width
      canvas.height = viewport.height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Unable to create canvas for PDF OCR.')
      await page.render({ canvasContext: ctx, viewport }).promise
      const result = await worker.recognize(canvas)
      text += `\n${result.data.text}`
      canvas.width = canvas.height = 0
    }
  } finally {
    if (worker) await worker.terminate()
  }
  return { text, usedOcr }
}

const DIGIT = '[0-9OoQqIl|]'

// A member row is: serial no, (ESIC only: disability flag), identifier, name(s), numbers.
function parseEcr(text, { idLength, minNumbers, amountIndex, amountKey }) {
  const rowPattern = new RegExp(`^\\s*\\d{1,6}[.|]?\\s+(?:(?:-|Yes|No|Y|N)\\s+)?(${DIGIT}{${idLength}})(?!\\d)\\s*(.*)$`, 'i')
  const records = new Map()
  const rejected = []
  const rejectedIds = new Set()
  for (const line of text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
    const match = line.match(rowPattern)
    if (!match) continue
    const id = fixOcrDigits(match[1])
    const rest = match[2]
    const namePart = rest.match(/^\D*?(?=\s*\d|$)/)?.[0] ?? ''
    const names = namePart.split('\t').map(s => s.trim()).filter(s => /[A-Za-z]/.test(s))
    const nums = (rest.slice(namePart.length).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(parseNum)
    if (!names.length || nums.length < minNumbers) {
      rejected.push(line)
      rejectedIds.add(id)
      continue
    }
    // OCR has no column gaps: collapse "ANIL KUMAR ANIL KUMAR" into one name.
    if (names.length === 1) {
      const words = names[0].split(/\s+/)
      const half = words.length / 2
      if (idLength === 12 && Number.isInteger(half) && words.slice(0, half).join(' ') === words.slice(half).join(' ')) {
        names[0] = words.slice(0, half).join(' ')
      }
    }
    const record = { id, name: names[0], repoName: names[1] || '', [amountKey]: nums[amountIndex], rawLine: line }
    if (records.has(id)) record.duplicate = true
    records.set(id, record)
  }
  return { records, rejected, rejectedIds }
}

// ECR columns after the name: Gross, EPF, EPS, EDLI wages, EE, EPS, ER, NCP days
const parsePfText = text => parseEcr(text, { idLength: 12, minNumbers: 7, amountIndex: 4, amountKey: 'eeShare' })
// ESIC columns after the name: Days, Wages, IP Contribution
const parseEsicText = text => parseEcr(text, { idLength: 10, minNumbers: 3, amountIndex: 2, amountKey: 'ipContribution' })

// Compare what we read against the total printed on the ECR itself.
function controlCheck(label, parsed, amountKey, pattern, text) {
  const printed = text.match(pattern)?.[1]
  const read = [...parsed.records.values()].reduce((sum, r) => sum + r[amountKey], 0)
  if (printed === undefined) return { ok: false, note: `${label}: printed total not found; check completeness by hand.` }
  const ok = Math.abs(parseNum(printed) - read) <= 1
  return { ok, note: `${label}: ECR printed total ${money(parseNum(printed))}, rows read add up to ${money(read)} (${ok ? 'reconciled' : 'NOT reconciled, rows may be missing or misread'}).` }
}
const PF_TOTAL = /Total EPF Contribution\s+([\d,]+)/i
const ESIC_TOTAL = /^\s*([\d,]+\.\d{2})(?:\s+[\d,]+\.\d{2}){4}/m

// Similarity uses token-order normalization first, then character edit similarity.
// Identifiers are authoritative; a fuzzy name only changes the name verdict, never the ID match.
function levenshtein(a, b) {
  if (a === b) return 0
  if (!a) return b.length
  if (!b) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = curr
  }
  return prev[b.length]
}
const TITLES = new Set(['MR', 'MRS', 'MS', 'SHRI', 'SMT', 'DR'])
const words = value => normalizeName(value).split(' ').filter(w => w && !TITLES.has(w))
// Common Indian transliteration variants: SUNITHA/SUNITA, POOJA/PUJA, DEEPAK/DIPAK
const soundKey = word => word
  .replace(/AA/g, 'A').replace(/EE/g, 'I').replace(/OO/g, 'U')
  .replace(/PH/g, 'F').replace(/W/g, 'V')
  .replace(/([BDGJKPST])H/g, '$1')
  .replace(/(.)\1+/g, '$1')

function nameSimilarity(a, b) {
  const x = words(a).sort().join(' ')
  const y = words(b).sort().join(' ')
  if (!x || !y) return 0
  return Math.round((1 - levenshtein(x, y) / Math.max(x.length, y.length)) * 100)
}

// Word by word, so a long shared surname cannot hide a different first name.
function compareNames(a, b) {
  const x = words(a)
  const y = words(b)
  if (!x.length || !y.length) return { verdict: 'mismatch', note: 'a name is blank' }
  if ([...x].sort().join(' ') === [...y].sort().join(' ')) return { verdict: 'match', note: 'same words' }
  if (x.join('') === y.join('')) return { verdict: 'match', note: 'spacing differs only' }
  const left = x.map(soundKey)
  const right = y.map(soundKey)
  for (let i = left.length - 1; i >= 0; i--) {
    const j = right.indexOf(left[i])
    if (j >= 0) { left.splice(i, 1); right.splice(j, 1) }
  }
  if (!left.length && !right.length) return { verdict: 'match', note: 'accepted spelling variant' }
  if (!left.length || !right.length) return { verdict: 'review', note: 'one name has an extra or missing word' }
  if (left.length === right.length) {
    const sortedLeft = [...left].sort()
    const sortedRight = [...right].sort()
    const isInitial = (s, t) => (s.length === 1 || t.length === 1) && s[0] === t[0]
    if (sortedLeft.every((w, i) => isInitial(w, sortedRight[i]))) return { verdict: 'review', note: 'initial used instead of full word' }
    if (left.length === 1 && levenshtein(left[0], right[0]) === 1) return { verdict: 'review', note: 'one letter differs' }
  }
  return { verdict: 'mismatch', note: 'different name' }
}

function verifyEntry({ identifier, name, sheetAmount, ecr, amountKey }) {
  const blank = { ecrName: '—', sheetAmount, ecrAmount: null, diff: null, similarity: null }
  if (!identifier) return { ...blank, status: 'Missing', reason: 'Wagesheet identifier is blank; cannot verify against ECR.' }
  const record = ecr.records.get(identifier)
  if (ecr.rejectedIds.has(identifier)) return { ...blank, status: 'Review required', reason: `Identifier ${identifier} is in the ECR but its row could not be read.` }
  if (!record) return { ...blank, status: 'Missing', reason: `Identifier ${identifier} was not found in the ECR.` }

  const ecrName = record.name
  const ecrAmount = Number(record[amountKey])
  const similarity = nameSimilarity(name, ecrName)
  const diff = Number((sheetAmount - ecrAmount).toFixed(2))
  const amountDiffers = Math.abs(diff) > AMOUNT_TOLERANCE
  const amountNote = amountDiffers ? ` Amount also differs: wagesheet ${money(sheetAmount)} vs ECR ${money(ecrAmount)} (${diffMoney(diff)}).` : ''
  const result = (status, reason) => ({ status, reason, ecrName, sheetAmount, ecrAmount, diff, similarity })
  const names = compareNames(name, ecrName)

  if (record.duplicate) return result('Review required', `Identifier ${identifier} appears more than once in the ECR.`)
  if (names.verdict === 'mismatch') return result('Name mismatch', `Wagesheet "${name}" vs ECR "${ecrName}".${amountNote}`)
  if (names.verdict === 'review') return result('Review required', `Check name (${names.note}): wagesheet "${name}" vs ECR "${ecrName}".${amountNote}`)
  if (record.repoName && compareNames(name, record.repoName).verdict !== 'match') {
    return result('Review required', `ECR name matches, but UAN Repository name is "${record.repoName}".${amountNote}`)
  }
  if (amountDiffers) return result('Amount mismatch', `Wagesheet ${money(sheetAmount)} vs ECR ${money(ecrAmount)}; difference ${diffMoney(diff)}.`)
  return result('Matched', `Identifier, name (${names.note}) and amount match.`)
}

function countStatuses(results, field) {
  return Object.fromEntries(['Matched', 'Name mismatch', 'Amount mismatch', 'Missing', 'Review required'].map(status =>
    [status, results.filter(r => r[field].status === status).length]))
}

function exportExcel(results, parsedMeta) {
  const detailHeaders = [
    'Employee', 'UAN', 'IP Number', 'Agency', 'State',
    'PF Status', 'PF Reason', 'PF ECR Name', 'Wagesheet PF', 'ECR EE Share', 'PF Difference', 'PF Name Similarity %',
    'ESIC Status', 'ESIC Reason', 'ESIC ECR Name', 'Wagesheet ESIC', 'ECR IP Contribution', 'ESIC Difference', 'ESIC Name Similarity %',
  ]
  const detailRows = results.map(r => [
    r.name, r.uan, r.ipNumber, r.agency, r.state,
    r.pf.status, r.pf.reason, r.pf.ecrName, r.pf.sheetAmount, r.pf.ecrAmount ?? '', r.pf.diff ?? '', r.pf.similarity ?? '',
    r.esic.status, r.esic.reason, r.esic.ecrName, r.esic.sheetAmount, r.esic.ecrAmount ?? '', r.esic.diff ?? '', r.esic.similarity ?? '',
  ])
  const pfCounts = countStatuses(results, 'pf')
  const esicCounts = countStatuses(results, 'esic')
  const summary = [
    ['PF & ESIC ECR Verification Report'],
    ['Matching policy', `Identifier exact match. ${NAME_POLICY} Amount tolerance ₹${AMOUNT_TOLERANCE.toFixed(2)}.`],
    ['PF records extracted', parsedMeta.pfCount],
    ['ESIC records extracted', parsedMeta.esicCount],
    ['PF parsing rows needing review', parsedMeta.pfRejected],
    ['ESIC parsing rows needing review', parsedMeta.esicRejected],
    ...parsedMeta.checks.map(c => ['Total check', c.note]),
    [],
    ['Status', 'PF Count', 'ESIC Count'],
    ...['Matched', 'Name mismatch', 'Amount mismatch', 'Missing', 'Review required'].map(s => [s, pfCounts[s], esicCounts[s]]),
    ['Total employees', results.length, results.length],
  ]
  const wb = XLSX.utils.book_new()
  const wsSummary = XLSX.utils.aoa_to_sheet(summary)
  wsSummary['!cols'] = [{ wch: 36 }, { wch: 100 }, { wch: 24 }]
  const wsDetail = XLSX.utils.aoa_to_sheet([detailHeaders, ...detailRows])
  wsDetail['!cols'] = detailHeaders.map((h, i) => ({ wch: [0, 6, 6, 18, 14, 18, 55, 25, 18, 18, 16, 20, 18, 55, 25, 18, 22, 16, 20][i] || 16 }))
  wsDetail['!autofilter'] = { ref: wsDetail['!ref'] }
  wsDetail['!freeze'] = { xSplit: 5, ySplit: 1 }
  // IDs are stored as text to prevent Excel converting them to scientific notation.
  for (let row = 1; row <= detailRows.length; row++) {
    for (const col of [1, 2]) {
      const cell = wsDetail[XLSX.utils.encode_cell({ r: row, c: col })]
      if (cell) { cell.t = 's'; cell.z = '@' }
    }
  }
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary')
  XLSX.utils.book_append_sheet(wb, wsDetail, 'Employee Verification')
  XLSX.writeFile(wb, 'pf-esic-verification-report.xlsx')
}

const StatusBadge = ({ status }) => (
  <span style={{
    ...(STATUS_STYLE[status] || STATUS_STYLE.Missing),
    padding: '4px 9px', borderRadius: 999, fontSize: 12, fontWeight: 600,
    whiteSpace: 'nowrap', display: 'inline-block',
  }}>{status}</span>
)

function PFESI() {
  const [files, setFiles] = useState({})
  const [loading, setLoading] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')
  const [error, setError] = useState('')
  const [results, setResults] = useState([])
  const [meta, setMeta] = useState(null)
  const [filter, setFilter] = useState('All')
  const [search, setSearch] = useState('')

  const ready = INPUTS.every(input => files[input.key])
  const pick = key => event => {
    const file = event.target.files?.[0]
    if (!file) return
    setFiles(prev => ({ ...prev, [key]: file }))
    setError('')
    setStatusMsg('')
    setResults([])
    setMeta(null)
  }

  const runCheck = async () => {
    if (!ready) return
    setLoading(true)
    setError('')
    setResults([])
    setMeta(null)
    try {
      setStatusMsg('Reading wagesheet...')
      const employees = await parseWagesheet(files.wagesheet)
      if (!employees.length) throw new Error('No employee rows found. Check the Excel headers.')
      if (employees.some(e => !e.name)) throw new Error('One or more wagesheet rows have a blank employee name.')
      const [pfDoc, esicDoc] = await Promise.all([
        extractPdfText(files.pf, 'PF ECR', setStatusMsg),
        extractPdfText(files.esic, 'ESIC ECR', setStatusMsg),
      ])
      setStatusMsg('Parsing ECR records...')
      const pf = parsePfText(pfDoc.text)
      const esic = parseEsicText(esicDoc.text)
      if (!pf.records.size) throw new Error('No PF records were extracted. Check that the PF ECR was uploaded in the right box.')
      if (!esic.records.size) throw new Error('No ESIC records were extracted. Check that the ESIC ECR was uploaded in the right box.')
      const checks = [
        controlCheck('PF', pf, 'eeShare', PF_TOTAL, pfDoc.text),
        controlCheck('ESIC', esic, 'ipContribution', ESIC_TOTAL, esicDoc.text),
      ]
      setStatusMsg('Verifying employee identifiers, names, and amounts...')
      const verified = employees.map(emp => ({
        ...emp,
        pf: verifyEntry({ identifier: emp.uan, name: emp.name, sheetAmount: emp.pfAmount, ecr: pf, amountKey: 'eeShare' }),
        esic: verifyEntry({ identifier: emp.ipNumber, name: emp.name, sheetAmount: emp.esicAmount, ecr: esic, amountKey: 'ipContribution' }),
      }))
      setResults(verified)
      const nextMeta = { pfCount: pf.records.size, esicCount: esic.records.size, pfRejected: pf.rejected.length, esicRejected: esic.rejected.length, checks, usedOcr: pfDoc.usedOcr || esicDoc.usedOcr }
      setMeta(nextMeta)
      setStatusMsg(`Verification complete: ${verified.length} employees. Extracted ${pf.records.size} PF and ${esic.records.size} ESIC records.`)
    } catch (err) {
      console.error(err)
      setError(err?.message || 'Unable to process files.')
      setStatusMsg('')
    } finally {
      setLoading(false)
    }
  }

  const filteredResults = useMemo(() => {
    const q = search.trim().toLowerCase()
    return results.filter(r => {
      const matches = !q || [r.name, r.uan, r.ipNumber, r.agency, r.state].some(v => String(v ?? '').toLowerCase().includes(q))
      const statusMatch = filter === 'All' || r.pf.status === filter || r.esic.status === filter
      return matches && statusMatch
    })
  }, [results, filter, search])

  const summary = useMemo(() => ({
    total: results.length,
    pf: countStatuses(results, 'pf'),
    esic: countStatuses(results, 'esic'),
    employeesWithIssues: results.filter(r => r.pf.status !== 'Matched' || r.esic.status !== 'Matched').length,
  }), [results])

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <h2 style={{ margin: 0, fontSize: 25, color: '#1a1f36' }}>PF & ESIC Verification</h2>
        <p style={{ margin: '7px 0 0', color: '#5f6368', fontSize: 14 }}>
          Upload a vendor wagesheet and both ECR PDFs. Data is extracted and verified in your browser.
        </p>
      </header>

      <div style={styles.grid}>
        {INPUTS.map(input => {
          const file = files[input.key]
          return <label key={input.key} style={{ ...styles.uploadCard, borderColor: file ? '#1a73e8' : '#dadce0' }}>
            <div style={{ fontWeight: 650, marginBottom: 5 }}>{input.label}</div>
            <div style={{ fontSize: 12, color: '#5f6368', marginBottom: 10 }}>{input.hint}</div>
            <input type="file" accept={input.accept} onChange={pick(input.key)} style={{ width: '100%', fontSize: 13 }} />
            {file && <div style={{ marginTop: 8, fontSize: 12, color: '#137333' }}>Selected: {file.name}</div>}
          </label>
        })}
      </div>

      <div style={styles.actions}>
        <button disabled={!ready || loading} onClick={runCheck} style={{ ...styles.primaryBtn, opacity: !ready || loading ? .55 : 1 }}>
          {loading ? 'Processing…' : 'Run verification'}
        </button>
        {results.length > 0 && <button onClick={() => exportExcel(results, meta)} style={styles.secondaryBtn}>Download Excel report</button>}
        {statusMsg && <span role="status" style={{ fontSize: 13, color: '#1a73e8' }}>{statusMsg}</span>}
      </div>
      {error && <div role="alert" style={styles.errorBox}>{error}</div>}

      {results.length > 0 && <>
        <div style={styles.kpiRow}>
          <Kpi label="Employees" value={summary.total} />
          <Kpi label="Employees with issues" value={summary.employeesWithIssues} color="#b3261e" />
          <Kpi label="PF matched" value={summary.pf.Matched} color="#137333" />
          <Kpi label="ESIC matched" value={summary.esic.Matched} color="#137333" />
          <Kpi label="PF exceptions" value={summary.total - summary.pf.Matched} color="#b06000" />
          <Kpi label="ESIC exceptions" value={summary.total - summary.esic.Matched} color="#b06000" />
        </div>
        <div style={styles.summaryTableWrap}>
          <table style={styles.table}>
            <thead><tr>{['Status', 'PF count', 'ESIC count'].map(h => <th style={styles.th} key={h}>{h}</th>)}</tr></thead>
            <tbody>{['Matched', 'Name mismatch', 'Amount mismatch', 'Missing', 'Review required'].map(status =>
              <tr key={status}><td style={styles.td}><StatusBadge status={status} /></td><td style={styles.td}>{summary.pf[status]}</td><td style={styles.td}>{summary.esic[status]}</td></tr>
            )}</tbody>
          </table>
          {meta && <div style={styles.metaNote}>Records read{meta.usedOcr ? ' (OCR used, verify against the PDF)' : ''}: PF {meta.pfCount}, ESIC {meta.esicCount}. Rows needing parser review: PF {meta.pfRejected}, ESIC {meta.esicRejected}.
            {meta.checks.map(c => <div key={c.note} style={{ color: c.ok ? '#137333' : '#b3261e' }}>{c.note}</div>)}
          </div>}
        </div>

        <div style={styles.toolbar}>
          <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
            {STATUSES.map(tab => <button key={tab} onClick={() => setFilter(tab)} style={{ ...styles.filterBtn, background: filter === tab ? '#1a73e8' : '#fff', color: filter === tab ? '#fff' : '#3c4043', borderColor: filter === tab ? '#1a73e8' : '#dadce0' }}>{tab}</button>)}
          </div>
          <input type="search" placeholder="Search employee, UAN, IP, agency..." value={search} onChange={e => setSearch(e.target.value)} style={styles.searchInput} />
        </div>

        <div style={styles.tableWrap}>
          <table style={styles.table}>
            <thead><tr>{['Employee', 'Agency / State', 'UAN', 'PF Verdict', 'PF Amount (Sheet / ECR)', 'IP Number', 'ESIC Verdict', 'ESIC Amount (Sheet / ECR)'].map(h => <th style={styles.th} key={h}>{h}</th>)}</tr></thead>
            <tbody>
              {filteredResults.map(r => <tr key={r.id} style={styles.tr}>
                <td style={styles.td}><strong>{r.name}</strong></td>
                <td style={styles.td}>{r.agency || '—'}<div style={styles.subNote}>{r.state}</div></td>
                <td style={styles.td}>{r.uan || '—'}</td>
                <td style={styles.td}><StatusBadge status={r.pf.status} /><div style={styles.subNote}>{r.pf.reason}</div></td>
                <td style={styles.td}>{money(r.pf.sheetAmount)} / {money(r.pf.ecrAmount)}{r.pf.status === 'Amount mismatch' && <div style={{ ...styles.subNote, color: '#b3261e' }}>Difference: {diffMoney(r.pf.diff)}</div>}</td>
                <td style={styles.td}>{r.ipNumber || '—'}</td>
                <td style={styles.td}><StatusBadge status={r.esic.status} /><div style={styles.subNote}>{r.esic.reason}</div></td>
                <td style={styles.td}>{money(r.esic.sheetAmount)} / {money(r.esic.ecrAmount)}{r.esic.status === 'Amount mismatch' && <div style={{ ...styles.subNote, color: '#b3261e' }}>Difference: {diffMoney(r.esic.diff)}</div>}</td>
              </tr>)}
              {!filteredResults.length && <tr><td colSpan={8} style={{ ...styles.td, textAlign: 'center', padding: 24 }}>No records match this filter.</td></tr>}
            </tbody>
          </table>
        </div>
        <p style={styles.policy}>Name policy: {NAME_POLICY} Amount tolerance: ₹{AMOUNT_TOLERANCE.toFixed(2)}.</p>
      </>}
    </div>
  )
}

function Kpi({ label, value, color = '#202124' }) {
  return <div style={styles.kpiCard}><div style={styles.kpiLabel}>{label}</div><div style={{ ...styles.kpiVal, color }}>{value}</div></div>
}

const styles = {
  page: { maxWidth: 1400, margin: '0 auto', padding: 24, fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif', color: '#202124' },
  header: { marginBottom: 20 },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14 },
  uploadCard: { display: 'block', padding: 16, border: '1.5px dashed #dadce0', borderRadius: 10, background: '#f8f9fa', cursor: 'pointer' },
  actions: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 18 },
  primaryBtn: { background: '#1a73e8', color: '#fff', border: 0, padding: '10px 20px', borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: 'pointer' },
  secondaryBtn: { background: '#fff', color: '#1a73e8', border: '1px solid #1a73e8', padding: '9px 18px', borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: 'pointer' },
  errorBox: { marginTop: 14, padding: '10px 14px', borderRadius: 8, background: '#fce8e6', color: '#b3261e', fontSize: 13 },
  kpiRow: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginTop: 28 },
  kpiCard: { padding: 14, borderRadius: 10, border: '1px solid #e0e0e0', background: '#fff' },
  kpiLabel: { fontSize: 12, color: '#5f6368', marginBottom: 4 },
  kpiVal: { fontSize: 22, fontWeight: 700 },
  summaryTableWrap: { marginTop: 16, maxWidth: 520, border: '1px solid #e0e0e0', borderRadius: 10, overflow: 'hidden' },
  metaNote: { padding: 12, fontSize: 12, color: '#5f6368', background: '#f8f9fa' },
  toolbar: { display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, margin: '18px 0 12px' },
  filterBtn: { padding: '6px 12px', borderRadius: 999, border: '1px solid #dadce0', fontSize: 13, cursor: 'pointer' },
  searchInput: { padding: '8px 12px', borderRadius: 8, border: '1px solid #dadce0', fontSize: 13, minWidth: 240 },
  tableWrap: { overflowX: 'auto', border: '1px solid #e0e0e0', borderRadius: 10, background: '#fff' },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 1100 },
  th: { textAlign: 'left', padding: '11px 12px', background: '#f8f9fa', borderBottom: '1px solid #e0e0e0', fontWeight: 600, whiteSpace: 'nowrap' },
  tr: { borderBottom: '1px solid #f1f3f4' },
  td: { padding: '10px 12px', verticalAlign: 'top' },
  subNote: { fontSize: 11, color: '#5f6368', marginTop: 5, lineHeight: 1.45, maxWidth: 300 },
  policy: { marginTop: 14, fontSize: 12, color: '#5f6368', lineHeight: 1.5 },
}

export default PFESI