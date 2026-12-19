import type { Metadata } from "next";
import "katex/dist/katex.min.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "AnonChat — anonymous 1-to-1 chat",
  description:
    "Random anonymous one-to-one chat. No accounts, no history: the conversation is deleted the moment either person leaves. LaTeX math supported via KaTeX.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
