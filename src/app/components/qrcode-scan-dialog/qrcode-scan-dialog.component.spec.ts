import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialogRef } from '@angular/material/dialog';
import { nip19 } from 'nostr-tools';
import encodeQR from 'qr';
import { LoggerService } from '../../services/logger.service';
import { UtilitiesService } from '../../services/utilities.service';
import { QrcodeScanDialogComponent } from './qrcode-scan-dialog.component';

describe('QR scanner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('decodes a video frame, releases the camera and returns the Nostr entity once', async () => {
    const npub = nip19.npubEncode('a'.repeat(64));
    const matrix = encodeQR(`nostr:${npub}`, 'raw', { border: 4 });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = matrix.length * 8;
    const context = canvas.getContext('2d')!;
    const draw = () => matrix.forEach((row, y) => row.forEach((dark, x) => {
      context.fillStyle = dark ? 'black' : 'white';
      context.fillRect(x * 8, y * 8, 8, 8);
    }));
    const stream = canvas.captureStream(15);
    const interval = setInterval(draw, 80);
    vi.spyOn(navigator.mediaDevices, 'getUserMedia').mockResolvedValue(stream);
    vi.spyOn(navigator.mediaDevices, 'enumerateDevices').mockResolvedValue([]);
    const close = vi.fn();
    TestBed.configureTestingModule({
      imports: [QrcodeScanDialogComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: MatDialogRef, useValue: { close } },
        { provide: LoggerService, useValue: { info: vi.fn(), debug: vi.fn(), error: vi.fn() } },
        { provide: UtilitiesService, useValue: {} },
      ],
    });

    try {
      const fixture = TestBed.createComponent(QrcodeScanDialogComponent);
      fixture.detectChanges();
      await vi.waitFor(() => expect(close).toHaveBeenCalledWith(npub), { timeout: 4000 });
      expect(close).toHaveBeenCalledTimes(1);
      expect(stream.getVideoTracks()[0].readyState).toBe('ended');
    } finally {
      clearInterval(interval);
      stream.getTracks().forEach(track => track.stop());
    }
  });
});
