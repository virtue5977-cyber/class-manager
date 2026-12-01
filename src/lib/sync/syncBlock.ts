// 동기화 작업이 앱을 막는 동안의 상태(S8 fix I1). 무거운 의존 없이 단축키·앱 틀이 읽는다.
// - block: 켜기·다시 암호화·합치기·바꾸기·끊기가 도는 동안. 앱 틀은 inert, 단축키는 무시, 창은 늘 떠 있는 곳(SyncBlockHost)이 그린다.
// - rekeyed: 다시 암호화가 끝나 새 복구 코드를 맡겼다. 화면은 곧바로 다시 열고(닫힌 옛 DB에 머물지 않는다, final review I1),
//   다시 연 새 DB(dbName)에서 SyncBlockHost가 코드를 보인다. 화면을 떠나도, 잠갔다 풀어도 남는다.
import type { Progress } from '../vault/migrate'
import type { RekeyWarning } from './enable'

export interface SyncBlock { label: string; progress?: Progress }
export interface HeldRekey {
  recoveryCode: string
  dbName: string
  notice: string
  warnings: RekeyWarning[]
  dropped: { rows: number; files: number }
  /** 맡길 때의 (곧 닫히는) 옛 DB 객체. 다시 열기 전까지는 코드를 보이지도 버리지도 않는다. */
  from?: unknown
}

let block: SyncBlock | null = null
let rekeyed: HeldRekey | null = null
let version = 0
const subs = new Set<() => void>()
const notify = () => { version++; for (const f of [...subs]) f() }

export function subscribeSyncBlock(f: () => void): () => void {
  subs.add(f)
  return () => void subs.delete(f)
}
export const syncBlockVersion = () => version

export const getSyncBlock = (): SyncBlock | null => block
export function setSyncBlock(label: string | null): void { block = label ? { label } : null; notify() }
export function setSyncBlockProgress(p: Progress | undefined): void {
  if (!block) return
  block = { ...block, progress: p }
  notify()
}

export const heldRekey = (): HeldRekey | null => rekeyed
export function holdRekey(r: HeldRekey): void { rekeyed = r; notify() }
export function clearRekey(): void { rekeyed = null; notify() }

/** 단축키·화면 이동을 막아야 하는가(작업 중이거나, 다시 열기를 기다리거나 새 복구 코드를 보이는 중). */
export const isSyncBlocked = (): boolean => !!block || !!rekeyed
