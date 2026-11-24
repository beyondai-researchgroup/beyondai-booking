import { Component } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';

/**
 * Landing page for the bare root URL: participants only ever reach this app through the
 * emailed step link (`/link/:token`), so there is no login form.
 */
@Component({
  selector: 'app-access-info',
  standalone: true,
  imports: [TranslateModule],
  template: `
    <div class="page-centered">
      <div class="card access-info-card">
        <h1 class="access-info-title">{{ 'ACCESS_INFO.TITLE' | translate }}</h1>
        <p class="access-info-text">{{ 'ACCESS_INFO.TEXT' | translate }}</p>
      </div>
    </div>
  `,
  styles: [`
    .access-info-card {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    .access-info-title {
      font-size: 22px;
      font-weight: 700;
    }
    .access-info-text {
      color: var(--color-muted);
      margin: 0;
      line-height: 1.6;
    }
  `],
})
export class AccessInfoComponent {}
