import { Routes } from '@angular/router';
import { sessionGuard } from './guards/session.guard';

export const routes: Routes = [
  // Participants arrive exclusively through a link (personal, shared, or the "manage my booking" link of the confirmation e-mail):
  // the bare root explains that instead of showing a login form.
  {
    path: '',
    loadComponent: () => import('./access-info/access-info.component').then(m => m.AccessInfoComponent),
  },
  {
    path: 'link/:token',
    data: { kind: 'link' },
    loadComponent: () => import('./link-access/link-access.component').then(m => m.LinkAccessComponent),
  },
  {
    path: 'm/:token',
    data: { kind: 'manage' },
    loadComponent: () => import('./link-access/link-access.component').then(m => m.LinkAccessComponent),
  },
  {
    path: 's/:token',
    loadComponent: () => import('./shared-entry/shared-entry.component').then(m => m.SharedEntryComponent),
  },
  {
    path: 'book',
    loadComponent: () => import('./book/book.component').then(m => m.BookComponent),
    canActivate: [sessionGuard],
  },
  { path: '**', redirectTo: '' },
];
