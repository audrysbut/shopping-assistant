import { useEffect, useRef, useState } from 'react';
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser';

interface ScannerModalProps {
  onClose: () => void;
  /** Return an error message to keep the modal open, or null when the result was accepted. */
  onResult: (rawText: string) => string | null;
}

function cameraErrorMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera permission was denied. Allow camera access in your browser settings, then try again.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No usable camera was found on this device. Open the invite link instead.';
  }
  if (name === 'NotReadableError') {
    return 'The camera is busy in another app. Close that app and try again.';
  }
  return 'The camera could not be started. Open the invite link instead.';
}

export function ScannerModal({ onClose, onResult }: ScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'starting' | 'scanning' | 'error' | 'rejected'>('starting');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let disposed = false;
    let handled = false;
    let controls: IScannerControls | null = null;
    setStatus('starting');
    setMessage(null);

    const startCamera = () => {
      if (disposed) return;
      const reader = new BrowserQRCodeReader(undefined, {
        delayBetweenScanAttempts: 250,
        delayBetweenScanSuccess: 900,
      });

      reader
        .decodeFromConstraints(
          { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
          video,
          (result, _error, scannerControls) => {
            if (disposed || handled) return;
            if (!result) return;
            handled = true;
            const rejection = onResultRef.current(result.getText());
            scannerControls.stop();
            controls = null;
            if (rejection) {
              setStatus('rejected');
              setMessage(rejection);
            }
          },
        )
        .then((scannerControls) => {
          if (disposed) {
            scannerControls.stop();
            return;
          }
          controls = scannerControls;
          setStatus((current) => (current === 'starting' ? 'scanning' : current));
        })
        .catch((error: unknown) => {
          if (disposed) return;
          setStatus('error');
          setMessage(cameraErrorMessage(error));
        });
    };

    // Deferring by one task lets React StrictMode's dev-only setup/cleanup/setup
    // cycle cancel the first attempt before it opens a second camera stream.
    const startTimer = setTimeout(startCamera, 0);

    return () => {
      disposed = true;
      clearTimeout(startTimer);
      controls?.stop();
      const stream = video.srcObject as MediaStream | null;
      stream?.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
    };
  }, [attempt]);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="modal scanner-modal" role="dialog" aria-modal="true" aria-labelledby="scanner-title" data-testid="scanner-modal">
        <div className="modal-head">
          <div>
            <span className="eyebrow">QR invite</span>
            <h2 id="scanner-title">Scan a code</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close scanner">
            ×
          </button>
        </div>

        <div className="scanner-stage">
          <video ref={videoRef} className="scanner-video" muted playsInline autoPlay />
          {status !== 'error' && status !== 'rejected' && (
            <>
              <div className="scanner-frame" aria-hidden="true" />
              <p className="scanner-hint">{status === 'starting' ? 'Starting camera…' : 'Point the camera at the invite QR'}</p>
            </>
          )}
          {(status === 'error' || status === 'rejected') && (
            <div className="scanner-message" role="alert">
              <strong>{status === 'rejected' ? 'That code cannot be used' : 'Camera unavailable'}</strong>
              <p>{message}</p>
              <div className="button-row">
                <button type="button" className="btn btn-primary" onClick={() => setAttempt((value) => value + 1)}>
                  Try again
                </button>
                <button type="button" className="btn btn-ghost" onClick={onClose}>
                  Close
                </button>
              </div>
            </div>
          )}
        </div>

        <p className="modal-note">
          Scanning happens entirely on this device. If the camera is unavailable, open the invite link on the other device instead.
        </p>
      </section>
    </div>
  );
}
