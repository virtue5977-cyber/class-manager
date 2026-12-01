import type { AppDB } from '../db/schema'
import type { BackupFolder } from '../fs/adapter'
import { decrypt, deriveKey, encrypt, fromBase64, makeKeyCheck, PBKDF2_ITERATIONS, randomBytes, toBase64 } from './crypto'
import { passKeyRaw } from '../vault/keys'
import { decodeBackupFile, encodeBackupFile, encodeHeader, type BackupHeader } from './format'
import { exportSnapshotReport, importSnapshot, parseSnapshot, serializeSnapshotYielding, validateSnapshot } from './snapshot'
import { SYNCED_TABLES } from '../db/schema'

export const BACKUP_KEEP_DEFAULT = 14
export const AUTO_BACKUP_INTERVAL_MS = 86_400_000
/** 백업_날짜_시각[_기기표시4][_번호].enc (기기 표시·번호 모두 없는 옛 이름도 받는다) */
export const BACKUP_FILE_RE = /^백업_(\d{8})_(\d{4})(?:_([0-9a-f]{4}))?(?:_(\d+))?\.enc$/
export const APP_SETTINGS_ID = 'app'
/** 복원 직전 안전 백업 파일 접두어. 보관 정리 대상이 아니다. */
export const SAFETY_FILE_PREFIX = '복원전_'
const MIN_PASSPHRASE = 8

export interface CachedKey {
  key: CryptoKey
  salt: Uint8Array
  iterations: number
  check: string
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** 이 기기의 id: device_local 'deviceId'(없으면 만든다). */
export async function deviceId(db: AppDB): Promise<string> {
  const cur = (await db.device_local.get('deviceId'))?.value
  if (typeof cur === 'string' && /^[0-9a-f]{4}/.test(cur)) return cur
  const id = crypto.randomUUID()
  await db.device_local.put({ id: 'deviceId', value: id })
  return id
}

/** 이 기기의 표시: device_local 'deviceId'의 앞 16진 4자(없으면 만든다). */
export async function deviceTag(db: AppDB): Promise<string> {
  return (await deviceId(db)).slice(0, 4)
}

export function backupFileName(now: Date, existing: Set<string>, prefix = '백업_', tag?: string): string {
  const stem = `${prefix}${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${tag ? `_${tag}` : ''}`
  let name = `${stem}.enc`
  for (let i = 2; existing.has(name); i++) name = `${stem}_${i}.enc`
  return name
}

/** device_local.backupKeyRaw: CryptoKey는 봉인할 수 없어 raw(b64)로 둔다. vault DB에서는 행째 암호화된다. */
interface BackupKeyRaw { salt: string; iter: number; raw: string; check: string }

export interface DerivedPassKey { salt: Uint8Array; iter: number; raw: Uint8Array }

async function derivePass(passphrase: string, iterations?: number): Promise<DerivedPassKey> {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error('암호구는 8자 이상이어야 합니다.')
  const iter = iterations ?? PBKDF2_ITERATIONS
  const salt = randomBytes(16)
  return { salt, iter, raw: await passKeyRaw(passphrase, salt, iter) }
}

/** 이미 유도한 passKey를 이 DB의 백업 열쇠로 둔다(옮기기: vault pass 감싸기와 같은 값을 쓴다). */
export async function storeBackupKey(db: AppDB, k: DerivedPassKey): Promise<void> {
  const key = await importRaw(k.raw)
  const check = await makeKeyCheck(key)
  if (db.isVault) {
    const value: BackupKeyRaw = { salt: toBase64(k.salt), iter: k.iter, raw: toBase64(k.raw), check }
    await db.device_local.put({ id: 'backupKeyRaw', value })
    await db.device_local.delete('backupKey')
  } else {
    // 평문 DB는 이관 전까지 옛 방식(비추출 CryptoKey 행) 그대로
    const cached: CachedKey = { key, salt: k.salt, iterations: k.iter, check }
    await db.device_local.put({ id: 'backupKey', value: cached })
  }
}

/** 한 번 유도해 저장하고 같은 값을 돌려준다(열쇠 파일 재감싸기에 쓴다). */
export async function setupPassphrase(db: AppDB, passphrase: string, opts: { iterations?: number } = {}): Promise<DerivedPassKey> {
  const k = await derivePass(passphrase, opts.iterations)
  await storeBackupKey(db, k)
  return k
}

/**
 * 암호구 바꾸기: 한 번 유도하고, rewrapVault(열쇠 파일의 pass 감싸기 교체)를 먼저 부른다.
 * 그게 실패하면 아무것도 바꾸지 않고 오류를 그대로 올린다. 성공하면 백업 열쇠를 쓴다.
 */
export async function changePassphrase(
  db: AppDB,
  passphrase: string,
  opts: { iterations?: number; rewrapVault?: (k: DerivedPassKey) => Promise<void> } = {},
): Promise<DerivedPassKey> {
  const k = await derivePass(passphrase, opts.iterations)
  if (opts.rewrapVault) await opts.rewrapVault(k)
  await storeBackupKey(db, k)
  return k
}

function importRaw(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

export async function getCachedKey(db: AppDB): Promise<CachedKey | null> {
  const r = (await db.device_local.get('backupKeyRaw'))?.value as BackupKeyRaw | undefined
  if (r) {
    try {
      if (typeof r.raw !== 'string' || typeof r.salt !== 'string' || typeof r.check !== 'string' || !Number.isInteger(r.iter)) return null
      const raw = fromBase64(r.raw)
      if (raw.length !== 32) return null
      return { key: await importRaw(raw), salt: fromBase64(r.salt), iterations: r.iter, check: r.check }
    } catch { return null }
  }
  // 옛 평문 DB(Task 10 이관 전)의 CryptoKey 행
  return ((await db.device_local.get('backupKey'))?.value as CachedKey | undefined) ?? null
}

/** 백업 열쇠가 설정되어 있는지(raw 또는 옛 CryptoKey 행). */
export async function hasBackupKey(db: AppDB): Promise<boolean> {
  return !!(await db.device_local.get('backupKeyRaw')) || !!(await db.device_local.get('backupKey'))
}

export async function getLastBackupAt(db: AppDB): Promise<string | undefined> {
  return (await db.device_local.get('lastBackupAt'))?.value as string | undefined
}

/** 날짜·시각·번호(없으면 1) 순 정렬 키. */
function sortKey(name: string, tag?: string): [string, number] | null {
  const m = BACKUP_FILE_RE.exec(name)
  if (!m) return null
  if (m[3] && m[3] !== tag) return null // 다른 기기 표시: 세지도 지우지도 않는다
  return [`${m[1]}${m[2]}`, m[4] ? Number(m[4]) : 1]
}

/**
 * 보관 정리: 가장 최근 날짜(오늘)의 백업은 모두 남기고, 지난 날은 날마다 마지막 하나만 남긴다.
 * 그렇게 남은 것 중 최근 keep일치만 둔다(하루에 여러 번 눌러도 지난 날 백업이 밀려나지 않게).
 */
export async function rotateBackups(folder: BackupFolder, keep: number, tag?: string): Promise<string[]> {
  const backups = (await folder.listFiles())
    .map((n) => ({ n, k: sortKey(n, tag) }))
    .filter((x): x is { n: string; k: [string, number] } => x.k !== null)
    .sort((a, b) => (a.k[0] === b.k[0] ? a.k[1] - b.k[1] : a.k[0] < b.k[0] ? -1 : 1))
  const safeKeep = Number.isFinite(keep) ? Math.max(1, Math.floor(keep)) : BACKUP_KEEP_DEFAULT
  const day = (x: { k: [string, number] }) => x.k[0].slice(0, 8)
  const days = [...new Set(backups.map(day))]
  const newest = days.at(-1)
  const keptDays = new Set(days.slice(-safeKeep))
  const lastOfDay = new Map<string, string>()
  for (const x of backups) lastOfDay.set(day(x), x.n)
  const remove = backups.filter((x) => !keptDays.has(day(x)) || (day(x) !== newest && lastOfDay.get(day(x)) !== x.n)).map((x) => x.n)
  for (const n of remove) await folder.deleteFile(n)
  return remove
}

/** 이미 유도한 passKey로 백업 열쇠(CachedKey)를 만든다(DB에 쓰지 않음). */
export async function cachedKeyFrom(k: DerivedPassKey): Promise<CachedKey> {
  const key = await importRaw(k.raw)
  return { key, salt: k.salt, iterations: k.iter, check: await makeKeyCheck(key) }
}

/** 이 DB 전체를 백업 파일 바이트로(쓰지 않음). 옮기기 마법사의 '내려받기'가 쓴다. */
export async function buildBackupFile(db: AppDB, cached: CachedKey, now: Date): Promise<Uint8Array> {
  return (await buildBackupFileReport(db, cached, now)).bytes
}

/** 백업 파일 + 손상되어 뺀 첨부 수. */
export async function buildBackupFileReport(db: AppDB, cached: CachedKey, now: Date): Promise<{ bytes: Uint8Array; skipped: number }> {
  const header: BackupHeader = { formatVersion: 1, iterations: cached.iterations, salt: cached.salt }
  const { snapshot, skipped } = await exportSnapshotReport(db, now)
  const data = await serializeSnapshotYielding(snapshot)
  const { iv, ciphertext } = await encrypt(cached.key, data, encodeHeader(header))
  return { bytes: encodeBackupFile(header, iv, ciphertext), skipped }
}

export const skippedWarning = (n: number) => `첨부 ${n}개가 손상되어 백업에서 빠졌습니다`

export interface BackupReport {
  name: string
  /** 손상되어 백업에서 뺀 첨부 수 */
  skipped: number
  /** skipped > 0이면 화면에 보일 문구(백업은 성공) */
  warning?: string
}

export async function runBackup(db: AppDB, folder: BackupFolder, opts: { now?: Date; keep?: number } = {}): Promise<string> {
  return (await runBackupReport(db, folder, opts)).name
}

/** runBackup과 같되, 손상되어 뺀 첨부가 있으면 그 수와 안내 문구를 함께 돌려준다(실패로 치지 않는다). */
export async function runBackupReport(db: AppDB, folder: BackupFolder, opts: { now?: Date; keep?: number } = {}): Promise<BackupReport> {
  const cached = await getCachedKey(db)
  if (!cached) throw new Error('백업 암호구가 설정되지 않았습니다.')
  const now = opts.now ?? new Date()
  const tag = await deviceTag(db)
  const { bytes: file, skipped } = await buildBackupFileReport(db, cached, now)
  const name = backupFileName(now, new Set(await folder.listFiles()), '백업_', tag)
  await folder.writeFile(name, file)
  const keep = opts.keep ?? (await db.app_settings.get(APP_SETTINGS_ID))?.backup_keep_count ?? BACKUP_KEEP_DEFAULT
  await rotateBackups(folder, keep, tag)
  await db.device_local.put({ id: 'lastBackupAt', value: now.toISOString() })
  return { name, skipped, ...(skipped > 0 ? { warning: skippedWarning(skipped) } : {}) }
}

export interface SafetyTarget {
  folder?: BackupFolder
  download?: (name: string, bytes: Uint8Array) => void
}

async function hasAnyData(db: AppDB): Promise<boolean> {
  for (const t of SYNCED_TABLES) if ((await db.syncedTable(t).count()) > 0) return true
  return false
}

/** 복원 직전 현재 상태를 복원전_ 파일로 남긴다. 보관 정리하지 않는다. 손상되어 뺀 첨부 수를 돌려준다. */
export async function writeSafetyBackup(db: AppDB, target: SafetyTarget | undefined, now: Date): Promise<number> {
  if (!(await hasAnyData(db))) return 0
  const cached = await getCachedKey(db)
  if (!cached) throw new Error('현재 데이터를 보호하는 백업을 만들 수 없습니다. 먼저 이 기기에서 백업 암호구를 설정하세요.')
  if (!target?.folder && !target?.download) {
    throw new Error('복원 전에 현재 데이터를 백업할 곳이 없습니다. 백업 폴더를 지정하거나 내려받기를 허용하세요.')
  }
  const { bytes: file, skipped } = await buildBackupFileReport(db, cached, now)
  if (target.folder) {
    const name = backupFileName(now, new Set(await target.folder.listFiles()), SAFETY_FILE_PREFIX)
    await target.folder.writeFile(name, file)
  } else {
    target.download!(backupFileName(now, new Set(), SAFETY_FILE_PREFIX), file)
  }
  return skipped
}

export interface RestoreResult {
  /** 복원 직전 안전 백업에서 손상되어 뺀 첨부 수 */
  safetySkipped: number
  warning?: string
  /** confirm이 거절했다(아무것도 바꾸지 않음) */
  cancelled?: boolean
}

/**
 * 순서: 파일 형식 → 복호화 → 스냅샷 검증(버전·레코드) → 안전 백업 → 가져오기.
 * 검증에 실패하면 폴더와 데이터 어느 것도 바뀌지 않는다.
 */
export async function restoreFromBytes(
  db: AppDB,
  bytes: Uint8Array,
  passphrase: string,
  opts: { safety?: SafetyTarget; now?: Date; confirm?: (exportedAt: string) => boolean | Promise<boolean> } = {},
): Promise<RestoreResult> {
  const { header, headerBytes, iv, ciphertext } = decodeBackupFile(bytes)
  const key = await deriveKey(passphrase, header.salt, header.iterations)
  const snapshot = validateSnapshot(parseSnapshot(await decrypt(key, iv, ciphertext, headerBytes)))
  // 동기화가 켜져 있으면 화면이 백업 날짜로 확인받는다(S8, restoreSyncConfirm). 아니라면 아무것도 쓰지 않는다.
  if (opts.confirm && !(await opts.confirm(snapshot.exportedAt))) return { safetySkipped: 0, cancelled: true }
  const safetySkipped = await writeSafetyBackup(db, opts.safety, opts.now ?? new Date())
  await importSnapshot(db, snapshot)
  return safetySkipped > 0 ? { safetySkipped, warning: `복원 전 안전 백업에서 첨부 ${safetySkipped}개가 손상되어 빠졌습니다` } : { safetySkipped }
}

export function needsAutoBackup(lastBackupAt: string | undefined, now: Date): boolean {
  if (!lastBackupAt) return true
  const last = Date.parse(lastBackupAt)
  if (Number.isNaN(last) || last > now.getTime()) return true
  return now.getTime() - last >= AUTO_BACKUP_INTERVAL_MS
}
