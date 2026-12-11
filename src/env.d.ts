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
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare namespace App {
  interface Locals {
    config: Record<string, string>;
  }
}