import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom, timeout } from 'rxjs';
import { Access, BookingState } from './state.service';

// Generous on purpose: a cold serverless / free-tier API can need a while to wake up, and a short limit made the first click on an
// emailed link fail.
const REQUEST_TIMEOUT_MS = 90_000;

export type LinkErrorCode = 'NOT_FOUND' | 'EXPIRED' | 'NOT_ACTIVE' | 'SERVER_ERROR';
export type ResolveErrorCode = LinkErrorCode | 'INVALID_EMAIL' | 'TOO_MANY_REQUESTS' | 'EMAIL_AMBIGUOUS' | 'ENROLL_UNAVAILABLE' | 'ENROLL_FAILED';

export type ResolveResult =
  | { ok: true; alreadyBooked?: false; state: BookingState }
  | { ok: true; alreadyBooked: true; lang: 'sr' | 'en'; showBranding?: boolean }
  | { ok: false; error: ResolveErrorCode; showBranding?: boolean };

export interface SharedInfo {
  studyName: string;
  showBranding: boolean;
  lang: 'sr' | 'en';
  config: { allowCancel: boolean; cancelDeadlineHours: number };
}

export type SharedInfoResult = { ok: true; info: SharedInfo } | { ok: false; error: LinkErrorCode; showBranding?: boolean };

export type ActionResult =
  | { ok: true; alreadyBooked?: false; emailSent?: boolean; state: BookingState }
  | { ok: true; alreadyBooked: true; lang: 'sr' | 'en'; showBranding?: boolean }
  | { ok: false; error: string; state?: BookingState };

const LINK_ERRORS: string[] = ['NOT_FOUND', 'EXPIRED', 'NOT_ACTIVE'];
const RESOLVE_ERRORS: string[] = [...LINK_ERRORS, 'INVALID_EMAIL', 'TOO_MANY_REQUESTS', 'EMAIL_AMBIGUOUS', 'ENROLL_UNAVAILABLE', 'ENROLL_FAILED'];

@Injectable({ providedIn: 'root' })
export class DatabaseService {
  private http = inject(HttpClient);

  private url(access: Access, action: string): string {
    return `/api/${access.kind}/${encodeURIComponent(access.token)}/${action}`;
  }

  private body(access: Access, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return access.kind === 'shared' ? { email: access.email, ...extra } : { ...extra };
  }

  async sharedInfo(token: string): Promise<SharedInfoResult> {
    try {
      const info = await firstValueFrom(this.http.get<SharedInfo>(`/api/shared/${encodeURIComponent(token)}/info`).pipe(timeout(REQUEST_TIMEOUT_MS)));
      return { ok: true, info };
    } catch (err: any) {
      const code = err?.error?.error;
      return { ok: false, error: LINK_ERRORS.includes(code) ? code : 'SERVER_ERROR', showBranding: err?.error?.showBranding };
    }
  }

  /** The state of the page: the participant's booking and the free slots (for the shared link, after the e-mail was typed). */
  async resolve(access: Access, lang?: string): Promise<ResolveResult> {
    try {
      const res = await firstValueFrom(
        this.http.post<any>(this.url(access, 'state'), this.body(access, lang ? { lang } : {})).pipe(timeout(REQUEST_TIMEOUT_MS))
      );
      if (res?.alreadyBooked) return { ok: true, alreadyBooked: true, lang: res.lang, showBranding: res.showBranding };
      return { ok: true, state: res as BookingState };
    } catch (err: any) {
      const code = err?.error?.error;
      return { ok: false, error: RESOLVE_ERRORS.includes(code) ? code : 'SERVER_ERROR', showBranding: err?.error?.showBranding };
    }
  }

  private async act(access: Access, action: string, extra: Record<string, unknown>): Promise<ActionResult> {
    try {
      const res = await firstValueFrom(this.http.post<any>(this.url(access, action), this.body(access, extra)).pipe(timeout(REQUEST_TIMEOUT_MS)));
      if (res?.alreadyBooked) return { ok: true, alreadyBooked: true, lang: res.lang, showBranding: res.showBranding };
      return { ok: true, emailSent: res.emailSent, state: res.state };
    } catch (err: any) {
      return { ok: false, error: err?.error?.error ?? 'REQUEST_FAILED', state: err?.error?.state };
    }
  }

  book(access: Access, slotId: number, lang: string): Promise<ActionResult> {
    return this.act(access, 'book', { slotId, lang });
  }

  cancel(access: Access): Promise<ActionResult> {
    return this.act(access, 'cancel', {});
  }

  change(access: Access, slotId: number): Promise<ActionResult> {
    return this.act(access, 'change', { slotId });
  }
}
