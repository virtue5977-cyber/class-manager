import { useLayoutPrefs } from './lib/ui/layoutPrefs'
import NotesPage from './pages/notes/NotesPage'
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { isDesktopApp } from './lib/settings'
import { newerDataPresent } from './lib/vault/guard'
import { getDesktop } from './lib/desktop/bridge'
import OldExeScreen from './components/OldExeScreen'
import VaultGate, { type RenderSetup } from './app/VaultGate'
import MigrationWizard from './app/MigrationWizard'
import { flushAll, wireBeforeClose } from './lib/ui/flush'
import HtmlEndBanner from './components/HtmlEndBanner'
import { HashRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { AppProviders } from './app/context'
import Sidebar from './components/Sidebar'
import Shortcuts from './components/Shortcuts'
import WButton from './components/command/WButton'
import StartupTasks from './components/StartupTasks'
import HideNamesBar from './components/HideNames'
import BackupBanner from './components/BackupBanner'
import BrokenRowsBanner from './components/BrokenRowsBanner'
import QuotaBanner from './components/QuotaBanner'
import GoogleErrorBanner from './components/GoogleErrorBanner'
import SyncBanners from './components/SyncBanners'
import PinGate from './components/PinGate'
import UpdateBanner from './components/UpdateBanner'
import GoogleAutoSync from './components/GoogleAutoSync'
import SyncRunner from './app/SyncRunner'
import SyncBlockHost from './components/SyncBlockHost'
import SettingsPage from './pages/settings/SettingsPage'
import ClassPage, { CLASS_SUBS, type ClassSub } from './pages/class/ClassPage'
import AttendancePage from './pages/attendance/AttendancePage'
import ReportsPage from './pages/reports/ReportsPage'
import StatsPage from './pages/stats/StatsPage'
import CounselingPage from './pages/counseling/CounselingPage'
import HomePage from './pages/home/HomePage'
import CalendarPage from './pages/calendar/CalendarPage'
import { GlobalClassContext } from './pages/common/useClasses'
import type { AppDB } from './lib/db/schema'
import { createWebFsAdapter } from './lib/fs/web'
import { createDesktopFsAdapter, type DesktopBackupApi } from './lib/fs/desktop'
import type { FsAdapter } from './lib/fs/adapter'

/** backupIterations는 테스트에서 키 유도를 빠르게 하기 위한 값이다. */
/** 창을 닫거나 숨길 때 미뤄 둔 저장을 바로 한다(노트·누가기록 입력). */
function FlushOnLeave() {
  useEffect(() => {
    const now = () => void flushAll()
    const hide = () => document.visibilityState === 'hidden' && now()
    window.addEventListener('pagehide', now)
    window.addEventListener('beforeunload', now)
    // exe: 메인이 닫기 전에 보내는 신호에 저장이 끝난 뒤 답한다.
    const unWire = wireBeforeClose(getDesktop())
    document.addEventListener('visibilitychange', hide)
    return () => {
      window.removeEventListener('pagehide', now)
      window.removeEventListener('beforeunload', now)
      unWire()
      document.removeEventListener('visibilitychange', hide)
    }
  }, [])
  return null
}

type AppProps = { db?: AppDB; fs?: FsAdapter; backupIterations?: number }

/** VaultGate 설정 자리: 옮기기·첫 설치·끝나지 않은 작업은 마법사가 맡는다. */
const renderSetup: RenderSetup = (p) => <MigrationWizard reason={p.reason} done={p.done} setupKey={p.key} />

/** 옛 exe(SHELL ≤6)는 새 암호화 DB가 있으면 DB를 열기 전에 멈춘다. */
export default function App(props: AppProps) {
  // 되돌리기 판정: React 뿌리가 붙으면 곧바로 알린다(옛 exe 지킴이·vault·마법사·PIN보다 먼저).
  // 자식(VaultGate 등)의 useEffect보다 먼저 돌도록 레이아웃 효과로 부른다.
  useLayoutEffect(() => {
    try {
      const r = getDesktop()?.bundle?.alive?.()
      if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(() => {})
    } catch { /* 옛 exe */ }
  }, [])
  const old = isDesktopApp() && ((window as { desktop?: { shell?: number } }).desktop?.shell ?? 0) <= 6
  const [blocked, setBlocked] = useState<boolean | null>(old ? null : false)
  useEffect(() => {
    if (!old) return
    let live = true
    newerDataPresent().then((b) => live && setBlocked(b))
    return () => { live = false }
  }, [old])
  if (blocked === null) return null
  if (blocked) return <OldExeScreen />
  // 시험이 DB를 넣어 주면 그대로, 아니면 VaultGate가 열쇠를 풀어 DB를 연 뒤에만 앱을 붙인다(웹은 평문 createDb).
  if (props.db) return <AppMain {...props} db={props.db} />
  return <VaultGate renderSetup={renderSetup}>{(db) => <AppMain {...props} db={db} />}</VaultGate>
}

function AppMain(props: AppProps & { db: AppDB }) {
  const db = props.db
  const fs = useMemo(() => {
    if (props.fs) return props.fs
    const desktop = (window as { desktop?: { backup?: DesktopBackupApi } }).desktop?.backup
    return desktop ? createDesktopFsAdapter(db, desktop) : createWebFsAdapter(db)
  }, [props.fs, db])
  return (
    <AppProviders db={db} fs={fs}>
      <PinGate>
      {/* 동기화 막기 자리: .layout(작업 중 inert) 밖, PIN 잠금 안(잠기면 함께 inert·가려짐) */}
      <SyncBlockHost />
      <HashRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <GlobalClassContext.Provider value={true}>
        <LayoutFrame>
          <button type="button" className="skip-link" onClick={() => document.getElementById('main')?.focus()}>본문으로</button>
          <Shortcuts />
          <FlushOnLeave />
          <StartupTasks />
          <SyncRunner />
          <Sidebar />
          <main className="content" id="main" tabIndex={-1}>
            <HideNamesBar />
            <HtmlEndBanner />
            <UpdateBanner />
            <GoogleAutoSync />
            <BackupBanner />
            <BrokenRowsBanner />
            <QuotaBanner />
            <GoogleErrorBanner />
            <SyncBanners />
            <AppRoutes backupIterations={props.backupIterations} />
          </main>
          <WButton />
        </LayoutFrame>
        </GlobalClassContext.Provider>
      </HashRouter>
      </PinGate>
    </AppProviders>
  )
}

/** 전체 틀: 왼쪽 메뉴 너비는 설정 > 화면에서(이 기기) */
function LayoutFrame({ children }: { children: React.ReactNode }) {
  const p = useLayoutPrefs()
  return (
    <div className="layout" style={{ ['--side-w' as string]: `${p.sidebarW}px` }}>
      {children}
    </div>
  )
}

/** 옛 주소를 새 주소로 넘긴다(쿼리 유지). */
function Moved({ to }: { to: string }) {
  const { search } = useLocation()
  return <Navigate to={to + search} replace />
}

function ClassRoute() {
  const { sub } = useParams()
  return CLASS_SUBS.some((x) => x.sub === sub) ? <ClassPage sub={sub as ClassSub} /> : <Navigate to="/class/roster" replace />
}

export function AppRoutes(props: { backupIterations?: number }) {
  return (
    <Routes>
      <Route path="/" element={<HomePage />} />
      <Route path="/calendar" element={<CalendarPage />} />
      <Route path="/attendance" element={<AttendancePage />} />
      <Route path="/attendance/reports" element={<ReportsPage />} />
      <Route path="/attendance/stats" element={<StatsPage />} />
      <Route path="/counseling" element={<CounselingPage />} />
      <Route path="/notes" element={<NotesPage />} />
      <Route path="/class" element={<Moved to="/class/roster" />} />
      <Route path="/class/:sub" element={<ClassRoute />} />
      <Route path="/settings" element={<SettingsPage backupIterations={props.backupIterations} />} />
      <Route path="/reports" element={<Moved to="/attendance/reports" />} />
      <Route path="/stats" element={<Moved to="/attendance/stats" />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}
