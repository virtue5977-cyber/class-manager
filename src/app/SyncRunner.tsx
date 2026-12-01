import { useContext, useEffect, useState } from 'react'
import Dexie from 'dexie'
import { useDb, useFs } from './context'
import { getCachedKey, runBackupReport } from '../lib/backup/service'
import { VaultSessionContext } from '../lib/vault/rewrapContext'
import { getGoogle } from '../lib/google/google'
import { createDriveStore } from '../lib/sync/driveStore'
import { getSyncState } from '../lib/sync/state'
import { startSyncRunner } from '../lib/sync/runner'

/**
 * 동기화 러너(spec §7.6). VaultGate가 연 열쇠(VaultSessionContext)와 DB로만 시작한다.
 * 동기화가 켜져 있고 첫 합치기가 끝났을 때만 켜며(S7 carry), 상태가 바뀌면 다시 확인한다. 언마운트·DB·열쇠 바뀜에 정리한다.
 */
export default function SyncRunner() {
  const db = useDb()
  const fs = useFs()
  const session = useContext(VaultSessionContext)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (!session) return
    let live = true
    let t: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      void getSyncState(db).then((s) => { if (live) setReady(s.enabled && s.firstMergeDone) }, () => {})
    }
    const onMutated = () => { clearTimeout(t); t = setTimeout(check, 300) }
    check()
    Dexie.on('storagemutated', onMutated as never)
    return () => { live = false; clearTimeout(t); Dexie.on('storagemutated').unsubscribe(onMutated as never) }
  }, [db, session])

  const dek = session?.dek
  const keyId = session?.keyId
  useEffect(() => {
    if (!ready || !dek || !keyId) return
    const g = getGoogle()
    if (!g) return
    // 합치기 전 안전 백업(하루 한 번은 syncOnce가 정한다). runAutoBackup은 같은 줄이라 교착하므로 부르지 않는다.
    const safetyBackup = async () => {
      if (!(await getCachedKey(db))) return
      const s = await fs.restoreFolder()
      if (s.status === 'ready') await runBackupReport(db, s.folder, { now: new Date() })
    }
    return startSyncRunner({ db, dek, keyId, store: createDriveStore(g), now: () => new Date(), safetyBackup })
  }, [ready, db, fs, dek, keyId])

  return null
}
