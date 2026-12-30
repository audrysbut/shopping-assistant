const WORDS = [
  'apple','april','arch','arrow','atlas','autumn','badge','baker','beach','berry','birch','bison',
  'blaze','bloom','board','brave','bread','brick','bridge','bright','brook','brush','cabin','candy',
  'cedar','chalk','charm','chess','cider','cliff','clock','cloud','clover','coast','cocoa','comet',
  'coral','crane','creek','crisp','crown','daisy','delta','dove','dream','drift','eagle','earth',
  'echo','elder','ember','falcon','field','flame','flora','forest','fossil','frost','garden','garnet',
  'glacier','globe','goose','grain','grape','grove','harbor','hazel','heart','heron','honey','horse',
  'island','ivory','jasper','juniper','kayak','kernel','kite','lagoon','lemon','lilac','linen','lotus',
  'maple','marble','marsh','meadow','melon','metal','mint','moon','moss','mountain','noble','north',
  'nova','ocean','olive','onyx','orange','orbit','orchard','otter','panda','paper','peach','pearl',
  'pebble','pepper','piano','pilot','pine','planet','plum','pond','poppy','prairie','quartz','quill',
  'rain','raven','reef','river','robin','rocky','rose','ruby','sage','sail','scale','shadow',
  'shell','shore','silver','sky','smoke','snow','solar','south','spark','spruce','star','stone',
  'storm','summer','sunny','sunset','swift','table','tango','thorn','tiger','topaz','trail','tulip',
  'valley','velvet','violet','walnut','water','wheat','willow','wind','winter','wolf','yarrow','zebra',
  'acorn','amber','anchor','aspen','badger','basin','beacon','blooming','blue','breeze','bronze','butter',
  'canyon','cargo','cedarwood','circle','cobalt','copper','cosmic','cotton','crystal','dawn','desert','dune',
  'elm','fern','fjord','flint','flower','foam','forest','gale','glow','gold','granite','harvest',
  'hazelnut','hill','horizon','indigo','iron','jade','lake','laurel','leaf','light','lily','lime',
  'magnet','mango','meadowlark','mercury','mesa','mist','mulberry','nectar','oak','opal','owl','path',
  'petal','pinecone','plain','polar','pond','prairie','prism','quail','rainbow','ridge','rocket','root',
  'saffron','sand','seed','shoreline','sierra','skyline','slate','sprout','stonefly','stream','summit','terra',
  'thistle','timber','treetop','valley','vapor','vista','wave','wild','willowherb','wood','yonder','zephyr'
];

// Ensure exactly 256 unique words.
const UNIQUE_WORDS = [...new Set(WORDS)].slice(0, 256);
while (UNIQUE_WORDS.length < 256) UNIQUE_WORDS.push(`word${UNIQUE_WORDS.length}`);

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) throw new Error('Invalid recovery key.');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function generateRecoveryPhrase(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12)); // 12 words * 8 bits = 96 bits
  return [...bytes].map((b) => UNIQUE_WORDS[b]).join(' ');
}

export function normalizeRecoveryPhrase(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');
}

export function phraseToBytes(phrase: string): Uint8Array {
  const words = normalizeRecoveryPhrase(phrase).split(' ').filter(Boolean);
  if (words.length !== 12) throw new Error('Recovery phrase must be 12 words.');
  const bytes = new Uint8Array(words.length);
  for (let i = 0; i < words.length; i++) {
    const index = UNIQUE_WORDS.indexOf(words[i]);
    if (index === -1) throw new Error(`Unknown recovery word: "${words[i]}".`);
    bytes[i] = index;
  }
  return bytes;
}

export function bytesToPhrase(bytes: Uint8Array): string {
  if (bytes.length !== 12) throw new Error('Recovery key must be 12 bytes.');
  return [...bytes].map((b) => UNIQUE_WORDS[b]).join(' ');
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

async function deriveKey(phrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const normalized = normalizeRecoveryPhrase(phrase);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(normalized),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: 150_000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export interface EncryptedBackup {
  format: 'shopping-assistant-encrypted-backup';
  version: 1;
  salt: string;
  iv: string;
  data: string;
}

export async function encryptBackup(phrase: string, payload: unknown): Promise<EncryptedBackup> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(phrase, salt);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plaintext);
  return {
    format: 'shopping-assistant-encrypted-backup',
    version: 1,
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    data: bytesToHex(new Uint8Array(encrypted)),
  };
}

export async function decryptBackup(phrase: string, backup: EncryptedBackup): Promise<unknown> {
  if (backup.format !== 'shopping-assistant-encrypted-backup' || backup.version !== 1) {
    throw new Error('Unsupported encrypted backup format.');
  }
  const key = await deriveKey(phrase, hexToBytes(backup.salt));
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: hexToBytes(backup.iv) as BufferSource },
    key,
    hexToBytes(backup.data) as BufferSource,
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
}

export function downloadJson(filename: string, value: unknown): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export async function readJsonFile(file: File): Promise<unknown> {
  return JSON.parse(await file.text()) as unknown;
}
