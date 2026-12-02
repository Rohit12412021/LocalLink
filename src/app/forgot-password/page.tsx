"use client";

import { FormEvent, useEffect, useState } from "react";
import Link from "next/link";
import { Mail, ArrowLeft, CheckCircle2 } from "lucide-react";

import { AuthShell } from "@/components/auth/auth-shell";
import { FormMessage } from "@/components/ui/form-message";
import { fetcher, ApiError } from "@/lib/api";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const [cooldown, setCooldown] = useState(0); // seconds remaining before can resend

  // Countdown timer
  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown(c => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (loading || cooldown > 0) return; // hard guard
    setError("");
    setLoading(true);

    try {
      await fetcher("/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify({ email: email.trim() }),
      });
      setSuccess(true);
      setCooldown(60); // block resend for 60 seconds
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError("Too many requests — please wait a minute before trying again.");
        setCooldown(60);
      } else {
        setError(err instanceof ApiError ? err.message : "Unable to process request.");
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthShell
      title={success ? "Check your inbox" : "Reset your password"}
      subtitle={
        success
          ? `We sent a reset link to ${email}. Check your spam folder if you don't see it.`
          : "Enter your email and we'll send a link to reset your password."
      }
      footer={
        <Link href="/login" className="font-semibold text-brand hover:underline flex items-center justify-center gap-1">
          <ArrowLeft size={16} /> Back to sign in
        </Link>
      }
    >
      {success ? (
        <div className="mt-4 flex flex-col items-center gap-4">
          <div className="flex h-16 w-16 items-center justify-center rounded-full bg-success-soft text-success">
            <CheckCircle2 size={32} />
          </div>
          <p className="text-center text-sm text-ink-mute">
            Didn&apos;t receive it?{" "}
            {cooldown > 0 ? (
              <span className="font-medium text-ink-mute">Resend in {cooldown}s</span>
            ) : (
              <button
                type="button"
                onClick={() => { setSuccess(false); setError(""); }}
                className="font-semibold text-brand hover:underline"
              >
                Resend email
              </button>
            )}
          </p>
        </div>
      ) : (
        <>
          {error && (
            <FormMessage variant="error" className="mb-5">{error}</FormMessage>
          )}
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="email" className="label">Email</label>
              <div className="relative">
                <Mail size={17} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint" />
                <input
                  id="email" type="email" required autoComplete="email"
                  value={email} onChange={e => setEmail(e.target.value)}
                  placeholder="you@example.com" className="input pl-10"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={loading || cooldown > 0}
              className="btn btn-brand btn-block btn-lg mt-2"
            >
              {loading ? "Sending..." : cooldown > 0 ? `Wait ${cooldown}s` : "Send reset link"}
            </button>
          </form>
        </>
      )}
    </AuthShell>
  );
}
