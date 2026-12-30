import { PrismaClient } from "@prisma/client";
import { env } from "@/config/env";

// Prisma otherwise sizes its pool from the machine's CPU count, which on
// Railway took all 15 connections Supabase allows and left none for the
// migration step of the next deploy. A connection_limit in the URL wins.
function databaseUrl(): string {
  const url = new URL(env.databaseUrl);
  if (!url.searchParams.has("connection_limit")) url.searchParams.set("connection_limit", "5");
  return url.toString();
}

export const prisma = new PrismaClient({ datasourceUrl: databaseUrl() });
