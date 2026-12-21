import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import express from 'express';
import { expect } from '../../fixtures';
import { test as relayTest } from '../../fixtures/mock-relay';

// Short mono PCM fixture with a real media timeline, independent of external hosts.
function silentWav(seconds: number) {
  const wav = Buffer.alloc(44 + 8000 * seconds, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

// WebKit's native audio loader needs real HTTP byte ranges for seeking.
const test = relayTest.extend<{ audioOrigin: string }>({
  audioOrigin: async ({}, use, testInfo) => {
    const path = testInfo.outputPath('silent.wav');
    await writeFile(path, silentWav(60));
    const app = express();
    app.get('/track-:index.wav', (_, res) => res.sendFile(path));
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing audio fixture port');
      await use('http://127.0.0.1:' + address.port);
    } finally {
      server.close();
    }
  },
});

test.describe('Audio player @auth', () => {
  test('seeks, switches tracks and clears only the active queue', async ({
    authenticatedPage: page, relayEvents, audioOrigin, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    await page.addInitScript(({ key, audioOrigin }) => {
      const tracks = ['Midnight', 'Morning'].map((title, index) => ({
        title, artist: 'June Walker', type: 'Music', duration: 60,
        source: audioOrigin + '/track-' + index + '.wav',
      }));
      localStorage.setItem('nostria-media-queue', JSON.stringify({ [key]: tracks, other: tracks }));
    }, { key: relayEvents[0].pubkey, audioOrigin });
    await page.goto('/queue');
    await waitForAppReady();
    await page.locator('.queue-item').first().click();
    const footer = page.locator('.audio-player-footer:visible');
    const seek = footer.getByRole('slider');
    await expect(footer.locator('.media-title')).toHaveText('Midnight');
    await expect(footer.locator('.media-artist')).toBeVisible();
    await expect(seek).toBeEnabled();
    await footer.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(footer.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    await seek.press('Home');
    await seek.press('ArrowRight');
    await expect(seek).toHaveValue('1');
    await expect(seek).toHaveAttribute('aria-valuetext', /0:01.*1:00/);
    await footer.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(footer.locator('.media-title')).toHaveText('Morning');
    await expect(seek).toHaveAttribute('max', '60');
    await expect(footer.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Clear Queue' }).click();
    await expect(footer).toBeHidden();
    await expect(page.locator('.queue-item')).toHaveCount(0);
    const queues = await page.evaluate(() => JSON.parse(localStorage.getItem('nostria-media-queue') || '{}'));
    expect(Object.keys(queues)).toEqual(['other']);
    expect(queues.other).toHaveLength(2);
    await saveConsoleLogs('player');
  });
});
