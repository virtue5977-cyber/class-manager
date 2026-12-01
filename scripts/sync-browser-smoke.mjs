#!/usr/bin/env node
// 여러 PC 동기화(1.0.2)를 실제 Chromium에서 PC 두 대로 흉내 낸다(S9).
// 사용: node scripts/sync-browser-smoke.mjs   (전역 playwright + chromium, esbuild는 vite와 함께 설치됨)
//
// - PC 두 대 = 브라우저 컨텍스트 둘 + 출처(포트) 둘: IndexedDB·localStorage가 따로다.
// - 드라이브는 node 쪽 메모리 가짜 드라이브(src/lib/sync/fakeDrive.ts) 하나. 두 페이지 모두 1.0.1 exe의
//   GoogleBridge(api/uploadResumable/download) 모양을 주입받아 http로 그것을 부른다(같은 드라이브를 함께 쓴다).
// - 열쇠 보관(desktop.vault)은 페이지마다 localStorage에 두는 가짜. 실제 VaultGate·App이 그것으로 DB를 연다.
// - 자료는 모두 가상. 실패가 하나라도 있으면 종료 코드 1.
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const t0 = Date.now()
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a)

// ---------- 가상 자료(드라이브 바이트에 나오면 안 되는 글) ----------
const PASS1 = '가상교사암호구-첫PC-2026'
const PASS2 = '가상교사암호구-둘째PC-2026'
const NAMES1 = ['가상학생가나', '가상학생다라', '가상학생마바']
const NAMES2 = ['가상학생자차']
const SECRETS = [
  '가상학생', ...NAMES1, ...NAMES2, '가상보호자사아', '010-0000-1111',
  '가상 사유 첫PC', '가상 사유 둘째PC', '가상 상담 노트', '첫PC 판 가상 본문', '둘째PC 판 가상 본문', '가상첨부표식', '가상 둘째PC 메모',
  PASS1, PASS2,
]

// ---------- node 쪽 가짜 드라이브 ----------
const tmp = mkdtempSync(path.join(tmpdir(), 'sync-smoke-'))
const fdOut = path.join(tmp, 'fakeDrive.mjs')
await build({ entryPoints: [path.join(root, 'src/lib/sync/fakeDrive.ts')], bundle: true, format: 'esm', platform: 'node', outfile: fdOut, logLevel: 'error' })
const { fakeDrive } = await import(pathToFileURL(fdOut).href)
// 드라이브 서버 시각: 실제 시계, 같은 ms면 1ms씩 늘려 단조 증가
let lastT = 0
const drive = fakeDrive({ now: () => { lastT = Math.max(Date.now(), lastT + 1); return new Date(lastT).toISOString() } })

// 1.0.1 exe 허용 목록: /drive/v3/files, /drive/v3/files/<id>, upload/drive/v3/files[/<id>], id = ^[A-Za-z0-9_-]{10,200}$
const ID_RE = /^[A-Za-z0-9_-]{10,200}$/
const allowViolations = []
const callCount = { api: 0, upload: 0, download: 0 }
/** 드라이브로 보낸 모든 본문(업로드 바이트·api JSON). 덮어써 사라진 옛 바이트도 검사하려고 남긴다. */
const sentLog = []
function checkApiUrl(method, url) {
  const u = new URL(url, 'https://www.googleapis.com')
  const m = /^\/drive\/v3\/files(?:\/([^/]+))?$/.exec(u.pathname)
  if (!m || (m[1] !== undefined && !ID_RE.test(m[1]))) allowViolations.push(`${method} ${u.pathname}`)
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) allowViolations.push(`method ${method}`)
}

const readBody = (req) => new Promise((res, rej) => { const cs = []; req.on('data', (c) => cs.push(c)); req.on('end', () => res(Buffer.concat(cs))); req.on('error', rej) })
async function driveHandler(req, res) {
  const u = new URL(req.url, 'http://x')
  const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }
  if (u.pathname === '/drive/api') {
    callCount.api++
    const raw = await readBody(req)
    sentLog.push({ label: 'api body', bytes: raw })
    const { method, url, body } = JSON.parse(raw.toString('utf8'))
    checkApiUrl(method, url)
    const r = await drive.api(method, url, body)
    if (r.bytes) return json({ status: r.status, bytesB64: Buffer.from(r.bytes).toString('base64') })
    return json(r)
  }
  if (u.pathname === '/drive/upload') {
    callCount.upload++
    const fileId = u.searchParams.get('fileId') || undefined
    if (fileId !== undefined && !ID_RE.test(fileId)) allowViolations.push(`upload id ${fileId}`)
    const meta = JSON.parse(decodeURIComponent(req.headers['x-meta']))
    const buf = await readBody(req)
    sentLog.push({ label: `upload ${meta.name ?? fileId}`, bytes: Buffer.concat([Buffer.from(req.headers['x-meta'], 'utf8'), buf]) })
    const bytes = new Uint8Array(buf)
    return json(await drive.uploadResumable(meta, bytes, fileId))
  }
  if (u.pathname.startsWith('/drive/download/')) {
    callCount.download++
    const id = decodeURIComponent(u.pathname.slice('/drive/download/'.length))
    if (!ID_RE.test(id)) allowViolations.push(`download id ${id}`)
    const r = await drive.download(id)
    if (!r.ok) return json(r)
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-ok': '1' })
    return res.end(Buffer.from(r.bytes))
  }
  res.writeHead(404); res.end()
}

// ---------- 페이지 쪽 번들: 가짜 desktop + 실제 App(VaultGate) + 시험 도우미 ----------
const entry = `
import './src/styles.css'
import { createRoot } from 'react-dom/client'
import App from './src/App'
import { openVaultDb } from './src/lib/vault/vaultDb'
import { createNewVaultDb, markComplete } from './src/lib/vault/migrate'
import { buildVaultPayload, newDek, passKeyRaw, newRecoveryCode, recoveryKeyRaw } from './src/lib/vault/keys'
import { fromBase64 } from './src/lib/backup/crypto'
import { storeBackupKey } from './src/lib/backup/service'
import { readRaw } from './src/lib/vault/middleware'
import { canonicalJson } from './src/lib/vault/canon'
import { createClass, saveStudent, emptyStudent } from './src/lib/roster/roster'
import { createNote, attachFile, readFile, saveNoteContent } from './src/lib/notes/notes'
import { saveAttendance } from './src/lib/attendance/attendance'
import { getSyncRunState, onSyncState } from './src/lib/sync/runner'
import { getSyncState } from './src/lib/sync/state'
import { SYNC_TABLES, syncableRow } from './src/lib/sync/tables'
import { BASE_SCOPES } from './src/lib/google/google'

const ITER = 100_000
const VKEY = 'smokeFakeVault'
const enc = new TextEncoder()
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const hex = async (bytes) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((x) => x.toString(16).padStart(2, '0')).join('')

// GoogleBridge(1.0.1 exe 모양): node 쪽 한 드라이브로 보낸다
const google = {
  status: async () => ({ client: true, connected: true, email: 'teacher@example.com', scopes: BASE_SCOPES }),
  login: async () => true, logout: async () => true, setClient: async () => true,
  async api(method, url, body) {
    const j = await (await fetch('/drive/api', { method: 'POST', body: JSON.stringify({ method, url, body }) })).json()
    return j.bytesB64 !== undefined ? { status: j.status, bytes: b64(j.bytesB64) } : j
  },
  async uploadResumable(meta, bytes, fileId) {
    const q = fileId ? '?fileId=' + encodeURIComponent(fileId) : ''
    return (await fetch('/drive/upload' + q, { method: 'POST', headers: { 'x-meta': encodeURIComponent(JSON.stringify(meta)) }, body: bytes })).json()
  },
  async download(fileId) {
    const r = await fetch('/drive/download/' + encodeURIComponent(fileId))
    if (r.headers.get('x-ok') === '1') return { ok: true, bytes: new Uint8Array(await r.arrayBuffer()) }
    return r.json()
  },
}
// 열쇠 보관(main 프로세스의 vault.json 자리): 이 출처의 localStorage
const vault = {
  async status() {
    const p = JSON.parse(localStorage.getItem(VKEY) || 'null')
    if (!p) return { state: 'none' }
    const { dekB64, ...pub } = p
    return { state: 'ok', vault: pub, dekB64, dpapiAvailable: true }
  },
  unlockDpapi: async () => null,
  readBackup: async () => null,
  async store(p) { localStorage.setItem(VKEY, JSON.stringify(p)); return true },
}
const current = () => JSON.parse(localStorage.getItem(VKEY))

const events = []
onSyncState((e) => events.push({ state: e.state, result: e.result ?? null, error: e.error ? String(e.error) : null }))

/** 지금 vault가 가리키는 DB를 따로 연다(앱과 같은 출처의 두 번째 연결). 다 쓰면 닫는다. */
async function withDb(fn) {
  const p = current()
  const db = openVaultDb(p.dbName, fromBase64(p.dekB64))
  await db.open()
  try { return await fn(db) } finally { db.close() }
}

function view(t, r) {
  const { _enc, _broken, ...rest } = r
  if (t === 'note_files') { const { data, chunks, ...meta } = rest; return meta }
  return rest
}
const attBytes = () => {
  const bytes = new Uint8Array(9 * 1024 * 1024)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff
  bytes.set(enc.encode('가상첨부표식 가상학생가나'), 0)
  return bytes
}

window.t = {
  /** 이 PC의 vault(새 열쇠·새 DB)와 가상 자료를 만들고 실제 App을 붙인다. */
  async boot({ pass, computerName, seed }) {
    window.desktop = { shell: 9, google, vault, device: { info: async () => ({ computerName, exePath: '' }) } }
    if (!localStorage.getItem(VKEY)) {
      const { dek, keyId } = newDek()
      const db = await createNewVaultDb(dek, keyId)
      await markComplete(db, dek, keyId)
      const salt = crypto.getRandomValues(new Uint8Array(16))
      const raw = await passKeyRaw(pass, salt, ITER)
      await storeBackupKey(db, { salt, iter: ITER, raw })
      const rsalt = crypto.getRandomValues(new Uint8Array(16))
      const payload = buildVaultPayload({ keyId, dek, passRaw: raw, passSalt: salt, passIter: ITER, recoveryRaw: await recoveryKeyRaw(newRecoveryCode(), rsalt), recoverySalt: rsalt })
      for (const c of seed.classes) {
        const k = await createClass(db, c.klass)
        for (const [i, name] of c.students.entries()) {
          await saveStudent(db, k.id, { ...emptyStudent(i + 1, name), phone: '010-0000-1111', guardian_name: '가상보호자사아' })
        }
      }
      for (const title of seed.notes) await createNote(db, title, [{ id: 'b1', type: 'p', text: title + ' 본문 ' + seed.classes[0].students[0] }])
      db.close()
      await vault.store(payload)
    }
    createRoot(document.getElementById('root')).render(<App />)
    return { keyId: current().keyId, dbName: current().dbName }
  },
  vaultInfo: () => ({ keyId: current().keyId, dbName: current().dbName }),
  async dbNames() { return (await indexedDB.databases()).map((d) => d.name).sort() },
  runState: () => ({ state: getSyncRunState().state, n: events.length }),
  eventsSince: (n) => events.slice(n),
  syncState: () => withDb(async (db) => { const s = await getSyncState(db); return { enabled: s.enabled, firstMergeDone: s.firstMergeDone, rootId: s.rootId, deviceId: s.deviceId, pendingUpload: !!s.pendingUpload } }),
  recoveryPending: () => withDb(async (db) => !!(await db.device_local.get('recoveryCodePending'))),

  // ---- 자료 쓰기(페이지 호출) ----
  async addNoteWithAttachment() {
    return withDb(async (db) => {
      const n = await createNote(db, '가상 상담 노트', [{ id: 'b1', type: 'p', text: '가상학생가나 상담 내용' }])
      const bytes = attBytes()
      const f = await attachFile(db, n.id, { name: '가상첨부.bin', mime: 'application/octet-stream', bytes })
      await saveNoteContent(db, n.id, { title: '가상 상담 노트', blocks: [{ id: 'b1', type: 'p', text: '가상학생가나 상담 내용' }, { id: 'b2', type: 'file', file_id: f.id, text: '가상첨부.bin' }] })
      return { noteId: n.id, fileId: f.id, size: bytes.length, sha: await hex(bytes) }
    })
  },
  async editNote(noteId, text) {
    return withDb(async (db) => {
      const n = await db.notes.get(noteId)
      await saveNoteContent(db, noteId, { title: n.title, blocks: [{ id: 'b1', type: 'p', text }, ...n.blocks.filter((b) => b.type === 'file')] })
      return (await db.notes.get(noteId)).updated_at
    })
  },
  async addAttendance(studentName, date, reason) {
    return withDb(async (db) => {
      const s = (await db.students.toArray()).find((x) => x.name === studentName && !x.deleted)
      if (!s) throw new Error('no student ' + studentName)
      const r = await saveAttendance(db, { student_id: s.id, date, kind: '결석', category: '질병', period: null, reason, evidence_type: null, memo: '' })
      return { id: r.id, studentId: s.id }
    })
  },
  async attendanceAt(studentName, date) {
    return withDb(async (db) => {
      const s = (await db.students.toArray()).find((x) => x.name === studentName && !x.deleted)
      const rows = (await db.attendance.toArray()).filter((r) => s && r.student_id === s.id && r.date === date)
      return rows.map((r) => ({ id: r.id, kind: r.kind, reason: r.reason, deleted: !!r.deleted })).sort((a, b) => (a.id < b.id ? -1 : 1))
    })
  },
  async notesView(noteId) {
    return withDb(async (db) => {
      const all = await db.notes.toArray()
      const main = all.find((n) => n.id === noteId)
      const copies = all.filter((n) => typeof n.conflict_of === 'string' && !n.deleted)
      const text = (n) => n.blocks.filter((b) => b.type === 'p').map((b) => b.text).join('|')
      return { main: main && { text: text(main), deleted: !!main.deleted }, copies: copies.map((c) => ({ id: c.id, conflict_of: c.conflict_of, title: c.title, text: text(c) })) }
    })
  },
  async fileSha(fileId) {
    return withDb(async (db) => { const f = await readFile(db, fileId); return { size: f.bytes.length, sha: await hex(f.bytes), name: f.name } })
  },
  /** 동기화 표(이 PC 전용 칸 뺌)를 표마다 정규 JSON으로. 첨부 내용은 note_files 행마다 SHA-256. */
  async tables() {
    return withDb(async (db) => {
      const out = {}
      for (const t of SYNC_TABLES) {
        const rows = (await db.table(t).toArray()).filter((r) => syncableRow(t, r)).map((r) => view(t, r)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        out[t] = rows.map((r) => [r.id, canonicalJson(r)])
      }
      out['note_files:content'] = []
      for (const f of (await db.note_files.toArray()).filter((f) => !f.deleted)) {
        try { out['note_files:content'].push([f.id, await hex((await readFile(db, f.id)).bytes)]) } catch (e) { out['note_files:content'].push([f.id, 'unreadable']) }
      }
      out['note_files:content'].sort((a, b) => (a[0] < b[0] ? -1 : 1))
      return out
    })
  },
  /** 이 PC DB의 원시 행(암호문)에 가상 이름이 평문으로 남았는지(참고용) */
  async rawHasPlain(words) {
    return withDb(async (db) => {
      const dec = new TextDecoder()
      let text = ''
      for (const t of ['students', 'notes', 'attendance']) for (const r of await readRaw(db, t)) text += JSON.stringify({ ...r, _enc: undefined }) + dec.decode(r._enc)
      return words.filter((w) => text.includes(w))
    })
  },
}
`

const out = await build({
  stdin: { contents: entry, resolveDir: root, loader: 'tsx', sourcefile: 'sync-smoke-entry.tsx' },
  bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022', outdir: path.join(tmp, 'out'),
  jsx: 'automatic',
  define: {
    'import.meta.env.MODE': '"production"', 'import.meta.env.DEV': 'false',
    __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version), __SINGLE__: 'false',
  },
  loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' },
  logLevel: 'error',
  plugins: [{
    name: 'vite-query',
    setup(b) {
      b.onResolve({ filter: /\?(raw|url)$/ }, (a) => ({ path: path.resolve(a.resolveDir, a.path.replace(/\?(raw|url)$/, '')), namespace: a.path.endsWith('?raw') ? 'raw' : 'url' }))
      b.onLoad({ filter: /.*/, namespace: 'raw' }, (a) => ({ contents: readFileSync(a.path, 'utf8'), loader: 'text' }))
      b.onLoad({ filter: /.*/, namespace: 'url' }, (a) => ({ contents: readFileSync(a.path), loader: 'dataurl' }))
    },
  }],
})
const js = out.outputFiles.find((f) => f.path.endsWith('.js')).text
const css = out.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? ''
const html = '<!doctype html><html lang="ko"><meta charset="utf-8"><link rel="stylesheet" href="/b.css"><body><div id="root"></div><script src="/b.js"></script></body></html>'

function serve() {
  const s = createServer((req, res) => {
    if (req.url.startsWith('/drive/')) { driveHandler(req, res).catch((e) => { res.writeHead(500); res.end(String(e)) }); return }
    if (req.url === '/b.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(js) }
    else if (req.url === '/b.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(css) }
    else { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html) }
  })
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)))
}
// 출처가 달라야 DB가 따로다: 포트 둘
const servers = [await serve(), await serve()]
const origin = (i) => `http://127.0.0.1:${servers[i].address().port}`

// ---------- 확인 기록 ----------
const results = []
const check = (label, ok, detail = '') => {
  results.push({ label, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`)
}

let chromium
try {
  ;({ chromium } = createRequire(import.meta.url)('playwright'))
} catch {
  console.error('playwright가 없습니다: npm i -g playwright && npx playwright install chromium')
  process.exit(2)
}

const browser = await chromium.launch()
let pageErrors = 0
const SETTINGS = '#/settings?tab=google&section=sync'

async function openPc(i, name, opts) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ko-KR', acceptDownloads: false })
  const page = await ctx.newPage()
  page.setDefaultTimeout(60_000)
  page.on('pageerror', (e) => { pageErrors++; console.log(`${name} pageerror:`, e.message) })
  page.on('console', (m) => { if (m.type() === 'error') console.log(`${name} console.error:`, m.text().slice(0, 300)) })
  await page.goto(`${origin(i)}/${SETTINGS}`)
  const info = await page.evaluate((o) => window.t.boot(o), opts)
  await page.locator('#sync').waitFor()
  return { name, page, ctx, ...info }
}

/** UI: '지금 동기화'를 눌러 한 번 돌리고 결과를 기다린다(자동 실행이 도는 중이면 끝난 뒤 누른다). */
async function syncNow(pc) {
  const p = pc.page
  const btn = p.getByRole('button', { name: '지금 동기화' })
  await btn.waitFor()
  for (let i = 0; i < 600 && (await p.evaluate(() => window.t.runState().state)) === 'running'; i++) await p.waitForTimeout(100)
  const before = (await p.evaluate(() => window.t.runState())).n
  await btn.click()
  const h = await p.waitForFunction((n) => {
    const ev = window.t.eventsSince(n).filter((e) => e.state !== 'running')
    return ev.length ? ev[ev.length - 1] : null
  }, before, { timeout: 120_000 })
  const e = await h.jsonValue()
  const r = e.result ?? { ok: false, error: e.error }
  return { ok: r.ok, error: r.error, pulled: r.pulled, merged: r.merged, conflicts: r.conflicts, uploaded: r.uploaded, files: r.files, warnings: r.warnings }
}
const fmt = (r) => `ok=${r.ok}${r.error ? ` err=${r.error}` : ''} pulled=${r.pulled} merged=${r.merged} conflicts=${r.conflicts} uploaded=${r.uploaded} files=${JSON.stringify(r.files)}${r.warnings?.length ? ` warn=${r.warnings.join(',')}` : ''}`

const driveFiles = () => [...drive.files.values()].map((f) => ({ id: f.id, name: f.name, kind: f.appProperties.watson, props: f.appProperties, size: f.bytes?.length ?? 0, parents: f.parents }))

try {
  console.log('browser:', browser.version())
  // ===== 1. 첫 PC 켜기(UI) =====
  const pc1 = await openPc(0, 'PC1', {
    pass: PASS1, computerName: '가상교무실PC',
    seed: { classes: [{ klass: { school_year: 2026, grade: 2, class_no: 1 }, students: NAMES1 }], notes: ['가상 학급회의록'] },
  })
  log('PC1 booted', pc1.keyId.slice(0, 8), pc1.dbName)
  await pc1.page.getByRole('button', { name: '여러 PC 동기화 켜기' }).click()
  await pc1.page.getByLabel('이 PC의 백업 암호구').fill(PASS1)
  await pc1.page.getByRole('button', { name: '켜기', exact: true }).click()
  await pc1.page.getByText('첫 PC로 켰습니다').waitFor()
  await pc1.page.getByRole('button', { name: '지금 동기화' }).waitFor()
  log('PC1 enabled')
  {
    const fs = driveFiles()
    check('PC1 first: one root, one key file, one .wsync', fs.filter((f) => f.kind === 'root').length === 1 && fs.filter((f) => f.kind === 'key').length === 1 && fs.filter((f) => f.kind === 'device').length === 1,
      fs.map((f) => `${f.kind}:${f.name}`).join(', '))
    const st = await pc1.page.evaluate(() => window.t.syncState())
    check('PC1 first: sync state enabled + firstMergeDone', st.enabled && st.firstMergeDone)
  }

  // ===== 2. 둘째 PC 켜기: 다른 keyId → 드라이브 암호구 → 다시 암호화 → 복구 코드 → 다시 열기 → 처음 합치기(UI) =====
  const pc2 = await openPc(1, 'PC2', {
    pass: PASS2, computerName: '가상집PC',
    seed: { classes: [{ klass: { school_year: 2026, grade: 3, class_no: 2 }, students: NAMES2 }], notes: ['가상 둘째PC 메모'] },
  })
  log('PC2 booted', pc2.keyId.slice(0, 8), pc2.dbName)
  check('PC2 starts with a different keyId and its own DB', pc2.keyId !== pc1.keyId && pc2.dbName !== pc1.dbName)
  await pc2.page.getByRole('button', { name: '여러 PC 동기화 켜기' }).click()
  await pc2.page.getByLabel('이 PC의 백업 암호구').fill(PASS2)
  await pc2.page.getByRole('button', { name: '켜기', exact: true }).click()
  // PC2 암호구로는 드라이브 열쇠가 안 열린다 → 드라이브 암호구(첫 PC의 것)를 묻는다
  const dp = pc2.page.getByLabel('드라이브 암호구(첫 PC의 백업 암호구)')
  await dp.waitFor()
  await dp.fill(PASS1)
  await pc2.page.getByRole('button', { name: '확인', exact: true }).click()
  const codeEl = pc2.page.getByTestId('sync-recovery-code')
  await codeEl.waitFor({ timeout: 120_000 })
  const code = (await codeEl.textContent()).trim()
  check('PC2 rekey: recovery-code dialog shows a new code', /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/.test(code), code.replace(/[A-Z0-9]/g, 'X'))
  const afterRekey = await pc2.page.evaluate(() => window.t.vaultInfo())
  check('PC2 rekey: vault now holds the drive keyId (PC1 key) and a new DB', afterRekey.keyId === pc1.keyId && afterRekey.dbName !== pc2.dbName, `${afterRekey.keyId.slice(0, 8)} ${afterRekey.dbName}`)
  // final review I1: 다시 암호화 뒤 곧바로 새 DB로 다시 열고, 코드는 새 DB 위에서 보인다(확인은 다시 열지 않는다)
  check('PC2 rekey: code is shown on the reopened new DB (pending flag readable there)', await pc2.page.evaluate(() => window.t.recoveryPending()))
  await pc2.page.getByRole('button', { name: '적어 두었습니다', exact: true }).click()
  await codeEl.waitFor({ state: 'detached' })
  check('PC2 rekey: confirming clears the pending flag on the open new DB', !(await pc2.page.evaluate(() => window.t.recoveryPending())))
  log('PC2 rekeyed + reopen')
  await pc2.page.getByRole('heading', { name: '처음 합치기' }).waitFor()
  await pc2.page.getByRole('table', { name: '양쪽 자료 수' }).waitFor()
  const countsText = (await pc2.page.getByRole('table', { name: '양쪽 자료 수' }).innerText()).replace(/\s+/g, ' ')
  check('PC2 first-merge screen counts (PC 1 class/1 student, drive 1 class/3 students)', /학급 1 1/.test(countsText) && /학생 1 3/.test(countsText), countsText)
  const dbs2 = await pc2.page.evaluate(() => window.t.dbNames())
  check('PC2 rekey: old DB deleted, new DB present', !dbs2.includes(pc2.dbName) && dbs2.includes(afterRekey.dbName), dbs2.join(','))
  await pc2.page.getByRole('button', { name: '합치기', exact: true }).click()
  await pc2.page.getByText('처음 합치기를 마쳤습니다.').waitFor({ timeout: 120_000 })
  await pc2.page.getByRole('button', { name: '지금 동기화' }).waitFor()
  check('PC2 after reopen: recovery-code pending flag cleared', !(await pc2.page.evaluate(() => window.t.recoveryPending())))
  check('PC2 after reopen: no RECOVERY_PENDING warning shown', (await pc2.page.getByText('새 복구 코드를 아직 보여 드리지 못했습니다').count()) === 0)
  const st2 = await pc2.page.evaluate(() => window.t.syncState())
  check('PC2: sync enabled + firstMergeDone after 합치기', st2.enabled && st2.firstMergeDone)
  log('PC2 merged')

  // PC1이 PC2 자료를 받는다
  log('PC1 sync', fmt(await syncNow(pc1)))

  // ===== 3. 9MB 첨부(PC1) =====
  const att = await pc1.page.evaluate(() => window.t.addNoteWithAttachment())
  const r1 = await syncNow(pc1)
  log('PC1 sync (attachment up)', fmt(r1))
  check('PC1 uploads the 9MB attachment (files.up = 1)', r1.ok && r1.files.up === 1)
  const wfiles = driveFiles().filter((f) => f.kind === 'file')
  check('Drive holds exactly one .wfile for the attachment (>= 9MB)', wfiles.length === 1 && wfiles[0].name.endsWith('.wfile') && wfiles[0].size >= 9 * 1024 * 1024, wfiles.map((f) => `${f.name} ${f.size}B`).join(', '))
  const r2 = await syncNow(pc2)
  log('PC2 sync (attachment down)', fmt(r2))
  check('PC2 downloads the attachment (files.down = 1)', r2.ok && r2.files.down === 1)
  const got = await pc2.page.evaluate((id) => window.t.fileSha(id), att.fileId)
  check('PC2 attachment bytes equal PC1 (SHA-256, 9MB)', got.size === att.size && got.sha === att.sha, `${got.size}B ${got.sha.slice(0, 12)}`)

  // ===== 4. 두 PC가 동기화 없이 함께 쓴다: 같은 출결 칸, 같은 노트 =====
  const DATE = '2026-11-30'
  const a1 = await pc1.page.evaluate(([n, d]) => window.t.addAttendance(n, d, '가상 사유 첫PC'), [NAMES1[0], DATE])
  const a2 = await pc2.page.evaluate(([n, d]) => window.t.addAttendance(n, d, '가상 사유 둘째PC'), [NAMES1[0], DATE])
  check('attendance: both PCs wrote the same (student, date, 결석) with different ids', a1.studentId === a2.studentId && a1.id !== a2.id)
  await pc1.page.evaluate(([id]) => window.t.editNote(id, '첫PC 판 가상 본문'), [att.noteId])
  await pc2.page.evaluate(([id]) => window.t.editNote(id, '둘째PC 판 가상 본문'), [att.noteId])

  // ===== 5. 안정될 때까지 번갈아 동기화 =====
  let stable = false
  let rounds = 0
  let conflictsSeen = 0
  for (; rounds < 8 && !stable; rounds++) {
    const x = await syncNow(pc1)
    const y = await syncNow(pc2)
    log(`round ${rounds + 1}  PC1 ${fmt(x)}`)
    log(`round ${rounds + 1}  PC2 ${fmt(y)}`)
    conflictsSeen += (x.conflicts ?? 0) + (y.conflicts ?? 0)
    if (!x.ok || !y.ok) continue
    const quiet = (r) => r.merged === 0 && r.uploaded === 0 && r.files.up === 0 && r.files.down === 0
    stable = rounds > 0 && quiet(x) && quiet(y)
  }
  check(`sync reaches a stable state (quiet round on both PCs) in ${rounds} rounds`, stable)
  check('at least one conflict was detected during the rounds', conflictsSeen > 0, `conflicts=${conflictsSeen}`)

  // ===== 6. 결과 확인 =====
  const att1 = await pc1.page.evaluate(([n, d]) => window.t.attendanceAt(n, d), [NAMES1[0], DATE])
  const att2 = await pc2.page.evaluate(([n, d]) => window.t.attendanceAt(n, d), [NAMES1[0], DATE])
  const live1 = att1.filter((r) => !r.deleted)
  const live2 = att2.filter((r) => !r.deleted)
  check('attendance: exactly one live row for the shared key on each PC, same id and reason on both',
    live1.length === 1 && live2.length === 1 && live1[0].id === live2[0].id && live1[0].reason === live2[0].reason,
    `PC1=${JSON.stringify(live1.map((r) => r.id.slice(0, 8)))} PC2=${JSON.stringify(live2.map((r) => r.id.slice(0, 8)))} rows=${att1.length}/${att2.length}`)

  const n1 = await pc1.page.evaluate((id) => window.t.notesView(id), att.noteId)
  const n2 = await pc2.page.evaluate((id) => window.t.notesView(id), att.noteId)
  const copyRe = new RegExp(`^conflict:${att.noteId.replace(/[-]/g, '\\-')}:[0-9a-f]{12}$`)
  const okCopies = (n) => n.copies.length === 1 && copyRe.test(n.copies[0].id) && n.copies[0].conflict_of === att.noteId
  check('note conflict: one copy conflict:<id>:<hash12> on each PC, same id', okCopies(n1) && okCopies(n2) && n1.copies[0].id === n2.copies[0].id, n1.copies.map((c) => c.id.replace(att.noteId, '<id>')).join(','))
  const texts = new Set([n1.main?.text, n1.copies[0]?.text])
  check('note conflict: winner + copy hold both edits, same winner on both PCs',
    texts.has('첫PC 판 가상 본문') && texts.has('둘째PC 판 가상 본문') && n1.main?.text === n2.main?.text, `winner=${n1.main?.text}`)

  // 노트함 '충돌 사본' 묶음(UI)
  for (const pc of [pc1, pc2]) {
    await pc.page.evaluate(() => { location.hash = '#/notes?group=conflict' })
    const grp = pc.page.getByRole('button', { name: '충돌 사본 묶음(노트 1개)' })
    await grp.waitFor()
    const items = await pc.page.getByRole('group', { name: '충돌 사본' }).locator('li').count()
    check(`${pc.name} 노트함: '충돌 사본' group shows the copy`, items === 1, `items=${items}`)
    await pc.page.evaluate((h) => { location.hash = h }, SETTINGS)
    await pc.page.getByRole('button', { name: '지금 동기화' }).waitFor()
  }

  // 동기화 표가 두 PC에서 같은가(이 PC 전용: device_local·meta·sync_rows·note_blobs 원시 행 제외, 첨부는 내용 해시로)
  const T1 = await pc1.page.evaluate(() => window.t.tables())
  const T2 = await pc2.page.evaluate(() => window.t.tables())
  const diffs = []
  let rowsTotal = 0
  for (const t of Object.keys(T1)) {
    const a = new Map(T1[t]); const b = new Map(T2[t] ?? [])
    rowsTotal += a.size
    const ids = new Set([...a.keys(), ...b.keys()])
    const bad = [...ids].filter((id) => a.get(id) !== b.get(id))
    if (bad.length) diffs.push(`${t}: ${bad.length} (${bad.slice(0, 3).map((id) => `${id.slice(0, 20)}${a.has(id) ? '' : '[PC1 없음]'}${b.has(id) ? '' : '[PC2 없음]'}`).join(', ')})`)
  }
  check(`synced tables equal on both PCs (${Object.keys(T1).length - 1} tables + attachment contents, ${rowsTotal} rows)`, diffs.length === 0, diffs.join(' | '))
  const live = (T, t) => T[t].map(([, j]) => JSON.parse(j)).filter((r) => !r.deleted)
  const sizes = { ...Object.fromEntries(['classes', 'students', 'attendance', 'notes', 'note_files'].map((t) => [t, live(T1, t).length])), 'note_files:content': T1['note_files:content'].length }
  check('compared tables are non-empty (classes 2, students 4, attendance 1, notes 4, note_files 1, attachment content 1)',
    sizes.classes === 2 && sizes.students === 4 && sizes.attendance === 1 && sizes.notes === 4 && sizes.note_files === 1 && sizes['note_files:content'] === 1, JSON.stringify(sizes))
  check('both PCs have both classes and all 4 virtual students',
    live(T1, 'classes').length === 2 && live(T1, 'students').map((s) => s.name).sort().join() === [...NAMES1, ...NAMES2].sort().join())

  // ===== 7. 드라이브 바이트 검사 =====
  const fs = driveFiles()
  const kinds = fs.reduce((m, f) => ({ ...m, [f.kind]: (m[f.kind] ?? 0) + 1 }), {})
  check('Drive layout: 1 root, 1 key, 2 .wsync, 1 .wfile', kinds.root === 1 && kinds.key === 1 && kinds.device === 2 && kinds.file === 1, JSON.stringify(kinds))
  let scanned = 0
  /** 버퍼 하나에서 가상 글을 찾아 out에 넣는다. 대조와 실제 검사가 같은 함수를 쓴다. */
  const scan = (out, label, b) => { scanned += b.length; for (const w of SECRETS) if (b.includes(Buffer.from(w, 'utf8'))) out.push(`${label}: ${w}`) }
  // 대조(헛검사 방지): 실제 .wsync 사본 끝에 평문 행을 붙여 같은 scan()에 넣으면 잡혀야 한다
  const wsync = [...drive.files.values()].find((f) => f.appProperties.watson === 'device' && f.bytes)
  const ctlHits = []
  scan(ctlHits, 'control', Buffer.concat([Buffer.from(wsync.bytes), Buffer.from(JSON.stringify({ name: NAMES1[0], text: '가상 사유 첫PC' }) + '가상첨부표식', 'utf8')]))
  check('scanner control: scan() finds virtual strings planted in a copy of a .wsync', ['가상학생', NAMES1[0], '가상첨부표식'].every((w) => ctlHits.includes(`control: ${w}`)), `hits=${ctlHits.length}`)
  scanned = 0
  const hits = []
  for (const f of drive.files.values()) {
    scan(hits, `${f.name ?? f.id} meta`, Buffer.from(JSON.stringify({ name: f.name, appProperties: f.appProperties }), 'utf8'))
    if (f.bytes) scan(hits, f.name ?? f.id, Buffer.from(f.bytes))
  }
  check(`Drive bytes (key file, .wsync, .wfile, names, appProperties; ${(scanned / 1048576).toFixed(1)}MB) contain none of ${SECRETS.length} virtual strings ('가상학생' etc.)`, hits.length === 0, hits.join(', '))
  // 마지막 상태만이 아니라 지나간 모든 업로드·api 본문도(덮어쓴 옛 바이트까지)
  scanned = 0
  const sentHits = []
  for (const x of sentLog) scan(sentHits, x.label, x.bytes)
  check(`every upload/api body ever sent (${sentLog.length} bodies, ${(scanned / 1048576).toFixed(1)}MB) contains none of the virtual strings`, sentLog.length > 0 && sentHits.length === 0, sentHits.slice(0, 5).join(', '))
  const keyFile = fs.find((f) => f.kind === 'key')
  const kfText = Buffer.from(drive.bytesOf(keyFile.id)).toString('utf8')
  check('key file: JSON with keyId of PC1, no DEK in clear', JSON.parse(kfText).keyId === pc1.keyId && !/dekB64/.test(kfText))
  check('all Drive calls stayed inside the 1.0.1 exe allow-list', allowViolations.length === 0, allowViolations.slice(0, 5).join(', '))
  log(`Drive calls: api=${callCount.api} upload=${callCount.upload} download=${callCount.download}; files: ${fs.map((f) => `${f.kind}:${f.name}(${f.size}B)`).join(', ')}`)

  // 로컬 원시 행도 평문이 아닌지(참고)
  for (const pc of [pc1, pc2]) {
    const plain = await pc.page.evaluate((w) => window.t.rawHasPlain(w), ['가상학생', '가상 사유'])
    check(`${pc.name} local raw rows (students/notes/attendance) hold no plaintext names`, plain.length === 0, plain.join(','))
  }
  check('no page errors', pageErrors === 0, `pageErrors=${pageErrors}`)
} catch (e) {
  check(`run aborted: ${e && e.message ? e.message.split('\n')[0] : e}`, false)
  console.log(e?.stack ?? e)
} finally {
  await browser.close()
  for (const s of servers) s.close()
  rmSync(tmp, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.ok).length
console.log(failed ? `\n${failed} of ${results.length} failed` : `\nall ${results.length} passed`)
console.log(`run time: ${((Date.now() - t0) / 1000).toFixed(1)}s`)
process.exit(failed ? 1 : 0)
