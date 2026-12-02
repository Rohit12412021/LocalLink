import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as nodemailer from 'nodemailer';
import { Resend } from 'resend';
import { BrevoClient } from '@getbrevo/brevo';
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
  private resend: Resend | null = null;
  private brevo: BrevoClient | null = null;
  private transporter: nodemailer.Transporter | null = null;
  private emailMode: string = 'disabled';

  constructor(
    @InjectRepository(NotificationEntity)
    private readonly notificationsRepo: Repository<NotificationEntity>,
    private readonly socketGateway: SocketGateway,
  ) {}

  async onModuleInit() {
    // ── Priority 1: Brevo API (HTTP, no IP restriction, 300/day free) ─────
    const brevoKey = process.env.BREVO_API_KEY?.trim();
    if (brevoKey) {
      try {
        const apiInstance = new BrevoClient({ apiKey: brevoKey });
        this.brevo = apiInstance;
        this.emailMode = 'brevo';
        this.logger.log('[Email] Brevo API ready ✓');
        return;
      } catch (err: any) {
        this.logger.error(`[Email] Brevo init failed: ${err.message}`);
      }
    }

    // ── Priority 2: Resend API ────────────────────────────────────────────
    const resendKey = process.env.RESEND_API_KEY?.trim();
    if (resendKey) {
      this.resend = new Resend(resendKey);
      this.emailMode = 'resend';
      this.logger.log('[Email] Resend API ready ✓');
      return;
    }

    // ── Priority 3: SMTP ──────────────────────────────────────────────────
    const smtpHost = process.env.SMTP_HOST?.trim();
    const smtpUser = process.env.SMTP_USER?.trim();
    const smtpPass = process.env.SMTP_PASS?.trim();
    if (smtpHost && smtpUser && smtpPass) {
      try {
        const t = nodemailer.createTransport({
          host: smtpHost,
          port: Number(process.env.SMTP_PORT || 587),
          secure: process.env.SMTP_SECURE === 'true',
          auth: { user: smtpUser, pass: smtpPass },
          connectionTimeout: 15000,
          greetingTimeout: 15000,
          socketTimeout: 20000,
          pool: false,
          tls: { rejectUnauthorized: false },
        } as any);
        await t.verify();
        this.transporter = t;
        this.emailMode = 'smtp';
        this.logger.log(`[Email] SMTP ready → ${smtpHost}`);
        return;
      } catch (err: any) {
        this.logger.error(`[Email] SMTP failed: ${err.message}`);
      }
    }

    this.emailMode = 'disabled';
    this.logger.error('[Email] ⚠️  No email transport. Set BREVO_API_KEY or RESEND_API_KEY in Render.');
  }

  private get fromAddress(): string {
    if (this.emailMode === 'brevo') {
      return process.env.EMAIL_FROM || process.env.SMTP_FROM || 'rakffffsh9467543090@gmail.com';
    }
    if (this.emailMode === 'resend') {
      return process.env.EMAIL_FROM || 'LocalLink <onboarding@resend.dev>';
    }
    return process.env.SMTP_FROM || `LocalLink <${process.env.SMTP_USER || 'noreply@locallink.app'}>`;
  }

  private get frontendUrl(): string {
    return process.env.CORS_ORIGIN || 'http://localhost:3000';
  }

  private async sendEmail(to: string, subject: string, html: string): Promise<void> {
    // ── Brevo API (HTTP, no IP restrictions, 300/day free, sends to anyone) ─
    if (this.emailMode === 'brevo' && this.brevo) {
      try {
        const senderEmail = process.env.EMAIL_FROM?.match(/<(.+)>/)?.[1]
          || process.env.EMAIL_FROM
          || 'rakffffsh9467543090@gmail.com';
        await this.brevo.transactionalEmails.sendTransacEmail({
          to: [{ email: to }],
          sender: { email: senderEmail, name: 'LocalLink' },
          subject,
          htmlContent: html,
        });
        this.logger.log(`[Email] ✓ Brevo sent to ${to}`);
        return;
      } catch (err: any) {
        this.logger.error(`[Email] Brevo failed: ${err.message}`);
      }
    }

    // ── Resend API ────────────────────────────────────────────────────────
    if (this.emailMode === 'resend' && this.resend) {
      try {
        const { error } = await this.resend.emails.send({
          from: this.fromAddress, to, subject, html,
        });
        if (error) this.logger.error(`[Email] Resend error: ${JSON.stringify(error)}`);
        else this.logger.log(`[Email] ✓ Resend sent to ${to}`);
        return;
      } catch (err: any) {
        this.logger.error(`[Email] Resend failed: ${err.message}`);
      }
    }

    // ── SMTP fallback ─────────────────────────────────────────────────────
    const t = this.transporter as nodemailer.Transporter | null;
    if (this.emailMode === 'smtp' && t) {
      try {
        await t.sendMail({ from: this.fromAddress, to, subject, html });
        this.logger.log(`[Email] ✓ SMTP sent to ${to}`);
        return;
      } catch (err: any) {
        this.logger.error(`[Email] SMTP failed: ${err.message}`);
      }
    }

    this.logger.warn(`[Email] ⚠️  Email not sent to ${to} — mode: ${this.emailMode}`);
  }

  // ── In-app notifications ──────────────────────────────────────────────────

  async createNotification(input: CreateNotificationInput) {
    const notification = this.notificationsRepo.create({
      userId: input.userId, type: input.type, title: input.title,
      body: input.body || '', requestId: input.requestId ?? null,
      link: input.link ?? null, read: false,
    });
    await this.notificationsRepo.save(notification);

    const dto = {
      id: notification.id, type: notification.type, title: notification.title,
      body: notification.body, requestId: notification.requestId,
      link: notification.link, read: false, createdAt: notification.createdAt,
    };

    try { this.socketGateway.emitToUser(input.userId, 'notification', dto); }
    catch (e) { this.logger.warn('[Notify] socket emit failed', e); }

    return dto;
  }

  async listForUser(userId: string) {
    const rows = await this.notificationsRepo.find({
      where: { userId }, order: { createdAt: 'DESC' }, take: 100,
    });
    return rows.map(n => ({
      id: n.id, type: n.type, title: n.title, body: n.body,
      requestId: n.requestId, link: n.link, read: n.read, createdAt: n.createdAt,
    }));
  }

  async unreadCount(userId: string) {
    const count = await this.notificationsRepo.count({ where: { userId, read: false } });
    return { count };
  }

  async markRead(userId: string, notificationId: string) {
    const result = await this.notificationsRepo.update({ id: notificationId, userId }, { read: true });
    if ((result.affected ?? 0) === 0) throw new NotFoundException('Notification not found');
    return { ok: true };
  }

  async markAllRead(userId: string) {
    await this.notificationsRepo.update({ userId }, { read: true });
    return { ok: true };
  }

  // ── Emails ────────────────────────────────────────────────────────────────

  async sendVerificationEmail(email: string, name: string, token: string) {
    const url = `${this.frontendUrl}/verify-email?token=${token}&email=${encodeURIComponent(email)}`;
    await this.sendEmail(email, 'Verify Your Email — LocalLink', `
      <div style="font-family:Arial,sans-serif;max-width:580px;margin:auto;padding:30px;background:#f9f7f4">
        <div style="background:#fff;padding:36px;border-radius:14px;box-shadow:0 2px 16px rgba(0,0,0,.07)">
          <h1 style="color:#0f766e;margin:0 0 20px;text-align:center">LocalLink</h1>
          <h2 style="margin:0 0 14px">Verify your email</h2>
          <p>Hi <strong>${name}</strong>,</p>
          <p>Click the button below to verify your email and start using LocalLink.</p>
          <div style="text-align:center;margin:30px 0">
            <a href="${url}" style="display:inline-block;background:#0f766e;color:#fff;padding:14px 30px;border-radius:9px;text-decoration:none;font-size:16px;font-weight:600">Verify Email</a>
          </div>
          <p style="font-size:13px;color:#666">Or copy this link: <a href="${url}" style="color:#0f766e;word-break:break-all">${url}</a></p>
          <p style="font-size:12px;color:#999;margin-top:20px">Link expires in 24 hours. Didn't sign up? Ignore this.</p>
        </div>
      </div>`);
  }

  async sendPasswordResetEmail(email: string, name: string, token: string) {
    const url = `${this.frontendUrl}/reset-password?token=${token}`;
    await this.sendEmail(email, 'Reset Your Password — LocalLink', `
      <div style="font-family:Arial,sans-serif;max-width:580px;margin:auto;padding:30px;background:#f9f7f4">
        <div style="background:#fff;padding:36px;border-radius:14px;box-shadow:0 2px 16px rgba(0,0,0,.07)">
          <h1 style="color:#0f766e;margin:0 0 20px;text-align:center">LocalLink</h1>
          <h2 style="margin:0 0 14px">Reset your password</h2>
          <p>Hi <strong>${name}</strong>,</p>
          <p>We received a password reset request. Click below to set a new password.</p>
          <div style="text-align:center;margin:30px 0">
            <a href="${url}" style="display:inline-block;background:#0f766e;color:#fff;padding:14px 30px;border-radius:9px;text-decoration:none;font-size:16px;font-weight:600">Reset Password</a>
          </div>
          <p style="font-size:13px;color:#666">Or copy: <a href="${url}" style="color:#0f766e;word-break:break-all">${url}</a></p>
          <p style="font-size:12px;color:#999;margin-top:20px">Link expires in 1 hour. Didn't request this? Ignore safely.</p>
        </div>
      </div>`);
  }

  async sendPasswordChangedEmail(email: string, name: string) {
    await this.sendEmail(email, 'Password Changed — LocalLink', `
      <div style="font-family:Arial;padding:30px;max-width:500px;margin:auto">
        <h2 style="color:#0f766e">Password Changed</h2>
        <p>Hi <strong>${name}</strong>, your LocalLink password was changed successfully.</p>
        <p>If this wasn't you, contact us immediately.</p>
      </div>`);
  }

  async sendBookingStatusUpdate(email: string, requestDisplayId: string, status: string) {
    await this.sendEmail(email, `Booking ${requestDisplayId} Update — LocalLink`, `
      <div style="font-family:Arial;padding:30px;max-width:500px;margin:auto">
        <h2 style="color:#0f766e">Booking Update</h2>
        <p>Your booking <strong>${requestDisplayId}</strong> status: <strong>${status}</strong></p>
        <a href="${this.frontendUrl}/requests" style="display:inline-block;margin-top:16px;background:#0f766e;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none">View Details</a>
      </div>`);
  }

  async sendNewServiceRequestToProvider(email: string, providerName: string, requestDisplayId: string, service: string, customerName: string) {
    await this.sendEmail(email, `New Request ${requestDisplayId} — LocalLink`, `
      <div style="font-family:Arial;padding:30px;max-width:500px;margin:auto">
        <h2 style="color:#0f766e">New Service Request</h2>
        <p>Hi <strong>${providerName}</strong>, you have a new request:</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0">
          <tr><td style="padding:8px;color:#666;border-bottom:1px solid #eee">Request ID</td><td style="padding:8px;font-weight:600">${requestDisplayId}</td></tr>
          <tr><td style="padding:8px;color:#666;border-bottom:1px solid #eee">Service</td><td style="padding:8px;font-weight:600">${service}</td></tr>
          <tr><td style="padding:8px;color:#666">Customer</td><td style="padding:8px;font-weight:600">${customerName}</td></tr>
        </table>
        <a href="${this.frontendUrl}/provider-requests" style="display:inline-block;background:#0f766e;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none">View Request</a>
      </div>`);
  }

  async sendProviderResponseToUser(email: string, userName: string, requestDisplayId: string, status: string, providerName: string) {
    const color = status === 'Accepted' ? '#0f766e' : '#dc2626';
    await this.sendEmail(email, `Request ${requestDisplayId} ${status} — LocalLink`, `
      <div style="font-family:Arial;padding:30px;max-width:500px;margin:auto">
        <h2 style="color:${color}">Request ${status}</h2>
        <p>Hi <strong>${userName}</strong>, your request <strong>${requestDisplayId}</strong> was <strong>${status}</strong> by <strong>${providerName}</strong>.</p>
        <a href="${this.frontendUrl}/requests" style="display:inline-block;margin-top:16px;background:#0f766e;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none">View Details</a>
      </div>`);
  }

  async sendServiceCompletedToUser(email: string, userName: string, requestDisplayId: string, providerName: string) {
    await this.sendEmail(email, `Service Completed: ${requestDisplayId} — LocalLink`, `
      <div style="font-family:Arial;padding:30px;max-width:500px;margin:auto">
        <h2 style="color:#0f766e">Service Completed!</h2>
        <p>Hi <strong>${userName}</strong>, your service <strong>${requestDisplayId}</strong> was completed by <strong>${providerName}</strong>.</p>
        <a href="${this.frontendUrl}/requests" style="display:inline-block;margin-top:16px;background:#0f766e;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none">Leave a Review</a>
      </div>`);
  }

  async sendNewMessageNotification(email: string, userName: string, requestDisplayId: string, senderName: string) {
    await this.sendEmail(email, `New Message from ${senderName} — LocalLink`, `
      <div style="font-family:Arial;padding:30px;max-width:500px;margin:auto">
        <h2 style="color:#0f766e">New Message</h2>
        <p>Hi <strong>${userName}</strong>, <strong>${senderName}</strong> sent a message about request <strong>${requestDisplayId}</strong>.</p>
        <a href="${this.frontendUrl}/requests" style="display:inline-block;margin-top:16px;background:#0f766e;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none">Reply Now</a>
      </div>`);
  }
}
