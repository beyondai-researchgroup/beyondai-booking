import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { StateService } from '../services/state.service';
import { BrandingService } from '../services/branding.service';
import { DatabaseService, ResolveErrorCode } from '../services/database.service';

type LinkStatus = 'loading' | 'error';

/**
 * Landing page of a personal booking link (`/link/:token`) and of the "manage my booking" link of the confirmation e-mail (`/m/:token`).
 * On a valid token it loads the participant's booking and the free slots, applies the participant's language and goes to `/book`.
 * Anything else shows a translated explanation.
 */
@Component({
  selector: 'app-link-access',
  standalone: true,
  imports: [TranslateModule],
  template: `
    <div class="page-centered">
      <div class="card link-card">
        @switch (status()) {
          @case ('loading') {
            <p class="link-text">{{ 'LINK.LOADING' | translate }}</p>
          }
          @case ('error') {
            <h1 class="link-title">{{ 'LINK.ERROR_TITLE' | translate }}</h1>
            @switch (errorCode()) {
              @case ('EXPIRED') {
                <p class="link-text">{{ 'LINK.ERROR_EXPIRED' | translate }}</p>
              }
              @case ('NOT_FOUND') {
                <p class="link-text">{{ 'LINK.ERROR_NOT_FOUND' | translate }}</p>
              }
              @case ('NOT_ACTIVE') {
                <p class="link-text">{{ 'LINK.ERROR_NOT_ACTIVE' | translate }}</p>
              }
              @default {
                <p class="link-text">{{ 'LINK.ERROR_SERVER' | translate }}</p>
              }
            }
          }
        }
      </div>
    </div>
  `,
  styles: [`
    .link-card {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    .link-title { font-size: 22px; font-weight: 700; }
    .link-text { color: var(--color-muted); margin: 0; line-height: 1.6; }
  `],
})
export class LinkAccessComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private db = inject(DatabaseService);
  private state = inject(StateService);
  private branding = inject(BrandingService);
  private translate = inject(TranslateService);

  readonly status = signal<LinkStatus>('loading');
  readonly errorCode = signal<ResolveErrorCode | null>(null);

  async ngOnInit(): Promise<void> {
    const token = this.route.snapshot.paramMap.get('token');
    const kind = this.route.snapshot.data['kind'] === 'manage' ? 'manage' : 'link';
    if (!token) {
      this.status.set('error');
      this.errorCode.set('NOT_FOUND');
      return;
    }

    const access = { kind, token } as const;
    // The participant's own page of steps (when the research has one): the booking page offers the way back to it.
    if (kind === 'link') {
      try { sessionStorage.removeItem('beyondai-portal-url'); } catch { /* ignore */ }
      fetch(`/api/link/${encodeURIComponent(token)}/portal`).then((r) => r.json()).then((b) => {
        if (typeof b?.url === 'string' && /^https?:\/\//i.test(b.url)) { try { sessionStorage.setItem('beyondai-portal-url', b.url); } catch { /* ignore */ } }
      }).catch(() => { /* the page works without it */ });
    }
    const result = await this.db.resolve(access);
    // Whether this research shows the BeyondAI logo / name (the answer carries it, and so do errors that know the research).
    const brandFlag = result.ok ? (result.alreadyBooked ? result.showBranding : result.state.showBranding) : result.showBranding;
    if (brandFlag !== undefined) this.branding.set(brandFlag !== false);
    if (result.ok && !result.alreadyBooked) {
      // The participant's language comes from the link (locked), not from a browser-side toggle.
      this.translate.use(result.state.lang);
      this.state.set({ access, state: result.state, justBooked: null });
      this.router.navigate(['/book']);
      return;
    }
    this.status.set('error');
    this.errorCode.set(result.ok ? 'SERVER_ERROR' : result.error);
  }
}
