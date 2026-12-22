import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ChainCore — Hierarchical RLS Multi-Tenant Franchise BOM & Royalty Platform",
  description:
    "NestJS + PostgreSQL Row-Level Security (HQ -> Partner -> Store), BOM Recipe Explosion Shrinkage Audit, Franchise Royalty Settlement, and Redpanda Kafka Streaming.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="bg-slate-950 text-slate-100 antialiased">{children}</body>
    </html>
  );
}
