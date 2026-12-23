import { defineConfig, devices } from '@playwright/test';
import { webServer } from './server';
import { e2eDatabaseUrl } from './server';

const PORT = 4311;

export default defineConfig({
  testDir: './tests',
  globalSetup: './globalSetup.ts',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // Real IPs instead of mDNS names in ICE candidates, so device-to-device transfers connect
        // in headless CI instead of silently falling back to the relay.
        launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] },
      },
    },
    {
      // The encryption, device keys and transfers again in Firefox: its own WebCrypto, WebRTC and
      // IndexedDB, so a browser difference in the parts that keep media private shows up here. Roulette
      // too: its key agreement and frames, and its live socket.
      name: 'firefox',
      testMatch: /\/(encryption|devices|media|plaintext|history|roulette)\.spec\.ts$/,
      use: {
        ...devices['Desktop Firefox'],
        // Firefox's version of the mDNS switch above.
        launchOptions: {
          firefoxUserPrefs: { 'media.peerconnection.ice.obfuscate_host_addresses': false },
        },
      },
    },
  ],
  webServer: webServer(PORT, e2eDatabaseUrl),
});
