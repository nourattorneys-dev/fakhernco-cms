"use strict";
/**
 * Contact form handler: validate, store, notify, auto-reply.
 *
 * Ordering is deliberate. The enquiry is persisted BEFORE any email is
 * attempted, and email failures are logged rather than thrown. A law firm
 * losing a lead because an SMTP relay hiccuped is far worse than an enquirer
 * not receiving a confirmation.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const MAX = { name: 120, email: 200, phone: 40, subject: 200, service: 120, message: 8000 };
/**
 * Send one email, over HTTPS where possible.
 *
 * WHY NOT JUST SMTP
 * The production host blocks every outbound SMTP port — 25, 465, 587, 2465 and
 * 2587 all refuse the connection, which was verified from the server itself:
 *
 *   connect ECONNREFUSED 54.157.71.137:465
 *
 * That is normal for shared hosting, which blocks SMTP so a compromised
 * account cannot send spam. No SMTP configuration can work there, however
 * correct — and it presents as silence, because the send is attempted after
 * the enquiry is safely stored and the failure is only logged.
 *
 * Resend also accepts mail over its HTTPS API on port 443, the same port the
 * site is already served on. So when an API key is present that is the route
 * taken, and SMTP remains the fallback for environments where it works.
 *
 * No new dependency: Node 18+ has fetch built in.
 */
async function deliver(msg) {
    const from = process.env.SMTP_FROM_EMAIL || 'noreply@fakhernco.com';
    const fromHeader = /</.test(from) ? from : `Fakher & Co <${from}>`;
    // SMTP_PASS holds the Resend API key in this deployment, so either name works.
    const raw = process.env.RESEND_API_KEY || process.env.SMTP_PASS || '';
    const apiKey = raw.startsWith('re_') ? raw : '';
    if (apiKey) {
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: fromHeader,
                to: [msg.to],
                subject: msg.subject,
                html: msg.html,
                ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
            }),
        });
        if (!res.ok) {
            throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
        }
        return;
    }
    await strapi.plugin('email').service('email').send({ ...msg, from });
}
/**
 * Per-IP rate limit, in-process.
 *
 * Deliberately simple. This is a brochure site behind Cloudflare, so this is a
 * second line of defence against a trivial script, not a serious WAF. It resets
 * on restart, which is acceptable.
 */
const RATE_LIMIT = { windowMs: 10 * 60 * 1000, max: 5 };
const hits = new Map();
function rateLimited(ip) {
    var _a;
    const now = Date.now();
    const recent = ((_a = hits.get(ip)) !== null && _a !== void 0 ? _a : []).filter((t) => now - t < RATE_LIMIT.windowMs);
    recent.push(now);
    hits.set(ip, recent);
    // Keep the map from growing without bound on a long-lived process.
    if (hits.size > 5000) {
        for (const [key, times] of hits) {
            if (!times.some((t) => now - t < RATE_LIMIT.windowMs))
                hits.delete(key);
        }
    }
    return recent.length > RATE_LIMIT.max;
}
const clean = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const looksLikeEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
/**
 * A number someone could dial: 7 to 20 digits, with only the usual spacing
 * and punctuation around them (+, spaces, dots, dashes, brackets). Local
 * forms such as "050 205 7209" pass as well as "+971 50 205 7209".
 * The form runs the same check first (fakhernco-web ContactForm.tsx).
 */
/**
 * Arabic-Indic (٠–٩) and Persian (۰–۹) digits to 0–9. An Arabic keyboard can
 * type those into the phone field; converted, the number passes the check
 * and is stored in a form the team can dial. The low 4 bits of each code
 * point are the digit's value.
 */
const westernDigits = (v) => v.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) & 0xf));
const looksLikePhone = (v) => {
    const digits = v.replace(/\D/g, '').length;
    return /^[+\d\s().\-\/]+$/.test(v) && digits >= 7 && digits <= 20;
};
const escapeHtml = (v) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Auto-reply copy. Arabic is RTL and gets its own direction on the wrapper. */
const REPLY = {
    en: {
        subject: 'We have received your enquiry — Fakher & Co',
        body: (name) => `
      <div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1a1a1a">
        <p>Dear ${escapeHtml(name)},</p>
        <p>Thank you for contacting Fakher &amp; Co. We have received your enquiry and a member
           of our team will respond within one business day.</p>
        <p>If your matter is urgent, you can reach us directly on
           <a href="tel:+971502057209">+971 50 205 7209</a>.</p>
        <p>Kind regards,<br><strong>Fakher &amp; Co</strong><br>
           Trusted Litigation Specialists<br>Abu Dhabi · Egypt · India</p>
        <p style="font-size:12px;color:#767676;margin-top:24px">
          This is an automated acknowledgement. It does not create a lawyer–client
          relationship, and it is not legal advice.
        </p>
      </div>`,
    },
    ar: {
        subject: 'تم استلام طلبك — فاخر ومشاركوه',
        body: (name) => `
      <div dir="rtl" style="font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.8;color:#1a1a1a;text-align:right">
        <p>عزيزي/عزيزتي ${escapeHtml(name)},</p>
        <p>شكراً لتواصلك مع فاخر ومشاركوه. لقد استلمنا طلبك وسيقوم أحد أعضاء
           فريقنا بالرد عليك خلال يوم عمل واحد.</p>
        <p>إذا كان الأمر عاجلاً، يمكنك الاتصال بنا مباشرة على الرقم
           <a href="tel:+971502057209">‎+971 50 205 7209</a>.</p>
        <p>مع خالص التقدير،<br><strong>فاخر ومشاركوه</strong><br>
           متخصصون في التقاضي<br>أبوظبي · مصر · الهند</p>
        <p style="font-size:12px;color:#767676;margin-top:24px">
          هذا إشعار آلي بالاستلام. لا ينشئ علاقة بين المحامي والموكل، ولا يُعد استشارة قانونية.
        </p>
      </div>`,
    },
    /*
      German. LTR, so no dir attribute — unlike the Arabic block above.
  
      "Guten Tag" rather than "Sehr geehrte/r": the form does not collect a
      salutation, and German's gendered forms cannot be guessed from a name.
      "Mandatsverhältnis" is the term of art for the lawyer-client relationship,
      and is what makes the disclaimer mean the same thing it means in English.
  
      Reviewed by a German speaker. This is the firm's voice, not plumbing, so
      any edit here wants the same read before it ships.
    */
    de: {
        subject: 'Wir haben Ihre Anfrage erhalten — Fakher & Co',
        body: (name) => `
      <div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1a1a1a">
        <p>Guten Tag ${escapeHtml(name)},</p>
        <p>vielen Dank für Ihre Nachricht an Fakher &amp; Co. Wir haben Ihre Anfrage
           erhalten und ein Mitglied unseres Teams wird sich innerhalb eines
           Werktages bei Ihnen melden.</p>
        <p>In dringenden Angelegenheiten erreichen Sie uns direkt unter
           <a href="tel:+971502057209">+971 50 205 7209</a>.</p>
        <p>Mit freundlichen Grüßen,<br><strong>Fakher &amp; Co</strong><br>
           Spezialisten für Prozessführung<br>Abu Dhabi · Ägypten · Indien</p>
        <p style="font-size:12px;color:#767676;margin-top:24px">
          Dies ist eine automatische Empfangsbestätigung. Sie begründet kein
          Mandatsverhältnis und stellt keine Rechtsberatung dar.
        </p>
      </div>`,
    },
};
exports.default = {
    async create(ctx) {
        var _a, _b, _c;
        const body = (_a = ctx.request.body) !== null && _a !== void 0 ? _a : {};
        const ip = (_b = ctx.request.ip) !== null && _b !== void 0 ? _b : 'unknown';
        // 1. Honeypot. A field no human sees; only bots fill it in. Answer 200 so
        //    the bot believes it succeeded and does not retry with a new shape.
        if (clean(body.website, 200)) {
            strapi.log.info(`[contact] honeypot triggered from ${ip}`);
            return ctx.send({ ok: true });
        }
        // 2. Rate limit.
        if (rateLimited(ip)) {
            return ctx.tooManyRequests('Too many submissions. Please try again shortly.');
        }
        // 3. Validate.
        const data = {
            name: clean(body.name, MAX.name),
            email: clean(body.email, MAX.email),
            phone: westernDigits(clean(body.phone, MAX.phone)),
            subject: clean(body.subject, MAX.subject),
            service: clean(body.service, MAX.service),
            message: clean(body.message, MAX.message),
            sourcePage: clean(body.sourcePage, 300),
            /*
              Whitelist, not a ternary. The old form collapsed every locale that was
              not 'ar' to 'en', so a German enquirer was recorded as English and
              received the English acknowledgement.
            */
            submittedLocale: ['ar', 'de'].includes(clean(body.locale, 5))
                ? clean(body.locale, 5)
                : 'en',
            /*
            Accept the boolean and the string form. The form used to send FormData's
            literal "true", and `=== true` recorded consent: false for every enquiry
            ever submitted. The front end now sends a real boolean, but this stays
            tolerant so a form change can never silently zero the consent record
            again — that column is the firm's evidence that storing the enquiry was
            agreed to.
            */
            consent: body.consent === true || body.consent === 'true',
            handled: false,
        };
        /*
          Phone is required and email is optional (since 2026-12-02, at the firm's
          request): the team calls enquirers back, and many write from a phone
          without wanting to type an address. An email, when given, must still
          look like one, because the acknowledgement is sent to it.
        */
        const missing = ['name', 'phone', 'message'].filter((k) => !data[k]);
        if (missing.length) {
            return ctx.badRequest(`Missing required field(s): ${missing.join(', ')}`);
        }
        if (!looksLikePhone(data.phone)) {
            return ctx.badRequest('Please provide a valid phone number.');
        }
        if (data.email && !looksLikeEmail(data.email)) {
            return ctx.badRequest('Please provide a valid email address.');
        }
        // 4. Persist first. Everything after this is best-effort.
        //    No email is stored as null, not "": Strapi validates an email field's
        //    format, and an empty string is not an address.
        const entry = await strapi.documents('api::contact-submission.contact-submission').create({
            data: { ...data, email: data.email || null },
        });
        // 5. Notify the firm.
        const notify = process.env.CONTACT_NOTIFY_EMAIL;
        if (notify) {
            try {
                await deliver({
                    to: notify,
                    // No email given: nothing to reply to, the team calls back instead.
                    replyTo: data.email || undefined,
                    subject: `[fakhernco.com] ${data.subject || 'New enquiry'} — ${data.name}`,
                    html: `
            <div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6">
              <h2 style="margin:0 0 12px">New enquiry</h2>
              <p><strong>Name:</strong> ${escapeHtml(data.name)}<br>
                 <strong>Phone:</strong> <a href="tel:${escapeHtml(data.phone.replace(/[^\d+]/g, ''))}">${escapeHtml(data.phone)}</a><br>
                 <strong>Email:</strong> ${escapeHtml(data.email) || '—'}<br>
                 <strong>Service:</strong> ${escapeHtml(data.service) || '—'}<br>
                 <strong>Page:</strong> ${escapeHtml(data.sourcePage) || '—'}<br>
                 <strong>Language:</strong> ${data.submittedLocale}</p>
              <hr style="border:none;border-top:1px solid #e0e0e0">
              <p style="white-space:pre-wrap">${escapeHtml(data.message)}</p>
            </div>`,
                });
            }
            catch (err) {
                strapi.log.error(`[contact] notification failed for #${entry.documentId}: ${err.message}`);
            }
        }
        else {
            strapi.log.warn('[contact] CONTACT_NOTIFY_EMAIL is not set — nobody was notified');
        }
        // 6. Auto-reply to the enquirer, in the language they wrote in.
        /*
          Gated on "can we send at all", not on SMTP_HOST specifically. With the
          HTTPS route an API key is sufficient and no SMTP settings need exist —
          keying this on SMTP_HOST would silently skip every acknowledgement.
        */
        const canSend = (process.env.RESEND_API_KEY || process.env.SMTP_PASS || '').startsWith('re_') ||
            Boolean(process.env.SMTP_HOST);
        // Only when the enquirer gave an email: it is optional on the form.
        if (canSend && data.email) {
            // Fall back rather than fail: an acknowledgement in the wrong language is
            // a poor outcome, but a locale added here without matching copy would
            // otherwise take the whole acknowledgement down.
            const copy = (_c = REPLY[data.submittedLocale]) !== null && _c !== void 0 ? _c : REPLY.en;
            try {
                await deliver({
                    to: data.email,
                    /*
                      Replies must reach a human.
          
                      Without this the acknowledgement inherits defaultReplyTo, which is
                      SMTP_FROM_EMAIL — noreply@fakhernco.com. A prospective client who
                      hits Reply on it, which is the natural thing to do when you have
                      just been told someone will be in touch, would send their answer to
                      an address nobody reads and that may not accept mail at all. For a
                      law firm that is a lost instruction, not a lost email.
                    */
                    replyTo: notify || undefined,
                    subject: copy.subject,
                    html: copy.body(data.name),
                });
            }
            catch (err) {
                strapi.log.error(`[contact] auto-reply failed for #${entry.documentId}: ${err.message}`);
            }
        }
        return ctx.send({ ok: true });
    },
};
