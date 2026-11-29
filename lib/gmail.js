// Gmail over IMAP (read) and SMTP (send).
//
// Needs a Google *app password*, not the account password:
//   Google Account -> Security -> 2-Step Verification -> App passwords -> Mail
// Env: EMAIL_ADDRESS, EMAIL_APP_PASSWORD
import process from 'node:process';

const ADDRESS = process.env.EMAIL_ADDRESS;
const APP_PASSWORD = process.env.EMAIL_APP_PASSWORD;

export function configured() {
  return Boolean(ADDRESS && APP_PASSWORD);
}

function stripHtml(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function listMessages({ search = 'ALL', limit = 10 } = {}) {
  const { ImapFlow } = await import('imapflow');
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: ADDRESS, pass: APP_PASSWORD },
    logger: false,
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search(search);
      const wanted = uids.slice(-limit).reverse();
      if (!wanted.length) return [];
      const fetched = await client.fetch(wanted, { uid: true, source: true, envelope: true, flags: true }, { uid: true });
      return fetched.map((m) => {
        const raw = m.source ? m.source.toString() : '';
        const bodyMatch = raw.match(/\r?\n\r?\n([\s\S]*)$/);
        const body = bodyMatch ? stripHtml(bodyMatch[1]) : '';
        return {
          id: String(m.uid),
          subject: m.envelope?.subject ?? '(no subject)',
          from: m.envelope?.from?.map((a) => a.name ?? a.mailbox).join(', ') ?? '',
          date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null,
          snippet: body.slice(0, 300),
          unread: (m.flags ?? []).includes('\\Seen') ? false : true,
        };
      });
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
}

export async function readMessage(id) {
  const { ImapFlow } = await import('imapflow');
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: ADDRESS, pass: APP_PASSWORD },
    logger: false,
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const fetched = await client.fetch(String(id), { uid: true, source: true, envelope: true }, { uid: true });
      const m = fetched[0];
      if (!m) return null;
      const raw = m.source ? m.source.toString() : '';
      const bodyMatch = raw.match(/\r?\n\r?\n([\s\S]*)$/);
      return {
        id: String(m.uid),
        subject: m.envelope?.subject ?? '(no subject)',
        from: m.envelope?.from?.map((a) => a.name ?? a.mailbox).join(', ') ?? '',
        date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null,
        body: bodyMatch ? stripHtml(bodyMatch[1]).slice(0, 4000) : '',
      };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
}

export async function sendMail({ to, subject, text }) {
  const nodemailer = (await import('nodemailer')).default;
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: ADDRESS, pass: APP_PASSWORD },
  });
  const info = await transporter.sendMail({ from: ADDRESS, to, subject, text });
  return { sent: true, to, subject, messageId: info.messageId ?? null };
}
