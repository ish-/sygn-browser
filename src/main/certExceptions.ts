import fs from 'fs';
import { writeFileAtomic } from './writeFileAtomic';

/** How long a certificate stays accepted, as in Chrome: from Proceed, whether the site is visited or not. */
export const EXCEPTION_MS = 7 * 24 * 60 * 60 * 1000;

interface CertException {
  /** Host name, without a port: the exception holds for every port of the host, as in Chrome. */
  host: string;
  /** As Electron gives it, sha256/<base64>: another certificate of the host is asked about anew. */
  fingerprint: string;
  /** The net error the user saw, as net::ERR_CERT_AUTHORITY_INVALID: another one is asked about anew. */
  error: string;
  /** When it ends, in ms since the epoch. */
  until: number;
}

const isException = (e: any): e is CertException =>
  typeof e?.host === 'string' && typeof e.fingerprint === 'string' && typeof e.error === 'string' && typeof e.until === 'number';

/**
 * Certificates the user chose to proceed with despite an error (loadErrors.ts), kept in `file` over
 * restarts. No import of electron: tests/unit runs it as it is.
 */
export class CertExceptions {
  private file: string;
  private now: () => number;
  private list: CertException[];

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    this.list = this.load();
  }

  has(host: string, fingerprint: string, error: string): boolean {
    const now = this.now();
    return this.list.some((e) => e.host === host && e.fingerprint === fingerprint && e.error === error && e.until > now);
  }

  add(host: string, fingerprint: string, error: string): void {
    const now = this.now();
    const others = this.list.filter((e) => e.until > now && !(e.host === host && e.fingerprint === fingerprint && e.error === error));
    this.list = [...others, { host, fingerprint, error, until: now + EXCEPTION_MS }];
    this.save();
  }

  /** "Clear all browsing data" and clearDataOnExit: the list names hosts the user visited. */
  clear(): void {
    if (this.list.length === 0) return;
    this.list = [];
    this.save();
  }

  private load(): CertException[] {
    try {
      if (!fs.existsSync(this.file)) return [];
      const data: unknown = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      return Array.isArray(data) ? data.filter(isException) : [];
    } catch (err) {
      console.error('[LoadErrors] Failed to load certificate exceptions:', err);
      return [];
    }
  }

  private save(): void {
    try {
      writeFileAtomic(this.file, JSON.stringify(this.list, null, 2));
    } catch (err) {
      console.error('[LoadErrors] Failed to save certificate exceptions:', err);
    }
  }
}
