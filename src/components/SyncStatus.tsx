import { useContext, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useDb } from '../app/context'
import { useLive } from '../lib/ui/useLive'
import { VaultSessionContext } from '../lib/vault/rewrapContext'
import { getSyncRunState, onSyncState, type SyncRunEvent } from '../lib/sync/runner'
import { formatLocal, readSyncView, type SyncView } from '../lib/sync/syncUi'
import { syncErrorText } from '../lib/sync/state'

/** 러너 상태(onSyncState). 처음 값은 마지막 이벤트. */
export function useSyncRun(): SyncRunEvent {
  const [e, setE] = useState<SyncRunEvent>(() => getSyncRunState())
  useEffect(() => onSyncState(setE), [])
  return e
}

/** 동기화 상태(meta 'sync', 바뀌면 다시 읽는다). 읽기 전에는 null. */
export function useSyncView(): SyncView | null {
  const db = useDb()
  return useLive<SyncView | null>(() => readSyncView(db), [db], null)
}

export const SYNC_SETTINGS = '/settings?tab=google&section=sync'

/** 사이드바 아래 동기화 상태: 동기화됨 / 동기화 중… / 동기화 오류(누르면 설정의 동기화 칸). */
export default function SyncStatus() {
  const session = useContext(VaultSessionContext)
  const view = useSyncView()
  const run = useSyncRun()
  const navigate = useNavigate()
  if (!session || !view?.enabled) return null
  const go = () => navigate(SYNC_SETTINGS)
  if (!view.firstMergeDone) {
    return (
      <div className="sync-status warn">
        <button type="button" className="link" onClick={go}>처음 합치기 필요</button>
      </div>
    )
  }
  if (run.state === 'running') return <div className="sync-status" role="status">동기화 중…</div>
  const code = run.result?.error ?? view.lastError?.code
  if (run.state === 'error' || view.lastError) {
    return (
      <div className="sync-status err">
        <button type="button" className="link" title={code ? syncErrorText(code) : undefined} onClick={go}>동기화 오류</button>
      </div>
    )
  }
  return <div className="sync-status ok" title={view.lastOk ? `마지막 동기화 ${formatLocal(view.lastOk)}` : undefined}>동기화됨</div>
}
