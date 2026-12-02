import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as nodemailer from 'nodemailer';
import { google } from 'googleapis';
import { SocketGateway } from './socket.gateway';
import { NotificationEntity } from './entities/notification.entity';

export type CreateNotificationInput = {
  userId: string;
  type: string;
  title: string;
  body?: string;
  requestId?: string | null;
  link?: string | null;
};

@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  private transporter: nodemailer.Transporter | null = null;
  private gmail: ReturnType<typeof google.gmail> | null = null;
  private emailMode: string = 'disabled'; // 'smtp' | 'gmail-api' | 'disabled'

  constructor(
    @InjectRepository(NotificationEntity)
    private readonly notificationsRepo: Repository<NotificationEntity>,
    private readonly socketGateway: SocketGateway,
  ) {}

  async onModuleInit() {
    await this.initEmailTransport();
  }

  /** Initialise email — called on startup and auto-retried on failure */
  private async initEmailTransport() {
    const smtpHost = process.env.SMTP_HOST?.trim();
    const smtpUser = process.env.SMTP_USER?.trim();
    const smtpPass = process.env.SMTP_PASS?.trim();

    if (smtpHost && smtpUser && smtpPass) {
      // smtp4.gmail.com is Gmail's IPv4-only alias — avoids ENETUNREACH on Render (IPv6 blocked)
      const resolvedHost = smtpHost === 'smtp.gmail.com' ? 'smtp4.gmail.com' : smtpHost;
      try {
        const transport = nodemailer.createTransport({
          host: resolvedHost,
          port: Number(process.env.SMTP_PORT || 587),
          secure: process.env.SMTP_SECURE === 'true',
          auth: { user: smtpUser, pass: smtpPass },
          connectionTimeout: 15000,
          greetingTimeout: 15000,
          socketTimeout: 20000,
          pool: false,
          tls: { rejectUnauthorized: false },
        } as any);
        await transport.verify();
        this.transporter = transport;
        this.emailMode = 'smtp';
        this.logger.log(`[Email] SMTP ready → ${smtpHost} (${smtpUser})`);
        return;
      } catch (err: any) {
        this.logger.error(`[Email] SMTP failed: ${err.message} — trying Gmail API fallback`);
        this.transporter = null;
      }
    }

    // Gmail API fallback
    const clientId = process.env.GMAIL_CLIENT_ID?.trim();
    const clientSecret = process.env.GMAIL_CLIENT_SECRET?.trim();
    const refreshToken = process.env.GMAIL_REFRESH_TOKEN?.trim();
    const gmailUser = process.env.GMAIL_USER?.trim();

    if (clientId && clientSecret && refreshToken && gmailUser) {
      try {
        const auth = new google.auth.OAuth2(
          clientId,
          clientSecret,
          'https://developers.google.com/oauthplayground',
        );
        auth.setCredentials({ refresh_token: refreshToken });
        this.gmail = google.gmail({ version: 'v1', auth });
        this.emailMode = 'gmail-api';
        this.logger.log('[Email] Gmail API ready');
        return;
      } catch (err: any) {
        this.logger.error(`[Email] Gmail API init failed: ${err.message}`);
      }
    }

    this.emailMode = 'disabled';
    this.logger.error(
      '[Email] ⚠️  NO EMAIL TRANSPORT — set SMTP_HOST, SMTP_USER, SMTP_PASS in environment variables',
    );
  }

  private get fromAddress(): string {
    return (
      process.env.SMTP_FROM ||
      (process.env.SMTP_USER ? `LocalLink <${process.env.SMTP_USER}>` : null) ||
      (process.env.GMAIL_USER ? `LocalLink <${process.env.GMAIL_USER}>` : null) ||
      'LocalLink <noreply@locallink.app>'
    );
  }

  /**
   * Core send — auto-reinitialises transport on auth/connection errors.
   * Never throws — always resolves (errors are logged).
   */
  private async sendEmail(
    to: string,
    subject: string,
    content: { html?: string; text?: string },
  ): Promise<void> {
    // ── SMTP ─────────────────────────────────────────────────────────────
    const transport = this.transporter as nodemailer.Transporter | null;
    if (this.emailMode === 'smtp' && transport) {
      try {
        await transport.sendMail({
          from: this.fromAddress,
          to,
          subject,
          html: content.html,
          text: content.text,
        });
        this.logger.log(`[Email] ✓ Sent to ${to} — "${subject}"`);
        return;
      } catch (err: any) {
        this.logger.error(`[Email] SMTP send failed: ${err.message}`);

        // Auth error or connection reset — try reinitialising
        if (
          err.code === 'EAUTH' ||
          err.code === 'ECONNRESET' ||
          err.code === 'ECONNREFUSED' ||
          err.responseCode === 535 ||
          err.responseCode === 534
        ) {
          this.logger.warn('[Email] Reinitialising transport...');
          this.transporter = null;
          this.emailMode = 'disabled';
          await this.initEmailTransport();

          // Retry once after reinit
          const retryTransport = this.transporter as nodemailer.Transporter | null;
          if (this.emailMode === 'smtp' && retryTransport) {
            try {
              await retryTransport.sendMail({
                from: this.fromAddress,
                to,
                subject,
                html: content.html,
                text: content.text,
              });
              this.logger.log(`[Email] ✓ Sent after reinit to ${to}`);
              return;
            } catch (retryErr: any) {
              this.logger.error(`[Email] Retry failed: ${retryErr.message}`);
            }
          }
        }
      }
    }

    // ── Gmail API ─────────────────────────────────────────────────────────
    const gmailClient = this.gmail;
    if (this.emailMode === 'gmail-api' && gmailClient) {
      try {
        const gmailUser = process.env.GMAIL_USER?.trim() ?? '';
        const body = content.html ?? content.text ?? '';
        const contentType = content.html ? 'text/html' : 'text/plain';
        const encoded = Buffer.from(body, 'utf8').toString('base64');
        const message = [
          `From: LocalLink <${gmailUser}>`,
          `To: ${to}`,
          `Subject: ${subject}`,
          'MIME-Version: 1.0',
          `Content-Type: ${contentType}; charset=utf-8`,
          'Content-Transfer-Encoding: base64',
          '',
          encoded,
        ].join('\r\n');

        const result = await gmailClient.users.messages.send({
          userId: 'me',
          requestBody: { raw: Buffer.from(message, 'utf8').toString('base64url') },
        });
        this.logger.log(`[Email] ✓ Gmail API sent to ${to}. ID: ${result.data.id}`);
        return;
      } catch (err: any) {
        this.logger.error(`[Email] Gmail API send failed: ${err.message}`);
      }
    }

    this.logger.warn(
      `[Email] ⚠️  Could not send email to ${to} — "${subject}". ` +
      `Mode: ${this.emailMode}. Check SMTP_HOST/SMTP_USER/SMTP_PASS env vars.`,
    );
  }

  // ──────────────────────────────────────────────────────────────────────────
  // In-app notifications
  // ──────────────────────────────────────────────────────────────────────────

  async createNotification(input: CreateNotificationInput) {
    const notification = this.notificationsRepo.create({
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body || '',
      requestId: input.requestId ?? null,
      link: input.link ?? null,
      read: false,
    });
    await this.notificationsRepo.save(notification);

    const dto = {
      id: notification.id,
      type: notification.type,
      title: notification.title,
      body: notification.body,
      requestId: notification.requestId,
      link: notification.link,
      read: false,
      createdAt: notification.createdAt,
    };

    try {
      this.socketGateway.emitToUser(input.userId, 'notification', dto);
    } catch (e) {
      this.logger.warn('[Notify] socket emit failed', e);
    }

    return dto;
  }

  async listForUser(userId: string) {
    const rows = await this.notificationsRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    return rows.map((n) => ({
      id: n.id, type: n.type, title: n.title, body: n.body,
      requestId: n.requestId, link: n.link, read: n.read, createdAt: n.createdAt,
    }));
  }

  async unreadCount(userId: string) {
    const count = await this.notificationsRepo.count({ where: { userId, read: false } });
    return { count };
  }

  async markRead(userId: string, notificationId: string) {
    const result = await this.notificationsRepo.update(
      { id: notificationId, userId },
      { read: true },
    );
    if ((result.affected ?? 0) === 0) throw new NotFoundException('Notification not found');
    return { ok: true };
  }

  async markAllRead(userId: string) {
    await this.notificationsRepo.update({ userId }, { read: true });
    return { ok: true };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Emails — all use fire-and-forget via sendEmail (never throws to caller)
  // ──────────────────────────────────────────────────────────────────────────

  async sendVerificationEmail(email: string, name: string, token: string) {
    const url =
      `${process.env.CORS_ORIGIN || 'http://localhost:3000'}` +
      `/verify-email?token=${token}&email=${encodeURIComponent(email)}`;

    await this.sendEmail(email, 'Verify Your Email — LocalLink', {
      html: `<!DOCTYPE html><html><body style="margin:0;padding:30px;font-family:Arial,sans-serif;background:#f5f0e8;">
<div style="max-width:580px;margin:auto;background:#fff;padding:40px;border-radius:16px;box-shadow:0 4px 20px rgba(0,0,0,.08)">
  <h1 style="color:#0f766e;text-align:center;margin:0 0 24px">LocalLink</h1>
  <h2 style="margin:0 0 16px;color:#111">Verify your email</h2>
  <p style="color:#444;line-height:1.6">Hi <strong>${name}</strong>,</p>
  <p style="color:#444;line-height:1.6">Thanks for joining LocalLink! Click the button below to verify your email address.</p>
  <div style="text-align:center;margin:36px 0">
    <a href="${url}" style="display:inline-block;background:#0f766e;color:#fff;padding:16px 32px;text-decoration:none;border-radius:10px;font-size:16px;font-weight:600">Verify Email</a>
  </div>
  <p style="color:#666;font-size:14px">Or paste this link in your browser:<br><a href="${url}" style="color:#0f766e;word-break:break-all">${url}</a></p>
  <hr style="border:none;border-top:1px solid #eee;margin:28px 0">
  <p style="color:#999;font-size:12px">Link expires in 24 hours. If you didn't create an account, ignore this email.</p>
</div></body></html>`,
    });
  }

  async sendPasswordResetEmail(email: string, name: string, token: string) {
    const url =
      `${process.env.CORS_ORIGIN || 'http://localhost:3000'}` +
      `/reset-password?token=${token}`;

    await this.sendEmail(email, 'Reset Your Password — LocalLink', {
      html: `<!DOCTYPE html><html><body style="margin:0;padding:30px;font-family:Arial,sans-serif;background:#f5f0e8;">
<div style="max-width:580px;margin:auto;background:#fff;padding:40px;border-radius:16px;box-shadow:0 4px 20px rgba(0,0,0,.08)">
  <h1 style="color:#0f766e;text-align:center;margin:0 0 24px">LocalLink</h1>
  <h2 style="margin:0 0 16px;color:#111">Reset your password</h2>
  <p style="color:#444;line-height:1.6">Hi <strong>${name}</strong>,</p>
  <p style="color:#444;line-height:1.6">We received a request to reset your password. Click below to create a new one.</p>
  <div style="text-align:center;margin:36px 0">
    <a href="${url}" style="display:inline-block;background:#0f766e;color:#fff;padding:16px 32px;text-decoration:none;border-radius:10px;font-size:16px;font-weight:600">Reset Password</a>
  </div>
  <p style="color:#666;font-size:14px">Or paste this link:<br><a href="${url}" style="color:#0f766e;word-break:break-all">${url}</a></p>
  <hr style="border:none;border-top:1px solid #eee;margin:28px 0">
  <p style="color:#999;font-size:12px">Link expires in 1 hour. If you didn't request this, you can safely ignore this email.</p>
</div></body></html>`,
    });
  }

  async sendPasswordChangedEmail(email: string, name: string) {
    await this.sendEmail(email, 'Password Changed — LocalLink', {
      html: `<div style="font-family:Arial;padding:30px"><h2 style="color:#0f766e">Password Changed</h2><p>Hi <strong>${name}</strong>, your LocalLink password was changed successfully. If this wasn't you, contact us immediately.</p></div>`,
    });
  }

  async sendBookingStatusUpdate(email: string, requestDisplayId: string, status: string) {
    await this.sendEmail(email, `Booking ${requestDisplayId} Update — LocalLink`, {
      text: `Your booking ${requestDisplayId} status is now: ${status}.\n\nLog in to LocalLink for details.`,
    });
  }

  async sendNewServiceRequestToProvider(
    email: string, providerName: string,
    requestDisplayId: string, service: string, customerName: string,
  ) {
    await this.sendEmail(email, `New Request ${requestDisplayId} — LocalLink`, {
      html: `<div style="font-family:Arial;padding:30px">
<h2 style="color:#0f766e">New Service Request</h2>
<p>Hi <strong>${providerName}</strong>,</p>
<p>You have a new service request:</p>
<table style="border-collapse:collapse;width:100%">
  <tr><td style="padding:8px;color:#666">Request ID</td><td style="padding:8px;font-weight:600">${requestDisplayId}</td></tr>
  <tr><td style="padding:8px;color:#666">Service</td><td style="padding:8px;font-weight:600">${service}</td></tr>
  <tr><td style="padding:8px;color:#666">Customer</td><td style="padding:8px;font-weight:600">${customerName}</td></tr>
</table>
<div style="text-align:center;margin:30px 0">
  <a href="${process.env.CORS_ORIGIN || 'http://localhost:3000'}/provider-requests" style="background:#0f766e;color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;display:inline-block">View Request</a>
</div></div>`,
    });
  }

  async sendProviderResponseToUser(
    email: string, userName: string,
    requestDisplayId: string, status: string, providerName: string,
  ) {
    const color = status === 'Accepted' ? '#0f766e' : '#dc2626';
    await this.sendEmail(email, `Request ${requestDisplayId} ${status} — LocalLink`, {
      html: `<div style="font-family:Arial;padding:30px">
<h2 style="color:${color}">Request ${status}</h2>
<p>Hi <strong>${userName}</strong>, your request <strong>${requestDisplayId}</strong> has been <strong>${status}</strong> by <strong>${providerName}</strong>.</p>
<div style="text-align:center;margin:24px 0">
  <a href="${process.env.CORS_ORIGIN || 'http://localhost:3000'}/requests" style="background:#0f766e;color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;display:inline-block">View Details</a>
</div></div>`,
    });
  }

  async sendServiceCompletedToUser(
    email: string, userName: string,
    requestDisplayId: string, providerName: string,
  ) {
    await this.sendEmail(email, `Service Completed: ${requestDisplayId} — LocalLink`, {
      html: `<div style="font-family:Arial;padding:30px">
<h2 style="color:#0f766e">Service Completed!</h2>
<p>Hi <strong>${userName}</strong>, your request <strong>${requestDisplayId}</strong> has been completed by <strong>${providerName}</strong>.</p>
<p>Please log in to leave a review and make payment.</p>
<div style="text-align:center;margin:24px 0">
  <a href="${process.env.CORS_ORIGIN || 'http://localhost:3000'}/requests" style="background:#0f766e;color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;display:inline-block">View Request</a>
</div></div>`,
    });
  }

  async sendNewMessageNotification(
    email: string, userName: string,
    requestDisplayId: string, senderName: string,
  ) {
    await this.sendEmail(email, `New Message from ${senderName} — LocalLink`, {
      html: `<div style="font-family:Arial;padding:30px">
<h2 style="color:#0f766e">New Message</h2>
<p>Hi <strong>${userName}</strong>, you have a new message from <strong>${senderName}</strong> about request <strong>${requestDisplayId}</strong>.</p>
<div style="text-align:center;margin:24px 0">
  <a href="${process.env.CORS_ORIGIN || 'http://localhost:3000'}/requests" style="background:#0f766e;color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;display:inline-block">Reply Now</a>
</div></div>`,
    });
  }
}
