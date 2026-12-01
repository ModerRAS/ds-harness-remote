import { chacha20poly1305Open, chacha20poly1305Seal } from '../crypto/Chacha20';
import { concat2, fromBase64Url, randomBytes, toBase64Url, utf8Decode, utf8Encode } from '../crypto/Bytes';
import { asArray, jsonStr } from '../protocol/Types';

const MEDIA_AAD: string = 'dsh-remote-private-media-v1';
const MAX_OBJECT_BYTES: number = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES: number = 64 * 1024 * 1024;

/** 一台主机上已经看过的图片。密文落在沙箱，换主机整表丢掉。 */
export class HarmonyMediaCache {
  private readonly entries: Map<string, string> = new Map<string, string>();
  private total: number = 0;
  hostId: string = '';

  /** 换主机时丢掉上一台的字节。第一次绑定不算切换。 */
  useHost(hostId: string): boolean {
    if (hostId.length === 0 || this.hostId === hostId) {
      return false;
    }
    const had: boolean = this.hostId.length > 0;
    if (had) {
      this.entries.clear();
      this.total = 0;
    }
    this.hostId = hostId;
    return had;
  }

  read(sessionId: string, attachmentId: string): string {
    const key: string = entryKey(sessionId, attachmentId);
    const data: string | undefined = this.entries.get(key);
    if (data === undefined || data.length === 0) {
      return '';
    }
    this.entries.delete(key);
    this.entries.set(key, data);
    return data;
  }

  remember(hostId: string, sessionId: string, attachmentId: string, data: string): boolean {
    if (hostId.length === 0 || sessionId.length === 0 || attachmentId.length === 0 || data.length === 0) {
      return false;
    }
    if (this.hostId.length > 0 && this.hostId !== hostId) {
      this.entries.clear();
      this.total = 0;
    }
    this.hostId = hostId;
    const bytes: number = decodedBase64Bytes(data);
    if (bytes <= 0 || bytes > MAX_OBJECT_BYTES) {
      return false;
    }
    this.remove(entryKey(sessionId, attachmentId));
    while (this.total + bytes > MAX_TOTAL_BYTES && this.entries.size > 0) {
      const oldest: string | undefined = this.entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.remove(oldest);
    }
    if (this.total + bytes > MAX_TOTAL_BYTES) {
      return false;
    }
    this.entries.set(entryKey(sessionId, attachmentId), data);
    this.total += bytes;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.total = 0;
    this.hostId = '';
  }

  exportSealed(key: Uint8Array): string {
    const records: Record<string, string>[] = [];
    this.entries.forEach((data: string, key: string) => {
      const parsed: string[] | undefined = splitEntryKey(key);
      if (parsed === undefined) {
        return;
      }
      const row: Record<string, string> = { 'sessionId': parsed[0], 'id': parsed[1], 'data': data };
      records.push(row);
    });
    const plain: Uint8Array = utf8Encode(JSON.stringify({ 'hostId': this.hostId, 'records': records }));
    const nonce: Uint8Array = randomBytes(12);
    const sealed: Uint8Array = chacha20poly1305Seal(key, nonce, utf8Encode(MEDIA_AAD), plain);
    return toBase64Url(concat2(nonce, sealed));
  }

  importSealed(key: Uint8Array, payload: string): boolean {
    try {
      const blob: Uint8Array = fromBase64Url(payload.trim());
      if (blob.length < 28) {
        return false;
      }
      const nonce: Uint8Array = blob.subarray(0, 12);
      const body: Uint8Array = blob.subarray(12);
      const plain: Uint8Array = chacha20poly1305Open(key, nonce, utf8Encode(MEDIA_AAD), body);
      const parsed: Object = JSON.parse(utf8Decode(plain));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false;
      }
      const root: Record<string, Object> = parsed as Record<string, Object>;
      const hostId: string = jsonStr(root, 'hostId', '');
      const list: Object[] | undefined = asArray(root['records']);
      if (list === undefined) {
        return false;
      }
      this.entries.clear();
      this.total = 0;
      this.hostId = '';
      for (let i = 0; i < list.length; i++) {
        const item: Object = list[i];
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          continue;
        }
        const row: Record<string, Object> = item as Record<string, Object>;
        this.remember(hostId, jsonStr(row, 'sessionId', ''), jsonStr(row, 'id', ''), jsonStr(row, 'data', ''));
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  private remove(attachmentId: string): void {
    const current: string | undefined = this.entries.get(attachmentId);
    if (current === undefined) {
      return;
    }
    this.entries.delete(attachmentId);
    this.total -= decodedBase64Bytes(current);
  }
}

function entryKey(sessionId: string, attachmentId: string): string {
  return JSON.stringify([sessionId, attachmentId]);
}

function splitEntryKey(key: string): string[] | undefined {
  try {
    const parsed: Object = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 2) {
      return undefined;
    }
    const sessionId: Object = parsed[0];
    const attachmentId: Object = parsed[1];
    if (typeof sessionId !== 'string' || typeof attachmentId !== 'string') {
      return undefined;
    }
    return [sessionId, attachmentId];
  } catch (error) {
    return undefined;
  }
}

function decodedBase64Bytes(value: string): number {
  const padding: number = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(value.length * 3 / 4) - padding);
}
