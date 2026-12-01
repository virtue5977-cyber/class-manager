import { useEffect, useRef, useSyncExternalStore } from 'react'
import { useDb } from '../app/context'
import { clearRekey, getSyncBlock, heldRekey, isSyncBlocked, subscribeSyncBlock, syncBlockVersion } from '../lib/sync/syncBlock'
import { markRecoveryShown } from '../lib/sync/enable'
import { RecoveryCodeDialog } from './RecoveryCodeDialog'

const WARN_TEXT: Record<string, string> = {
  'sync-state': '동기화 설정을 저장하지 못했습니다. 다시 연 뒤 동기화를 다시 켜세요',
  'old-db': '예전 자료 정리는 다음에 Watson을 열 때 마칩니다',
  counts: '드라이브 자료 수를 세지 못했습니다. 다시 연 뒤 다시 셉니다',
}

/**
 * 늘 떠 있는 동기화 막기 자리. App에서 PinGate 바로 안, .layout 밖에 둔다: 작업 중에는 앱 틀(.layout)만 inert로 막고,
 * PIN으로 잠기면 이 자리도 잠금 아래(inert·aria-hidden)에 들어가 복구 코드가 잠금 뒤로 새지 않는다.
 * 켜기·다시 암호화 등이 도는 동안 작업 창을 그린다.
 * 다시 암호화가 끝나면 화면(SyncSection)은 코드를 맡기고 곧바로 다시 연다(final review I1: 닫힌 옛 DB에 머물면 PIN 잠금이 막히거나 열린다).
 * 다시 연 새 DB(rekey.dbName)에서 이 자리가 새 복구 코드를 보이고, 확인하면 그 열린 DB에서 표시를 지운다.
 * 맡긴 옛 DB(rekey.from) 위에서는 다시 열기를 기다리며 막기만 한다. 다른 DB가 열렸으면 그 코드는 이 DB 것이 아니니 버린다.
 */
export default function SyncBlockHost() {
  const db = useDb()
  useSyncExternalStore(subscribeSyncBlock, syncBlockVersion)
  const block = getSyncBlock()
  const rekey = heldRekey()
  const blocked = isSyncBlocked()
  const box = useRef<HTMLDivElement>(null)
  const showCode = !!rekey && rekey.dbName === db.name
  const foreign = !!rekey && rekey.dbName !== db.name && rekey.from !== db

  useEffect(() => { if (foreign) clearRekey() }, [foreign])

  useEffect(() => {
    if (!blocked) return
    const els = [...document.querySelectorAll<HTMLElement>('.layout')]
    const was = els.map((e) => e.hasAttribute('inert'))
    for (const e of els) e.setAttribute('inert', '')
    // 막힌 틀 안에 있던 포커스는 창으로 옮긴다
    const active = document.activeElement as HTMLElement | null
    if (active && els.some((e) => e.contains(active))) active.blur()
    return () => els.forEach((e, i) => { if (!was[i]) e.removeAttribute('inert') })
  }, [blocked])
  // 막기가 시작될 때 한 번만 창으로 포커스를 옮긴다(진행 틱마다 아님). 잠금 아래(inert)면 옮기지 않는다(PIN 칸을 빼앗지 않게).
  const busy = !!block
  useEffect(() => {
    const el = box.current
    if (busy && el && !el.closest('[inert]')) el.focus()
  }, [busy])

  if (!blocked) return null
  return (
    <>
      {block && (
        <div className="modal-back">
          <div className="modal card stack" role="dialog" aria-modal="true" aria-label="동기화 작업 중" aria-busy="true" tabIndex={-1} ref={box}>
            <p>{block.label}</p>
            <p className="muted">끝날 때까지 창을 닫거나 다른 일을 하지 마세요.</p>
            {block.progress && block.progress.overall.total > 0 && (
              <>
                <progress max={block.progress.overall.total} value={block.progress.overall.done} />
                <span className="muted">{`자료를 드라이브 열쇠로 다시 암호화하는 중 ${block.progress.overall.done}/${block.progress.overall.total}`}</span>
              </>
            )}
          </div>
        </div>
      )}
      {!block && rekey && showCode && (
        <RecoveryCodeDialog
          code={rekey.recoveryCode}
          intro="이 PC 자료를 드라이브 열쇠로 다시 암호화했습니다. 예전 복구 코드는 이제 쓸 수 없습니다. 아래 새 복구 코드는 지금 한 번만 보입니다. 인쇄하거나 파일로 저장해 두세요."
          confirm="적어 두었습니다"
          onConfirm={async () => {
            // 지금 열린 새 DB에서 표시를 지운다. 못 지우면 표시가 남아 띠가 다시 만들기를 권한다(코드는 이미 vault에 있다).
            try { await markRecoveryShown(db) } catch { /* 위와 같음 */ }
            clearRekey()
          }}
        >
          <p className="notice">{rekey.notice}</p>
          {rekey.warnings.map((w) => <p key={w} className="muted">{WARN_TEXT[w]}</p>)}
          {(rekey.dropped.rows > 0 || rekey.dropped.files > 0) && (
            <p className="muted">{`풀 수 없던 기록 ${rekey.dropped.rows}개는 옮기지 못했고, 첨부 ${rekey.dropped.files}개는 내용 없이 옮겼습니다(다음 동기화 때 받습니다).`}</p>
          )}
        </RecoveryCodeDialog>
      )}
    </>
  )
}
