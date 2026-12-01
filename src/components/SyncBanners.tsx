import { useContext, useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { useDb } from '../app/context'
import { useLive } from '../lib/ui/useLive'
import { VaultSessionContext } from '../lib/vault/rewrapContext'
import { pauseSync, resumeSync } from '../lib/sync/runner'
import {
  applyNewPass, checkKeyChange, KEY_CHANGED_TEXT, markRecoveryShown, RECOVERY_PENDING_TEXT, RECREATE_KEY_TEXT, REKEY_NEEDED_TEXT,
  type KeyChange,
} from '../lib/sync/enable'
import { syncWarningText, type SyncResult } from '../lib/sync/syncOnce'
import { dropHeldRecoveryCode, heldRecoveryCode, recoveryPendingNow, syncStore } from '../lib/sync/syncUi'
import { getSyncRunState, onSyncState } from '../lib/sync/runner'
import { SYNC_SETTINGS, useSyncView } from './SyncStatus'
import { RecoveryCodeDialog } from './RecoveryCodeDialog'

const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : String(e))
const clockOf = (r?: SyncResult) => (r?.warnings ?? []).filter((w) => w.startsWith('clock-ahead'))

/**
 * 다른 PC가 백업 암호구를 바꿨을 때 새 암호구 입력(§7.7). 맞으면 vault pass와 백업 열쇠를 바꾸고 notice를 보인다.
 * 바꾸는 동안 동기화를 멈춘다(열쇠 바꾸기).
 */
export function KeyPassForm({ onDone }: { onDone: (notice: string) => void }) {
  const db = useDb()
  const session = useContext(VaultSessionContext)
  const [pass, setPass] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  async function submit(e: FormEvent) {
    e.preventDefault()
    const store = syncStore()
    if (!session || !store || !pass || busy) return
    setBusy(true)
    setError(undefined)
    await pauseSync('rekey')
    try {
      const r = await applyNewPass({ db, store, dek: session.dek, keyId: session.keyId, vault: session, pass })
      setPass('')
      onDone(r.notice)
    } catch (err) {
      setError(errText(err))
    } finally {
      resumeSync('rekey')
      setBusy(false)
    }
  }
  return (
    <form className="row" onSubmit={submit} aria-label="새 드라이브 암호구 입력">
      <label>
        새 드라이브 암호구
        <input type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy} />
      </label>
      <button type="submit" className="primary" disabled={busy || !pass}>확인</button>
      {error && <span className="error" role="alert">{error}</span>}
    </form>
  )
}

/** 열쇠 바뀜: 처음과 동기화가 끝날 때마다 다시 본다. */
export function useKeyChange(enabled: boolean): [KeyChange | null, () => void] {
  const db = useDb()
  const session = useContext(VaultSessionContext)
  const [kc, setKc] = useState<KeyChange | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!enabled || !session) { setKc(null); return }
    let live = true
    const check = () => {
      const store = syncStore()
      if (!store) return
      checkKeyChange({ db, store, keyId: session.keyId, vault: session.current() }).then((r) => live && setKc(r), () => {})
    }
    check()
    const off = onSyncState((e) => { if (e.state === 'idle' && e.result) check() })
    return () => { live = false; off() }
  }, [db, session, enabled, tick])
  return [kc, () => setTick((t) => t + 1)]
}

/** 홈 위 동기화 띠: 충돌 사본·학급 겹침·열쇠 바뀜·시계·복구 코드. 다시 연 DB에 맡긴 복구 코드도 여기서 보인다. */
export default function SyncBanners() {
  const db = useDb()
  const session = useContext(VaultSessionContext)
  const view = useSyncView()
  const on = !!session && !!view?.enabled
  const [kc, recheck] = useKeyChange(on)
  const [notice, setNotice] = useState<string>()
  const [clock, setClock] = useState<string[]>(() => clockOf(getSyncRunState().result))
  const [held, setHeld] = useState<string | null>(() => (session ? heldRecoveryCode(db.name) : null))
  const [pending, setPending] = useState(false)

  useEffect(() => onSyncState((e) => {
    // 받은 스냅숏이 있으면 그 결과로 바꾼다(아무것도 받지 않은 실행은 at을 보지 않았다)
    if (e.result && (e.result.pulled > 0 || clockOf(e.result).length)) setClock(clockOf(e.result))
  }), [])
  useEffect(() => {
    if (!session) return
    let live = true
    setHeld(heldRecoveryCode(db.name))
    recoveryPendingNow(db).then((p) => live && setPending(p), () => {})
    return () => { live = false }
  }, [db, session, view])

  const counts = useLive(async () => {
    if (!on) return { copies: 0, noteCopies: 0, dupClass: false }
    const isCopy = (r: { conflict_of?: unknown; deleted?: boolean }) => !r.deleted && typeof r.conflict_of === 'string'
    const noteCopies = (await db.notes.toArray()).filter(isCopy).length
    const logCopies = (await db.counseling_logs.toArray()).filter(isCopy).length
    const keys = new Set<string>()
    let dupClass = false
    for (const c of await db.classes.toArray()) {
      if (c.deleted) continue
      const k = `${c.school_year}/${c.grade}/${c.class_no}`
      if (keys.has(k)) dupClass = true
      keys.add(k)
    }
    return { copies: noteCopies + logCopies, noteCopies, dupClass }
  }, [db, on], { copies: 0, noteCopies: 0, dupClass: false })

  if (!session) return null
  return (
    <>
      {held && (
        <RecoveryCodeDialog
          code={held}
          intro="동기화를 켜며 이 PC 자료를 드라이브 열쇠로 다시 암호화했습니다. 예전 복구 코드는 이제 쓸 수 없습니다. 아래 새 복구 코드는 지금 한 번만 보입니다. 인쇄하거나 파일로 저장해 두세요."
          confirm="적어 두었습니다"
          onConfirm={async () => {
            await markRecoveryShown(db)
            dropHeldRecoveryCode()
            setHeld(null)
            setPending(false)
          }}
        />
      )}
      {on && (
        <>
          {counts.copies > 0 && (
            <div className="banner" role="status">
              <span>{`충돌 사본 ${counts.copies}개: 두 PC에서 같은 글을 고쳐 진 쪽을 사본으로 남겼습니다. 확인한 뒤 필요 없는 것을 지우세요.`}</span>
              {counts.noteCopies > 0 && <Link to="/notes?group=conflict">노트함에서 보기</Link>}
            </div>
          )}
          {counts.dupClass && (
            <div className="banner" role="status">
              <span>{syncWarningText('class-duplicate')}</span>
              <Link to="/class/roster">학급으로 이동</Link>
            </div>
          )}
          {kc?.needPass && (
            <div className="banner stack" role="status">
              <span>{KEY_CHANGED_TEXT}</span>
              <KeyPassForm onDone={(n) => { setNotice(n); recheck() }} />
            </div>
          )}
          {kc?.missing && (
            <div className="banner" role="status">
              <span>{RECREATE_KEY_TEXT}</span>
              <Link to={SYNC_SETTINGS}>설정으로 이동</Link>
            </div>
          )}
          {kc?.rekey && (
            <div className="banner" role="status">
              <span>{REKEY_NEEDED_TEXT}</span>
              <Link to={SYNC_SETTINGS}>설정으로 이동</Link>
            </div>
          )}
          {notice && (
            <div className="banner" role="status">
              <span>{notice}</span>
              <button type="button" className="link banner-dismiss" onClick={() => setNotice(undefined)}>닫기</button>
            </div>
          )}
          {clock.map((w) => (
            <div key={w} className="banner" role="status">
              <span>{syncWarningText(w)}</span>
            </div>
          ))}
        </>
      )}
      {pending && !held && (
        <div className="banner" role="status">
          <span>{RECOVERY_PENDING_TEXT}</span>
          <Link to={SYNC_SETTINGS}>설정으로 이동</Link>
        </div>
      )}
    </>
  )
}
