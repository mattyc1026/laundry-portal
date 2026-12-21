import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AppShell from './components/AppShell.jsx';
import SettingsSheet from './components/SettingsSheet.jsx';
import TowelBanner from './components/TowelBanner.jsx';
import RequestsPanel from './components/RequestsPanel.jsx';
import WelcomeTip from './components/WelcomeTip.jsx';
import ThemeFx from './components/ThemeFx.jsx';
import AuthScreen from './screens/AuthScreen.jsx';
import CalendarScreen from './screens/CalendarScreen.jsx';
import HelpScreen from './screens/HelpScreen.jsx';
import AdminScreen from './screens/AdminScreen.jsx';
import ToastStack from './ui/Toast.jsx';
import { useToasts } from './hooks/useToasts.js';
import { applyAccessibility, applyTheme } from './lib/themes.js';
import {
  ensureAccounts,
  pushChanges,
  seedIfEmpty,
  subscribePortal,
  trackPresence,
} from './lib/sync.js';
import { listenForeground, syncPushToken } from './lib/push.js';
import { groupForUser, nextTowelDay } from './lib/schedule.js';
import { todayKey } from './lib/date.js';
import {
  ADMIN_USER,
  defaultState,
  loadSession,
  loadState,
  recordSignIn,
  saveSession,
  saveState,
  SESSION_KEY,
  STORAGE_KEY,
  userLabel,
} from './lib/store.js';

export default function App() {
  const [state, setState] = useState(loadState);
  const [sessionId, setSessionId] = useState(() => loadSession()?.userId || null);
  const [view, setView] = useState('calendar');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const [bannerHiddenOn, setBannerHiddenOn] = useState(null); // date key
  const [status, setStatus] = useState('connecting');
  const [today, setToday] = useState(todayKey);

  const { toasts, push, dismiss } = useToasts();
  const applyingRemote = useRef(false);

  // Always the newest state, so dispatch can return a result synchronously.
  // Every setState below sets this first, so the two never disagree.
  const stateRef = useRef(state);
  const sessionIdRef = useRef(sessionId);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  // When the connection to the database dropped, or null while it is up.
  const lostAt = useRef(null);

  /* ---- Persistence ----------------------------------------------------- */

  /* localStorage is a cache, not the source of truth. It paints the last
     known schedule instantly on load and keeps the app usable offline; the
     database overwrites it as soon as the first snapshot lands. */
  useEffect(() => { saveState(state); }, [state]);

  useEffect(() => { saveSession(sessionId); }, [sessionId]);

  /* The live subscription. Remote snapshots are applied with the echo guard
     set so they are never pushed straight back to the database. */
  useEffect(() => {
    lostAt.current = Date.now();
    const stop = subscribePortal({
      userId: sessionId,
      fallback: stateRef.current,
      onStatus: (now) => {
        if (now === 'online') lostAt.current = null;
        else if (lostAt.current === null) lostAt.current = Date.now();
        setStatus(now);
      },
      onState: (remote) => {
        applyingRemote.current = true;
        stateRef.current = remote;
        setState(remote);
        applyingRemote.current = false;
      },
    });
    return stop;
  }, [sessionId]);

  /* Seed an empty database from whatever this device already has, so the
     first person to open the portal populates it rather than finding it
     blank. Runs once. */
  useEffect(() => {
    const seeded = defaultState();
    seedIfEmpty(stateRef.current)
      .then(() => ensureAccounts(seeded.users))
      .catch(() => {});
  }, []);

  useEffect(() => trackPresence(sessionId), [sessionId]);

  /* Other tabs on this device stay in step even while offline. */
  useEffect(() => {
    function onStorage(event) {
      if (event.key === STORAGE_KEY) {
        stateRef.current = loadState();
        setState(stateRef.current);
      }
      if (event.key === SESSION_KEY) setSessionId(loadSession()?.userId || null);
    }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  /* Theme and accessibility live on the root element. */
  useEffect(() => { applyTheme(state.settings.theme); }, [state.settings.theme]);
  useEffect(() => {
    applyAccessibility({
      textScale: state.settings.textScale,
      highContrast: state.settings.highContrast,
      reduceMotion: state.settings.reduceMotion,
    });
  }, [state.settings.textScale, state.settings.highContrast, state.settings.reduceMotion]);

  /* Roll the calendar over when the date changes or the tab regains focus. */
  useEffect(() => {
    const sync = () => setToday(todayKey());
    const interval = setInterval(sync, 60000);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', sync);
    };
  }, []);

  /* ---- Derived --------------------------------------------------------- */

  const viewer = useMemo(() => {
    const user = state.users.find((u) => u.id === sessionId);
    return user && user.pin ? user : null;
  }, [state.users, sessionId]);

  const group = useMemo(
    () => (viewer ? groupForUser(state, viewer.id) : null),
    [state, viewer]
  );

  // The towel banner only shows on the day the viewer actually has towel duty.
  const towel = useMemo(() => {
    const next = viewer ? nextTowelDay(state, viewer.id) : null;
    return next && next.day.key === today ? next : null;
  }, [state, viewer, today]);

  /**
   * The single mutation point. Mutators are pure, so the result is available
   * immediately for the toast while the write goes out in the background.
   *
   * Pushing here rather than from an effect on state is what keeps remote
   * snapshots from bouncing back to the database as fresh local writes.
   */
  const commit = useCallback((next, actorId) => {
    const prev = stateRef.current;
    stateRef.current = next;
    setState(next);
    if (!applyingRemote.current) {
      pushChanges(prev, next, actorId).then((out) => {
        if (!out.ok && out.reason !== 'offline') setStatus('error');
      });
    }
  }, []);

  const dispatch = useCallback(
    (mutator) => {
      // The app opens without signal now. A change made then would look saved
      // and quietly disappear, so it is refused instead. A short drop is fine:
      // those writes wait and go out when the connection returns.
      const down = lostAt.current !== null && Date.now() - lostAt.current > 10000;
      if (navigator.onLine === false || down) {
        return { ok: false, message: 'No connection. Try again when you are back online.', type: 'error' };
      }
      const { state: next, result } = mutator(stateRef.current);
      if (result.ok) commit(next, stateRef.current.users.find((u) => u.id === sessionIdRef.current)?.id);
      return result;
    },
    [commit]
  );

  const isAdmin = viewer?.id === ADMIN_USER;
  const screen = view === 'admin' && !isAdmin ? 'calendar' : view;

  /* Notifications: keep this device's token current, and show incoming
     messages as a toast while the app is open (the system only shows them
     when it is closed). */
  const pushToastRef = useRef(push);
  useEffect(() => { pushToastRef.current = push; }, [push]);
  const viewerId = viewer?.id || null;
  useEffect(() => {
    if (!viewerId) return undefined;
    syncPushToken(viewerId);
    return listenForeground((data) => {
      if (data.body) pushToastRef.current(data.body, 'info');
    });
  }, [viewerId]);

  function signIn(id) {
    commit(recordSignIn(stateRef.current, id), id);
    setSessionId(id);
    setView('calendar');
    setBannerHiddenOn(null);
    setTipOpen(true);
  }

  /* ---- Render ---------------------------------------------------------- */

  if (!viewer) {
    return (
      <>
        <ThemeFx />
        <AuthScreen state={state} dispatch={dispatch} push={push} onSignedIn={signIn} />
        <ToastStack toasts={toasts} onDismiss={dismiss} />
      </>
    );
  }

  return (
    <>
      <ThemeFx />
      <AppShell
        viewerName={userLabel(state, viewer.id)}
        viewerColor={group?.color}
        householdName={state.settings.householdName}
        view={screen}
        onNavigate={setView}
        showAdmin={isAdmin}
        status={status}
        onOpenSettings={() => setSettingsOpen(true)}
        onSignOut={() => {
          setSessionId(null);
          setView('calendar');
          push('Signed out.', 'info');
        }}
      >
        {screen === 'calendar' ? (
          <>
            {bannerHiddenOn !== today ? (
              <TowelBanner towel={towel} onDismiss={() => setBannerHiddenOn(today)} />
            ) : null}
            <RequestsPanel state={state} viewer={viewer} dispatch={dispatch} push={push} />
            <CalendarScreen state={state} viewer={viewer} dispatch={dispatch} push={push} />
          </>
        ) : null}

        {screen === 'help' ? <HelpScreen /> : null}

        {screen === 'admin' ? (
          <AdminScreen state={state} viewer={viewer} dispatch={dispatch} push={push} />
        ) : null}
      </AppShell>

      {settingsOpen ? (
        <SettingsSheet
          state={state}
          viewer={viewer}
          dispatch={dispatch}
          push={push}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      {tipOpen ? (
        <WelcomeTip
          name={viewer.firstName || viewer.id}
          onHelp={() => { setTipOpen(false); setView('help'); }}
          onClose={() => setTipOpen(false)}
        />
      ) : null}

      <ToastStack toasts={toasts} onDismiss={dismiss} />
    </>
  );
}
