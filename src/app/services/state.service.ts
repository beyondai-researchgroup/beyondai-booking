import { Injectable, signal } from '@angular/core';

export interface BookingSlot {
  id: number;
  /** 'YYYY-MM-DD' (Belgrade local date). */
  date: string;
  /** 'HH:MM' (Belgrade local time). */
  time: string;
  durationMinutes: number;
  kind: 'ONLINE' | 'IN_PERSON';
  location: string | null;
  capacity: number;
  free: number;
}

export interface BookedSlot {
  id: number;
  date: string;
  time: string;
  durationMinutes: number;
  kind: 'ONLINE' | 'IN_PERSON';
  location: string | null;
  meetingUrl: string | null;
}

export interface BookingReservation {
  slot: BookedSlot;
  /** The participant may still cancel / change this booking (the researcher allows it and the deadline has not passed). */
  canCancel: boolean;
  /** ISO moment until which cancelling is possible (null when the researcher does not allow it). */
  cancelUntil: string | null;
  manageToken: string;
}

export interface BookingState {
  mode: 'PERSONAL' | 'SHARED' | 'MANAGE';
  lang: 'sr' | 'en';
  studyName: string;
  /** false = the researcher hides the BeyondAI logo / name from participants of this research. */
  showBranding?: boolean;
  config: { allowCancel: boolean; cancelDeadlineHours: number };
  /** The researcher's thank-you for this booking step (in the participant's language), if one was written. */
  thanks?: string | null;
  /** ISO moment the booking has to start after (a two-session study: after the earlier booking plus the gap), null = no limit. */
  earliestStart?: string | null;
  reservation: BookingReservation | null;
  slots: BookingSlot[];
}

/** How the participant got in: the personal link, the e-mailed manage link, or the shared link plus their e-mail. */
export interface Access {
  kind: 'link' | 'manage' | 'shared';
  token: string;
  email?: string;
}

export interface BookingSession {
  access: Access;
  state: BookingState;
  /** Set right after a booking made on this page, so the page can say a confirmation was mailed. */
  justBooked?: { emailSent: boolean; changed: boolean } | null;
}

const STORAGE_KEY = 'bookingapp-state';

/** The booking session, kept in sessionStorage so a page refresh does not lose it (same pattern as every sibling app). */
@Injectable({ providedIn: 'root' })
export class StateService {
  private readonly _session = signal<BookingSession | null>(this.restore());
  readonly session = this._session.asReadonly();

  set(session: BookingSession): void {
    this._session.set(session);
    try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session)); } catch { /* ignore */ }
  }

  clear(): void {
    this._session.set(null);
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }

  private restore(): BookingSession | null {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as BookingSession) : null;
    } catch {
      return null;
    }
  }
}
