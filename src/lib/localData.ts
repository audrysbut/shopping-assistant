import { importBackup, type AppDatabase } from './appDb';
import { clearStoredAccount } from './accountStore';

export async function wipeLocalData(db: AppDatabase): Promise<void> {
  clearStoredAccount();
  await importBackup(db, {
    format: 'shopping-assistant-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    profile: null,
    lists: [],
    items: [],
  });
}
