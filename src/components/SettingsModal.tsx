import { useState } from 'react';
import {
  hasTurn,
  LOCAL_TEST_RELAY,
  normalizeConfig,
  parseLines,
  PUBLIC_RELAYS,
  PUBLIC_STUN,
  type LabConfig,
} from '../lib/config';

interface SettingsModalProps {
  config: LabConfig;
  onSave: (config: LabConfig) => void;
  onClose: () => void;
}

export function SettingsModal({ config, onSave, onClose }: SettingsModalProps) {
  const [relayText, setRelayText] = useState(config.relays.join('\n'));
  const [stunText, setStunText] = useState(config.stunUrls.join('\n'));
  const [turnUrl, setTurnUrl] = useState(config.turnUrl);
  const [turnUsername, setTurnUsername] = useState(config.turnUsername);
  const [turnCredential, setTurnCredential] = useState(config.turnCredential);
  const [forceRelay, setForceRelay] = useState(config.forceRelay);
  const [error, setError] = useState<string | null>(null);

  const handleSave = () => {
    const relays = parseLines(relayText);
    const invalidRelay = relays.find((relay) => !/^wss?:\/\//i.test(relay));
    if (relays.length === 0) {
      setError('Add at least one ws:// or wss:// Nostr relay.');
      return;
    }
    if (invalidRelay) {
      setError(`"${invalidRelay}" is not a ws:// or wss:// relay URL.`);
      return;
    }
    const next = normalizeConfig({
      relays,
      stunUrls: parseLines(stunText),
      turnUrl,
      turnUsername,
      turnCredential,
      forceRelay,
    });
    if (next.relays.length === 0) {
      setError('Add at least one valid relay URL.');
      return;
    }
    if (next.turnUrl && !/^turns?:/i.test(next.turnUrl)) {
      setError('TURN URL must start with turn: or turns:.');
      return;
    }
    if (forceRelay && !next.turnUrl) {
      setError('Add a turn: or turns: URL before forcing relay candidates.');
      return;
    }
    onSave(next);
    onClose();
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" data-testid="settings-modal">
        <div className="modal-head">
          <div>
            <span className="eyebrow">Connectivity</span>
            <h2 id="settings-title">Relays &amp; ICE settings</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            ×
          </button>
        </div>

        <div className="modal-body">
          <label className="field">
            <span className="field-label">Nostr relays for signaling</span>
            <textarea
              data-testid="settings-relays"
              rows={4}
              value={relayText}
              onChange={(event) => setRelayText(event.target.value)}
              spellCheck={false}
            />
            <span className="field-help">
              One WebSocket URL per line. Ephemeral signaling events are published to every reachable relay. The local test
              relay only works in development.
            </span>
          </label>
          <div className="button-row tight">
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setRelayText(PUBLIC_RELAYS.join('\n'))}>
              Public relays
            </button>
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setRelayText(LOCAL_TEST_RELAY)}>
              Local test relay
            </button>
          </div>

          <label className="field">
            <span className="field-label">STUN servers</span>
            <textarea
              data-testid="settings-stun"
              rows={3}
              value={stunText}
              onChange={(event) => setStunText(event.target.value)}
              spellCheck={false}
            />
            <span className="field-help">Optional. Clear this list for offline/local-network tests where STUN is unreachable.</span>
          </label>
          <div className="button-row tight">
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setStunText(PUBLIC_STUN.join('\n'))}>
              Public STUN
            </button>
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setStunText('')}>
              No STUN
            </button>
          </div>

          <fieldset className="turn-fieldset">
            <legend>Optional TURN relay</legend>
            <p className="field-help">
              Needed on some mobile and restrictive networks. Anything shipped to a static site is visible to users, so use
              restricted or short-lived credentials.
            </p>
            <label className="field">
              <span className="field-label">TURN URL</span>
              <input
                data-testid="settings-turn-url"
                type="url"
                inputMode="url"
                placeholder="turns:turn.example.com:5349"
                value={turnUrl}
                onChange={(event) => setTurnUrl(event.target.value)}
                spellCheck={false}
              />
            </label>
            <div className="field-pair">
              <label className="field">
                <span className="field-label">Username</span>
                <input
                  data-testid="settings-turn-username"
                  type="text"
                  autoComplete="off"
                  value={turnUsername}
                  onChange={(event) => setTurnUsername(event.target.value)}
                  spellCheck={false}
                />
              </label>
              <label className="field">
                <span className="field-label">Credential</span>
                <input
                  data-testid="settings-turn-credential"
                  type="password"
                  autoComplete="off"
                  value={turnCredential}
                  onChange={(event) => setTurnCredential(event.target.value)}
                  spellCheck={false}
                />
              </label>
            </div>
            <label className="checkbox-row">
              <input
                data-testid="settings-force-relay"
                type="checkbox"
                checked={forceRelay}
                onChange={(event) => setForceRelay(event.target.checked)}
              />
              <span>
                <strong>Force relay candidates only</strong>
                <span className="field-help">
                  Verification mode: host and STUN candidates are disabled, so new connections succeed only if the configured
                  TURN relay works.
                </span>
              </span>
            </label>
            <p className="field-help">
              {forceRelay && hasTurn(normalizeConfig({ ...config, turnUrl }))
                ? 'New connections will use TURN relay candidates only.'
                : hasTurn(normalizeConfig({ ...config, turnUrl }))
                  ? 'TURN will be offered to new connections; direct routes may still be chosen.'
                  : 'No TURN relay configured. Direct and STUN-assisted connections only.'}
            </p>
          </fieldset>

          <p className="modal-note">Changes apply to new invites and connections. Active sessions keep the settings they started with.</p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" data-testid="save-settings" onClick={handleSave}>
            Save settings
          </button>
        </div>
      </section>
    </div>
  );
}
