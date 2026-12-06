/**
 * Zero-Knowledge Cryptographic Engine for Zero (ZeroVault)
 * 100% Client-side Web Crypto API (crypto.subtle)
 */

import { saveFile, triggerBrowserDownload, sanitizeFilename } from './fileSave';
import { Capacitor } from '@capacitor/core';
export { saveFile, sanitizeFilename } from './fileSave';

export interface FileMetadata {
  name: string;
  type: string;
  compressed: boolean;
  size?: number;
  version?: number;
  chunked?: boolean;
  chunkSize?: number;
}

export interface EncryptionProgress {
  percent: number;
  stage: 'compressing' | 'encrypting' | 'decrypting' | 'decompressing' | 'finalizing' | 'idle';
}

// Magic bytes for Version 2, 3, & 4 (Chunked Streaming) Headers
const MAGIC_V2 = new Uint8Array([0x5A, 0x45, 0x52, 0x4F, 0x02, 0x00]); // "ZERO\x02\x00"
const MAGIC_V3 = new Uint8Array([0x5A, 0x45, 0x52, 0x4F, 0x03, 0x00]); // "ZERO\x03\x00"
const MAGIC_V4 = new Uint8Array([0x5A, 0x45, 0x52, 0x4F, 0x04, 0x00]); // "ZERO\x04\x00"
const V4_HEADER_SIZE = 6 + 4 + 4 + 16 + 12; // 42 bytes fixed plaintext header
const TEXT_V3_PREFIX = 'ZERO:v3:';
const TEXT_V2_PREFIX = 'ZERO:v2:';
const TEXT_V3_HEADER_SIZE = 4 + 16 + 12; // 32 bytes: [4B iterations LE][16B salt][12B IV]
const GCM_TAG_BYTES = 16;
const MAX_LEGACY_METADATA_BYTES = 64 * 1024; // 64 KB
const HARD_MAX_LEGACY_DECOMPRESS_BYTES = 512 * 1024 * 1024; // 512 MB hard zip-bomb ceiling
const KEYFILE_NAME_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const DECRYPTION_FAILED_ERROR = 'Decryption failed';
export const DEFAULT_PBKDF2_ITERATIONS = 600000;
export const LEGACY_PBKDF2_ITERATIONS = 100000;
export const MIN_V4_PBKDF2_ITERATIONS = 600000;
export const MAX_PBKDF2_ITERATIONS = 10000000;
export const STREAM_CHUNK_SIZE = 2 * 1024 * 1024; // 2MB Chunk size for memory-safe streaming
export const MIN_STREAM_CHUNK_SIZE = 64 * 1024; // 64KB
export const MAX_STREAM_CHUNK_SIZE = 16 * 1024 * 1024; // 16MB

export interface DecryptFileOptions {
  allowUnauthenticatedLegacy?: boolean;
}

/**
 * Best-effort zeroization of sensitive raw byte buffers in JS memory.
 */
export function wipeByteBuffer(buf: ArrayBuffer | ArrayBufferView | null | undefined): void {
  if (!buf) return;
  if (ArrayBuffer.isView(buf)) {
    new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).fill(0);
    return;
  }
  if (buf instanceof ArrayBuffer) {
    new Uint8Array(buf).fill(0);
  }
}

function normalizePassphraseForEncrypt(password: string): string {
  return password ? password.normalize('NFC') : '';
}

function getDecryptionPasswordCandidates(password: string): string[] {
  if (!password) return [''];
  const nfc = password.normalize('NFC');
  return nfc === password ? [nfc] : [nfc, password];
}

/**
 * Robust base64 encoding that avoids call stack overflow on large buffers
 */
export function bufferToBase64(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const chunkSize = 0x8000; // 32KB chunks
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

/**
 * Robust base64 decoding to Uint8Array
 */
export function base64ToBuffer(base64: string): Uint8Array {
  const sanitized = base64.replace(/\s+/g, '');
  const binary = atob(sanitized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Computes a short SHA-256 fingerprint for display (e.g. 8a3f...d9e1)
 */
export async function computeKeyfileFingerprint(buffer: ArrayBuffer): Promise<string> {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('Keyfile is empty (0 bytes). Please attach a valid non-empty file.');
  }
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generates an unbiased random 8-character lowercase alphanumeric string using CSPRNG
 */
function generateRandomFilenameStem(length = 8): string {
  const alphabetLen = KEYFILE_NAME_ALPHABET.length; // 36
  const maxUnbiasedByte = 256 - (256 % alphabetLen); // 252
  let result = '';
  const buf = new Uint8Array(16);

  while (result.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && result.length < length; i++) {
      if (buf[i] < maxUnbiasedByte) {
        result += KEYFILE_NAME_ALPHABET[buf[i] % alphabetLen];
      }
    }
  }

  return result;
}

/**
 * Generates a 32-byte (256-bit) cryptographically secure random keyfile
 */
export function generateKeyfile(): { blob: Blob; fileName: string } {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const blob = new Blob([randomBytes], { type: 'application/octet-stream' });
  const fileName = `${generateRandomFilenameStem(8)}.key`;
  return { blob, fileName };
}

/**
 * Key Derivation using PBKDF2 with SHA-256
 * Default iterations: 600,000 (OWASP recommended)
 * Enforces domain separation for keyfiles and rejects zero-length keyfiles
 */
export async function deriveKey(
  password: string,
  salt: Uint8Array,
  keyUsages: KeyUsage[] = ['encrypt', 'decrypt'],
  keyfileBuffer?: ArrayBuffer | null,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  let keyMaterialBytes: Uint8Array | null = null;
  let keyfileHash: Uint8Array | null = null;
  let passBytes: Uint8Array | null = null;
  let domainPrefix: Uint8Array | null = null;

  try {
    if (keyfileBuffer !== undefined && keyfileBuffer !== null) {
      if (keyfileBuffer.byteLength === 0) {
        throw new Error('Attached keyfile is empty (0 bytes). Please attach a non-empty keyfile.');
      }
      const encoder = new TextEncoder();
      keyfileHash = new Uint8Array(await crypto.subtle.digest('SHA-256', keyfileBuffer));
      passBytes = encoder.encode(password || '');
      domainPrefix = encoder.encode('ZeroVault-DualFactor-Keyfile::');

      keyMaterialBytes = new Uint8Array(domainPrefix.length + passBytes.length + keyfileHash.length);
      keyMaterialBytes.set(domainPrefix, 0);
      keyMaterialBytes.set(passBytes, domainPrefix.length);
      keyMaterialBytes.set(keyfileHash, domainPrefix.length + passBytes.length);
    } else {
      if (!password) {
        throw new Error('Password or keyfile is required for key derivation.');
      }
      keyMaterialBytes = new TextEncoder().encode(password);
    }

    const rawKeyMaterial = await crypto.subtle.importKey(
      'raw',
      keyMaterialBytes as unknown as BufferSource,
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );

    return await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: salt as unknown as BufferSource,
        iterations,
        hash: 'SHA-256',
      },
      rawKeyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      keyUsages
    );
  } finally {
    wipeByteBuffer(keyMaterialBytes);
    wipeByteBuffer(keyfileHash);
    wipeByteBuffer(passBytes);
    wipeByteBuffer(domainPrefix);
  }
}

function buildTextV3Aad(headerBytes: Uint8Array): Uint8Array {
  const prefixBytes = new TextEncoder().encode(TEXT_V3_PREFIX);
  const aad = new Uint8Array(prefixBytes.length + headerBytes.length);
  aad.set(prefixBytes, 0);
  aad.set(headerBytes, prefixBytes.length);
  return aad;
}

/**
 * Encrypt Text
 * Version 3 Format: "ZERO:v3:" + Base64([4-byte iterations LE] + [16-byte Salt] + [12-byte IV] + [AES-GCM Ciphertext])
 * Prefix, KDF iterations, salt, and IV are authenticated via AES-GCM additionalData.
 */
export async function encryptText(
  plainText: string,
  password: string,
  keyfileBuffer?: ArrayBuffer | null
): Promise<string> {
  if (!password && !keyfileBuffer) {
    throw new Error('Password or keyfile is required for encryption');
  }

  const iterations = DEFAULT_PBKDF2_ITERATIONS;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const normalizedPassword = normalizePassphraseForEncrypt(password);
  const key = await deriveKey(normalizedPassword, salt, ['encrypt'], keyfileBuffer, iterations);

  const headerBytes = new Uint8Array(TEXT_V3_HEADER_SIZE);
  new DataView(headerBytes.buffer).setUint32(0, iterations, true);
  headerBytes.set(salt, 4);
  headerBytes.set(iv, 20);

  const aad = buildTextV3Aad(headerBytes);
  const textEncoder = new TextEncoder();
  const encodedText = textEncoder.encode(plainText);
  let ciphertext: Uint8Array | null = null;
  let combined: Uint8Array | null = null;

  try {
    const ciphertextBuffer = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: iv as unknown as BufferSource,
        additionalData: aad as unknown as BufferSource,
      },
      key,
      encodedText
    );

    ciphertext = new Uint8Array(ciphertextBuffer);
    combined = new Uint8Array(TEXT_V3_HEADER_SIZE + ciphertext.length);
    combined.set(headerBytes, 0);
    combined.set(ciphertext, TEXT_V3_HEADER_SIZE);

    return `${TEXT_V3_PREFIX}${bufferToBase64(combined)}`;
  } finally {
    wipeByteBuffer(encodedText);
    wipeByteBuffer(headerBytes);
    wipeByteBuffer(aad);
    wipeByteBuffer(ciphertext);
    wipeByteBuffer(combined);
    wipeByteBuffer(salt);
    wipeByteBuffer(iv);
  }
}

/**
 * Decrypt Text
 * Supports:
 * - Current Version 3 (`ZERO:v3:...`): Authenticated prefix + iterations + salt + IV, strict bounds before KDF.
 * - Legacy Version 2 (`ZERO:v2:...`): Unauthenticated header, fixed 600,000 iterations (no 100k fallback).
 * - Legacy Version 1 (unprefixed raw Base64): Fixed 100,000 iterations.
 */
export async function decryptText(
  rawInput: string,
  password: string,
  keyfileBuffer?: ArrayBuffer | null
): Promise<string> {
  let combined: Uint8Array | null = null;
  let headerBytes: Uint8Array | null = null;
  let salt: Uint8Array | null = null;
  let iv: Uint8Array | null = null;
  let ciphertext: Uint8Array | null = null;
  let aad: Uint8Array | null = null;

  try {
    if (!password && !keyfileBuffer) {
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    const trimmed = rawInput.trim();
    if (!trimmed) {
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    const passwordCandidates = getDecryptionPasswordCandidates(password);

    if (trimmed.startsWith(TEXT_V3_PREFIX)) {
      const base64Payload = trimmed.slice(TEXT_V3_PREFIX.length);
      combined = base64ToBuffer(base64Payload);
      if (combined.length < TEXT_V3_HEADER_SIZE + GCM_TAG_BYTES) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      const iterations = new DataView(
        combined.buffer,
        combined.byteOffset,
        combined.byteLength
      ).getUint32(0, true);

      // Validate KDF parameters against sane bounds BEFORE running PBKDF2
      if (iterations < MIN_V4_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      headerBytes = combined.slice(0, TEXT_V3_HEADER_SIZE);
      salt = headerBytes.slice(4, 20);
      iv = headerBytes.slice(20, 32);
      ciphertext = combined.slice(TEXT_V3_HEADER_SIZE);
      aad = buildTextV3Aad(headerBytes);

      for (const candidate of passwordCandidates) {
        let decryptedBuffer: ArrayBuffer | null = null;
        try {
          const key = await deriveKey(candidate, salt, ['decrypt'], keyfileBuffer, iterations);
          decryptedBuffer = await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: iv as unknown as BufferSource,
              additionalData: aad as unknown as BufferSource,
            },
            key,
            ciphertext as unknown as BufferSource
          );
          return new TextDecoder('utf-8', { fatal: true }).decode(decryptedBuffer);
        } catch {
          // Try next normalization candidate if any
        } finally {
          wipeByteBuffer(decryptedBuffer);
        }
      }

      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    if (trimmed.startsWith(TEXT_V2_PREFIX)) {
      // LEGACY PATH: ZERO:v2: text payloads (unauthenticated header, fixed 600,000 PBKDF2 iterations; no 100k downgrade fallback)
      const base64Payload = trimmed.slice(TEXT_V2_PREFIX.length);
      combined = base64ToBuffer(base64Payload);
      if (combined.length < 28 + GCM_TAG_BYTES) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      salt = combined.slice(0, 16);
      iv = combined.slice(16, 28);
      ciphertext = combined.slice(28);

      for (const candidate of passwordCandidates) {
        let decryptedBuffer: ArrayBuffer | null = null;
        try {
          const key = await deriveKey(candidate, salt, ['decrypt'], keyfileBuffer, DEFAULT_PBKDF2_ITERATIONS);
          decryptedBuffer = await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: iv as unknown as BufferSource,
            },
            key,
            ciphertext as unknown as BufferSource
          );
          return new TextDecoder('utf-8', { fatal: true }).decode(decryptedBuffer);
        } catch {
          // Try next normalization candidate if any
        } finally {
          wipeByteBuffer(decryptedBuffer);
        }
      }

      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    if (trimmed.startsWith('ZERO:')) {
      // Reject unknown/corrupted ZERO: prefixes instead of falling back to V1
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    // LEGACY PATH: V1 unprefixed Base64 text payloads (fixed 100,000 PBKDF2 iterations)
    combined = base64ToBuffer(trimmed);
    if (combined.length < 28 + GCM_TAG_BYTES) {
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    salt = combined.slice(0, 16);
    iv = combined.slice(16, 28);
    ciphertext = combined.slice(28);

    for (const candidate of passwordCandidates) {
      let legacyDecryptedBuffer: ArrayBuffer | null = null;
      try {
        const legacyKey = await deriveKey(candidate, salt, ['decrypt'], keyfileBuffer, LEGACY_PBKDF2_ITERATIONS);
        legacyDecryptedBuffer = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: iv as unknown as BufferSource,
          },
          legacyKey,
          ciphertext as unknown as BufferSource
        );
        return new TextDecoder('utf-8', { fatal: true }).decode(legacyDecryptedBuffer);
      } catch {
        // Try next normalization candidate if any
      } finally {
        wipeByteBuffer(legacyDecryptedBuffer);
      }
    }

    throw new Error(DECRYPTION_FAILED_ERROR);
  } catch {
    throw new Error(DECRYPTION_FAILED_ERROR);
  } finally {
    wipeByteBuffer(combined);
    wipeByteBuffer(headerBytes);
    wipeByteBuffer(salt);
    wipeByteBuffer(iv);
    wipeByteBuffer(ciphertext);
    wipeByteBuffer(aad);
  }
}

/**
 * Custom TransformStream to calculate progress
 */
export function createProgressStream(
  totalBytes: number,
  onProgress: (percent: number, processedBytes: number) => void
): TransformStream<Uint8Array, Uint8Array> {
  let loaded = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.length;
      if (totalBytes > 0) {
        const pct = Math.min(100, Math.round((loaded / totalBytes) * 100));
        onProgress(pct, loaded);
      }
      controller.enqueue(chunk);
    },
    flush() {
      onProgress(100, loaded);
    },
  });
}

/**
 * Stream reader accumulator with zip bomb decompression output byte capping
 */
async function streamToUint8Array(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalLength += value.length;
        if (totalLength > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Decompression limit exceeded (${maxBytes} bytes limit). Aborted for zip bomb safety.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/**
 * Derives a chunk-specific IV from baseIV and chunk index
 */
function deriveChunkIv(baseIv: Uint8Array, chunkIndex: number): Uint8Array {
  const chunkIv = new Uint8Array(12);
  chunkIv.set(baseIv);
  const dataView = new DataView(chunkIv.buffer);
  const currentVal = dataView.getUint32(8, true);
  dataView.setUint32(8, currentVal ^ chunkIndex, true);
  return chunkIv;
}

/**
 * Builds V4 chunk AAD = full 42-byte header + 4-byte chunkIndex (LE) + 1-byte isFinal flag
 */
function buildV4ChunkAad(headerBytes: Uint8Array, chunkIndex: number, isFinal: number): Uint8Array {
  const aad = new Uint8Array(V4_HEADER_SIZE + 5);
  aad.set(headerBytes, 0);
  const aadView = new DataView(aad.buffer);
  aadView.setUint32(V4_HEADER_SIZE, chunkIndex, true);
  aadView.setUint8(V4_HEADER_SIZE + 4, isFinal);
  return aad;
}

/**
 * Encrypt File using Chunked Architectural Streaming (Version 4)
 * Peak Memory: ~4MB regardless of file size (supports multi-gigabyte files without browser OOM crashes)
 * Metadata (including filename) is encrypted in Chunk 0; no timestamps are stored anywhere.
 */
export async function encryptFile(
  file: File,
  password: string,
  onProgress?: (progress: EncryptionProgress) => void,
  keyfileBuffer?: ArrayBuffer | null
): Promise<{ blob: Blob; fileName: string }> {
  if (!password && !keyfileBuffer) {
    throw new Error('Password or keyfile is required for file encryption');
  }

  onProgress?.({ percent: 5, stage: 'compressing' });

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const baseIv = crypto.getRandomValues(new Uint8Array(12));
  const iterations = DEFAULT_PBKDF2_ITERATIONS;
  const chunkSize = STREAM_CHUNK_SIZE;
  const normalizedPassword = normalizePassphraseForEncrypt(password);

  const key = await deriveKey(normalizedPassword, salt, ['encrypt'], keyfileBuffer, iterations);

  const sanitizedFileName = sanitizeFilename(file.name);
  const metadata: FileMetadata = {
    name: sanitizedFileName,
    type: file.type || 'application/octet-stream',
    compressed: false,
    size: file.size,
    version: 4,
    chunked: true,
    chunkSize,
  };

  // Build V4 Fixed Plaintext Header (42 bytes, no plaintext metadata or timestamps):
  // 0..5: Magic "ZERO\x04\x00" (6B)
  // 6..9: Iterations uint32 LE (4B)
  // 10..13: ChunkSize uint32 LE (4B)
  // 14..29: Salt (16B)
  // 30..41: BaseIV (12B)
  const headerBuffer = new ArrayBuffer(V4_HEADER_SIZE);
  const headerView = new DataView(headerBuffer);
  const headerArray = new Uint8Array(headerBuffer);

  headerArray.set(MAGIC_V4, 0);
  headerView.setUint32(6, iterations, true);
  headerView.setUint32(10, chunkSize, true);
  headerArray.set(salt, 14);
  headerArray.set(baseIv, 30);

  const blobParts: BlobPart[] = [headerBuffer];

  // Encrypt metadata as Chunk 0 (chunkIndex = 0, isFinal = 0), authenticated with full 42B header
  const metadataBytes = new TextEncoder().encode(JSON.stringify(metadata));
  const metaAad = buildV4ChunkAad(headerArray, 0, 0);
  const metaIv = deriveChunkIv(baseIv, 0);

  try {
    const encryptedMetadataBuffer = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: metaIv as unknown as BufferSource,
        additionalData: metaAad as unknown as BufferSource,
      },
      key,
      metadataBytes as unknown as BufferSource
    );

    const metaLenBuffer = new ArrayBuffer(4);
    new DataView(metaLenBuffer).setUint32(0, encryptedMetadataBuffer.byteLength, true);
    blobParts.push(metaLenBuffer);
    blobParts.push(encryptedMetadataBuffer);
  } finally {
    wipeByteBuffer(metadataBytes);
    wipeByteBuffer(metaAad);
    wipeByteBuffer(metaIv);
  }

  // Process file in memory-safe 2MB chunks starting at chunkIndex = 1
  const totalChunks = Math.ceil(file.size / chunkSize) || 1;
  let processedBytes = 0;

  onProgress?.({ percent: 15, stage: 'encrypting' });

  for (let i = 0; i < totalChunks; i++) {
    const chunkIndex = i + 1;
    const start = i * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const sliceBlob = file.slice(start, end);
    const sliceBuffer = await sliceBlob.arrayBuffer();
    const chunkIv = deriveChunkIv(baseIv, chunkIndex);
    const isFinal = i === totalChunks - 1 ? 1 : 0;
    const aad = buildV4ChunkAad(headerArray, chunkIndex, isFinal);

    try {
      const encryptedChunkBuffer = await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: chunkIv as unknown as BufferSource,
          additionalData: aad as unknown as BufferSource,
        },
        key,
        sliceBuffer
      );

      // Write chunk length header (4 bytes uint32 LE) + encrypted chunk
      const chunkLenBuffer = new ArrayBuffer(4);
      new DataView(chunkLenBuffer).setUint32(0, encryptedChunkBuffer.byteLength, true);

      blobParts.push(new Blob([chunkLenBuffer, encryptedChunkBuffer]));

      processedBytes += sliceBuffer.byteLength;
      const pct = Math.min(95, Math.round(15 + (processedBytes / Math.max(1, file.size)) * 80));
      onProgress?.({ percent: pct, stage: 'encrypting' });
    } finally {
      wipeByteBuffer(sliceBuffer);
      wipeByteBuffer(chunkIv);
      wipeByteBuffer(aad);
    }
  }

  onProgress?.({ percent: 100, stage: 'idle' });

  const targetFileName = `${sanitizedFileName}.encc`;
  const resultBlob = new Blob(blobParts, { type: 'application/octet-stream' });

  return {
    blob: resultBlob,
    fileName: targetFileName,
  };
}

/**
 * Decrypt File supporting V4 Encrypted-Metadata Streaming, V2 Authenticated, and opt-in V3/V1 Legacy Formats.
 * Unauthenticated V1/V3 decryption requires `{ allowUnauthenticatedLegacy: true }`.
 * Every failure throws the single generic "Decryption failed" error.
 */
export async function decryptFile(
  file: File,
  password: string,
  onProgress?: (progress: EncryptionProgress) => void,
  keyfileBuffer?: ArrayBuffer | null,
  options?: DecryptFileOptions
): Promise<File> {
  try {
    if (!password && !keyfileBuffer) {
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    onProgress?.({ percent: 5, stage: 'decrypting' });

    const passwordCandidates = getDecryptionPasswordCandidates(password);

    // Read header prefix (first 256 bytes) to inspect magic
    const headerSlice = await file.slice(0, Math.min(256, file.size)).arrayBuffer();
    const headerBytes = new Uint8Array(headerSlice);

    const isV4 =
      headerBytes.length >= 6 &&
      headerBytes[0] === 0x5A &&
      headerBytes[1] === 0x45 &&
      headerBytes[2] === 0x52 &&
      headerBytes[3] === 0x4F &&
      headerBytes[4] === 0x04 &&
      headerBytes[5] === 0x00;

    if (isV4) {
      if (headerBytes.length < V4_HEADER_SIZE) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      const dataView = new DataView(headerSlice);
      const iterations = dataView.getUint32(6, true);
      const chunkSize = dataView.getUint32(10, true);

      // Validate header bounds before running PBKDF2
      if (
        iterations < MIN_V4_PBKDF2_ITERATIONS ||
        iterations > MAX_PBKDF2_ITERATIONS ||
        chunkSize < MIN_STREAM_CHUNK_SIZE ||
        chunkSize > MAX_STREAM_CHUNK_SIZE
      ) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      const v4HeaderBytes = headerBytes.slice(0, V4_HEADER_SIZE);
      const salt = v4HeaderBytes.slice(14, 30);
      const baseIv = v4HeaderBytes.slice(30, 42);

      const totalFileSize = file.size;
      let fileOffset = V4_HEADER_SIZE;

      // Read Chunk 0: Encrypted FileMetadata (authenticated with full 42B header)
      if (fileOffset + 4 > totalFileSize) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }
      const metaLenBuffer = await file.slice(fileOffset, fileOffset + 4).arrayBuffer();
      const metaEncLen = new DataView(metaLenBuffer).getUint32(0, true);
      fileOffset += 4;

      if (metaEncLen === 0 || fileOffset + metaEncLen > totalFileSize) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }
      const encMetaBuffer = await file.slice(fileOffset, fileOffset + metaEncLen).arrayBuffer();
      fileOffset += metaEncLen;

      if (fileOffset >= totalFileSize) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      const metaAad = buildV4ChunkAad(v4HeaderBytes, 0, 0);
      const metaIv = deriveChunkIv(baseIv, 0);
      let verifiedKey: CryptoKey | null = null;
      let metadata: FileMetadata | null = null;

      try {
        for (const candidate of passwordCandidates) {
          let decryptedMetaBuffer: ArrayBuffer | null = null;
          try {
            const key = await deriveKey(candidate, salt, ['decrypt'], keyfileBuffer, iterations);
            decryptedMetaBuffer = await crypto.subtle.decrypt(
              {
                name: 'AES-GCM',
                iv: metaIv as unknown as BufferSource,
                additionalData: metaAad as unknown as BufferSource,
              },
              key,
              encMetaBuffer
            );
            metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decryptedMetaBuffer));
            verifiedKey = key;
            break;
          } catch {
            // Try next passphrase normalization candidate if any
          } finally {
            wipeByteBuffer(decryptedMetaBuffer);
          }
        }
      } finally {
        wipeByteBuffer(metaAad);
        wipeByteBuffer(metaIv);
      }

      if (!verifiedKey || !metadata) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      const decryptedBlobParts: BlobPart[] = [];
      let chunkIndex = 1;

      onProgress?.({ percent: 15, stage: 'decrypting' });

      while (fileOffset < totalFileSize) {
        if (fileOffset + 4 > totalFileSize) {
          throw new Error(DECRYPTION_FAILED_ERROR);
        }

        const lenBuffer = await file.slice(fileOffset, fileOffset + 4).arrayBuffer();
        const encChunkLen = new DataView(lenBuffer).getUint32(0, true);
        fileOffset += 4;

        if (encChunkLen === 0 || fileOffset + encChunkLen > totalFileSize) {
          throw new Error(DECRYPTION_FAILED_ERROR);
        }

        const encChunkBuffer = await file.slice(fileOffset, fileOffset + encChunkLen).arrayBuffer();
        fileOffset += encChunkLen;

        const chunkIv = deriveChunkIv(baseIv, chunkIndex);
        const isFinal = fileOffset >= totalFileSize ? 1 : 0;
        const aad = buildV4ChunkAad(v4HeaderBytes, chunkIndex, isFinal);
        let decryptedChunk: ArrayBuffer | null = null;

        try {
          decryptedChunk = await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: chunkIv as unknown as BufferSource,
              additionalData: aad as unknown as BufferSource,
            },
            verifiedKey,
            encChunkBuffer
          );

          decryptedBlobParts.push(new Blob([decryptedChunk]));
          chunkIndex++;

          const pct = Math.min(95, Math.round(15 + (fileOffset / Math.max(1, totalFileSize)) * 80));
          onProgress?.({ percent: pct, stage: 'decrypting' });
        } finally {
          wipeByteBuffer(decryptedChunk);
          wipeByteBuffer(aad);
          wipeByteBuffer(chunkIv);
        }
      }

      onProgress?.({ percent: 100, stage: 'idle' });

      let reconstructedName = sanitizeFilename(metadata.name || file.name.replace(/\.encc$/i, ''));
      if (!reconstructedName) reconstructedName = 'decrypted_file';

      const resultBlob = new Blob(decryptedBlobParts, { type: metadata.type || 'application/octet-stream' });
      return new File([resultBlob], reconstructedName, { type: metadata.type || 'application/octet-stream' });
    }

    const isV3 =
      headerBytes.length >= 6 &&
      headerBytes[0] === 0x5A &&
      headerBytes[1] === 0x45 &&
      headerBytes[2] === 0x52 &&
      headerBytes[3] === 0x4F &&
      headerBytes[4] === 0x03 &&
      headerBytes[5] === 0x00;

    if (isV3) {
      // LEGACY PATH: V3 unauthenticated plaintext header/metadata — requires explicit user opt-in
      if (!options?.allowUnauthenticatedLegacy) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }
      if (headerBytes.length < 18) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }
      // V3 Chunked Architectural Streaming Decryption (legacy backward compatibility; ignores encryptedAt)
      const dataView = new DataView(headerSlice);
      const iterations = dataView.getUint32(6, true);
      const chunkSize = dataView.getUint32(10, true);
      const metadataLength = dataView.getUint32(14, true);

      if (
        iterations < LEGACY_PBKDF2_ITERATIONS ||
        iterations > MAX_PBKDF2_ITERATIONS ||
        chunkSize < MIN_STREAM_CHUNK_SIZE ||
        chunkSize > MAX_STREAM_CHUNK_SIZE ||
        metadataLength <= 0 ||
        metadataLength > MAX_LEGACY_METADATA_BYTES ||
        18 + metadataLength + 28 > file.size
      ) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      const fullHeaderSize = 18 + metadataLength + 16 + 12;
      const fullHeaderBuffer = await file.slice(0, fullHeaderSize).arrayBuffer();
      const fullHeaderArray = new Uint8Array(fullHeaderBuffer);

      const metadataBytes = fullHeaderArray.subarray(18, 18 + metadataLength);
      const metadata: FileMetadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadataBytes));

      const saltOffset = 18 + metadataLength;
      const salt = fullHeaderArray.slice(saltOffset, saltOffset + 16);
      const baseIv = fullHeaderArray.slice(saltOffset + 16, saltOffset + 16 + 12);

      const decryptedBlobParts: BlobPart[] = [];
      let fileOffset = fullHeaderSize;
      const totalFileSize = file.size;

      if (fileOffset + 4 > totalFileSize) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      // Decrypt chunk 0 while trying passphrase candidates
      const firstLenBuffer = await file.slice(fileOffset, fileOffset + 4).arrayBuffer();
      const firstChunkLen = new DataView(firstLenBuffer).getUint32(0, true);
      fileOffset += 4;
      if (firstChunkLen === 0 || fileOffset + firstChunkLen > totalFileSize) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }
      const firstEncChunkBuffer = await file.slice(fileOffset, fileOffset + firstChunkLen).arrayBuffer();
      fileOffset += firstChunkLen;

      const firstChunkIv = deriveChunkIv(baseIv, 0);
      const firstIsFinal = fileOffset >= totalFileSize ? 1 : 0;
      const firstAad = new Uint8Array(5);
      const firstAadView = new DataView(firstAad.buffer);
      firstAadView.setUint32(0, 0, true);
      firstAadView.setUint8(4, firstIsFinal);

      let verifiedKey: CryptoKey | null = null;
      for (const candidate of passwordCandidates) {
        let decryptedChunk0: ArrayBuffer | null = null;
        try {
          const key = await deriveKey(candidate, salt, ['decrypt'], keyfileBuffer, iterations);
          decryptedChunk0 = await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: firstChunkIv as unknown as BufferSource,
              additionalData: firstAad as unknown as BufferSource,
            },
            key,
            firstEncChunkBuffer
          );
          decryptedBlobParts.push(new Blob([decryptedChunk0]));
          verifiedKey = key;
          break;
        } catch {
          // Try next normalization candidate if any
        } finally {
          wipeByteBuffer(decryptedChunk0);
        }
      }

      if (!verifiedKey) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      let chunkIndex = 1;
      onProgress?.({ percent: 15, stage: 'decrypting' });

      while (fileOffset < totalFileSize) {
        if (fileOffset + 4 > totalFileSize) {
          throw new Error(DECRYPTION_FAILED_ERROR);
        }

        const lenBuffer = await file.slice(fileOffset, fileOffset + 4).arrayBuffer();
        const encChunkLen = new DataView(lenBuffer).getUint32(0, true);
        fileOffset += 4;

        if (encChunkLen === 0 || fileOffset + encChunkLen > totalFileSize) {
          throw new Error(DECRYPTION_FAILED_ERROR);
        }

        const encChunkBuffer = await file.slice(fileOffset, fileOffset + encChunkLen).arrayBuffer();
        fileOffset += encChunkLen;

        const chunkIv = deriveChunkIv(baseIv, chunkIndex);
        const isFinal = fileOffset >= totalFileSize ? 1 : 0;

        const aad = new Uint8Array(5);
        const aadView = new DataView(aad.buffer);
        aadView.setUint32(0, chunkIndex, true);
        aadView.setUint8(4, isFinal);

        let decryptedChunk: ArrayBuffer | null = null;
        try {
          decryptedChunk = await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: chunkIv as unknown as BufferSource,
              additionalData: aad as unknown as BufferSource,
            },
            verifiedKey,
            encChunkBuffer
          );

          decryptedBlobParts.push(new Blob([decryptedChunk]));
          chunkIndex++;

          const pct = Math.min(95, Math.round(15 + (fileOffset / Math.max(1, totalFileSize)) * 80));
          onProgress?.({ percent: pct, stage: 'decrypting' });
        } finally {
          wipeByteBuffer(decryptedChunk);
          wipeByteBuffer(chunkIv);
          wipeByteBuffer(aad);
        }
      }

      onProgress?.({ percent: 100, stage: 'idle' });

      let reconstructedName = sanitizeFilename(metadata.name || file.name.replace(/\.encc$/i, ''));
      if (!reconstructedName) reconstructedName = 'decrypted_file';

      const resultBlob = new Blob(decryptedBlobParts, { type: metadata.type || 'application/octet-stream' });
      return new File([resultBlob], reconstructedName, { type: metadata.type || 'application/octet-stream' });
    }

    // Require explicit user opt-in before attempting unauthenticated V1 fallback
    const isV2Header =
      headerBytes.length >= 6 &&
      headerBytes[0] === 0x5A &&
      headerBytes[1] === 0x45 &&
      headerBytes[2] === 0x52 &&
      headerBytes[3] === 0x4F &&
      headerBytes[4] === 0x02 &&
      headerBytes[5] === 0x00;

    if (!isV2Header && !options?.allowUnauthenticatedLegacy) {
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    // Single-pass Legacy Path for V2 & V1 Files
    const arrayBuffer = await file.arrayBuffer();
    if (arrayBuffer.byteLength < 32) {
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    const fullBytes = new Uint8Array(arrayBuffer);
    const isV2 = isV2Header;

    let metadata: FileMetadata;
    let metadataBytes: Uint8Array;
    let salt: Uint8Array;
    let iv: Uint8Array;
    let ciphertext: Uint8Array;
    let iterations = DEFAULT_PBKDF2_ITERATIONS;
    let useAad = false;

    if (isV2) {
      // LEGACY PATH: V2 single-pass file format (metadataBytes authenticated via AAD)
      const dataView = new DataView(arrayBuffer);
      iterations = dataView.getUint32(6, true);
      const metadataLength = dataView.getUint32(10, true);

      if (
        iterations < LEGACY_PBKDF2_ITERATIONS ||
        iterations > MAX_PBKDF2_ITERATIONS ||
        metadataLength <= 0 ||
        metadataLength > MAX_LEGACY_METADATA_BYTES ||
        14 + metadataLength + 28 > arrayBuffer.byteLength
      ) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      metadataBytes = fullBytes.subarray(14, 14 + metadataLength);
      metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadataBytes));

      const saltOffset = 14 + metadataLength;
      const ivOffset = saltOffset + 16;
      const ciphertextOffset = ivOffset + 12;

      salt = fullBytes.slice(saltOffset, saltOffset + 16);
      iv = fullBytes.slice(ivOffset, ivOffset + 12);
      ciphertext = fullBytes.slice(ciphertextOffset);
      useAad = true;
    } else {
      // LEGACY PATH: V1 unauthenticated file format (no magic header, no AAD; explicit opt-in required)
      const dataView = new DataView(arrayBuffer);
      const metadataLength = dataView.getUint32(0, true);

      if (
        metadataLength <= 0 ||
        metadataLength > MAX_LEGACY_METADATA_BYTES ||
        4 + metadataLength + 28 > arrayBuffer.byteLength
      ) {
        throw new Error(DECRYPTION_FAILED_ERROR);
      }

      metadataBytes = fullBytes.subarray(4, 4 + metadataLength);
      metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadataBytes));

      const saltOffset = 4 + metadataLength;
      const ivOffset = saltOffset + 16;
      const ciphertextOffset = ivOffset + 12;

      salt = fullBytes.slice(saltOffset, saltOffset + 16);
      iv = fullBytes.slice(ivOffset, ivOffset + 12);
      ciphertext = fullBytes.slice(ciphertextOffset);
      iterations = LEGACY_PBKDF2_ITERATIONS;
      useAad = false;
    }

    onProgress?.({ percent: 35, stage: 'decrypting' });

    let decryptedBuffer: ArrayBuffer | null = null;
    for (const candidate of passwordCandidates) {
      try {
        const key = await deriveKey(candidate, salt, ['decrypt'], keyfileBuffer, iterations);
        const decryptParams: AesGcmParams = {
          name: 'AES-GCM',
          iv: iv as unknown as BufferSource,
        };
        if (useAad) {
          decryptParams.additionalData = metadataBytes as unknown as BufferSource;
        }
        decryptedBuffer = await crypto.subtle.decrypt(decryptParams, key, ciphertext as unknown as BufferSource);
        break;
      } catch {
        // Try next normalization candidate if any
      }
    }

    if (!decryptedBuffer) {
      throw new Error(DECRYPTION_FAILED_ERROR);
    }

    let finalBytes: Uint8Array | null = null;
    try {
      onProgress?.({ percent: 65, stage: 'decompressing' });

      if (metadata.compressed) {
        if (typeof DecompressionStream === 'undefined') {
          throw new Error(DECRYPTION_FAILED_ERROR);
        }
        const stream = new Response(decryptedBuffer).body;
        if (!stream) {
          throw new Error(DECRYPTION_FAILED_ERROR);
        }
        const decompressedStream = stream.pipeThrough(new DecompressionStream('gzip'));
        const declaredSize =
          typeof metadata.size === 'number' && Number.isFinite(metadata.size) && metadata.size > 0
            ? metadata.size
            : 0;
        const derivedCap =
          declaredSize > 0
            ? declaredSize * 2 + 4096
            : decryptedBuffer.byteLength * 20 + 4096;
        const maxDecompressedBytes = Math.min(derivedCap, HARD_MAX_LEGACY_DECOMPRESS_BYTES);
        finalBytes = await streamToUint8Array(decompressedStream, maxDecompressedBytes);
      } else {
        finalBytes = new Uint8Array(decryptedBuffer);
      }

      onProgress?.({ percent: 95, stage: 'finalizing' });

      let reconstructedName = sanitizeFilename(metadata.name || file.name.replace(/\.encc$/i, ''));
      if (!reconstructedName) {
        reconstructedName = 'decrypted_file';
      }

      const restoredFile = new File([finalBytes as BlobPart], reconstructedName, {
        type: metadata.type || 'application/octet-stream',
      });

      onProgress?.({ percent: 100, stage: 'idle' });

      return restoredFile;
    } finally {
      wipeByteBuffer(finalBytes);
      wipeByteBuffer(decryptedBuffer);
    }
  } catch {
    throw new Error(DECRYPTION_FAILED_ERROR);
  }
}

/**
 * Automatic safe download trigger across Web and Native Capacitor.
 * On Web, triggers download synchronously inside user gesture.
 */
export function downloadBlob(blob: Blob | File, filename: string): void {
  if (Capacitor.isNativePlatform()) {
    saveFile(blob, filename).catch((err) => {
      console.error('Native saveFile failed:', err);
    });
  } else {
    triggerBrowserDownload(blob, filename);
  }
}

/**
 * 24-character high-entropy cryptographic password generator
 */
export function generateSecurePassword(length = 24): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*()_+-=[]{}|;:,.<>?';
  const allChars = upper + lower + digits + symbols;

  const array = new Uint32Array(length);
  crypto.getRandomValues(array);

  const guarantee = [
    upper[array[0] % upper.length],
    lower[array[1] % lower.length],
    digits[array[2] % digits.length],
    symbols[array[3] % symbols.length],
  ];

  const remaining: string[] = [];
  for (let i = 4; i < length; i++) {
    remaining.push(allChars[array[i] % allChars.length]);
  }

  const combined = [...guarantee, ...remaining];
  const shuffleRand = new Uint32Array(combined.length);
  crypto.getRandomValues(shuffleRand);
  for (let i = combined.length - 1; i > 0; i--) {
    const j = shuffleRand[i] % (i + 1);
    const temp = combined[i];
    combined[i] = combined[j];
    combined[j] = temp;
  }

  return combined.join('');
}

/**
 * Entropy-based Password Strength Meter Evaluation
 */
export interface PasswordStrength {
  score: number; // 0 - 100
  label: 'WEAK' | 'FAIR' | 'STRONG' | 'SECURE';
  color: string;
  checks: {
    length: boolean;
    hasUpper: boolean;
    hasLower: boolean;
    hasNumber: boolean;
    hasSymbol: boolean;
  };
}

const COMMON_WEAK_PATTERNS = [
  'password', '123456', 'qwerty', 'admin', 'welcome', 'letmein',
  'iloveyou', 'sunshine', 'princess', 'dragon', 'football', 'monkey'
];

export function calculatePasswordStrength(password: string): PasswordStrength {
  if (!password) {
    return {
      score: 0,
      label: 'WEAK',
      color: '#ef4444',
      checks: {
        length: false,
        hasUpper: false,
        hasLower: false,
        hasNumber: false,
        hasSymbol: false,
      },
    };
  }

  const checks = {
    length: password.length >= 12,
    hasUpper: /[A-Z]/.test(password),
    hasLower: /[a-z]/.test(password),
    hasNumber: /[0-9]/.test(password),
    hasSymbol: /[^A-Za-z0-9]/.test(password),
  };

  let poolSize = 0;
  if (checks.hasLower) poolSize += 26;
  if (checks.hasUpper) poolSize += 26;
  if (checks.hasNumber) poolSize += 10;
  if (checks.hasSymbol) poolSize += 32;

  const entropyBits = poolSize > 0 ? password.length * Math.log2(poolSize) : 0;
  const lowerPass = password.toLowerCase();
  const isWeakPattern = COMMON_WEAK_PATTERNS.some((pattern) => lowerPass.includes(pattern));

  let score = 0;
  if (isWeakPattern) {
    score = 15;
  } else {
    score = Math.min(100, Math.round((entropyBits / 90) * 100));
  }

  let label: 'WEAK' | 'FAIR' | 'STRONG' | 'SECURE' = 'WEAK';
  let color = '#ef4444';

  if (score >= 85) {
    label = 'SECURE';
    color = '#06b6d4';
  } else if (score >= 65) {
    label = 'STRONG';
    color = '#10b981';
  } else if (score >= 40) {
    label = 'FAIR';
    color = '#f59e0b';
  }

  return {
    score,
    label,
    color,
    checks,
  };
}
