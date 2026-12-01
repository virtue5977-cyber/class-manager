import { useState, type ReactNode } from 'react'
import { saveCodeFile } from '../app/VaultGate'

/** 새 복구 코드를 한 번 보이는 창. 확인(onConfirm)을 누를 때까지 닫히지 않는다. */
export function RecoveryCodeDialog({ code, intro, confirm, onConfirm, children }: {
  code: string
  intro: string
  confirm: string
  onConfirm: () => void | Promise<void>
  children?: ReactNode
}) {
  const [busy, setBusy] = useState(false)
  return (
    <div className="modal-back">
      <div className="modal card stack" role="dialog" aria-modal="true" aria-label="새 복구 코드">
        <h3>새 복구 코드</h3>
        <p>{intro}</p>
        <p className="recovery-code" data-testid="sync-recovery-code">{code}</p>
        {children}
        <div className="row">
          <button type="button" onClick={() => window.print()}>인쇄</button>
          <button type="button" onClick={() => saveCodeFile(code)}>파일로 저장</button>
        </div>
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try { await onConfirm() } finally { setBusy(false) }
          }}
        >
          {confirm}
        </button>
      </div>
    </div>
  )
}
