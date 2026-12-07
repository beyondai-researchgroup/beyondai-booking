// The e-mail a participant gets after booking (or changing) a time slot: when, how long, where (or the online link) and a link
// to manage the booking (cancel / change) while that is still allowed. Same visual template as the protocol step e-mails of
// admin-dashboard-andrejkatin (protocolStepEmail.mjs): table layout, green header with the sender name, optional footer.
//
// Like every participant mail it never names an instrument. The only research-specific text is the sender name (escaped).

const COPY = {
  sr: {
    subjectBooked: 'Potvrda rezervacije termina',
    subjectChanged: 'Vaš termin je promenjen',
    preheaderBooked: 'Vaš termin je uspešno rezervisan.',
    preheaderChanged: 'Vaš termin je uspešno promenjen.',
    headingBooked: 'Termin je rezervisan',
    headingChanged: 'Termin je promenjen',
    introBooked: 'Hvala Vam! Vaš termin je uspešno rezervisan.',
    introChanged: 'Vaš termin je uspešno promenjen. Ovo je Vaš novi termin.',
    when: 'Datum i vreme',
    duration: 'Trajanje',
    minutes: 'min',
    where: 'Mesto',
    online: 'Na mreži',
    joinLink: 'Link za pristup',
    manage: 'Upravljanje rezervacijom',
    manageCan: 'Ako Vam termin više ne odgovara, možete ga otkazati ili promeniti do {until}.',
    manageCannot: 'Otkazivanje ili promena termina preko linka više nije moguća. Ako Vam je potrebna izmena, obratite se istraživaču.',
    manageButton: 'Otkaži ili promeni termin',
    viewButton: 'Pogledaj rezervaciju',
    calendar: 'Dodaj u Google kalendar',
    footer: 'Pitanja? Pišite na',
  },
  en: {
    subjectBooked: 'Your time slot is booked',
    subjectChanged: 'Your time slot was changed',
    preheaderBooked: 'Your time slot has been booked.',
    preheaderChanged: 'Your time slot has been changed.',
    headingBooked: 'Time slot booked',
    headingChanged: 'Time slot changed',
    introBooked: 'Thank you! Your time slot has been booked.',
    introChanged: 'Your time slot has been changed. This is your new time slot.',
    when: 'Date and time',
    duration: 'Duration',
    minutes: 'min',
    where: 'Place',
    online: 'Online',
    joinLink: 'Access link',
    manage: 'Managing your booking',
    manageCan: 'If the time no longer suits you, you can cancel or change it until {until}.',
    manageCannot: 'Cancelling or changing the slot through the link is no longer possible. If you need a change, please contact the researcher.',
    manageButton: 'Cancel or change the slot',
    viewButton: 'View the booking',
    calendar: 'Add to Google Calendar',
    footer: 'Questions? Write to',
  },
};

const DEFAULT_SENDER_NAME = 'BeyondAI Research Group';

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 'YYYY-MM-DD' + 'HH:MM' as people read it: weekday, day, month, year and the time (the slot is Belgrade local time, so no zone conversion). */
export function formatSlotMoment(date, time, lang) {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'sr-Latn-RS', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(y, m - 1, d)));
  return `${day}, ${time}`;
}

/** A moment (a real instant) as people read it in Belgrade. */
function formatInstant(instant, lang) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'sr-Latn-RS', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Belgrade' }).format(instant);
}

const pad = (n) => String(n).padStart(2, '0');

/** "Add to Google Calendar": a prefilled event template (local Belgrade time, so the zone is named explicitly). */
export function googleCalendarUrl({ title, date, time, durationMinutes, location, details }) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const startMin = hh * 60 + mm;
  const endTotal = startMin + durationMinutes;
  const endDay = new Date(Date.UTC(y, m - 1, d + Math.floor(endTotal / 1440)));
  const endMin = endTotal % 1440;
  const stamp = (dt, min) => `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}T${pad(Math.floor(min / 60))}${pad(min % 60)}00`;
  const start = stamp(new Date(Date.UTC(y, m - 1, d)), startMin);
  const end = stamp(endDay, endMin);
  const params = new URLSearchParams({ action: 'TEMPLATE', text: title, dates: `${start}/${end}`, ctz: 'Europe/Belgrade' });
  if (location) params.set('location', location);
  if (details) params.set('details', details);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

/**
 * @param {'sr'|'en'} lang
 * @param {{ changed?: boolean, senderName?: string|null, hideContact?: boolean,
 *           slot: { date: string, time: string, durationMinutes: number, kind: 'ONLINE'|'IN_PERSON', meetingUrl?: string|null, location?: string|null },
 *           manageUrl: string, canManage: boolean, manageUntil?: Date|null }} args
 * @returns {{ subject: string, html: string }}
 */
export function buildBookingConfirmationEmail(lang, { changed = false, senderName, hideContact = false, slot, manageUrl, canManage, manageUntil = null, thanks = null }) {
  const t = COPY[lang] ?? COPY.sr;
  const brand = escapeHtml(senderName?.trim() || DEFAULT_SENDER_NAME);
  const subject = changed ? t.subjectChanged : t.subjectBooked;
  const when = formatSlotMoment(slot.date, slot.time, lang);

  const where = slot.kind === 'ONLINE'
    ? `${escapeHtml(t.online)}${slot.meetingUrl ? ` — <a href="${escapeHtml(slot.meetingUrl)}" style="color:#16a34a;">${escapeHtml(t.joinLink)}</a>` : ''}`
    : escapeHtml(slot.location ?? '');
  const row = (label, value) => `
                <tr>
                  <td style="padding:6px 16px 6px 0;font-size:13px;color:#6b7280;vertical-align:top;white-space:nowrap;">${escapeHtml(label)}</td>
                  <td style="padding:6px 0;font-size:15px;color:#1a2e1a;font-weight:600;">${value}</td>
                </tr>`;
  const calendarUrl = googleCalendarUrl({
    title: senderName?.trim() || DEFAULT_SENDER_NAME, date: slot.date, time: slot.time, durationMinutes: slot.durationMinutes,
    location: slot.kind === 'ONLINE' ? (slot.meetingUrl ?? '') : (slot.location ?? ''),
  });
  const manageNote = canManage && manageUntil ? t.manageCan.replace('{until}', formatInstant(manageUntil, lang)) : t.manageCannot;

  const html = `
<!doctype html>
<html lang="${lang}">
<body style="margin:0;padding:0;background:#f2f7f4;font-family:'Segoe UI',Arial,sans-serif;">
  <span style="display:none;font-size:1px;color:#f2f7f4;">${changed ? t.preheaderChanged : t.preheaderBooked}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f7f4;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="100%" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #c0dbc9;">
        <tr>
          <td style="background:#1a3a28;padding:24px 32px;">
            <span style="color:#ffffff;font-size:18px;font-weight:700;letter-spacing:0.02em;">${brand}</span>
          </td>
        </tr>
        <tr>
          <td style="padding:32px;">
            <h1 style="margin:0 0 16px;font-size:22px;color:#1a2e1a;">${changed ? t.headingChanged : t.headingBooked}</h1>
            <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#374151;">${changed ? t.introChanged : t.introBooked}</p>
            ${thanks ? `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#1a2e1a;font-weight:600;white-space:pre-line;">${escapeHtml(thanks)}</p>` : ''}
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;padding:16px;background:#eaf2ec;border-radius:8px;">
              <tr><td style="padding:12px 16px;">
                <table role="presentation" cellpadding="0" cellspacing="0">${row(t.when, escapeHtml(when))}${row(t.duration, `${slot.durationMinutes} ${escapeHtml(t.minutes)}`)}${where ? row(t.where, where) : ''}
                </table>
              </td></tr>
            </table>
            <p style="margin:0 0 16px;font-size:13px;"><a href="${escapeHtml(calendarUrl)}" style="color:#16a34a;">${escapeHtml(t.calendar)}</a></p>
            <p style="margin:0 0 8px;font-size:14px;font-weight:700;color:#1a2e1a;">${escapeHtml(t.manage)}</p>
            <p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#6b7280;">${escapeHtml(manageNote)}</p>
            <a href="${escapeHtml(manageUrl)}" style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 24px;border-radius:8px;">${escapeHtml(canManage ? t.manageButton : t.viewButton)}</a>
          </td>
        </tr>
${hideContact ? '' : `<tr>
          <td style="padding:20px 32px;background:#f9fafb;border-top:1px solid #e5e7eb;">
            <p style="margin:0;font-size:12px;color:#6b7280;">${t.footer} <a href="mailto:beyondai.researchgroup@gmail.com" style="color:#16a34a;">beyondai.researchgroup@gmail.com</a></p>
          </td>
        </tr>`}
      </table>
    </td></tr>
  </table>
</body>
</html>`.trim();

  return { subject, html };
}
