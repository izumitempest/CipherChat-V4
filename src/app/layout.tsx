import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { Lora, Inter, IBM_Plex_Mono } from "next/font/google";
import { ThemeProvider } from "next-themes";
import { Toaster } from "@/components/ui/sonner";
import { SwRegister } from "@/components/cc/sw-register";
import "./globals.css";

const lora = Lora({
  variable: "--font-lora",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
});

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

const plexMono = IBM_Plex_Mono({
  variable: "--font-plex-mono",
  subsets: ["latin"],
  weight: ["400", "500"],
});

export const metadata: Metadata = {
  // Resolves relative OG/Twitter image URLs. Set NEXT_PUBLIC_SITE_URL
  // to the public origin in production; the dev default only silences
  // the resolver warning.
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"),
  title: "CipherChat - a conversation that leaves no trace",
  description:
    "End-to-end encrypted, ephemeral rooms. No accounts, no history, no trace. Messages are encrypted in your browser, and you can set them to disappear on a timer.",
  applicationName: "CipherChat",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/icons/apple-touch-icon.png",
  },
  openGraph: {
    title: "CipherChat - a conversation that leaves no trace",
    description:
      "End-to-end encrypted, ephemeral rooms. No accounts, no history, no trace. Messages are encrypted in your browser, and you can set them to disappear on a timer.",
    siteName: "CipherChat",
    type: "website",
    images: [
      {
        url: "/og.png",
        width: 1200,
        height: 630,
        alt: "The CipherChat split seal - a wax seal cracked along one diagonal with an ember glowing in the fracture - beside the wordmark.",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "CipherChat - a conversation that leaves no trace",
    description:
      "End-to-end encrypted, ephemeral rooms. No accounts, no history, no trace.",
    images: ["/og.png"],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "CipherChat",
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F4F1EB" },
    { media: "(prefers-color-scheme: dark)", color: "#17181A" },
  ],
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  // Android Chrome: resize the layout viewport for the on-screen
  // keyboard so fixed bottom sheets and dvh shells rise above it.
  // iOS ignores this and is handled by --kb-inset (use-keyboard-inset).
  interactiveWidget: "resizes-content",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The proxy makes a nonce per request (src/proxy.ts) and hands it
  // down as x-nonce. Next puts it on the scripts it injects itself.
  // The theme script is the app's own, so it has to be given the
  // nonce here: without it the policy blocked the script, and a saved
  // theme flashed light before the first paint caught up.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${lora.variable} ${inter.variable} ${plexMono.variable} bg-paper text-charcoal font-sans antialiased`}
      >
        <ThemeProvider
          attribute="class"
          defaultTheme="light"
          enableSystem={false}
          nonce={nonce}
        >
          {children}
          {/* Paper grain - the whole world is paper, even at night */}
          <div className="grain" aria-hidden="true" />
          {/* Toasts seat below the header and any on-stage notice
              (--toast-top, globals.css). The top of the screen is
              never spoken for twice. */}
          <Toaster
            position="top-center"
            offset="var(--toast-top)"
            mobileOffset="var(--toast-top)"
          />
          <SwRegister />
        </ThemeProvider>
      </body>
    </html>
  );
}
