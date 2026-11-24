import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { StateService } from '../services/state.service';
import { BrandingService } from '../services/branding.service';
import { DatabaseService, ResolveErrorCode, SharedInfo } from '../services/database.service';

type Status = 'loading' | 'form' | 'checking' | 'alreadyBooked' | 'error';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Landing page of the ONE shared booking link (`/s/:token`). Nobody is identified yet, so the participant picks a language and types
 * the e-mail address the study knows them by; the server then finds (or creates) their participant record and the page lists the free
 * slots. A participant who already holds a place is not shown it here: the confirmation is mailed to the address again.
 */
@Component({
  selector: 'app-shared-entry',
  standalone: true,
  imports: [TranslateModule, FormsModule],
  template: `
    <div class="page-centered">
      <div class="card entry-card">
        @switch (status()) {
          @case ('loading') {
            <p class="entry-text">{{ 'LINK.LOADING' | translate }}</p>
          }
          @case ('error') {
            <h1 class="entry-title">{{ 'LINK.ERROR_TITLE' | translate }}</h1>
            @switch (errorCode()) {
              @case ('NOT_FOUND') { <p class="entry-text">{{ 'LINK.ERROR_NOT_FOUND' | translate }}</p> }
              @case ('NOT_ACTIVE') { <p class="entry-text">{{ 'LINK.ERROR_NOT_ACTIVE' | translate }}</p> }
              @default { <p class="entry-text">{{ 'LINK.ERROR_SERVER' | translate }}</p> }
            }
          }
          @case ('alreadyBooked') {
            <span class="entry-icon" aria-hidden="true">✓</span>
            <h1 class="entry-title">{{ 'SHARED.ALREADY_TITLE' | translate }}</h1>
            <p class="entry-text">{{ 'SHARED.ALREADY_TEXT' | translate }}</p>
          }
          @default {
            <h1 class="entry-title">{{ 'SHARED.TITLE' | translate }}</h1>
            @if (info(); as i) { <p class="entry-study">{{ i.studyName }}</p> }
            <p class="entry-text">{{ 'SHARED.TEXT' | translate }}</p>
            <div class="lang-row" role="group" [attr.aria-label]="'SHARED.LANGUAGE' | translate">
              <button type="button" class="lang-btn" [class.active]="lang() === 'sr'" (click)="setLang('sr')">Srpski</button>
              <button type="button" class="lang-btn" [class.active]="lang() === 'en'" (click)="setLang('en')">English</button>
            </div>
            <form class="entry-form" (ngSubmit)="submit()" novalidate>
              <label class="entry-label" for="email">{{ 'SHARED.EMAIL' | translate }}</label>
              <input id="email" name="email" type="email" class="entry-input" autocomplete="email" inputmode="email"
                     [ngModel]="email()" (ngModelChange)="email.set($event)" [placeholder]="'SHARED.EMAIL_PLACEHOLDER' | translate" />
              @if (formError()) {
                <span class="field-error">{{ ('SHARED.ERR_' + formError()) | translate }}</span>
              }
              <button type="submit" class="btn-primary" [disabled]="status() === 'checking'">
                @if (status() === 'checking') { {{ 'SHARED.CHECKING' | translate }} } @else { {{ 'SHARED.CONTINUE' | translate }} }
              </button>
            </form>
            <p class="entry-hint">{{ 'SHARED.PRIVACY' | translate }}</p>
          }
        }
      </div>
    </div>
  `,
  styles: [`
    .entry-card { width: 100%; max-width: 460px; text-align: center; display: flex; flex-direction: column; align-items: stretch; gap: 14px; }
    .entry-title { font-size: 24px; font-weight: 700; margin: 0; text-align: center; }
    .entry-study { margin: -6px 0 0; font-size: 14px; color: var(--color-text-secondary); text-align: center; }
    .entry-text { color: var(--color-muted); margin: 0; line-height: 1.6; text-align: center; }
    .entry-hint { color: var(--color-muted); font-size: 12px; margin: 0; line-height: 1.5; text-align: center; }
    .entry-icon {
      align-self: center; width: 56px; height: 56px; border-radius: 50%; background: rgba(var(--color-accent-rgb), 0.15);
      color: var(--color-accent); display: flex; align-items: center; justify-content: center; font-size: 28px;
    }
    .lang-row { display: flex; justify-content: center; gap: 8px; }
    .lang-btn {
      background: transparent; color: var(--color-text-secondary); border: 1px solid var(--color-border-strong);
      border-radius: var(--radius-tag); padding: 6px 16px; font-family: var(--font-body); font-size: 13px; font-weight: 600; cursor: pointer;
    }
    .lang-btn.active { background: var(--color-accent); border-color: var(--color-accent); color: var(--color-on-accent); }
    .entry-form { display: flex; flex-direction: column; gap: 10px; text-align: left; }
    .entry-label { font-size: 13px; font-weight: 600; color: var(--color-text-secondary); }
    .entry-input {
      background: var(--color-surface); color: var(--color-text); border: 1px solid var(--color-border-strong);
      border-radius: var(--radius-input); padding: 12px 14px; font-family: var(--font-body); font-size: 15px;
    }
    .entry-input:focus { outline: 2px solid var(--color-accent); outline-offset: 1px; }
    .field-error { font-size: 13px; color: var(--color-error); }
  `],
})
export class SharedEntryComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private db = inject(DatabaseService);
  private state = inject(StateService);
  private branding = inject(BrandingService);
  private translate = inject(TranslateService);

  readonly status = signal<Status>('loading');
  readonly errorCode = signal<ResolveErrorCode | null>(null);
  readonly info = signal<SharedInfo | null>(null);
  readonly lang = signal<'sr' | 'en'>('sr');
  readonly email = signal('');
  readonly formError = signal<string | null>(null);
  private token = '';

  async ngOnInit(): Promise<void> {
    this.token = this.route.snapshot.paramMap.get('token') ?? '';
    const result = await this.db.sharedInfo(this.token);
    if (!result.ok) {
      if (result.showBranding !== undefined) this.branding.set(result.showBranding !== false);
      this.errorCode.set(result.error);
      this.status.set('error');
      return;
    }
    this.branding.set(result.info.showBranding !== false);
    this.info.set(result.info);
    this.setLang(result.info.lang);
    this.status.set('form');
  }

  setLang(lang: 'sr' | 'en'): void {
    this.lang.set(lang);
    this.translate.use(lang);
    try { localStorage.setItem('bookingapp-lang', lang); } catch { /* ignore */ }
  }

  async submit(): Promise<void> {
    const email = this.email().trim();
    this.formError.set(null);
    if (!email || !EMAIL_RE.test(email)) {
      this.formError.set('INVALID_EMAIL');
      return;
    }
    this.status.set('checking');
    const access = { kind: 'shared', token: this.token, email } as const;
    const result = await this.db.resolve(access, this.lang());
    if (result.ok && result.alreadyBooked) {
      this.translate.use(result.lang);
      this.status.set('alreadyBooked');
      return;
    }
    if (result.ok) {
      this.translate.use(result.state.lang);
      this.state.set({ access, state: result.state, justBooked: null });
      this.router.navigate(['/book']);
      return;
    }
    this.status.set('form');
    this.formError.set(result.error === 'NOT_FOUND' || result.error === 'EXPIRED' || result.error === 'NOT_ACTIVE' ? 'SERVER' : result.error);
  }
}
