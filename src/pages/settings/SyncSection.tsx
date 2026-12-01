// 설정 > 구글 계정 > 여러 PC 동기화(spec §7.5·§7.7·§7.8, S8). 계약은 task-S6-report.md 'UI contract for S8'.
import { useContext, useEffect, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useDb, useFs } from '../../app/context'
import { VaultSessionContext } from '../../lib/vault/rewrapContext'
import { APP_VERSION } from '../../lib/update/update'
import type { Progress } from '../../lib/vault/migrate'
import { pauseSync, requestSync, resumeSync } from '../../lib/sync/runner'
import {
  disconnect, driveSnapshots, enableSync, firstMerge, firstMergeChoice, markRecoveryShown, recreateKeyFile, removeDevice, replaceWithDrive,
  ENABLE_ERROR_TEXT, KEY_CHANGED_TEXT, NO_ROOT_TEXT, RECOVERY_PENDING_TEXT, RECREATE_KEY_TEXT, REKEY_NEEDED_TEXT, WRONG_DRIVE_PASS,
  type EnableParams, type EnableResult, type MergeCounts, type ReplaceResult, type RekeyWarning, type SkippedPeer,
} from '../../lib/sync/enable'
import { syncErrorText } from '../../lib/sync/state'
import { syncWarningText } from '../../lib/sync/syncOnce'
import {
  formatLocal, holdRecoveryCode, makeNewRecoveryCode, noteRecoveryCodeSeen, recoveryPendingNow, safetyTargetFor, syncStore, thisDeviceName, total,
} from '../../lib/sync/syncUi'
import { useSyncRun, useSyncView } from '../../components/SyncStatus'
import { KeyPassForm, useKeyChange } from '../../components/SyncBanners'
import { RecoveryCodeDialog } from '../../components/RecoveryCodeDialog'

type Rekeyed = Extract<EnableResult, { kind: 'second-rekeyed' }>
type Step = { k: 'idle' } | { k: 'pass' } | { k: 'drive-pass' } | { k: 'no-root' } | { k: 'recreate' } | { k: 'code'; r: Rekeyed } | { k: 'reopening' }
type Ask = 'replace' | 'disconnect' | 'recovery' | { remove: string; name: string } | null

const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : String(e))
const WARN_TEXT: Record<RekeyWarning, string> = {
  'sync-state': '동기화 설정을 저장하지 못했습니다. 다시 연 뒤 동기화를 다시 켜세요',
  'old-db': '예전 자료 정리는 다음에 Watson을 열 때 마칩니다',
  counts: '드라이브 자료 수를 세지 못했습니다. 다시 연 뒤 다시 셉니다',
}
const ROWS: [keyof MergeCounts['local'], string][] = [['classes', '학급'], ['students', '학생'], ['records', '누가기록'], ['notes', '노트']]
const shortId = (id: string) => id.slice(0, 8)

function SkippedList({ skipped }: { skipped: SkippedPeer[] }) {
  if (!skipped.length) return null
  return (
    <div className="stack">
      <p className="warn">{`열지 못한 기기 자료 ${skipped.length}개(합치지 않음):`}</p>
      <ul className="plain">
        {skipped.map((s) => <li key={s.deviceId} className="muted">{`기기 ${shortId(s.deviceId)}: ${syncErrorText(s.reason)}`}</li>)}
      </ul>
    </div>
  )
}

export default function SyncSection() {
  const db = useDb()
  const fs = useFs()
  const session = useContext(VaultSessionContext)
  const view = useSyncView()
  const run = useSyncRun()
  const [params] = useSearchParams()
  const box = useRef<HTMLDivElement>(null)
  const passRef = useRef('')
  const [pass, setPass] = useState('')
  const [drivePass, setDrivePass] = useState('')
  const [step, setStep] = useState<Step>({ k: 'idle' })
  const [busy, setBusy] = useState<string | null>(null)
  const [progress, setProgress] = useState<Progress>()
  const [msg, setMsg] = useState<string>()
  const [error, setError] = useState<string>()
  const [skipped, setSkipped] = useState<SkippedPeer[]>([])
  const [counts, setCounts] = useState<MergeCounts | null | undefined>(undefined)
  const [ask, setAsk] = useState<Ask>(null)
  const [pending, setPending] = useState(false)
  const [newCode, setNewCode] = useState<string | null>(null)
  const [recreatePass, setRecreatePass] = useState('')
  /** 켜기 결과로 연 처음 합치기(상태가 늦게 읽혀도 바로 보이게) */
  const [mergeOpen, setMergeOpen] = useState(false)
  const on = !!view?.enabled
  const merging = (on && !view?.firstMergeDone) || mergeOpen
  const [kc, recheck] = useKeyChange(on && !!view?.firstMergeDone)

  useEffect(() => {
    if (params.get('section') === 'sync') box.current?.scrollIntoView?.({ block: 'start' })
  }, [params])
  useEffect(() => {
    let live = true
    recoveryPendingNow(db).then((p) => live && setPending(p), () => {})
    return () => { live = false }
  }, [db, view])

  // 처음 합치기 화면: 켜기 결과의 개수가 없으면(다시 연 뒤 등) 드라이브에서 다시 센다
  const loadCounts = async () => {
    const store = syncStore()
    if (!session || !store) return
    setCounts(undefined)
    let got: Awaited<ReturnType<typeof driveSnapshots>> | null = null
    try { got = view?.rootId ? await driveSnapshots({ db, dek: session.dek, keyId: session.keyId, store, rootId: view.rootId }) : null } catch { got = null }
    setCounts(await firstMergeChoice(db, got ? got.snaps.map((s) => s.snap) : null, got?.skipped ?? []))
  }
  const needCounts = on && !view?.firstMergeDone
  useEffect(() => {
    if (needCounts && counts === undefined && !busy) void loadCounts()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needCounts, view?.rootId])

  if (!session) return null
  const store = syncStore()

  /** 끝날 때까지 화면 전체를 막고(창) 동기화를 멈춘다. */
  async function blocking<T>(label: string, reason: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(label)
    setError(undefined)
    setMsg(undefined)
    setSkipped([])
    await pauseSync(reason)
    try {
      return await fn()
    } catch (e) {
      setError(errText(e))
      return undefined
    } finally {
      resumeSync(reason)
      setBusy(null)
      setProgress(undefined)
    }
  }

  async function enableParams(extra: Partial<EnableParams>): Promise<EnableParams> {
    return {
      db, dek: session!.dek, keyId: session!.keyId, vault: session!, store: store!, deviceName: await thisDeviceName(db),
      passphrase: passRef.current, appVersion: APP_VERSION, onProgress: setProgress, ...extra,
    }
  }

  function handle(r: EnableResult) {
    switch (r.kind) {
      case 'first-done':
        passRef.current = ''
        setStep({ k: 'idle' })
        setMsg(`첫 PC로 켰습니다. 드라이브에 Watson 자료가 없어 이 PC 자료로 시작합니다. 다른 PC에서 이미 동기화를 켰다면: ${NO_ROOT_TEXT}`)
        if (r.sync && !r.sync.ok && r.sync.error) setError(syncErrorText(r.sync.error))
        requestSync()
        return
      case 'second-same-key':
        passRef.current = ''
        setStep({ k: 'idle' })
        setCounts(r.counts)
        setMergeOpen(true)
        if (r.notice) setMsg(r.notice)
        return
      case 'second-rekeyed':
        passRef.current = ''
        setStep({ k: 'code', r })
        return
      case 'need-drive-pass':
        setStep({ k: 'drive-pass' })
        return
      case 'recreate-key':
        setStep({ k: 'recreate' })
        return
      case 'error':
        if (r.code === 'store-uncertain') {
          // 옛 DB에 더 쓰지 않도록 곧바로 다시 연다. vault가 새 DB를 가리키면 띠가 맡긴 복구 코드를 보인다.
          passRef.current = ''
          if (r.recoveryCode && r.dbName) holdRecoveryCode(r.recoveryCode, r.dbName)
          setStep({ k: 'reopening' })
          setMsg(ENABLE_ERROR_TEXT['store-uncertain'])
          session!.reopen()
          return
        }
        if (r.code === 'wrong-drive-pass') { setStep({ k: 'drive-pass' }); setError(WRONG_DRIVE_PASS); return }
        if (r.code === 'no-root-visible') { setStep({ k: 'no-root' }); setError(NO_ROOT_TEXT); return }
        if (r.code === 'wrong-pass') setStep({ k: 'pass' })
        setError(r.code === 'drive' && r.drive ? syncErrorText(r.drive) : ENABLE_ERROR_TEXT[r.code])
    }
  }

  const doEnable = async (extra: Partial<EnableParams> = {}, recreate = false) => {
    if (!store) { setError(ENABLE_ERROR_TEXT.drive); return }
    const r = await blocking('동기화를 켜는 중…', 'enable', async () => {
      const p = await enableParams(extra)
      return recreate ? recreateKeyFile(p) : enableSync(p)
    })
    if (r) handle(r)
  }

  function showReplace(r: ReplaceResult, done: string) {
    if (r.kind === 'done') {
      if (r.sync.ok) setMsg(done)
      else setError(syncErrorText(r.sync.error ?? 'unknown'))
      requestSync()
      return
    }
    setError(ENABLE_ERROR_TEXT[r.code])
    setSkipped(r.skipped)
  }

  const mergeParams = async () => ({ db, dek: session!.dek, keyId: session!.keyId, store: store!, deviceName: await thisDeviceName(db), appVersion: APP_VERSION, safety: await safetyTargetFor(fs) })
  const chooseFirst = async (choice: 'replace' | 'merge') => {
    if (!store) return
    const r = await blocking(choice === 'replace' ? '드라이브 자료로 바꾸는 중…' : '합치는 중…', 'enable', async () => firstMerge({ ...(await mergeParams()), choice }))
    if (r) {
      showReplace(r, '처음 합치기를 마쳤습니다.')
      if (r.kind === 'done' && r.sync.ok) { setCounts(undefined); setMergeOpen(false) }
    }
  }
  const doReplace = async () => {
    setAsk(null)
    if (!store) return
    const r = await blocking('드라이브 자료로 바꾸는 중…', 'replace', async () => replaceWithDrive(await mergeParams()))
    if (r) showReplace(r, '드라이브 자료로 바꿨습니다.')
  }
  const doDisconnect = async () => {
    setAsk(null)
    if (!store) return
    const r = await blocking('연결을 끊는 중…', 'disconnect', () => disconnect({ db, store }))
    if (r) {
      setCounts(undefined)
      setMsg(r.remoteDeleted ? '동기화를 껐습니다. 이 PC 자료는 그대로 있습니다.' : '동기화를 껐습니다. 드라이브에서 이 PC 자료를 지우지 못했습니다. 다른 PC의 기기 목록에서 이 기기를 빼세요.')
    }
  }
  const doRemove = async (deviceId: string, name: string) => {
    setAsk(null)
    if (!store) return
    setError(undefined)
    try {
      await removeDevice({ db, store, deviceId })
      setMsg(`${name}을(를) 기기 목록에서 뺐습니다.`)
    } catch (e) {
      setError(errText(e))
    }
  }
  const doNewCode = async () => {
    setAsk(null)
    setError(undefined)
    try {
      setNewCode(await makeNewRecoveryCode(db, session!))
    } catch (e) {
      setError(errText(e))
    }
  }

  const submitPass = (e: FormEvent) => {
    e.preventDefault()
    if (!pass) return
    passRef.current = pass
    setPass('')
    void doEnable()
  }
  const submitDrivePass = (e: FormEvent) => {
    e.preventDefault()
    if (!drivePass) return
    void doEnable({ drivePass })
  }
  const submitRecreate = (e: FormEvent) => {
    e.preventDefault()
    if (!recreatePass) return
    passRef.current = recreatePass
    setRecreatePass('')
    void doEnable({}, true)
  }

  const dis = !!busy
  const recommendReplace = !!counts?.drive && total(counts.local) < total(counts.drive)

  return (
    <div className="stack sync-section" id="sync" ref={box} aria-label="여러 PC 동기화">
      <h4>여러 PC 동기화</h4>

      {!on && step.k !== 'reopening' && (
        <>
          <p className="muted">학교와 집 등 여러 PC에서 같은 자료를 씁니다. 자료는 이 PC의 열쇠로 암호화해 내 구글 드라이브의 Watson 폴더에 올리므로 구글도 내용을 볼 수 없습니다.</p>
          <p className="muted">{NO_ROOT_TEXT}</p>
          {step.k === 'idle' && (
            <div className="row">
              <button type="button" className="primary" disabled={dis || !store} onClick={() => { setError(undefined); setMsg(undefined); setStep({ k: 'pass' }) }}>여러 PC 동기화 켜기</button>
            </div>
          )}
          {step.k === 'pass' && (
            <form className="stack" onSubmit={submitPass} aria-label="동기화 켜기">
              <label>
                이 PC의 백업 암호구
                <input type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} disabled={dis} />
              </label>
              <p className="muted">설정 &gt; 잠금·백업에서 정한 암호구입니다. 다른 PC에서 먼저 켰다면 그 PC의 백업 암호구를 더 물을 수 있습니다.</p>
              <div className="row">
                <button type="submit" className="primary" disabled={dis || !pass}>켜기</button>
                <button type="button" disabled={dis} onClick={() => { setPass(''); setStep({ k: 'idle' }) }}>취소</button>
              </div>
            </form>
          )}
          {step.k === 'drive-pass' && (
            <form className="stack" onSubmit={submitDrivePass} aria-label="드라이브 암호구">
              <p>다른 PC가 먼저 동기화를 켰습니다. 드라이브의 열쇠는 첫 PC의 백업 암호구로 잠겨 있습니다. 켜면 이 PC의 백업 암호구도 그것으로 바뀝니다.</p>
              <label>
                드라이브 암호구(첫 PC의 백업 암호구)
                <input type="password" autoComplete="off" value={drivePass} onChange={(e) => setDrivePass(e.target.value)} disabled={dis} />
              </label>
              <div className="row">
                <button type="submit" className="primary" disabled={dis || !drivePass}>확인</button>
                <button type="button" disabled={dis} onClick={() => { setDrivePass(''); passRef.current = ''; setError(undefined); setStep({ k: 'idle' }) }}>취소</button>
              </div>
            </form>
          )}
          {step.k === 'no-root' && (
            <div className="stack">
              <p className="muted">이 PC는 동기화한 적이 있는데 드라이브 자료가 보이지 않습니다. 위 연결 설정을 먼저 확인하세요. 이 PC를 새 첫 PC로 켜면 다른 PC의 동기화 자료와 따로 됩니다.</p>
              <div className="row">
                <button type="button" disabled={dis} onClick={() => void doEnable({ confirmNewRoot: true })}>새 드라이브 폴더 만들기</button>
                <button type="button" disabled={dis} onClick={() => { passRef.current = ''; setError(undefined); setStep({ k: 'idle' }) }}>취소</button>
              </div>
            </div>
          )}
          {step.k === 'recreate' && (
            <div className="stack">
              <p className="warn">{RECREATE_KEY_TEXT}</p>
              <div className="row">
                <button type="button" className="primary" disabled={dis} onClick={() => void doEnable({}, true)}>열쇠 파일 다시 만들기</button>
                <button type="button" disabled={dis} onClick={() => { passRef.current = ''; setStep({ k: 'idle' }) }}>취소</button>
              </div>
            </div>
          )}
        </>
      )}

      {merging && (
        <div className="stack sync-first-merge">
          <h4>처음 합치기</h4>
          <p>이 PC 자료와 드라이브 자료를 어떻게 할지 고르세요. 고르기 전에는 동기화하지 않습니다.</p>
          {counts === undefined ? (
            <p className="muted">드라이브 자료를 세는 중…</p>
          ) : (
            <>
              <table className="sync-counts" aria-label="양쪽 자료 수">
                <thead>
                  <tr><th scope="col" /><th scope="col">이 PC</th><th scope="col">드라이브</th></tr>
                </thead>
                <tbody>
                  {ROWS.map(([k, label]) => (
                    <tr key={k}>
                      <th scope="row">{label}</th>
                      <td>{counts!.local[k]}</td>
                      <td>{counts!.drive ? counts!.drive[k] : '?'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!counts!.drive && (
                <div className="row">
                  <p className="warn">드라이브 자료를 읽지 못했습니다.</p>
                  <button type="button" disabled={dis} onClick={() => void loadCounts()}>다시 세기</button>
                </div>
              )}
              <SkippedList skipped={counts!.skipped} />
              <div className="stack">
                <div className="row">
                  <button type="button" className={recommendReplace ? 'primary' : undefined} disabled={dis} onClick={() => void chooseFirst('replace')}>
                    {recommendReplace ? '드라이브 자료로 바꾸기(권장: 이 PC 자료가 더 적습니다)' : '드라이브 자료로 바꾸기'}
                  </button>
                  <span className="muted">이 PC 자료를 안전 백업한 뒤 지우고 드라이브 자료로 채웁니다.</span>
                </div>
                <div className="row">
                  <button type="button" className={recommendReplace ? undefined : 'primary'} disabled={dis} onClick={() => void chooseFirst('merge')}>합치기</button>
                  <span className="muted">양쪽 자료를 행마다 합칩니다. 같은 학급이 양쪽에 있으면 학급이 둘 생길 수 있습니다.</span>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {on && !merging && !!view?.firstMergeDone && (
        <div className="stack">
          <p>{`켜짐 · 이 PC: ${view?.deviceName ?? 'PC'}`}</p>
          <div className="row">
            <span>{`마지막 동기화: ${view?.lastOk ? formatLocal(view.lastOk) : '아직 없음'}${run.state === 'running' ? ' · 동기화 중…' : ''}`}</span>
            <button type="button" disabled={dis || run.state === 'running'} onClick={() => requestSync()}>지금 동기화</button>
          </div>
          {kc?.needPass && (
            <div className="stack">
              <p className="warn">{KEY_CHANGED_TEXT}</p>
              <KeyPassForm onDone={(n) => { setMsg(n); recheck() }} />
            </div>
          )}
          {kc?.missing && (
            <form className="stack" onSubmit={submitRecreate} aria-label="열쇠 파일 다시 만들기">
              <p className="warn">{RECREATE_KEY_TEXT}</p>
              <label>
                이 PC의 백업 암호구
                <input type="password" autoComplete="off" value={recreatePass} onChange={(e) => setRecreatePass(e.target.value)} disabled={dis} />
              </label>
              <div className="row"><button type="submit" disabled={dis || !recreatePass}>열쇠 파일 다시 만들기</button></div>
            </form>
          )}
          {kc?.rekey && <p className="warn">{`${REKEY_NEEDED_TEXT}: 아래 '이 PC 연결 끊기' 뒤 다시 켜세요.`}</p>}
          {view?.lastError && (
            <div className="stack">
              <p className="warn">{`최근 오류(${formatLocal(view.lastError.at)}): ${syncErrorText(view.lastError.code)}`}</p>
              {view.lastError.code === 'stale-self' && ask !== 'replace' && (
                <div className="row"><button type="button" disabled={dis} onClick={() => setAsk('replace')}>드라이브 자료로 바꾸기</button></div>
              )}
              {ask === 'replace' && (
                <div className="row confirm-inline" role="group" aria-label="드라이브 자료로 바꾸기 확인">
                  <span className="muted">이 PC 자료를 안전 백업한 뒤 드라이브 자료로 바꿉니다. 이 PC에서만 고친 것은 사라집니다.</span>
                  <button type="button" className="danger" disabled={dis} onClick={() => void doReplace()}>바꾸기</button>
                  <button type="button" disabled={dis} onClick={() => setAsk(null)}>취소</button>
                </div>
              )}
            </div>
          )}
          {!!run.result?.warnings.length && (
            <ul className="plain">
              {run.result.warnings.map((w) => <li key={w} className="muted">{syncWarningText(w)}</li>)}
            </ul>
          )}
          <h4>기기 목록</h4>
          <ul className="plain sync-devices" aria-label="기기 목록">
            {(view?.devices ?? []).map((d) => {
              const asking = typeof ask === 'object' && ask?.remove === d.deviceId
              return (
                <li key={d.deviceId} className="row">
                  <span>{d.deviceName}</span>
                  <span className="muted">{`마지막 ${formatLocal(d.modifiedTime)}`}</span>
                  {d.mine && <span className="tag">이 PC</span>}
                  {d.stale && <span className="tag warn">오래됨</span>}
                  {!d.mine && !asking && (
                    <button type="button" className="link" aria-label={`이 기기 빼기: ${d.deviceName}`} disabled={dis} onClick={() => setAsk({ remove: d.deviceId, name: d.deviceName })}>이 기기 빼기</button>
                  )}
                  {asking && (
                    <span className="row confirm-inline" role="group" aria-label="기기 빼기 확인">
                      <span className="muted">이 기기의 동기화 자료를 드라이브에서 지웁니다. 잃어버린 PC라면 구글 계정 보안에서 Watson의 타사 액세스도 해제하세요.</span>
                      <button type="button" className="danger" onClick={() => void doRemove(d.deviceId, d.deviceName)}>빼기</button>
                      <button type="button" onClick={() => setAsk(null)}>취소</button>
                    </span>
                  )}
                </li>
              )
            })}
            {!view?.devices.length && <li className="muted">아직 기기 목록이 없습니다. 동기화하면 보입니다.</li>}
          </ul>
        </div>
      )}

      {on && (
        <div className="row">
          {ask !== 'disconnect' ? (
            <button type="button" className="link" disabled={dis} onClick={() => setAsk('disconnect')}>이 PC 연결 끊기</button>
          ) : (
            <span className="row confirm-inline" role="group" aria-label="연결 끊기 확인">
              <span className="muted">드라이브에서 이 PC의 동기화 자료를 지우고 동기화를 끕니다. 이 PC 자료는 그대로 남습니다.</span>
              <button type="button" className="danger" disabled={dis} onClick={() => void doDisconnect()}>끊기</button>
              <button type="button" disabled={dis} onClick={() => setAsk(null)}>취소</button>
            </span>
          )}
        </div>
      )}

      <div className="stack">
        <h4>복구 코드</h4>
        {pending && <p className="warn">{RECOVERY_PENDING_TEXT}</p>}
        {ask !== 'recovery' ? (
          <div className="row">
            <button type="button" disabled={dis} onClick={() => setAsk('recovery')}>복구 코드 다시 만들기</button>
            <span className="muted">암호구를 잊었을 때 이 PC 자료를 여는 코드입니다.</span>
          </div>
        ) : (
          <span className="row confirm-inline" role="group" aria-label="복구 코드 다시 만들기 확인">
            <span className="muted">새 복구 코드를 만들면 예전 복구 코드는 더 이상 쓸 수 없습니다.</span>
            <button type="button" className="primary" onClick={() => void doNewCode()}>만들기</button>
            <button type="button" onClick={() => setAsk(null)}>취소</button>
          </span>
        )}
      </div>

      {msg && <p role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <SkippedList skipped={skipped} />

      {busy && (
        <div className="modal-back">
          <div className="modal card stack" role="dialog" aria-modal="true" aria-label="동기화 작업 중" aria-busy="true">
            <p>{busy}</p>
            <p className="muted">끝날 때까지 창을 닫거나 다른 일을 하지 마세요.</p>
            {progress && progress.overall.total > 0 && (
              <>
                <progress max={progress.overall.total} value={progress.overall.done} />
                <span className="muted">{`자료를 드라이브 열쇠로 다시 암호화하는 중 ${progress.overall.done}/${progress.overall.total}`}</span>
              </>
            )}
          </div>
        </div>
      )}

      {step.k === 'code' && (
        <RecoveryCodeDialog
          code={step.r.recoveryCode}
          intro="이 PC 자료를 드라이브 열쇠로 다시 암호화했습니다. 예전 복구 코드는 이제 쓸 수 없습니다. 아래 새 복구 코드는 지금 한 번만 보입니다. 인쇄하거나 파일로 저장해 두세요."
          confirm="적어 두었습니다. 다시 열기"
          onConfirm={() => {
            noteRecoveryCodeSeen(step.r.dbName)
            setStep({ k: 'reopening' })
            session.reopen()
          }}
        >
          <p className="notice">{step.r.notice}</p>
          {step.r.warnings.map((w) => <p key={w} className="muted">{WARN_TEXT[w]}</p>)}
          {(step.r.dropped.rows > 0 || step.r.dropped.files > 0) && (
            <p className="muted">{`풀 수 없던 기록 ${step.r.dropped.rows}개는 옮기지 못했고, 첨부 ${step.r.dropped.files}개는 내용 없이 옮겼습니다(다음 동기화 때 받습니다).`}</p>
          )}
        </RecoveryCodeDialog>
      )}
      {newCode && (
        <RecoveryCodeDialog
          code={newCode}
          intro="새 복구 코드를 만들었습니다. 예전 복구 코드는 이제 쓸 수 없습니다. 아래 코드는 지금 한 번만 보입니다. 인쇄하거나 파일로 저장해 두세요."
          confirm="적어 두었습니다"
          onConfirm={async () => {
            await markRecoveryShown(db)
            setNewCode(null)
            setPending(false)
          }}
        />
      )}
      {step.k === 'reopening' && <p className="muted">자료를 다시 여는 중…</p>}
    </div>
  )
}
