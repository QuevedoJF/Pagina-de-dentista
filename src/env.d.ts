/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly DATABASE_URL?: string;
  readonly PG_HOST: string;
  readonly PG_PORT: string;
  readonly PG_DATABASE: string;
  readonly PG_USER: string;
  readonly PG_PASSWORD: string;
  readonly SESSION_SECRET?: string;
  readonly ALERT_EMAIL?: string;
  readonly ALERT_FROM_EMAIL?: string;
  readonly RESEND_API_KEY?: string;
  readonly ALERT_WEBHOOK_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare namespace App {
  interface Locals {
    config: Record<string, string>;
  }
}