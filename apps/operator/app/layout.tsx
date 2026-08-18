import type { Metadata } from 'next';
import './globals.css';
import { DevSwitcher } from '@/components/DevSwitcher';

export const metadata: Metadata = {
  title: 'Counter',
  description: 'Rental operations console',
  // This console shows customer names, phone numbers and money.
  // It has no business in a search index.
  robots: { index: false, follow: false },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#2C4741',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Oswald:wght@400;500;600;700&family=Asap+Condensed:wght@400;500;600;700&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>
        {children}
        <DevSwitcher />
      </body>
    </html>
  );
}
