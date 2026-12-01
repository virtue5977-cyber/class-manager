// 자동 백업과 동기화가 함께 쓰는 한 줄. 한 번에 하나만 돌고, 앞의 것이 실패해도 다음 것은 돈다.
let tail: Promise<unknown> = Promise.resolve()

export function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn)
  tail = run.catch(() => {})
  return run
}
