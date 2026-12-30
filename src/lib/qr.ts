import QRCode from 'qrcode';

export async function makeQrDataUrl(text: string): Promise<string> {
  return QRCode.toDataURL(text, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 560,
    color: { dark: '#10231fff', light: '#ffffffff' },
  });
}
