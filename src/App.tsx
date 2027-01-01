import LabApp from './LabApp';
import { BrandMark, Icon } from './components/Icons';
import { nav } from './app/routes';
import { useHashRoute } from './app/useHashRoute';
import { useShoppingApp } from './app/useShoppingApp';
import { JoinListScreen } from './features/join/JoinListScreen';
import { ListScreen } from './features/list/ListScreen';
import { ListsScreen } from './features/lists/ListsScreen';
import { OnboardingScreen } from './features/onboarding/OnboardingScreen';
import { PairJoinScreen } from './features/pairing/PairJoinScreen';
import { SettingsScreen } from './features/settings/SettingsScreen';

export default function App() {
  const route = useHashRoute();
  const app = useShoppingApp(route);

  const activeList = route.name === 'list' ? app.lists.find((l) => l.id === route.listId) ?? null : null;

  if (route.name === 'lab') return <LabApp />;

  return (
    <div className="app-shell real-app">
      <header className="topbar">
        <button className="brand" onClick={() => nav('#/')} aria-label="Home">
          <BrandMark />
          <div className="brand-text">
            <span className="eyebrow">Offline-first</span>
            <strong>Shopping Assistant</strong>
          </div>
        </button>
        <div className="topbar-actions">
          {app.profile && <span className="muted small" data-testid="autosync-status">{app.autoSyncState?.phase ? `Sync: ${app.autoSyncState.phase}` : 'Sync: idle'}</span>}
          {app.profile && (
            <button className="icon-btn icon-btn-bordered" aria-label="Settings" onClick={() => nav('#/settings')} data-testid="open-settings">
              <Icon name="settings" size={18} />
            </button>
          )}
        </div>
      </header>

      {app.error && <div className="banner error" role="alert">{app.error}</div>}
      {app.notice && <div className="banner notice" role="status">{app.notice}<button className="link-btn" onClick={() => app.setNotice(null)}>Dismiss</button></div>}

      {app.loading && <div className="card"><p>Loading local database…</p></div>}

      {!app.loading && app.db && route.name === 'pair' && (
        <PairJoinScreen
          db={app.db}
          config={app.config}
          token={route.token}
          onDone={async (profile, account) => {
            app.setProfile(profile);
            app.setAccount(account);
            app.setNotice('Device paired.');
            nav('#/');
          }}
          onError={app.setError}
        />
      )}

      {!app.loading && app.db && !app.profile && route.name !== 'pair' && (
        <OnboardingScreen
          db={app.db}
          onDone={async (profile, account) => {
            app.setProfile(profile);
            app.setAccount(account);
            app.setNotice('Account created locally. Save your recovery phrase from Settings.');
            nav('#/settings');
          }}
        />
      )}

      {!app.loading && app.db && app.profile && route.name === 'join-list' && (
        <JoinListScreen
          db={app.db}
          profile={app.profile}
          account={app.account}
          config={app.config}
          listId={route.listId}
          token={route.token}
          onDone={() => nav('#/')}
          onNotice={app.setNotice}
          onError={app.setError}
        />
      )}

      {!app.loading && app.db && app.profile && route.name === 'lists' && (
        <ListsScreen
          db={app.db}
          profile={app.profile}
          lists={app.lists}
          onOpen={(id) => nav(`#/list/${encodeURIComponent(id)}`)}
          onChanged={app.nudgeAutoSync}
        />
      )}

      {!app.loading && app.db && app.profile && route.name === 'list' && (
        <ListScreen
          db={app.db}
          profile={app.profile}
          account={app.account}
          config={app.config}
          list={activeList}
          listId={route.listId}
          items={app.items}
          onBack={() => nav('#/')}
          onNotice={app.setNotice}
          onError={app.setError}
          onChanged={app.nudgeAutoSync}
        />
      )}

      {!app.loading && app.db && app.profile && route.name === 'settings' && (
        <SettingsScreen
          db={app.db}
          profile={app.profile}
          account={app.account}
          config={app.config}
          onConfigChange={app.updateConfig}
          onAccountChange={app.setAccount}
          onProfileChange={app.setProfile}
          onNotice={app.setNotice}
          onError={app.setError}
          onBack={() => nav('#/')}
          onChanged={app.nudgeAutoSync}
        />
      )}

      <footer className="footer">
        <span>Local-only data · no server</span>
        <button className="link-btn" onClick={() => nav('#/lab')}>Open risk lab</button>
      </footer>
    </div>
  );
}
