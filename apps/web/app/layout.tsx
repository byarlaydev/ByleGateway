import type { Metadata } from "next";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/manrope";
import "./globals.css";
import "./access.css";
import "./workspace.css";
import "./tools.css";
export const metadata: Metadata = {
  title: "Byle Gateway",
  description: "Manage MMQR payments, applications and webhooks.",
};
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
