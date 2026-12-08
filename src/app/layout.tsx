import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "chilliperpe — SOL Binary Perps",
  description: "Zero-liquidation rolling SOL binary perps on Solana's PREDICT pm-AMM, settled by Pyth.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}
