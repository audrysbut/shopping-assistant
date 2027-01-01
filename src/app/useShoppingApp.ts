import { useCallback, useEffect, useRef, useState } from 'react';
import {
  exportAccountState,
  getOrCreateAccountForProfile,
  importAccountState,
  isThisDeviceRevoked,
  loadStoredAccount,
  recordLocalSync,
  syncProfileIds,
  type StoredAccount,
} from '../lib/accountStore';
import { AutoSyncManager } from '../lib/autoSync';
import {
  getAppDb,
  getProfile,
  getSyncPayload,
  importBackup,
  mergeSyncPayload,
  saveProfile,
  subscribeItems,
  subscribeLists,
  type AppDatabase,
  type ItemDoc,
  type ListDoc,
  type ProfileDoc,
} from '../lib/appDb';
import { buildIceServers, defaultConfig, loadConfig, saveConfig, type LabConfig } from '../lib/config';
import { compactDeletedItems } from '../lib/compaction';
import { wipeLocalData } from '../lib/localData';
import type { SessionState } from '../lib/appSync';
import { applySyncPayload, buildSyncPayload } from '../lib/syncPayload';
import type { Route } from './routes';

export interface ShoppingAppState {
  db: AppDatabase | null;
  profile: ProfileDoc | null;
  account: StoredAccount | null;
  lists: ListDoc[];
  items: ItemDoc[];
  loading: boolean;
  error: string | null;
  notice: string | null;
  config: LabConfig;
  autoSyncState: SessionState | null;
  setNotice: (value: string | null) => void;
  setError: (value: string | null) => void;
  updateConfig: (config: LabConfig) => void;
  setAccount: (account: StoredAccount | null) => void;
  setProfile: (profile: ProfileDoc) => void;
  nudgeAutoSync: () => void;
  reloadProfile: () => Promise<void>;
}

export function useShoppingApp(route: Route): ShoppingAppState {
  const [db, setDb] = useState<AppDatabase | null>(null);
  const [profile, setProfile] = useState<ProfileDoc | null>(null);
  const [account, setAccount] = useState<StoredAccount | null>(null);
  const [lists, setLists] = useState<ListDoc[]>([]);
  const [items, setItems] = useState<ItemDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [config, setConfig] = useState<LabConfig>(() => {
    try { return loadConfig(); } catch { return defaultConfig(); }
  });
  const [autoSyncState, setAutoSyncState] = useState<SessionState | null>(null);

  const autoRef = useRef<AutoSyncManager | null>(null);
  const latestRef = useRef({ db: null as AppDatabase | null, profile: null as ProfileDoc | null, account: null as StoredAccount | null, config: defaultConfig() });
  latestRef.current = { db, profile, account, config };

  const nudgeAutoSync = useCallback(() => {
    autoRef.current?.nudge();
  }, []);

  const updateConfig = useCallback((next: LabConfig) => {
    saveConfig(next);
    setConfig(next);
  }, []);

  const reloadProfile = useCallback(async () => {
    if (!db) return;
    setProfile(await getProfile(db));
  }, [db]);

  // Bootstrap: open local DB, reconcile account/profile, and handle revoked-device wipe.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const database = await getAppDb();
        await compactDeletedItems(database).catch(() => {});

        let nextProfile = await getProfile(database);
        let nextAccount: StoredAccount | null = null;

        if (nextProfile) {
          nextAccount = getOrCreateAccountForProfile(nextProfile);
          const synced = syncProfileIds(nextProfile, nextAccount);
          if (synced !== nextProfile) {
            await saveProfile(database, synced);
            nextProfile = synced;
          }

          if (isThisDeviceRevoked(nextAccount)) {
            await wipeLocalData(database);
            nextProfile = null;
            nextAccount = null;
            if (!cancelled) setNotice('This device was removed from the account. Local data was wiped.');
          } else {
            recordLocalSync(nextAccount);
          }
        }

        if (cancelled) return;
        setDb(database);
        setProfile(nextProfile);
        setAccount(nextAccount);
        setLoading(false);
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
          setLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Subscribe to the lists collection for the sidebar/home screen.
  useEffect(() => {
    if (!db) return;
    return subscribeLists(db, setLists);
  }, [db]);

  // Subscribe to items for the currently opened list only.
  useEffect(() => {
    if (!db || route.name !== 'list') {
      setItems([]);
      return;
    }
    return subscribeItems(db, route.listId, setItems);
  }, [db, route]);

  // Keep background auto-sync running for the active local account/device.
  useEffect(() => {
    if (!db || !profile) return;

    const manager = new AutoSyncManager({
      getConfig: () => latestRef.current.config,
      getAccount: () => loadStoredAccount(),
      getProfile: () => {
        const current = latestRef.current.profile;
        return current
          ? { accountId: current.accountId, deviceId: current.deviceId, deviceName: current.deviceName }
          : null;
      },
      getSharedListIds: async () => {
        const currentProfile = latestRef.current.profile;
        if (!currentProfile) return [];
        const all = await db.memberships.find().exec();
        const mine = all
          .map((doc: any) => doc.toJSON())
          .filter((m: any) => m.accountId === currentProfile.accountId && m.status === 'active');
        return [...new Set(mine.map((m: any) => String(m.listId)))];
      },
      handlers: {
        getPayload: async () => {
          const currentProfile = latestRef.current.profile;
          if (!currentProfile) throw new Error('No local profile.');
          return buildSyncPayload(db, {
            accountId: currentProfile.accountId,
            deviceId: currentProfile.deviceId,
            deviceName: currentProfile.deviceName,
          });
        },
        onPayload: async (payload: any) => {
          const currentProfile = latestRef.current.profile;
          if (!currentProfile) return;
          const result = await applySyncPayload(
            db,
            payload,
            { accountId: currentProfile.accountId, deviceId: currentProfile.deviceId, deviceName: currentProfile.deviceName },
            { enforceMembershipRemovals: false, applyTombstoneAcks: true },
          );

          if (result.mergedAccount) setAccount({ ...result.mergedAccount });
          if (result.revoked) {
            await wipeLocalData(db);
            window.location.hash = '#/';
            window.location.reload();
          }
        },
      },
      onState: setAutoSyncState,
    });

    autoRef.current = manager;
    manager.start();
    return () => {
      manager.stop();
      if (autoRef.current === manager) autoRef.current = null;
    };
  }, [db, profile?.accountId, profile?.deviceId]);

  return {
    db,
    profile,
    account,
    lists,
    items,
    loading,
    error,
    notice,
    config,
    autoSyncState,
    setNotice,
    setError,
    updateConfig,
    setAccount,
    setProfile,
    nudgeAutoSync,
    reloadProfile,
  };
}
