import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { DatabaseService } from '../services/database.service';
import { BookingSession, BookingSlot, BookingState, StateService } from '../services/state.service';

interface CalendarCell {
  key: string;
  /** 'YYYY-MM-DD', or null for the empty cells before the first / after the last day of the month. */
  date: string | null;
  day: number | null;
  /** The day has at least one slot with a free place. */
  hasFree: boolean;
  /** The day has slots, but all are full. */
  allFull: boolean;
  today: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');
const dateKey = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;

/**
 * The booking page: the participant's booking (when they hold one) and, to book or change, a month calendar with the days that have
 * slots and the free slots of the chosen day. Everything is checked again on the server when a place is taken, so a slot that was
 * filled meanwhile is simply refused and the list refreshes.
 */
@Component({
  selector: 'app-book',
  standalone: true,
  imports: [TranslateModule],
  templateUrl: './book.component.html',
  styleUrl: './book.component.scss',
})
export class BookComponent {
  private db = inject(DatabaseService);
  private stateService = inject(StateService);
  private translate = inject(TranslateService);

  /** The way back to the participant's own page of steps, when the research has one. */
  readonly portalUrl: string | null = (() => { try { return sessionStorage.getItem('beyondai-portal-url'); } catch { return null; } })();

  readonly session = computed(() => this.stateService.session()!);
  readonly st = computed<BookingState>(() => this.session().state);
  readonly reservation = computed(() => this.st().reservation);
  readonly justBooked = computed(() => this.session().justBooked ?? null);
  readonly isShared = computed(() => this.session().access.kind === 'shared');

  readonly changing = signal(false);
  readonly confirmingCancel = signal(false);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly cancelled = signal(false);
  readonly selectedDate = signal<string | null>(null);
  readonly selectedSlotId = signal<number | null>(null);
  readonly cursor = signal<{ y: number; m: number }>(this.initialCursor());

  /** The picker is shown to somebody without a booking, or while they are changing theirs. */
  readonly showPicker = computed(() => !this.reservation() || this.changing());

  readonly slotsByDate = computed(() => {
    const map = new Map<string, BookingSlot[]>();
    for (const s of this.st().slots) {
      const list = map.get(s.date) ?? [];
      list.push(s);
      map.set(s.date, list);
    }
    return map;
  });

  readonly cells = computed<CalendarCell[]>(() => {
    const { y, m } = this.cursor();
    const first = new Date(Date.UTC(y, m, 1));
    const lead = (first.getUTCDay() + 6) % 7; // Monday first
    const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const today = new Date();
    const todayKey = dateKey(today.getFullYear(), today.getMonth(), today.getDate());
    const out: CalendarCell[] = [];
    for (let i = 0; i < lead; i++) out.push({ key: `lead${i}`, date: null, day: null, hasFree: false, allFull: false, today: false });
    for (let d = 1; d <= days; d++) {
      const key = dateKey(y, m, d);
      const slots = this.slotsByDate().get(key) ?? [];
      const hasFree = slots.some((s) => s.free > 0);
      out.push({ key, date: key, day: d, hasFree, allFull: slots.length > 0 && !hasFree, today: key === todayKey });
    }
    return out;
  });

  readonly monthLabel = computed(() => {
    const { y, m } = this.cursor();
    return new Intl.DateTimeFormat(this.locale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m, 1)));
  });

  readonly weekdays = computed(() => {
    const fmt = new Intl.DateTimeFormat(this.locale(), { weekday: 'short', timeZone: 'UTC' });
    return [0, 1, 2, 3, 4, 5, 6].map((i) => fmt.format(new Date(Date.UTC(2024, 0, 1 + i))));
  });

  readonly daySlots = computed(() => {
    const d = this.selectedDate();
    return d ? (this.slotsByDate().get(d) ?? []) : [];
  });

  readonly selectedSlot = computed(() => this.st().slots.find((s) => s.id === this.selectedSlotId()) ?? null);
  readonly hasAnySlot = computed(() => this.st().slots.length > 0);
  readonly hasMonthPrev = computed(() => {
    const { y, m } = this.cursor();
    const now = new Date();
    return y > now.getFullYear() || (y === now.getFullYear() && m > now.getMonth());
  });

  constructor() {
    // Whenever the slot list changes (first load, a refresh after a refusal), keep the selection on something that still exists.
    effect(() => {
      const slots = this.st().slots;
      untracked(() => {
        const date = this.selectedDate();
        if (!date || !slots.some((s) => s.date === date)) {
          const firstFree = slots.find((s) => s.free > 0) ?? slots[0];
          this.selectedDate.set(firstFree?.date ?? null);
          if (firstFree) this.cursor.set({ y: Number(firstFree.date.slice(0, 4)), m: Number(firstFree.date.slice(5, 7)) - 1 });
        }
        if (this.selectedSlotId() != null && !slots.some((s) => s.id === this.selectedSlotId() && s.free > 0)) this.selectedSlotId.set(null);
      });
    });
  }

  private initialCursor(): { y: number; m: number } {
    const first = this.stateService.session()?.state.slots[0];
    if (first) return { y: Number(first.date.slice(0, 4)), m: Number(first.date.slice(5, 7)) - 1 };
    const now = new Date();
    return { y: now.getFullYear(), m: now.getMonth() };
  }

  locale(): string {
    return this.translate.currentLang === 'en' ? 'en-GB' : 'sr-Latn-RS';
  }

  /** "Thursday, 3 December 2026" for a 'YYYY-MM-DD' (the slot's own date, so no zone conversion). */
  formatDay(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    return new Intl.DateTimeFormat(this.locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
  }

  endTime(time: string, durationMinutes: number): string {
    const total = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) + durationMinutes;
    return `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`;
  }

  formatInstant(iso: string | null): string {
    if (!iso) return '';
    return new Intl.DateTimeFormat(this.locale(), { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Belgrade' }).format(new Date(iso));
  }

  shiftMonth(delta: number): void {
    const { y, m } = this.cursor();
    const d = new Date(Date.UTC(y, m + delta, 1));
    this.cursor.set({ y: d.getUTCFullYear(), m: d.getUTCMonth() });
  }

  selectDay(cell: CalendarCell): void {
    if (!cell.date || !this.slotsByDate().has(cell.date)) return;
    this.selectedDate.set(cell.date);
    this.selectedSlotId.set(null);
  }

  selectSlot(slot: BookingSlot): void {
    if (slot.free <= 0) return;
    this.selectedSlotId.set(slot.id);
    this.error.set(null);
  }

  startChange(): void {
    // The "booked" notice belongs to the booking just made, not to the change that is starting.
    const session = this.session();
    this.stateService.set({ ...session, justBooked: null });
    this.changing.set(true);
    this.confirmingCancel.set(false);
    this.error.set(null);
    this.cancelled.set(false);
  }

  stopChange(): void {
    this.changing.set(false);
    this.selectedSlotId.set(null);
    this.error.set(null);
  }

  private apply(state: BookingState, justBooked: BookingSession['justBooked']): void {
    const s = this.session();
    this.stateService.set({ access: s.access, state, justBooked });
  }

  async confirm(): Promise<void> {
    const slot = this.selectedSlot();
    if (!slot || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    const changed = this.changing();
    const access = this.session().access;
    const result = changed ? await this.db.change(access, slot.id) : await this.db.book(access, slot.id, this.translate.currentLang);
    this.busy.set(false);
    if (result.ok && !result.alreadyBooked) {
      this.apply(result.state, { emailSent: result.emailSent === true, changed });
      this.changing.set(false);
      this.selectedSlotId.set(null);
      this.cancelled.set(false);
      return;
    }
    if (!result.ok) {
      this.error.set(result.error);
      if (result.state) this.apply(result.state, null);
      this.selectedSlotId.set(null);
    }
  }

  async cancelBooking(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    const result = await this.db.cancel(this.session().access);
    this.busy.set(false);
    this.confirmingCancel.set(false);
    if (result.ok && !result.alreadyBooked) {
      this.apply(result.state, null);
      this.cancelled.set(true);
      return;
    }
    if (!result.ok) {
      this.error.set(result.error);
      if (result.state) this.apply(result.state, null);
    }
  }

  errorKey(code: string): string {
    const known = ['SLOT_FULL', 'SLOT_UNAVAILABLE', 'ALREADY_BOOKED', 'CANCEL_NOT_ALLOWED', 'NO_BOOKING', 'SAME_SLOT', 'TOO_MANY_REQUESTS'];
    return `BOOK.ERR_${known.includes(code) ? code : 'GENERIC'}`;
  }
}
