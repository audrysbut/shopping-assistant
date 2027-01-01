import { useEffect, useRef, useState } from 'react';
import { AppSyncSession, type SessionState, type SyncWirePayload } from '../../lib/appSync';
import { loadHeartbeats, loadStoredAccount, mergeIncomingAccountState } from '../../lib/accountStore';
import { buildIceServers, type LabConfig } from '../../lib/config';
import {
  ensureListMeta,
  ensureOwnerMembership,
  getSyncPayload,
  listMemberships,
  mergeSyncPayload,
  removeMember,
  upsertMembership,
  type AppDatabase,
  type ListMetaDoc,
  type MembershipDoc,
  type ProfileDoc,
} from '../../lib/appDb';
import { inviteLink } from '../../lib/invite';
import { hexToBytes, sha256HexOf, signText } from '../../lib/protocol/crypto';
import { rosterOf } from '../../lib/protocol/roster';
import { makeQrDataUrl } from '../../lib/qr';

interface Options {
  db: AppDatabase;
  profile: ProfileDoc;
  config: LabConfig;
  listId: string;
  onNotice: (m: string) => void;
}

export function useListShare({ db, profile, config, listId, onNotice }: Options) {
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareQr, setShareQr] = useState<string | null>(null);
  const [pendingJoin, setPendingJoin] = useState<SyncWirePayload['request'] | null>(null);
  const [shareStatus, setShareStatus] = useState('');
  const [members, setMembers] = useState<MembershipDoc[]>([]);
  const shareSessionRef = useRef<AppSyncSession | null>(null);
  const approvedAccountIdRef = useRef<string | null>(null);

  // Stop any active share session when leaving the list screen.
  useEffect(() => () => { shareSessionRef.current?.stop(); }, []);

  // Refresh members when the list, share state, or pending join changes.
  useEffect(() => {
    listMemberships(db, listId).then(setMembers).catch(() => {});
  }, [db, listId, pendingJoin, shareUrl]);

  function updateStatus(state: SessionState) {
    setShareStatus(`${state.phase}${state.detail ? ` — ${state.detail}` : ''}${state.error ? ` (${state.error})` : ''}`);
  }

  async function startShare() {
    await ensureListMeta(db, listId, profile.accountId);
    await ensureOwnerMembership(db, listId, profile.accountId);
    shareSessionRef.current?.stop();
    approvedAccountIdRef.current = null;

    const session = new AppSyncSession();
    shareSessionRef.current = session;
    session.subscribe(updateStatus);

    const invite = session.beginHost({
      relays: config.relays,
      iceServers: buildIceServers(config),
      forceRelay: config.forceRelay,
      profile: { accountId: profile.accountId, deviceId: profile.deviceId, name: profile.deviceName },
      handlers: {
        getPayload: async () => {
          const acct = loadStoredAccount();
          const approved = approvedAccountIdRef.current;
          const memberships = await listMemberships(db, listId);
          const approvedMembership = approved ? memberships.find((m) => m.accountId === approved && m.status === 'active') : null;
          if (!approvedMembership) {
            return { kind: 'waiting-approval', listId, sentAt: Date.now(), deviceId: profile.deviceId, accountId: profile.accountId } satisfies SyncWirePayload;
          }
          const payload = await getSyncPayload(db);
          const metaDoc = await db.list_meta.findOne(listId).exec();
          return {
            kind: 'sync',
            listId,
            lists: payload.lists.filter((l) => l.id === listId),
            items: payload.items.filter((i) => i.listId === listId),
            accountOps: acct?.account.ops ?? [],
            heartbeats: loadHeartbeats(),
            memberships,
            listMeta: metaDoc ? [metaDoc.toJSON() as ListMetaDoc] : [],
            sentAt: Date.now(),
            deviceId: profile.deviceId,
            accountId: profile.accountId,
          } satisfies SyncWirePayload;
        },
        onPayload: async (payload) => {
          if (payload.kind === 'join-request' && payload.listId === listId && payload.request) {
            setPendingJoin(payload.request);
            onNotice(`Join request from ${payload.request.name ?? 'unknown device'}`);
            return;
          }
          if (payload.kind === 'sync') {
            const approved = approvedAccountIdRef.current;
            if (!approved || payload.accountId !== approved) return;
            await mergeSyncPayload(db, { lists: payload.lists ?? [], items: payload.items ?? [] }, { accountId: profile.accountId, deviceId: profile.deviceId });
            mergeIncomingAccountState({ ops: payload.accountOps ?? [], heartbeats: payload.heartbeats ?? [] });
            onNotice('Sync data received.');
          }
        },
      },
      now: Date.now(),
    });

    const base = window.location.origin + import.meta.env.BASE_URL;
    const token = inviteLink(invite, base).split('#/invite/')[1] || '';
    const url = `${base}#/join-list/${encodeURIComponent(listId)}/${encodeURIComponent(token)}`;
    setShareUrl(url);
    setShareQr(await makeQrDataUrl(url));
  }

  async function approveJoin() {
    if (!pendingJoin) return;
    const meta = await ensureListMeta(db, listId, profile.accountId);
    await ensureOwnerMembership(db, listId, profile.accountId);
    await upsertMembership(db, { id: `${listId}:${pendingJoin.accountId}`, listId, accountId: pendingJoin.accountId, status: 'active', role: 'member', updatedAt: Date.now() });

    const metaDoc = await db.list_meta.findOne(listId).exec();
    if (metaDoc) await metaDoc.patch({ currentEpoch: (meta.currentEpoch || 1) + 1, updatedAt: Date.now(), pendingRotation: false });

    const payload = await getSyncPayload(db);
    const memberships = await listMemberships(db, listId);
    const metaDoc2 = await db.list_meta.findOne(listId).exec();
    const acct = loadStoredAccount();
    approvedAccountIdRef.current = pendingJoin.accountId;

    try {
      const session = shareSessionRef.current as any;
      const approval: SyncWirePayload = {
        kind: 'approval',
        listId,
        lists: payload.lists.filter((l) => l.id === listId),
        items: payload.items.filter((i) => i.listId === listId),
        accountOps: acct?.account.ops ?? [],
        heartbeats: loadHeartbeats(),
        memberships,
        listMeta: metaDoc2 ? [metaDoc2.toJSON() as ListMetaDoc] : [],
        sentAt: Date.now(),
        deviceId: profile.deviceId,
        accountId: profile.accountId,
      };
      approval.signPublicKey = acct ? rosterOf(acct.account).active.get(acct.device.deviceId)?.signPublicKey ?? '' : '';
      approval.signature = acct ? signText(sha256HexOf(JSON.stringify(approval)), hexToBytes(acct.device.signPrivateKey)) : '';
      if (session?.channel && session.channel.readyState === 'open') session.channel.send(JSON.stringify({ t: 'sync', payload: approval }));
      else await session?.sendPayloadNow?.();
    } catch {}

    setPendingJoin(null);
    setMembers(await listMemberships(db, listId));
    onNotice('Member approved and list shared.');
  }

  async function denyJoin() {
    try {
      const session = shareSessionRef.current as any;
      const denied: SyncWirePayload = { kind: 'denied', listId, sentAt: Date.now(), deviceId: profile.deviceId, accountId: profile.accountId };
      if (session?.channel && session.channel.readyState === 'open') session.channel.send(JSON.stringify({ t: 'sync', payload: denied }));
    } catch {}
    setPendingJoin(null);
    onNotice('Join request denied.');
  }

  async function removeActiveMember(member: MembershipDoc) {
    await removeMember(db, listId, member.accountId);
    await upsertMembership(db, { ...member, status: 'removed', updatedAt: Date.now() });
    const metaDoc = await db.list_meta.findOne(listId).exec();
    if (metaDoc) {
      const meta = metaDoc.toJSON() as ListMetaDoc;
      await metaDoc.patch({ currentEpoch: (meta.currentEpoch || 1) + 1, updatedAt: Date.now(), pendingRotation: false });
    }
    setMembers(await listMemberships(db, listId));
    onNotice('Member removed. New list epoch created; removed member will not receive future sync updates.');
  }

  function closeShare() {
    setShareUrl(null);
    setShareQr(null);
    shareSessionRef.current?.stop();
  }

  return {
    shareUrl,
    shareQr,
    shareStatus,
    members,
    pendingJoin,
    startShare,
    approveJoin,
    denyJoin,
    removeActiveMember,
    closeShare,
  };
}
