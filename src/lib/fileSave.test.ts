import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  streamBlobInBase64Chunks,
  NATIVE_SAVE_CHUNK_SIZE,
  sanitizeFilename,
  triggerBrowserDownload,
  revokeAllActiveObjectUrls,
} from './fileSave';
import { copySecretWithAutoClear, clearOwnedClipboard } from './clipboard';

const sha256 = (u8: Uint8Array) => createHash('sha256').update(u8).digest('hex');

test('streamBlobInBase64Chunks streams multi-chunk binary blob losslessly with bounded chunk sizes', async () => {
  const totalBytes = NATIVE_SAVE_CHUNK_SIZE * 3 + 12345; // ~2.3 MB -> 4 chunks
  const raw = new Uint8Array(totalBytes);
  for (let i = 0; i < totalBytes; i += 4096) {
    raw[i] = (i >> 12) & 0xff;
  }
  const blob = new Blob([raw], { type: 'application/octet-stream' });

  const decodedParts: Buffer[] = [];
  let seenChunks = 0;
  const maxExpectedBase64Len = Math.ceil(NATIVE_SAVE_CHUNK_SIZE / 3) * 4;

  await streamBlobInBase64Chunks(blob, NATIVE_SAVE_CHUNK_SIZE, async (b64, index) => {
    assert.equal(index, seenChunks);
    assert.ok(b64.length <= maxExpectedBase64Len);
    decodedParts.push(Buffer.from(b64, 'base64'));
    seenChunks++;
  });

  assert.equal(seenChunks, 4);
  const reassembled = new Uint8Array(Buffer.concat(decodedParts));
  assert.equal(reassembled.byteLength, raw.byteLength);
  assert.equal(sha256(reassembled), sha256(raw));
});

test('streamBlobInBase64Chunks handles 0-byte blobs cleanly', async () => {
  const emptyBlob = new Blob([], { type: 'application/octet-stream' });
  const chunks: Array<{ b64: string; index: number }> = [];
  await streamBlobInBase64Chunks(emptyBlob, NATIVE_SAVE_CHUNK_SIZE, async (b64, index) => {
    chunks.push({ b64, index });
  });
  assert.deepEqual(chunks, [{ b64: '', index: 0 }]);
});

test('sanitizeFilename strips Bidi overrides, dotfiles, path traversal, control chars, and prefixes Windows reserved names', () => {
  assert.equal(sanitizeFilename('../../secret/file:name*.encc'), 'secret_file_name_.encc');
  assert.equal(sanitizeFilename('a/../../b\\c.txt'), 'a_b_c.txt');
  assert.equal(sanitizeFilename(''), 'decrypted_file');
  assert.equal(sanitizeFilename('...'), 'decrypted_file');

  // Unicode Bidi overrides (extension spoofing)
  assert.equal(sanitizeFilename('invoice_\u202Egpj.exe'), 'invoice_gpj.exe');
  assert.equal(sanitizeFilename('note\u2066\u202E\u2069.pdf'), 'note.pdf');

  // Dotfiles and leading/trailing dots/spaces
  assert.equal(sanitizeFilename('.env'), 'env');
  assert.equal(sanitizeFilename('..hidden.txt'), 'hidden.txt');
  assert.equal(sanitizeFilename('  .bashrc.  '), 'bashrc');

  // Control chars
  assert.equal(sanitizeFilename('bad\x00\r\n\t\x1fname.txt'), 'badname.txt');

  // Windows reserved names
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('nul.txt'), '_nul.txt');
  assert.equal(sanitizeFilename('PRN.log'), '_PRN.log');
  assert.equal(sanitizeFilename('AUX'), '_AUX');
  assert.equal(sanitizeFilename('COM1'), '_COM1');
  assert.equal(sanitizeFilename('lpt9.tar.gz'), '_lpt9.tar.gz');
  assert.equal(sanitizeFilename('CONSOLE.txt'), 'CONSOLE.txt');
});

test('revokeAllActiveObjectUrls revokes tracked blob URLs immediately on wipe', () => {
  const created: string[] = [];
  const revoked: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origDoc = (globalThis as { document?: unknown }).document;
  const origWin = (globalThis as { window?: unknown }).window;

  const fakeLink = {
    href: '',
    download: '',
    rel: '',
    hidden: false,
    className: '',
    click() {},
  };
  (globalThis as { window?: unknown }).window = {};
  (globalThis as { document?: unknown }).document = {
    createElement: () => fakeLink,
    body: { appendChild: () => {}, removeChild: () => {} },
  };
  URL.createObjectURL = () => {
    const u = `blob:test-${created.length}`;
    created.push(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => {
    revoked.push(u);
  };

  try {
    const ok = triggerBrowserDownload(new Blob(['hello']), 'secret.txt');
    assert.equal(ok, true);
    assert.equal(created.length, 1);
    const count = revokeAllActiveObjectUrls();
    assert.equal(count, 1);
    assert.deepEqual(revoked, created);
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    (globalThis as { document?: unknown }).document = origDoc;
    (globalThis as { window?: unknown }).window = origWin;
  }
});

test('copySecretWithAutoClear copies secret, clears clipboard after timeout, and supports immediate wipe', async () => {
  const writes: string[] = [];
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt: string) => {
          writes.push(txt);
        },
      },
    },
  });

  try {
    const ok = await copySecretWithAutoClear('my-secret-pass', 30);
    assert.equal(ok, true);
    assert.deepEqual(writes, ['my-secret-pass']);

    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(writes, ['my-secret-pass', '']);

    // Clear after timer shouldn't overwrite clipboard again when unowned
    await clearOwnedClipboard();
    assert.deepEqual(writes, ['my-secret-pass', '']);

    // Immediate wipe clears right away
    await copySecretWithAutoClear('second-secret', 10000);
    await clearOwnedClipboard();
    assert.deepEqual(writes, ['my-secret-pass', '', 'second-secret', '']);
  } finally {
    await clearOwnedClipboard();
    if (navDesc) {
      Object.defineProperty(globalThis, 'navigator', navDesc);
    }
  }
});
