import { ImageResponse } from 'next/og';
import { SITE_NAME, SITE_TAGLINE } from '../lib/seo/site';

// Social preview (Open Graph / Twitter card). Generated at build time, no image file to maintain.
export const alt = `${SITE_NAME}: ${SITE_TAGLINE}`;
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          padding: '80px',
          background: 'linear-gradient(135deg, #0f172a 0%, #1e3a8a 100%)',
          color: '#ffffff',
          fontFamily: 'sans-serif',
        }}
      >
        <div style={{ fontSize: 30, fontWeight: 700, color: '#93c5fd', marginBottom: 24 }}>
          {SITE_NAME}
        </div>
        <div style={{ fontSize: 68, fontWeight: 800, lineHeight: 1.1, maxWidth: 1000 }}>
          Open-source cloud contact center
        </div>
        <div style={{ fontSize: 32, marginTop: 32, color: '#cbd5e1', maxWidth: 980 }}>
          Business phone numbers, a browser softphone, call flows and a live wallboard. Self-hosted, MIT licensed.
        </div>
      </div>
    ),
    size,
  );
}
